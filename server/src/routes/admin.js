import crypto from 'node:crypto';
import express from 'express';
import {
  maskKey,
  PROVIDER_TYPES,
  DEFAULT_LOCAL_API_KEY,
  DEFAULT_ADMIN_API_KEY,
  REASONING_EFFORTS,
  loadConfig,
  normalizeReasoningEffort,
  validateProviderConfig,
  validHttpUrl,
} from '../config/loader.js';
import {
  chatRequestToCanonical, responsesRequestToCanonical, messagesRequestToCanonical,
} from '../adapters/normalize.js';
import { handleCanonicalRequest } from '../core/handler.js';
import { routeUpstream, upstreamKey } from '../core/router.js';
import { summarizeBudget } from '../core/budget.js';
import { fetchProviderModels } from '../upstreams/request.js';
import { fetchProviderBalance } from '../upstreams/balance.js';
import {
  describeSecret,
  envReferenceName,
  isEnvReference,
  redactSecretValue,
} from '../security/secrets.js';
import { buildTransferExport, validateTransferImport } from './transfer.js';
import { healthAlerts, routeRedundancy } from '../core/healthReport.js';
import { collectDiagnostics, collectSnapshot, resolveAgent2ApiBase, runCheckin, setModelEnabled } from '../core/agent2api.js';

// 仅用于当前面板会话内区分凭据，绝不落盘或返回真实 key。
// 每次进程启动都会更换 secret，避免指纹成为跨重启的长期凭据标识。
const API_KEY_FINGERPRINT_SECRET = crypto.randomBytes(32);

// PUT /providers/:id 允许改写的字段白名单。providers.json 是运维要手工编辑的
// 文件，落进去的键必须全是「配置」而不是「状态」：列表响应里附带的
// auth_blocked / auth_failures / quarantine_until / remaining_ms 属于运行时
// 派生值，前端注入的 __missing 属于视图标记，都不该被一次保存带进磁盘。
const PROVIDER_PATCH_FIELDS = [
  'name', 'type', 'base_url', 'api_key', 'enabled', 'group', 'network',
  'egress', 'timeout_ms', 'max_concurrency', 'headers', 'paths', 'cost_usd',
  'redact_secrets',
];

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// routes 里的模型名可能叫 __proto__ / constructor 之类：用 Object.hasOwn 判断
// 存在性，不能用 `app.cfg.routes[model]` 的真假推断（原型链上的属性会骗人）。
// 默认思考强度只对「确实有这个路由」的模型开放——没有路由的模型写进去，
// 配置里会出现一条永远不生效的记录，面板也无从展示。
function hasRoute(cfg, model) {
  return typeof model === 'string' && model !== '' && Object.hasOwn(cfg.routes || {}, model);
}

// model_defaults 的内存存储。用普通对象（而不是 Map）以便直接 JSON 落盘；
// __proto__ 这类模型名靠 defineProperty 建成自有属性。
function modelDefaultsStore(cfg) {
  if (!isPlainObject(cfg.model_defaults)) cfg.model_defaults = {};
  return cfg.model_defaults;
}

// 写一条默认值。模型名可以是 __proto__ / constructor：普通赋值会改原型而不是
// 新增属性（这条配置随后就"不见了"），必须用 defineProperty 建自有属性。
function setModelDefault(cfg, model, effort) {
  const store = modelDefaultsStore(cfg);
  if (effort) {
    Object.defineProperty(store, model, {
      value: { reasoning_effort: effort }, configurable: true, enumerable: true, writable: true,
    });
  } else {
    delete store[model];
  }
}

// 清掉所有「没有值」的条目：默认值被清除后不能留一个空对象在磁盘上，
// 否则导出/诊断里会出现一堆没有意义的 "model": {}。
function pruneModelDefaults(cfg) {
  const store = modelDefaultsStore(cfg);
  for (const model of Object.keys(store)) {
    const effort = normalizeReasoningEffort(store[model]?.reasoning_effort);
    if (effort) setModelDefault(cfg, model, effort);
    else delete store[model];
  }
  return cfg;
}

// 接口响应形状：固定带 reasoning_effort 字段（无默认时是 null），面板不用
// 区分「字段缺失」和「值为空」两种状态。
function defaultsPayload(model, cfg) {
  return { model, reasoning_effort: normalizeReasoningEffort(cfg.model_defaults?.[model]?.reasoning_effort) };
}

export function createAdminRouter(app) {
  const router = express.Router();

  // Express 4 不会自动接住 async handler 的 rejected Promise；统一转发到
  // app.js 的错误中间件，避免管理接口在异常时悬挂直到客户端超时。
  function guard(handler) {
    return (req, res, next) => {
      Promise.resolve().then(() => handler(req, res, next)).catch(next);
    };
  }

  // 配置更新必须保持“内存态与磁盘态同时成功”。此前先改 app.cfg 再落盘，
  // 一旦磁盘只读/已满，接口虽返回 500，当前进程却继续使用未持久化的新配置。
  function persistConfigMutation(mutate) {
    const previousGateway = structuredClone(app.cfg.gateway);
    const previousProviders = structuredClone(app.cfg.providers);
    const previousRoutes = structuredClone(app.cfg.routes);
    const previousDefaults = structuredClone(app.cfg.model_defaults || {});
    try {
      const result = mutate();
      app.saveConfig();
      return result;
    } catch (err) {
      app.cfg.gateway = previousGateway;
      app.cfg.providers = previousProviders;
      app.cfg.routes = previousRoutes;
      app.cfg.model_defaults = previousDefaults;
      throw err;
    }
  }

  // ---- providers ----
  router.get('/providers', (req, res) => {
    // 顺带带上鉴权熔断状态：provider 页要能直接标出「key 已失效、整体停摆」，
    // 否则只能从路由失败的 401 里反推。字段可为空，老前端忽略即可。
    const blocked = new Map(app.health.providerSnapshot().map((p) => [p.provider_id, p]));
    res.json(app.cfg.providers.map((p) => {
      const masked = maskProvider(p);
      const state = blocked.get(p.id);
      return state && (state.blocked || state.auth_failures > 0)
        ? { ...masked, auth_blocked: state.blocked, auth_failures: state.auth_failures,
          quarantine_until: state.quarantine_until, remaining_ms: state.remaining_ms }
        : masked;
    }));
  });

  router.post('/providers', (req, res) => {
    const p = req.body;
    const invalid = validateProviderConfig(p);
    if (invalid) return res.status(400).json({ error: { type: 'invalid_provider', message: invalid } });
    const id = p.id.trim();
    if (app.cfg.providers.some((x) => x.id === id)) {
      return res.status(409).json({ error: { type: 'duplicate_id', message: `provider id "${id}" 已存在` } });
    }
    const provider = {
      id, name: p.name || id, type: p.type, base_url: p.base_url.trim(),
      api_key: typeof p.api_key === 'string' ? p.api_key.trim() : (p.api_key || ''),
      enabled: p.enabled !== false,
      timeout_ms: p.timeout_ms ?? app.cfg.gateway.request_timeout_ms,
      headers: { ...(p.headers || {}) }, paths: { ...(p.paths || {}) },
      ...(p.cost_usd !== undefined && p.cost_usd !== '' ? { cost_usd: Number(p.cost_usd) } : {}),
    };
    if (p.max_concurrency != null) provider.max_concurrency = p.max_concurrency;
    if (p.network && p.network !== 'inherit') provider.network = p.network;
    // egress 默认 node（fetch 直发），只有显式选 python 才落字段。
    if (p.egress === 'python') provider.egress = 'python';
    // 秘钥脱敏三态：只落显式 true/false（覆盖网关默认），不选就不落字段。
    if (typeof p.redact_secrets === 'boolean') provider.redact_secrets = p.redact_secrets;
    if (p.group) provider.group = String(p.group).trim();
    persistConfigMutation(() => app.cfg.providers.push(provider));
    res.status(201).json(maskProvider(provider));
  });

  router.put('/providers/:id', (req, res) => {
    const idx = app.cfg.providers.findIndex((x) => x.id === req.params.id);
    if (idx === -1) return res.status(404).json({ error: { type: 'not_found' } });
    const existing = app.cfg.providers[idx];
    const body = isPlainObject(req.body) ? req.body : {};
    const patch = {};
    for (const field of PROVIDER_PATCH_FIELDS) {
      if (Object.hasOwn(body, field)) patch[field] = body[field];
    }
    // 从终端复制 key 常带不可见的首尾空白/换行，上游会以 401 回敬，而面板
    // 只会显示「已保存」。统一 trim；全空白等同空串（不修改现有 key）。
    if (typeof patch.api_key === 'string') patch.api_key = patch.api_key.trim();
    // api_key 为空字符串表示“不修改”。管理 API 的调用方若把列表结果原样
    // PUT 回来，也要识别本进程生成的掩码+指纹，避免把掩码覆盖成真实 key。
    if (patch.api_key === '' || (
      body.api_key_fingerprint === apiKeyFingerprint(existing.api_key)
      && (patch.api_key === maskKey(existing.api_key)
        || patch.api_key === redactSecretValue(existing.api_key)
        || (isEnvReference(existing.api_key) && body.api_key_variable === envReferenceName(existing.api_key)))
    )) delete patch.api_key;
    // 换了真 key 才值得解除熔断：若只改名字或 base_url 也能解锁，等于给运维
    // 留了个「改个名就绕过熔断」的后门。比较的是 trim 后的值，多敲一个空格
    // 不算换 key。
    const keyChanged = typeof patch.api_key === 'string'
      && patch.api_key !== ''
      && patch.api_key !== String(existing.api_key ?? '').trim();
    // 自定义 headers 经常承载第二套上游凭据。列表响应会统一把值替换为
    // HEADER_VALUE_MASK；编辑表单原样回传时恢复现有值，避免掩码落盘。
    if (patch.headers && typeof patch.headers === 'object' && !Array.isArray(patch.headers)) {
      patch.headers = restoreMaskedHeaders(patch.headers, existing.headers);
    }
    // 列表响应里的指纹是服务端派生元数据，不能接受客户端回传后落盘。
    // （白名单已经拦掉了，这里保留显式删除作为第二道闸。）
    delete patch.api_key_fingerprint;
    delete patch.api_key_source;
    delete patch.api_key_variable;
    delete patch.id;

    // PUT 必须和 POST 一样校验。这里以前零校验且直接落盘：type 写成任意值会被
    // 持久化，而 loadConfig 启动时对 type 强校验并抛错 —— 一次面板误操作就能
    // 把网关写成开不起来的状态，只能手工编辑 providers.json 抢救。
    const invalid = validateProviderConfig(patch, { partial: true });
    if (invalid) return res.status(400).json({ error: { type: 'invalid_provider', message: invalid } });

    if (typeof patch.base_url === 'string') patch.base_url = patch.base_url.trim();
    // 空串/undefined 都视为"未配置"：不落字段，保持旧配置兼容。只有显式
    // 传非空数字才覆盖，传空串等于清除。
    if (Object.hasOwn(patch, 'cost_usd') && (patch.cost_usd === '' || patch.cost_usd == null)) {
      delete patch.cost_usd;
      patch.$clearCost = true;
    }
    // 分组同 cost：空串/null 表示清空，不把 null 留在配置文件里。
    if (Object.hasOwn(patch, 'group') && (patch.group === '' || patch.group == null)) {
      delete patch.group;
      patch.$clearGroup = true;
    }
    // egress 同 group：选回 node 等于清空字段，不让 "node" 这种默认值占位。
    if (Object.hasOwn(patch, 'egress') && (patch.egress === 'node' || patch.egress === '' || patch.egress == null)) {
      delete patch.egress;
      patch.$clearEgress = true;
    }
    // redact_secrets 三态：null/'' 表示「恢复继承网关默认」，不把 null 留在
    // 配置文件里（三态里 undefined 才是继承，落盘 null 会被校验拒绝）。
    if (Object.hasOwn(patch, 'redact_secrets') && patch.redact_secrets == null) {
      delete patch.redact_secrets;
      patch.$clearRedact = true;
    }
    persistConfigMutation(() => {
      const next = { ...existing, ...patch, id: existing.id };
      if (patch.$clearCost) { delete next.cost_usd; delete next.$clearCost; }
      if (patch.$clearGroup) { delete next.group; delete next.$clearGroup; }
      if (patch.$clearEgress) { delete next.egress; delete next.$clearEgress; }
      if (patch.$clearRedact) { delete next.redact_secrets; delete next.$clearRedact; }
      if (patch.max_concurrency == null && Object.hasOwn(patch, 'max_concurrency')) delete next.max_concurrency;
      // 兜底：$ 前缀只在本函数内当天内的控制标记用，任何残留都是缺陷。
      for (const key of Object.keys(next)) if (key.startsWith('$')) delete next[key];
      app.cfg.providers[idx] = next;
    });
    // 换了新 key 之后，旧的失败计数与检疫期已经失去意义：不清掉的话，运维
    // 在面板上看到「已保存」却仍在 503 provider_auth_blocked，只能去健康页
    // 手动复位——这正是本次要修的坑。
    const authCleared = keyChanged ? app.health.clearProviderAuth(existing.id) : false;
    // 回执里带上当前熔断状态：前端据此决定说「已解除」还是「仍生效，还剩 N
    // 分钟」，而不是一律报「已保存」让运维自己猜。
    const blocked = app.health.isProviderBlocked(existing.id);
    const until = app.health.providerQuarantineUntil(existing.id);
    res.json({
      ...maskProvider(app.cfg.providers[idx]),
      auth_cleared: authCleared,
      auth_blocked: blocked,
      remaining_ms: blocked ? Math.max(0, until - Date.now()) : 0,
    });
  });

  // 复制一个 provider：同一个中转站常常同时支持多种协议（比如既能走
  // openai-chat 又能走 anthropic-messages），复制时把 base_url/api_key 原样
  // 带过去，只需要在前端改 id 和 type，真实 api_key 全程不经过浏览器。
  router.post('/providers/:id/duplicate', (req, res) => {
    const source = app.cfg.providers.find((x) => x.id === req.params.id);
    if (!source) return res.status(404).json({ error: { type: 'not_found' } });

    const newIdInput = req.body?.id;
    const idInvalid = validateProviderConfig({ id: newIdInput }, { partial: true });
    if (idInvalid) return res.status(400).json({ error: { type: 'invalid_body', message: idInvalid } });
    const newId = newIdInput.trim();
    if (app.cfg.providers.some((x) => x.id === newId)) {
      return res.status(409).json({ error: { type: 'duplicate_id', message: `provider id "${newId}" 已存在` } });
    }
    const newType = req.body?.type;
    if (newType && !PROVIDER_TYPES.includes(newType)) {
      return res.status(400).json({ error: { type: 'invalid_type', message: 'type 需是 ' + PROVIDER_TYPES.join('/') } });
    }

    const copy = {
      ...source,
      id: newId,
      name: req.body?.name || (req.body?.group ? `${source.name} · ${String(req.body.group).trim()}` : `${source.name} (副本)`),
      type: newType || source.type,
      // 站内分组（套餐/专线）随复制一起带过来；新 key 往往属于另一个分组，
      // 前端复制弹窗里可以直接覆盖。
      group: req.body?.group ? String(req.body.group).trim() : source.group,
      // 可选覆盖 key：同一中转站多账号（每把 key 能用的模型不同）场景下，
      // 复制后直接换成新 key，省一次编辑；留空则沿用原 key。
      api_key: req.body?.api_key ? String(req.body.api_key) : source.api_key,
      // paths 是按 type 走的固定后缀（chat/responses/messages 三选一），
      // 换了 type 后旧的 paths 覆盖不一定还适用，直接清空让路由用默认路径。
      paths: newType && newType !== source.type ? {} : { ...source.paths },
      headers: { ...source.headers },
    };
    const copyInvalid = validateProviderConfig(copy);
    if (copyInvalid) return res.status(400).json({ error: { type: 'invalid_provider', message: copyInvalid } });
    persistConfigMutation(() => app.cfg.providers.push(copy));
    res.status(201).json(maskProvider(copy));
  });

  // 用 provider 自己的 key 拉上游模型列表：同一中转站的不同 key 能调的模型
  // 集往往不一样，这个接口让面板直接展示“这把 key 实际能用哪些模型”。
  // api_key 为空（匿名上游）同样允许拉取——buildAuthHeaders 会自动跳过鉴权头。
  router.post('/providers/:id/models', guard(async (req, res) => {
    const provider = app.cfg.providers.find((x) => x.id === req.params.id);
    if (!provider) return res.status(404).json({ error: { type: 'not_found', message: `未知 provider: ${req.params.id}` } });

    const out = await fetchProviderModels(provider);
    if (!out.ok) {
      return res.status(502).json({
        error: {
          type: out.errorInfo?.kind || 'upstream_error',
          message: out.message || '拉取模型列表失败',
          status: out.status,
          retriable: out.errorInfo?.retriable,
        },
      });
    }
    res.json({ provider_id: provider.id, url: out.url, count: out.models.length, models: out.models });
  }));

  // 完整 API key 只在用户明确点击“复制 key”时按需返回，不能随列表接口下发；
  // no-store 避免浏览器或中间缓存持久化凭据。
  router.get('/providers/:id/key', (req, res) => {
    const provider = app.cfg.providers.find((x) => x.id === req.params.id);
    if (!provider) return res.status(404).json({ error: { type: 'not_found', message: `未知 provider: ${req.params.id}` } });
    res.setHeader('Cache-Control', 'no-store');
    // An environment-backed key is intentionally never returned after
    // resolution. The reference is safe to show and lets the UI explain how
    // the credential is configured without disclosing its value.
    if (isEnvReference(provider.api_key)) {
      return res.json({
        provider_id: provider.id,
        api_key: redactSecretValue(provider.api_key),
        api_key_source: 'environment',
        api_key_variable: envReferenceName(provider.api_key),
      });
    }
    res.json({ provider_id: provider.id, api_key: provider.api_key || '' });
  });

  // 查询 provider 当前账户余额。各家余额接口形态不统一，balance.js 按统一结构归一；
  // 不支持余额查询的 provider（merge/1pkapi/nvidia）返回 not_supported，前端据此提示。
  router.get('/providers/:id/balance', guard(async (req, res) => {
    const provider = app.cfg.providers.find((x) => x.id === req.params.id);
    if (!provider) return res.status(404).json({ error: { type: 'not_found', message: `未知 provider: ${req.params.id}` } });

    const out = await fetchProviderBalance(provider);
    if (!out.ok) {
      return res.status(out.not_supported ? 200 : 502).json({
        ok: false,
        not_supported: !!out.not_supported,
        message: out.message || '余额查询失败',
        status: out.status,
        url: out.url,
      });
    }
    res.json({
      ok: true,
      balance: out.balance,
      used: out.used,
      total: out.total,
      currency: out.currency,
      note: out.note, // 'unlimited' 表示无限额占位，余额字段无意义
      url: out.url,
      status: out.status,
    });
  }));

  // 从当前进程内存日志环中按 provider 累计 usage.cost（不依赖 mgmt_ management key）。
  // 只统计成功请求的 cost 字段；没有 cost 的条目（上游不返回或历史日志）跳过。
  // 这不是持久化账单：网关重启或条目滚出日志环后，历史请求不再可见。
  router.get('/spend', (req, res) => {
    const maxEntries = Math.max(0, Number(app.cfg.gateway.max_log_entries) || 0);
    const items = app.logs.list(maxEntries);
    // provider id 来自配置且允许任意非路径字符串；null-prototype 避免
    // "__proto__" / "constructor" 等合法 id 命中对象原型、破坏聚合。
    const byProvider = Object.create(null);
    let totalCost = 0;
    let totalCalls = 0;
    for (const it of items) {
      if (typeof it.cost !== 'number') continue;
      const pid = it.provider_id || '_unknown';
      if (!byProvider[pid]) byProvider[pid] = { cost: 0, calls: 0 };
      byProvider[pid].cost += it.cost;
      byProvider[pid].calls += 1;
      totalCost += it.cost;
      totalCalls += 1;
    }
    res.json({
      scope: 'current_process_log_ring',
      retained_entries: items.length,
      max_log_entries: maxEntries,
      note: '仅统计当前进程内存日志环中保留的成功请求；网关重启或日志超出上限后不再计入',
      total_cost: Math.round(totalCost * 1e6) / 1e6, // 保留 6 位小数
      total_calls: totalCalls,
      providers: Object.entries(byProvider)
        .map(([id, v]) => ({ id, cost: Math.round(v.cost * 1e6) / 1e6, calls: v.calls }))
        .sort((a, b) => b.cost - a.cost),
    });
  });

  router.delete('/providers/:id', (req, res) => {
    const idx = app.cfg.providers.findIndex((x) => x.id === req.params.id);
    if (idx === -1) return res.status(404).json({ error: { type: 'not_found' } });
    persistConfigMutation(() => {
      app.cfg.providers.splice(idx, 1);
      // 只清掉“因为这次删除而变空”的模型路由，绝不能动那些原本就是空数组的
      // 占位模型（比如用户提前注册了模型名、还没来得及配 provider）。这里曾
      // 经只按“过滤后长度是 0”判断是否删除整条路由，导致删除任意一个
      // provider 时会误删所有跟它毫无关系的空路由条目。
      for (const model of Object.keys(app.cfg.routes)) {
        const before = app.cfg.routes[model];
        if (before.length === 0) continue; // 本来就是空的，不是这次删除造成的
        const after = before.filter((r) => r.provider_id !== req.params.id);
        if (after.length === before.length) continue; // 没引用被删的 provider，不动
        // 变成空数组就整条删掉，而不是留一个 []。空数组会让这个模型继续出现
        // 在 /v1/models 里，客户端拉到之后每次调用都必然 404（没候选）。
        if (after.length === 0) {
          delete app.cfg.routes[model];
          // 路由整条消失时，对应默认思考强度一并清理：留一条指向已不存在
          // 模型的分组配置，只会在下次新建同名模型时静默复活。
          delete modelDefaultsStore(app.cfg)[model];
        } else app.cfg.routes[model] = after;
      }
      pruneModelDefaults(app.cfg);
    });
    // 渠道没了，它的健康/冷却与模型目录记录也没有意义：留着会让健康页出现
    // 「查不到 provider 的幽灵条目」，模型目录里也还能看到它的模型。
    // 用量总账不动——那是已发生的事实，不是缓存。
    app.health.reset(req.params.id);
    app.modelCatalog?.removeProvider?.(req.params.id);
    res.status(204).end();
  });

  // ---- routes（模型 -> provider 优先级列表） ----
  router.get('/routes', (req, res) => {
    res.json(app.cfg.routes);
  });

  router.put('/routes/:model', (req, res) => {
    const model = req.params.model;
    const list = req.body;
    if (typeof model !== 'string' || !model.trim()) {
      return res.status(400).json({ error: { type: 'invalid_model', message: '模型名不能为空' } });
    }
    if (!Array.isArray(list)) {
      return res.status(400).json({ error: { type: 'invalid_body', message: '需要 [{provider_id,priority,enabled}] 数组' } });
    }
    for (const r of list) {
      if (!r || typeof r !== 'object' || Array.isArray(r)) {
        return res.status(400).json({ error: { type: 'invalid_body', message: '每条 route 必须是对象' } });
      }
      if (typeof r.provider_id !== 'string' || !app.cfg.providers.some((p) => p.id === r.provider_id)) {
        return res.status(400).json({ error: { type: 'unknown_provider', message: `未知 provider_id: ${r.provider_id}` } });
      }
      if (r.priority != null && (!Number.isFinite(r.priority) || r.priority <= 0)) {
        return res.status(400).json({ error: { type: 'invalid_body', message: 'priority 必须是正数' } });
      }
      if (r.enabled != null && typeof r.enabled !== 'boolean') {
        return res.status(400).json({ error: { type: 'invalid_body', message: 'enabled 必须是布尔值' } });
      }
      if (r.upstream_model != null && typeof r.upstream_model !== 'string') {
        return res.status(400).json({ error: { type: 'invalid_body', message: 'upstream_model 必须是字符串（缺省或空串表示与网关模型同 ID）' } });
      }
      if (r.max_concurrency != null && (!Number.isInteger(r.max_concurrency) || r.max_concurrency <= 0)) {
        return res.status(400).json({ error: { type: 'invalid_body', message: 'max_concurrency 必须是正整数' } });
      }
      // route 级成本覆盖：同一 provider 的不同模型定价常常不同
      if (r.cost_usd != null && r.cost_usd !== '' && (!Number.isFinite(Number(r.cost_usd)) || Number(r.cost_usd) < 0)) {
        return res.status(400).json({ error: { type: 'invalid_body', message: 'cost_usd 必须是非负数字' } });
      }
      if (r.cooldown_disabled != null && typeof r.cooldown_disabled !== 'boolean') {
        return res.status(400).json({ error: { type: 'invalid_body', message: 'cooldown_disabled 必须是布尔值' } });
      }
      if (r.default_max_tokens != null && (!Number.isInteger(r.default_max_tokens) || r.default_max_tokens <= 0)) {
        return res.status(400).json({ error: { type: 'invalid_body', message: 'default_max_tokens 必须是正整数' } });
      }
    }
    const routeKeys = new Set();
    for (const r of list) {
      const key = JSON.stringify([r.provider_id, (r.upstream_model || '').trim() || model]);
      if (routeKeys.has(key)) {
        return res.status(400).json({ error: { type: 'duplicate_route', message: '相同 provider + upstream_model 的路由不能重复' } });
      }
      routeKeys.add(key);
    }
    const normalized = list.map((r, i) => {
      const entry = {
        provider_id: r.provider_id,
        priority: r.priority ?? i + 1,
        enabled: r.enabled !== false,
      };
      if (r.default_max_tokens != null) entry.default_max_tokens = r.default_max_tokens;
      // 缺省/空串/与网关 ID 相同均表示「上游用网关同一个模型 ID」，不写字段，旧配置零迁移
      const upstream = r.upstream_model?.trim();
      if (upstream && upstream !== model) entry.upstream_model = upstream;
      if (r.max_concurrency != null) entry.max_concurrency = r.max_concurrency;
      // 同优先级路由之间的权重抽样（priority 策略）。缺省 1；0/负数视为 1，
      // 避免配错权重把候选永久排除。
      const weight = Number(r.weight);
      entry.weight = Number.isFinite(weight) && weight > 0 ? weight : 1;
      // 空串/undefined 都视为"未配置"，不落字段，保持旧配置兼容
      if (r.cost_usd != null && r.cost_usd !== '') entry.cost_usd = Number(r.cost_usd);
      // 豁免冷却：默认 false（正常冷却），只有显式传 true 才落字段
      if (r.cooldown_disabled === true) entry.cooldown_disabled = true;
      return entry;
    });
    // __proto__ 等名字用普通赋值会改对象原型而不是新增路由；defineProperty
    // 可让任意合法模型 ID 都成为普通、可枚举的自有属性。
    persistConfigMutation(() => {
      Object.defineProperty(app.cfg.routes, model, {
        value: normalized,
        configurable: true,
        enumerable: true,
        writable: true,
      });
    });
    // 豁免标记同步到 health：已存在失败计数的条目要立刻反映「现在豁免了」，
    // 否则旧冷却状态还会让 isAvailable 返回 false，与配置矛盾
    for (const entry of normalized) {
      app.health.markCooldownDisabled(entry.provider_id, model, entry.cooldown_disabled === true, upstreamKey(model, entry));
    }
    res.json(app.cfg.routes[model]);
  });

  router.delete('/routes/:model', (req, res) => {
    persistConfigMutation(() => {
      delete app.cfg.routes[req.params.model];
      // 路由没了，它的默认思考强度也不该留着：否则下次新建同名模型会
      // 继承一个用户早已忘记的旧默认值，行为像「凭空开始思考」。
      delete modelDefaultsStore(app.cfg)[req.params.model];
      pruneModelDefaults(app.cfg);
    });
    res.status(204).end();
  });

  // ---- 路由级默认思考强度（虚拟模型分组 -> OpenAI reasoning effort） ----
  //
  // 单独一个接口而不是塞进 PUT /routes/:model：后者是候选数组的整体替换，
  // 它的请求体形状（数组）和语义（provider 优先级列表）都不该被一个标量
  // 配置污染。前端按 model 读一档、写一档，清空即「不设默认」。
  //
  // 语义边界（与 normalize.js 的编码器一致）：
  //   * 只对 openai-chat / openai-responses 上游生效；Anthropic 上游永不注入。
  //   * 请求显式给了 reasoning_effort（或 Responses 的 reasoning.effort）时以请求为准。
  //   * 可接受 none / minimal / low / medium / high；null / '' / 'default' 表示清除。
  router.get('/routes/:model/defaults', (req, res) => {
    const model = req.params.model;
    if (!hasRoute(app.cfg, model)) {
      return res.status(404).json({ error: { type: 'not_found', message: `模型 "${model}" 没有路由` } });
    }
    res.json(defaultsPayload(model, app.cfg));
  });

  router.put('/routes/:model/defaults', (req, res) => {
    const model = req.params.model;
    if (typeof model !== 'string' || !model.trim()) {
      return res.status(400).json({ error: { type: 'invalid_model', message: '模型名不能为空' } });
    }
    if (!hasRoute(app.cfg, model)) {
      return res.status(404).json({ error: { type: 'not_found', message: `模型 "${model}" 没有路由` } });
    }
    if (!isPlainObject(req.body)) {
      return res.status(400).json({ error: { type: 'invalid_body', message: '需要 {reasoning_effort} 对象' } });
    }
    if (!Object.hasOwn(req.body, 'reasoning_effort')) {
      return res.status(400).json({ error: { type: 'invalid_body', message: '需要 reasoning_effort 字段（传 null 表示清除默认值）' } });
    }
    const raw = req.body.reasoning_effort;
    // 三态解析：null / '' / 'default' / 'auto' 是「清除」；其余必须是已知档位。
    // 非法值必须拒绝而不是静默存 null——面板打错字后请求照发，用户会以为
    // 设置生效了，实际什么都没发生。
    let reasoningEffort = null;
    const clearing = raw == null || (typeof raw === 'string'
      && ['', 'default', 'auto'].includes(raw.trim().toLowerCase()));
    if (!clearing) {
      reasoningEffort = normalizeReasoningEffort(raw);
      if (!reasoningEffort) {
        return res.status(400).json({
          error: {
            type: 'invalid_reasoning_effort',
            message: `reasoning_effort 必须是 ${REASONING_EFFORTS.join(' / ')} 之一，或 null（清除默认值），当前: ${raw}`,
          },
        });
      }
    }
    persistConfigMutation(() => {
      setModelDefault(app.cfg, model, reasoningEffort);
      pruneModelDefaults(app.cfg);
    });
    res.json(defaultsPayload(model, app.cfg));
  });

  // ---- Agent2API（本地 WorkBuddy 等登录态网关的状态镜像）----
  // 账号增删、模型启停、凭证导入都留在 Agent2API 自己的面板里；这里只做状态
  // 聚合与诊断读取（见 core/agent2api.js 的模块头）。
  // 聚合与诊断读取（见 core/agent2api.js 的模块头）。
  // ?refresh=1 跳过 60 秒的协议探测缓存，刚升级完上游/加完 provider 时立刻重探。
  // 聚合：账号/模型/积分 + 上游协议端点 + 网关接线（哪些 provider 接进来了）。
  router.get('/agent2api', guard(async (req, res) => {
    const refresh = req.query.refresh === '1' || req.query.refresh === 'true';
    res.json(await collectSnapshot(app.cfg, { refreshProbes: refresh }));
  }));

  // 诊断：事件日志 + 失败请求 + 签到台账。用户很少打开 Agent2API 自己的面板，
  // 出事时（429 冷却、凭证过期、签到被拒）原因只写在那三处，所以在这一页复刻一份。
  // 查询参数都是可选的：level / category / keyword 过滤，limit 限量。
  router.get('/agent2api/diagnostics', guard(async (req, res) => {
    res.json(await collectDiagnostics(app.cfg, {
      level: req.query.level,
      category: req.query.category,
      keyword: req.query.keyword,
      limit: req.query.limit,
    }));
  }));

  // 面板上「它现在挂在哪」需要单独可查：base 来自 provider 配置，
  // 改完 base_url 不重启也能看到新值。
  router.get('/agent2api/base', (req, res) => {
    res.json({ base: resolveAgent2ApiBase(app.cfg) });
  });

  // 手动签到：唯一一个会改动 Agent2API 侧状态的入口。
  // 它用账号登录态向上游领取当日积分，属于写操作，所以只由用户点按钮触发，
  // 不进任何轮询路径。body 里给 id = 只签那个账号，不给 = 签全部可签账号。
  // 「今天已签到」按幂等结果返回 200，不当作错误。
  router.post('/agent2api/checkin', guard(async (req, res) => {
    const id = isPlainObject(req.body) ? req.body.id : null;
    res.json(await runCheckin(app.cfg, { id: typeof id === 'string' ? id : null }));
  }));

  // 启用/停用模型：把上游已声明但未开放的模型接到 /v1 上。
  // 和签到一样属于写操作，只由按钮触发，不进轮询。
  router.post('/agent2api/models/state', guard(async (req, res) => {
    const body = isPlainObject(req.body) ? req.body : {};
    const result = await setModelEnabled(app.cfg, {
      id: typeof body.id === 'string' ? body.id : '',
      enabled: body.enabled === true,
    });
    if (!result.ok) return res.status(400).json({ error: { type: 'model_state_failed', message: result.error } });
    res.json(result);
  }));

  // ---- health ----
  router.get('/health', (req, res) => {
    res.json(app.health.snapshot());
  });

  // provider 级鉴权熔断的独立视图。不混进 /health 的数组返回，是因为前端
  // 已经在按「(provider, model) 列表」消费那个接口，改形状会连带改一堆页面。
  router.get('/health/providers', (req, res) => {
    res.json(app.health.providerSnapshot());
  });

  router.post('/health/reset', (req, res) => {
    app.health.reset(req.body?.provider_id, req.body?.model, req.body?.upstream_model || null);
    res.json(app.health.snapshot());
  });

  // 只解除 provider 级鉴权熔断，保留该渠道的成功率/延迟等实测统计。
  // 换完 key 想立刻恢复调度时用这个，而不是 reset —— 后者会把「这个渠道
  // 历史上不稳」的证据一起抹掉，adaptive 又要从零学一遍。
  router.post('/health/unblock', (req, res) => {
    const providerId = req.body?.provider_id;
    if (!providerId) {
      return res.status(400).json({ error: { type: 'invalid_request', message: '缺少 provider_id' } });
    }
    const cleared = app.health.clearProviderAuth(String(providerId));
    res.json({ cleared, providers: app.health.providerSnapshot() });
  });

  // ---- logs ----
  router.get('/logs', (req, res) => {
    // 增量拉取：?after_seq=N 只返回比 N 新的条目（时间正序），
    // 供面板日志流轮询用，避免每次全量传 100+ 条
    if (req.query.after_seq != null) {
      const afterSeq = parseInt(req.query.after_seq, 10) || 0;
      return res.json(app.logs.listSince(afterSeq));
    }
    const limit = Math.min(parseInt(req.query.limit, 10) || 100, app.cfg.gateway.max_log_entries);
    res.json(app.logs.list(limit));
  });

  router.delete('/logs', (req, res) => {
    app.logs.clear();
    res.status(204).end();
  });

  router.get('/logs/status', (req, res) => {
    res.json(app.logs.status());
  });

  // ---- token 用量总账：跨重启持久累计，与易失的 /api/logs 不同 ----
  // ?since_days=N 只统计最近 N 天内有调用的组（按组级 updated_at 过滤），
  // 供面板在"活跃用量/全部累计"之间切换；不传返回全量。
  // 成本护栏状态：面板用它画预算进度条，也是排查「为什么请求开始返回 402」
  // 的第一现场。estimated=true 表示日桶里有旧版迁移出来的估算值，读数只能参考。
  router.get('/budget', (req, res) => {
    const budget = app.cfg.gateway?.budget || {};
    const state = summarizeBudget(app.ledger.days?.values?.() ?? [], budget);
    res.json({
      ...state,
      // 换算成人民币供参考：面板上写人民币更直观，但判定一律用美元原值
      estimated: app.ledger.dailyEstimated === true,
    });
  });

  router.get('/usage', (req, res) => {
    const days = Number(req.query.since_days);
    // 日桶按日期完整统计；“近 7 天”含今天应正好是 7 个 UTC 日期，而不是
    // 当前时刻往前 168 小时造成首尾两个半天、最多 8 个日期。
    const sinceMs = Number.isFinite(days) && days > 0
      ? Date.now() - (Math.max(1, Math.floor(days)) - 1) * 86400_000
      : undefined;
    res.json(app.ledger.snapshot(sinceMs));
  });

  router.delete('/usage', (req, res) => {
    app.ledger.clear();
    res.status(204).end();
  });

  // ---- 一键测试：从面板对某模型按三种客户端协议各发一次非流式探测 ----
  router.post('/test', guard(async (req, res) => {
    const { model, provider_id, upstream_model, kind = 'chat', prompt = 'Reply with exactly OK', max_tokens = 32 } = req.body || {};
    if (typeof model !== 'string' || !model.trim()) {
      return res.status(400).json({ error: { type: 'invalid_body', message: 'model 必须是非空字符串' } });
    }
    if (!['chat', 'responses', 'messages'].includes(kind)) {
      return res.status(400).json({ error: { type: 'invalid_body', message: 'kind 必须是 chat / responses / messages' } });
    }
    if (typeof prompt !== 'string') {
      return res.status(400).json({ error: { type: 'invalid_body', message: 'prompt 必须是字符串' } });
    }
    if (!Number.isFinite(max_tokens) || max_tokens <= 0) {
      return res.status(400).json({ error: { type: 'invalid_body', message: 'max_tokens 必须是正数' } });
    }
    // upstream_model：同一站点在该模型下挂了多个上游模型时，指定测其中一条
    const wantUpstream = typeof upstream_model === 'string' && upstream_model ? upstream_model : null;
    if (provider_id) {
      const route = Object.hasOwn(app.cfg.routes, model) ? app.cfg.routes[model] : null;
      if (!Array.isArray(route) || !route.some((entry) => entry?.provider_id === provider_id
        && (wantUpstream == null || routeUpstream(model, entry) === wantUpstream))) {
        return res.status(400).json({ error: { type: 'invalid_provider', message: `provider "${provider_id}" 不属于模型 "${model}" 的路由` } });
      }
      if (!app.cfg.providers.some((provider) => provider.id === provider_id)) {
        return res.status(400).json({ error: { type: 'unknown_provider', message: `未知 provider: ${provider_id}` } });
      }
    }

    let canonical;
    if (kind === 'responses') {
      canonical = responsesRequestToCanonical({ model, input: prompt, max_output_tokens: max_tokens, stream: false });
    } else if (kind === 'messages') {
      canonical = messagesRequestToCanonical({ model, messages: [{ role: 'user', content: prompt }], max_tokens, stream: false });
    } else {
      canonical = chatRequestToCanonical({ model, messages: [{ role: 'user', content: prompt }], max_tokens, stream: false });
    }
    await handleCanonicalRequest({ app, clientKind: kind, canonical, req, res, providerId: provider_id, pinUpstream: wantUpstream });
  }));

  router.get('/config/gateway', (req, res) => {
    const { local_api_key, admin_api_key } = app.cfg.gateway;
    const rest = Object.fromEntries([
      'host', 'port', 'request_timeout_ms', 'body_idle_ms', 'cooldown_error_ms',
      'cooldown_auth_ms', 'provider_auth_cooldown_ms', 'provider_auth_max_ms',
      'failure_threshold', 'max_log_entries', 'routing_strategy', 'routing_profile',
      'routing_exploration_interval', 'health_ewma_alpha', 'catalog_auto_scan_enabled',
      'catalog_scan_interval_minutes',
      'persistent_logs', 'max_log_file_bytes', 'log_retention',
      'network_mode', 'egress_proxy', 'fingerprint_enabled', 'assistant_enabled',
      // 出站秘钥脱敏总闸：provider 未单独表态时以它为准
      'redact_secrets',
      // 嵌套对象，设置页按 budget.daily_usd 这类点号路径读取
      'budget',
    ].map((field) => [field, app.cfg.gateway[field]]));
    // local_api_key 返回明文：能进到这个接口的请求已经通过了 admin 鉴权
    // （loopback 下 admin 就是 local key），掩码纯属自我遮挡——首页「快速
    // 接入」要靠它让用户一键复制，掩码会逼用户再手动填一次自己刚刚才用来
    // 登录的同一个 key。环境变量形态（${VAR}）仍返回引用名，不解析不泄露。
    const localKeyValue = isEnvReference(local_api_key)
      ? redactSecretValue(local_api_key)
      : (local_api_key || '');
    res.json({
      ...rest,
      network_mode_env: process.env.LOCAL_LLM_GATEWAY_NETWORK_MODE || null,
      egress_proxy_env_set: !!process.env.LOCAL_LLM_GATEWAY_EGRESS_PROXY,
      local_api_key: localKeyValue,
      local_api_key_is_default: !local_api_key || local_api_key === DEFAULT_LOCAL_API_KEY,
      local_api_key_is_env: isEnvReference(local_api_key),
      admin_api_key: maskKey(admin_api_key),
      admin_api_key_configured: !!admin_api_key,
      admin_api_key_is_default: admin_api_key === DEFAULT_ADMIN_API_KEY,
      admin_api_key_uses_local_fallback: !admin_api_key,
    });
  });

  // 网关通用设置：统一编辑 gateway 下的可调参数（超时/冷却/阈值/日志/扫描等）。
  // host/port 与 local_api_key/admin_api_key 不走这里：前者是启动期 socket 绑定，
  // 后者是凭据，各有专门处理。routing/network 有独立的聚焦接口，但参数本身
  // 也可在这里一并改，前端设置页只需调这一个接口。
  router.put('/config/gateway', (req, res) => {
    const patch = req.body || {};
    const invalid = validateGatewayPatch(patch);
    if (invalid) return res.status(400).json({ error: { type: 'invalid_gateway_settings', message: invalid } });
    persistConfigMutation(() => {
      for (const [field, value] of Object.entries(patch)) {
        // budget 是嵌套对象，整体替换会把用户没传的字段抹成 undefined。
        // 按字段部分更新，缺省沿用当前值。
        if (field === 'budget') {
          const base = app.cfg.gateway.budget || {};
          app.cfg.gateway.budget = {
            daily_usd: value.daily_usd != null ? Number(value.daily_usd) : (Number(base.daily_usd) || 0),
            monthly_usd: value.monthly_usd != null ? Number(value.monthly_usd) : (Number(base.monthly_usd) || 0),
            enforce: value.enforce != null ? value.enforce === true : base.enforce === true,
          };
          continue;
        }
        app.cfg.gateway[field] = value;
      }
      // 冷却/阈值/EWMA 是 HealthStore 的运行期参数，落盘同时要推进到内存实例，
      // 否则只有重启才生效（applyConfig 的热重载路径也会刷，但自己改自己时
      // mergeConfigInPlace 比较的是同一份 cfg，判定为无变化会跳过）
      app.health.cooldownErrorMs = app.cfg.gateway.cooldown_error_ms;
      app.health.cooldownAuthMs = app.cfg.gateway.cooldown_auth_ms;
      app.health.providerAuthCooldownMs = Math.max(1000, Number(app.cfg.gateway.provider_auth_cooldown_ms) || 1800000);
      app.health.providerAuthMaxMs = Math.max(app.health.providerAuthCooldownMs,
        Number(app.cfg.gateway.provider_auth_max_ms) || 21600000);
      app.health.ewmaAlpha = Math.min(1, Math.max(0.01, Number(app.cfg.gateway.health_ewma_alpha) || 0.2));
      app.health.failureThreshold = Math.max(1, Math.floor(Number(app.cfg.gateway.failure_threshold) || 3));
    });
    res.json({ ok: true });
  });

  router.get('/routing/settings', (req, res) => {
    res.json({
      strategy: app.cfg.gateway.routing_strategy,
      profile: app.cfg.gateway.routing_profile,
      exploration_interval: app.cfg.gateway.routing_exploration_interval,
    });
  });

  router.put('/routing/settings', (req, res) => {
    // 部分更新：strategy / profile / exploration_interval 各自可选，
    // 省略的保持原值。切换路由策略不该强制连带改成本档位。
    const strategy = req.body?.strategy ?? app.cfg.gateway.routing_strategy;
    const profile = req.body?.profile ?? app.cfg.gateway.routing_profile;
    const explorationInterval = req.body?.exploration_interval ?? app.cfg.gateway.routing_exploration_interval;
    if (!['priority', 'adaptive'].includes(strategy)) {
      return res.status(400).json({ error: { type: 'invalid_routing_settings', message: 'strategy 必须是 priority 或 adaptive' } });
    }
    if (!['balanced', 'reliability', 'latency', 'cost'].includes(profile)) {
      return res.status(400).json({ error: { type: 'invalid_routing_settings', message: 'profile 必须是 balanced、reliability、latency 或 cost' } });
    }
    if (!Number.isInteger(explorationInterval) || explorationInterval < 0 || explorationInterval === 1) {
      return res.status(400).json({ error: { type: 'invalid_routing_settings', message: 'exploration_interval 必须是 0 或不小于 2 的整数' } });
    }
    persistConfigMutation(() => {
      app.cfg.gateway.routing_strategy = strategy;
      app.cfg.gateway.routing_profile = profile;
      app.cfg.gateway.routing_exploration_interval = explorationInterval;
    });
    res.json({ strategy, profile, exploration_interval: explorationInterval });
  });

  router.get('/network/settings', (req, res) => {
    res.json({
      network_mode: app.cfg.gateway.network_mode || 'proxy-all',
      egress_proxy: app.cfg.gateway.egress_proxy || '',
      network_mode_env: process.env.LOCAL_LLM_GATEWAY_NETWORK_MODE || null,
      egress_proxy_env_set: !!process.env.LOCAL_LLM_GATEWAY_EGRESS_PROXY,
      // 当前磁盘配置推导出的直连主机：手工白名单 + provider.network=direct，
      // 减去 provider.network=proxy。它描述"下次重启后"的 NO_PROXY，而不是
      // 本进程正在用的环境变量——两者可能不同，所以单独给个字段说明。
      proxy_bypass: [...(app.cfg.gateway.proxy_bypass || [])],
      derived_bypass: bypassHosts(app.cfg),
      applied_no_proxy: process.env.NO_PROXY || '',
    });
  });

  router.put('/network/settings', (req, res) => {
    const networkMode = req.body?.network_mode;
    const egressProxy = req.body?.egress_proxy;
    if (!['proxy-all', 'split'].includes(networkMode)) {
      return res.status(400).json({ error: { type: 'invalid_network_settings', message: 'network_mode 必须是 proxy-all 或 split' } });
    }
    if (typeof egressProxy !== 'string' || (egressProxy && !validHttpUrl(egressProxy))) {
      return res.status(400).json({ error: { type: 'invalid_network_settings', message: 'egress_proxy 必须是合法且不含 userinfo、query 或 fragment 的 http/https URL，或空字符串' } });
    }
    persistConfigMutation(() => {
      app.cfg.gateway.network_mode = networkMode;
      app.cfg.gateway.egress_proxy = egressProxy.trim();
    });
    res.json({
      network_mode: app.cfg.gateway.network_mode,
      egress_proxy: app.cfg.gateway.egress_proxy,
      note: '已写入配置。Python 出口在下次拉起时读取；Node 主进程代理是启动期配置，需重启网关完整生效',
    });
  });

  // Safe configuration export. This endpoint is deliberately the only export
  // surface: values are either masked or represented by their ${ENV_VAR}
  // reference, and the routes themselves contain no credentials.
  router.get('/config/export/redacted', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json(redactedConfig(app.cfg));
  });

  // 一键诊断包：把"出事时要看的东西"打包成一个 JSON，供离线分析或直接发给
  // 别人看。凭据全部走 redactedConfig 的掩码路径，日志本身也不含请求体。
  router.get('/diagnostics', (req, res) => {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Disposition', `attachment; filename="llm-gateway-diagnostics-${stamp}.json"`);
    res.json(buildDiagnostics(app));
  });

  // Make accidental raw-export attempts explicit instead of leaving room for
  // a future route to silently serialize app.cfg.
  router.get('/config/export', (req, res) => {
    res.status(403).json({
      error: {
        type: 'raw_export_disabled',
        message: '出于安全原因不提供原始配置导出，请使用 /api/config/export/redacted',
      },
    });
  });

  // ---- 批量导出 / 导入：把配置搬到另一个实例 ----
  // 导出默认脱敏（可安全分享结构）；include_secrets=true 才带明文 key。
  // ?ids=a,b 只导出指定 provider；不带 ids 导出全部。
  router.get('/transfer/export', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const includeSecrets = req.query.include_secrets === 'true' || req.query.include_secrets === '1';
    const ids = typeof req.query.ids === 'string' && req.query.ids.trim()
      ? req.query.ids.split(',').map((s) => s.trim()).filter(Boolean)
      : null;
    res.json(buildTransferExport(app.cfg, { providerIds: ids, includeSecrets }));
  });

  // 导入是按 id 合并：已存在的 provider 默认跳过（不覆盖现有 key），
  // overwrite=true 才覆盖。body 可带 preview=true 只校验不落盘，
  // 让用户先看导入结果再决定。
  router.post('/transfer/import', (req, res) => {
    const overwrite = req.body?.overwrite === true;
    const preview = req.body?.preview === true;
    const payload = req.body?.payload;
    if (!payload) {
      return res.status(400).json({ error: { type: 'invalid_import', message: '缺少 payload（导入内容）' } });
    }
    const existingIds = overwrite ? [] : app.cfg.providers.map((p) => p.id);
    const result = validateTransferImport(payload, { existingIds });
    if (!result.ok) {
      return res.status(400).json({
        error: {
          type: 'import_validation_failed',
          message: `导入校验未通过：${result.errors.join('；')}`,
          errors: result.errors,
          skipped: result.skipped,
        },
      });
    }
    if (preview) {
      return res.json({
        imported: { providers: result.providers.length, models: Object.keys(result.routes).length },
        skipped: result.skipped,
        errors: result.errors,
        preview: true,
      });
    }
    try {
      persistConfigMutation(() => {
        // 覆盖模式：先按导入的 id 移除旧的，再整体写入；其它 provider 原样保留
        if (overwrite) {
          const incomingIds = new Set(result.providers.map((p) => p.id));
          app.cfg.providers = [
            ...app.cfg.providers.filter((p) => !incomingIds.has(p.id)),
            ...result.providers.map((p) => ({ ...p })),
          ];
        } else {
          app.cfg.providers = [...app.cfg.providers, ...result.providers.map((p) => ({ ...p }))];
        }
        // 路由按模型合并：导入的条目追加到现有路由末尾，按 provider + upstream 去重。
        for (const [model, entries] of Object.entries(result.routes)) {
          const current = app.cfg.routes[model] || [];
          const existingKeys = new Set(current.map((entry) => JSON.stringify([
            entry.provider_id, routeUpstream(model, entry),
          ])));
          const merged = [...current];
          let nextPriority = current.reduce((max, entry) => Math.max(max, Number(entry.priority) || 0), 0) + 1;
          for (const entry of entries) {
            const key = JSON.stringify([entry.provider_id, routeUpstream(model, entry)]);
            if (existingKeys.has(key)) continue;
            existingKeys.add(key);
            merged.push({ ...entry, priority: nextPriority++ });
          }
          if (merged.length > 0) app.cfg.routes[model] = merged;
        }
        // 导入默认思考强度只覆盖本次实际导入的模型；未导入的默认值不受影响。
        for (const [model, defaults] of Object.entries(result.model_defaults || {})) {
          Object.defineProperty(modelDefaultsStore(app.cfg), model, {
            value: { ...defaults }, configurable: true, enumerable: true, writable: true,
          });
        }
        pruneModelDefaults(app.cfg);
      });
      app.logs.add({
        type: 'config_imported',
        final_status: 200,
        message: `导入 ${result.providers.length} 个 provider、${Object.keys(result.routes).length} 个模型路由${overwrite ? '（覆盖模式）' : ''}；跳过已存在 ${result.skipped.length} 个`,
      });
      res.json({
        imported: { providers: result.providers.length, models: Object.keys(result.routes).length },
        skipped: result.skipped,
        errors: result.errors,
      });
    } catch (err) {
      res.status(500).json({ error: { type: 'import_failed', message: err.message } });
    }
  });

  // ---- 手动热重载：从磁盘重读 providers.json 并就地合并 ----
  // 面板保存走的是内存态→落盘，不经过这里；这个端点针对"手改了配置文件、
  // 又不想等 2s 轮询或重启进程"的场景。与文件监视共用 app.applyConfig，
  // 鉴权等启动期捕获引用的组件同样能读到新值。
  // 注意：gateway.host/port/listen 相关字段变化仍需重启（socket 已绑定）。
  router.post('/reload', (req, res) => {
    try {
      const fresh = loadConfig(app.configPath);
      const changed = app.applyConfig(fresh);
      app.logs.add({ type: 'config_reloaded', final_status: 200, message: 'POST /api/reload 手动热重载' });
      res.json({
        ok: true,
        changed,
        providers: app.cfg.providers.length,
        models: Object.keys(app.cfg.routes).length,
        note: 'gateway.host/port 变化需重启进程才能生效',
      });
    } catch (err) {
      const msg = `重载失败，保留当前配置: ${err.message}`;
      console.warn(`[config] ${msg}`);
      app.logs.add({ type: 'config_reload_failed', final_status: 500, message: msg });
      res.status(400).json({ error: { type: 'config_invalid', message: msg } });
    }
  });

  return router;
}

function maskProvider(p) {
  return {
    id: p.id,
    name: p.name,
    type: p.type,
    base_url: p.base_url,
    api_key: isEnvReference(p.api_key) ? redactSecretValue(p.api_key) : maskKey(p.api_key),
    api_key_fingerprint: apiKeyFingerprint(p.api_key),
    api_key_source: describeSecret(p.api_key).source,
    api_key_variable: envReferenceName(p.api_key) || undefined,
    enabled: p.enabled,
    timeout_ms: p.timeout_ms,
    max_concurrency: p.max_concurrency,
    network: p.network || 'inherit',
    egress: p.egress || 'node',
    group: p.group || null,
    headers: maskProviderHeaders(p.headers),
    paths: { ...(p.paths || {}) },
    cost_usd: p.cost_usd ?? null,
    // 三态要原样透出：前端需要区分「继承网关默认」和「显式关闭」，
    // 否则面板上一个未表态的 provider 会被显示成"关"，改一下就落盘成 false。
    redact_secrets: typeof p.redact_secrets === 'boolean' ? p.redact_secrets : null,
  };
}

// 网关通用设置的可编辑字段白名单与校验。host/port 不收（启动期绑定，
// 运行中改不了监听地址）；凭据类另走专门处理。
const GATEWAY_EDITABLE = {
  request_timeout_ms: 'positive',
  body_idle_ms: 'positive',
  cooldown_error_ms: 'positive',
  cooldown_auth_ms: 'positive',
  provider_auth_cooldown_ms: 'positive',
  provider_auth_max_ms: 'positive',
  failure_threshold: 'threshold',
  max_log_entries: 'positiveInt',
  routing_strategy: 'strategy',
  routing_profile: 'profile',
  routing_exploration_interval: 'exploration',
  health_ewma_alpha: 'ewma',
  catalog_auto_scan_enabled: 'boolean',
  catalog_scan_interval_minutes: 'positiveInt',
  persistent_logs: 'boolean',
  max_log_file_bytes: 'positiveInt',
  log_retention: 'positiveInt',
  // 嵌套对象：按其自身字段校验，见下面的 case 'budget'
  budget: 'budget',
  fingerprint_enabled: 'boolean',
  assistant_enabled: 'boolean',
  // 出站秘钥脱敏总闸：provider 未显式表态时继承这个值。
  redact_secrets: 'boolean',
};

function validateGatewayPatch(patch) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return '请求体必须是对象';
  const known = new Set(Object.keys(GATEWAY_EDITABLE));
  for (const field of Object.keys(patch)) {
    if (!known.has(field)) return `不支持的设置项：${field}`;
  }
  for (const field of Object.keys(patch)) {
    const kind = GATEWAY_EDITABLE[field];
    const value = patch[field];
    switch (kind) {
      case 'positive':
        if (!Number.isFinite(value) || value <= 0) return `${field} 必须是正数`;
        break;
      case 'positiveInt':
        if (!Number.isInteger(value) || value <= 0) return `${field} 必须是正整数`;
        break;
      case 'threshold':
        if (!Number.isInteger(value) || value < 1 || value > 100) return 'failure_threshold 必须是 1-100 的整数';
        break;
      case 'strategy':
        if (!['priority', 'adaptive'].includes(value)) return 'routing_strategy 必须是 priority 或 adaptive';
        break;
      case 'profile':
        if (!['balanced', 'reliability', 'latency', 'cost'].includes(value)) return 'routing_profile 必须是 balanced、reliability、latency 或 cost';
        break;
      case 'exploration':
        // 0 关闭探索；1 会让每次都探索（退化为纯轮换），没有意义
        if (!Number.isInteger(value) || value < 0 || value === 1) return 'routing_exploration_interval 必须是 0 或不小于 2 的整数';
        break;
      case 'ewma':
        if (!Number.isFinite(value) || value <= 0 || value > 1) return 'health_ewma_alpha 必须大于 0 且不超过 1';
        break;
      case 'boolean':
        if (typeof value !== 'boolean') return `${field} 必须是布尔值`;
        break;
      case 'budget': {
        if (!value || typeof value !== 'object' || Array.isArray(value)) return 'budget 必须是对象';
        for (const k of Object.keys(value)) {
          if (!['daily_usd', 'monthly_usd', 'enforce'].includes(k)) return `不支持的预算字段：${k}`;
        }
        for (const f of ['daily_usd', 'monthly_usd']) {
          const v = value[f];
          if (v != null && (typeof v !== 'number' || !Number.isFinite(v) || v < 0)) {
            return `budget.${f} 必须是非负数（0 表示不限）`;
          }
        }
        if (value.enforce != null && typeof value.enforce !== 'boolean') return 'budget.enforce 必须是布尔值';
        break;
      }
      default: break;
    }
  }
  return null;
}

// 出站直连主机：与 scripts/start-with-proxy.ps1 的 Get-BypassHosts 保持一致。
// priority 是 proxy > direct > 手工白名单：显式要求走代理的 provider 不能被
// 白名单"顺手"放行，否则改一处配置会被另一处悄悄覆盖。
function hostOfUrl(value) {
  try { return new URL(String(value)).hostname || null; } catch { return null; }
}

function bypassHosts(cfg) {
  const forced = new Set();
  const direct = new Set();
  for (const provider of cfg.providers || []) {
    const host = hostOfUrl(provider.base_url);
    if (!host) continue;
    if (provider.network === 'proxy') forced.add(host);
    else if (provider.network === 'direct') direct.add(host);
  }
  const manual = (cfg.gateway?.proxy_bypass || [])
    .map((host) => String(host).trim())
    .filter(Boolean);
  return [...new Set([...manual, ...direct])].filter((host) => !forced.has(host));
}

function buildDiagnostics(app) {
  const cfg = app.cfg;
  const snapshot = app.health.snapshot();
  const routes = cfg.routes || {};
  const catalogEntries = app.modelCatalog?.entries?.() || [];
  return {
    format: 'llm-local-diagnostics-v1',
    generated_at: new Date().toISOString(),
    redacted: true,
    runtime: {
      node: process.versions.node,
      platform: `${process.platform}-${process.arch}`,
      pid: process.pid,
      uptime_seconds: Math.round(process.uptime()),
      host: cfg.gateway.host,
      port: cfg.gateway.port,
      network_mode: cfg.gateway.network_mode,
      // 进程真实生效的代理环境（与磁盘配置可能不同，重启前一直是旧值）
      applied_no_proxy: process.env.NO_PROXY || '',
      node_use_env_proxy: process.env.NODE_USE_ENV_PROXY || '',
    },
    counts: {
      providers: cfg.providers.length,
      enabled_providers: cfg.providers.filter((p) => p.enabled !== false).length,
      routes: Object.keys(routes).length,
      health_entries: snapshot.length,
      catalog_models: catalogEntries.length,
    },
    routing: {
      strategy: cfg.gateway.routing_strategy || 'priority',
      profile: cfg.gateway.routing_profile || 'balanced',
      exploration_interval: cfg.gateway.routing_exploration_interval ?? 20,
      failure_threshold: cfg.gateway.failure_threshold,
      cooldown_error_ms: cfg.gateway.cooldown_error_ms,
      cooldown_auth_ms: cfg.gateway.cooldown_auth_ms,
      provider_auth_cooldown_ms: cfg.gateway.provider_auth_cooldown_ms,
      provider_auth_max_ms: cfg.gateway.provider_auth_max_ms,
    },
    network: {
      mode: cfg.gateway.network_mode || 'proxy-all',
      egress_proxy: cfg.gateway.egress_proxy || '',
      proxy_bypass: [...(cfg.gateway.proxy_bypass || [])],
      derived_bypass: bypassHosts(cfg),
    },
    // 与首页横幅同源：诊断包必须能回答"面板上那条告警是怎么来的"
    health_alerts: healthAlerts(snapshot, routes),
    // 默认思考强度：诊断包要能解释「为什么这个模型的请求带上了
    // reasoning_effort」——它是网关自己加的，不在这份包里就查不出来源。
    model_defaults: { ...(cfg.model_defaults || {}) },
    redundancy: routeRedundancy(cfg),
    health: snapshot,
    catalog: {
      last_scanned_at: catalogEntries.reduce((latest, e) => (!latest || e.scanned_at > latest ? e.scanned_at : latest), null),
      events: (app.modelCatalog?.events?.() || []).slice(-30).reverse(),
    },
    logs: {
      status: app.logs.status(),
      recent: app.logs.list(100),
    },
    config: redactedConfig(cfg),
  };
}

function redactedConfig(cfg) {
  const gateway = Object.fromEntries([
    'host', 'port', 'request_timeout_ms', 'body_idle_ms', 'cooldown_error_ms',
    'cooldown_auth_ms', 'provider_auth_cooldown_ms', 'provider_auth_max_ms',
    'max_log_entries', 'routing_strategy', 'routing_profile',
    'routing_exploration_interval', 'health_ewma_alpha', 'catalog_auto_scan_enabled',
    'catalog_scan_interval_minutes',
    'persistent_logs', 'max_log_file_bytes', 'log_retention', 'local_api_key', 'admin_api_key',
  ].map((field) => [field, cfg.gateway[field]]));
  for (const field of ['local_api_key', 'admin_api_key']) {
    gateway[field] = redactSecretValue(gateway[field]);
    gateway[`${field}_secret`] = describeSecret(cfg.gateway[field]);
  }
  const providers = cfg.providers.map((p) => ({
    id: p.id,
    name: p.name,
    type: p.type,
    base_url: p.base_url,
    api_key: redactSecretValue(p.api_key),
    api_key_secret: describeSecret(p.api_key),
    enabled: p.enabled,
    timeout_ms: p.timeout_ms,
    headers: Object.fromEntries(Object.entries(p.headers || {}).map(([name, value]) => [name, {
      value: typeof value === 'string' && isEnvReference(value) ? redactSecretValue(value) : '[REDACTED]',
      secret: describeSecret(value),
    }])),
    paths: { ...(p.paths || {}) },
  }));
  return {
    format: 'llm-local-config-redacted-v1',
    redacted: true,
    gateway,
    providers,
    routes: Object.fromEntries(Object.entries(cfg.routes || {}).map(([model, entries]) => [model,
      (Array.isArray(entries) ? entries : []).map((entry) => Object.fromEntries([
        'provider_id', 'upstream_model', 'priority', 'enabled', 'max_concurrency',
      ].filter((field) => entry[field] !== undefined).map((field) => [field, entry[field]]))),
    ])),
    // 默认思考强度不含任何凭据，照原样保留：它是复现「同一个模型在这台机器
    // 上思考强度不同」的唯一线索，脱掉就查不出差异来源。
    model_defaults: { ...(cfg.model_defaults || {}) },
  };
}

const HEADER_VALUE_MASK = '***';

function maskProviderHeaders(headers) {
  if (!headers || typeof headers !== 'object' || Array.isArray(headers)) return {};
  return Object.fromEntries(Object.keys(headers).map((name) => [name, HEADER_VALUE_MASK]));
}

function restoreMaskedHeaders(incoming, existing = {}) {
  const previous = existing && typeof existing === 'object' && !Array.isArray(existing)
    ? existing
    : {};
  const previousNames = new Map(Object.keys(previous).map((name) => [name.toLowerCase(), name]));
  return Object.fromEntries(Object.entries(incoming).map(([name, value]) => {
    const previousName = previousNames.get(name.toLowerCase());
    if (value === HEADER_VALUE_MASK && previousName !== undefined) {
      return [name, previous[previousName]];
    }
    return [name, value];
  }));
}

function apiKeyFingerprint(key) {
  if (!key) return 'anonymous';
  return crypto.createHmac('sha256', API_KEY_FINGERPRINT_SECRET)
    .update(String(key), 'utf8')
    .digest('hex')
    .slice(0, 12);
}
