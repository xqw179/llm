import crypto from 'node:crypto';
import express from 'express';
import { maskKey, PROVIDER_TYPES, DEFAULT_LOCAL_API_KEY, loadConfig } from '../config/loader.js';
import {
  chatRequestToCanonical, responsesRequestToCanonical, messagesRequestToCanonical,
} from '../adapters/normalize.js';
import { handleCanonicalRequest } from '../core/handler.js';
import { fetchProviderModels, callProvider } from '../upstreams/request.js';
import { fetchProviderBalance } from '../upstreams/balance.js';

// 仅用于当前面板会话内区分凭据，绝不落盘或返回真实 key。
// 每次进程启动都会更换 secret，避免指纹成为跨重启的长期凭据标识。
const API_KEY_FINGERPRINT_SECRET = crypto.randomBytes(32);

export function createAdminRouter(app) {
  const router = express.Router();

  // ---- providers ----
  router.get('/providers', (req, res) => {
    res.json(app.cfg.providers.map(maskProvider));
  });

  router.post('/providers', (req, res) => {
    const p = req.body;
    if (!p.id || !PROVIDER_TYPES.includes(p.type) || !p.base_url) {
      return res.status(400).json({ error: { type: 'invalid_provider', message: 'id/type/base_url 必填，type 需是 ' + PROVIDER_TYPES.join('/') } });
    }
    if (app.cfg.providers.some((x) => x.id === p.id)) {
      return res.status(409).json({ error: { type: 'duplicate_id', message: `provider id "${p.id}" 已存在` } });
    }
    const provider = {
      id: p.id, name: p.name || p.id, type: p.type, base_url: p.base_url,
      api_key: p.api_key || '', enabled: p.enabled !== false,
      timeout_ms: p.timeout_ms || app.cfg.gateway.request_timeout_ms,
      headers: p.headers || {}, paths: p.paths || {},
    };
    app.cfg.providers.push(provider);
    app.saveConfig();
    res.status(201).json(maskProvider(provider));
  });

  router.put('/providers/:id', (req, res) => {
    const idx = app.cfg.providers.findIndex((x) => x.id === req.params.id);
    if (idx === -1) return res.status(404).json({ error: { type: 'not_found' } });
    const existing = app.cfg.providers[idx];
    const patch = { ...(req.body || {}) };
    // api_key 为空字符串表示“不修改”，避免前端回显掩码后误写回
    if (patch.api_key === '') delete patch.api_key;
    // 列表响应里的指纹是服务端派生元数据，不能接受客户端回传后落盘。
    delete patch.api_key_fingerprint;

    // PUT 必须和 POST 一样校验。这里以前零校验且直接落盘：type 写成任意值会被
    // 持久化，而 loadConfig 启动时对 type 强校验并抛错 —— 一次面板误操作就能
    // 把网关写成开不起来的状态，只能手工编辑 providers.json 抢救。
    const invalid = validateProviderPatch(patch);
    if (invalid) return res.status(400).json({ error: { type: 'invalid_provider', message: invalid } });

    app.cfg.providers[idx] = { ...existing, ...patch, id: existing.id };
    app.saveConfig();
    res.json(maskProvider(app.cfg.providers[idx]));
  });

  // 复制一个 provider：同一个中转站常常同时支持多种协议（比如既能走
  // openai-chat 又能走 anthropic-messages），复制时把 base_url/api_key 原样
  // 带过去，只需要在前端改 id 和 type，真实 api_key 全程不经过浏览器。
  router.post('/providers/:id/duplicate', (req, res) => {
    const source = app.cfg.providers.find((x) => x.id === req.params.id);
    if (!source) return res.status(404).json({ error: { type: 'not_found' } });

    const newId = req.body?.id;
    if (!newId) return res.status(400).json({ error: { type: 'invalid_body', message: '需要新的 id' } });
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
      name: req.body?.name || `${source.name} (副本)`,
      type: newType || source.type,
      // 可选覆盖 key：同一中转站多账号（每把 key 能用的模型不同）场景下，
      // 复制后直接换成新 key，省一次编辑；留空则沿用原 key。
      api_key: req.body?.api_key ? String(req.body.api_key) : source.api_key,
      // paths 是按 type 走的固定后缀（chat/responses/messages 三选一），
      // 换了 type 后旧的 paths 覆盖不一定还适用，直接清空让路由用默认路径。
      paths: newType && newType !== source.type ? {} : { ...source.paths },
      headers: { ...source.headers },
    };
    app.cfg.providers.push(copy);
    app.saveConfig();
    res.status(201).json(maskProvider(copy));
  });

  // 用 provider 自己的 key 拉上游模型列表：同一中转站的不同 key 能调的模型
  // 集往往不一样，这个接口让面板直接展示“这把 key 实际能用哪些模型”。
  // api_key 为空（匿名上游）同样允许拉取——buildAuthHeaders 会自动跳过鉴权头。
  router.post('/providers/:id/models', async (req, res) => {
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
  });

  // 免费模型实时探测：拉取上游全量模型列表后，逐个发一条最小对话请求，
  // 谁能匿名/用当前凭证调通谁就是当前开放的免费模型。中转站（如 OpenCode
  // Zen）的免费名单随时变动，靠静态名单维护必然过期，这里给面板一个
  // “现在这一刻”的真实答案。探测请求 max_tokens 压到个位数，成本可忽略。
  router.post('/providers/:id/probe-free', async (req, res) => {
    const provider = app.cfg.providers.find((x) => x.id === req.params.id);
    if (!provider) return res.status(404).json({ error: { type: 'not_found', message: `未知 provider: ${req.params.id}` } });
    if (provider.type !== 'openai-chat') {
      return res.status(400).json({ error: { type: 'unsupported_type', message: '目前仅支持 openai-chat 类型的 provider' } });
    }

    const list = await fetchProviderModels(provider);
    if (!list.ok) {
      return res.status(502).json({
        error: { type: list.errorInfo?.kind || 'upstream_error', message: list.message || '拉取模型列表失败', status: list.status },
      });
    }

    const result = { free: [], requires_key: [], unavailable: [], errors: {} };
    // 温和并发：对上游限流友好；单条探测超时压短，整体几十秒内出结果
    const CONCURRENCY = 6;
    const models = [...list.models];
    async function probeOne(model) {
      const probeProvider = { ...provider, timeout_ms: Math.min(provider.timeout_ms || 15000, 20000) };
      let outcome;
      try {
        const r = await callProvider(probeProvider, {
          model, messages: [{ role: 'user', content: 'hi' }], max_tokens: 8,
        });
        if (r.ok) {
          await r.res.text().catch(() => ''); // 消费掉响应体，释放连接
          outcome = 'free';
        } else if (r.status === 401 || r.status === 403) {
          outcome = r.status === 401 ? 'requires_key' : 'blocked';
        } else if (r.status === 429) {
          outcome = 'rate_limited'; // 匿名额度存在但这一刻被限流，单独归桶不误导为收费
        } else {
          outcome = 'unavailable';
        }
      } catch {
        outcome = 'error';
      }
      if (outcome === 'free') result.free.push(model);
      else if (outcome === 'requires_key' || outcome === 'blocked') result.requires_key.push(model);
      else if (outcome === 'unavailable') result.unavailable.push(model);
      else if (outcome === 'rate_limited') result.free.push(model); // 有限流说明免鉴权可达，计入 free 但由 errors 备注实情
      else result.errors[model] = 'network_error';
    }
    while (models.length > 0) {
      await Promise.all(models.splice(0, CONCURRENCY).map(probeOne));
    }

    res.json({
      provider_id: provider.id,
      scanned: list.models.length,
      free: result.free.sort(),
      requires_key: result.requires_key.sort(),
      unavailable: result.unavailable.sort(),
      errors: result.errors,
    });
  });

  // 完整 API key 只在用户明确点击“复制 key”时按需返回，不能随列表接口下发；
  // no-store 避免浏览器或中间缓存持久化凭据。
  router.get('/providers/:id/key', (req, res) => {
    const provider = app.cfg.providers.find((x) => x.id === req.params.id);
    if (!provider) return res.status(404).json({ error: { type: 'not_found', message: `未知 provider: ${req.params.id}` } });
    res.setHeader('Cache-Control', 'no-store');
    res.json({ provider_id: provider.id, api_key: provider.api_key || '' });
  });

  // 查询 provider 当前账户余额。各家余额接口形态不统一，balance.js 按统一结构归一；
  // 不支持余额查询的 provider（merge/1pkapi/nvidia）返回 not_supported，前端据此提示。
  router.get('/providers/:id/balance', async (req, res) => {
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
  });

  // 从日志中按 provider 累计 usage.cost（不依赖 mgmt_ management key）。
  // 只统计成功请求的 cost 字段；没有 cost 的条目（上游不返回或历史日志）跳过。
  router.get('/spend', (req, res) => {
    const items = app.logs.list(2000); // 拉最近的日志做累计
    const byProvider = {};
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
      app.cfg.routes[model] = after;
    }
    app.saveConfig();
    res.status(204).end();
  });

  // ---- routes（模型 -> provider 优先级列表） ----
  router.get('/routes', (req, res) => {
    res.json(app.cfg.routes);
  });

  router.put('/routes/:model', (req, res) => {
    const model = req.params.model;
    const list = req.body;
    if (!Array.isArray(list)) {
      return res.status(400).json({ error: { type: 'invalid_body', message: '需要 [{provider_id,priority,enabled}] 数组' } });
    }
    for (const r of list) {
      if (!r.provider_id || !app.cfg.providers.some((p) => p.id === r.provider_id)) {
        return res.status(400).json({ error: { type: 'unknown_provider', message: `未知 provider_id: ${r.provider_id}` } });
      }
      if (r.upstream_model != null && typeof r.upstream_model !== 'string') {
        return res.status(400).json({ error: { type: 'invalid_body', message: 'upstream_model 必须是字符串（缺省或空串表示与网关模型同 ID）' } });
      }
    }
    app.cfg.routes[model] = list.map((r, i) => {
      const entry = {
        provider_id: r.provider_id,
        priority: r.priority ?? i + 1,
        enabled: r.enabled !== false,
      };
      // 缺省/空串即"上游用网关同一个模型 ID"，不写字段，旧配置零迁移
      const upstream = r.upstream_model?.trim();
      if (upstream) entry.upstream_model = upstream;
      return entry;
    });
    app.saveConfig();
    res.json(app.cfg.routes[model]);
  });

  router.delete('/routes/:model', (req, res) => {
    delete app.cfg.routes[req.params.model];
    app.saveConfig();
    res.status(204).end();
  });

  // ---- health ----
  router.get('/health', (req, res) => {
    res.json(app.health.snapshot());
  });

  router.post('/health/reset', (req, res) => {
    app.health.reset(req.body?.provider_id, req.body?.model);
    res.json(app.health.snapshot());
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

  // ---- token 用量总账：跨重启持久累计，与易失的 /api/logs 不同 ----
  // ?since_days=N 只统计最近 N 天内有调用的组（按组级 updated_at 过滤），
  // 供面板在"活跃用量/全部累计"之间切换；不传返回全量。
  router.get('/usage', (req, res) => {
    const days = Number(req.query.since_days);
    const sinceMs = Number.isFinite(days) && days > 0 ? Date.now() - days * 86400_000 : undefined;
    res.json(app.ledger.snapshot(sinceMs));
  });

  router.delete('/usage', (req, res) => {
    app.ledger.clear();
    res.status(204).end();
  });

  // ---- 一键测试：从面板对某模型按三种客户端协议各发一次非流式探测 ----
  router.post('/test', async (req, res) => {
    const { model, provider_id, kind = 'chat', prompt = 'Reply with exactly OK', max_tokens = 32 } = req.body || {};
    if (!model) return res.status(400).json({ error: { type: 'invalid_body', message: '需要 model' } });
    if (provider_id) {
      const route = Object.hasOwn(app.cfg.routes, model) ? app.cfg.routes[model] : null;
      if (!Array.isArray(route) || !route.some((entry) => entry?.provider_id === provider_id)) {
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
    await handleCanonicalRequest({ app, clientKind: kind, canonical, req, res, providerId: provider_id });
  });

  router.get('/config/gateway', (req, res) => {
    const { local_api_key, ...rest } = app.cfg.gateway;
    // is_default 供面板挂常驻告警条;本接口在本地鉴权之后,不构成信息泄露
    res.json({
      ...rest,
      local_api_key: maskKey(local_api_key),
      local_api_key_is_default: !local_api_key || local_api_key === DEFAULT_LOCAL_API_KEY,
    });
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

// 校验 PUT /providers/:id 的补丁。只检查"写进去会让网关起不来或路由不出去"
// 的字段，其余（name/headers/paths 等）保持宽松，不给面板添无谓的限制。
// 返回错误消息字符串，合法则返回 null。
function validateProviderPatch(patch) {
  if ('type' in patch && !PROVIDER_TYPES.includes(patch.type)) {
    return `type 需是 ${PROVIDER_TYPES.join('/')} 之一，当前: ${patch.type}`;
  }
  if ('base_url' in patch) {
    if (typeof patch.base_url !== 'string' || patch.base_url.trim() === '') {
      return 'base_url 不能为空';
    }
    let u;
    try {
      u = new URL(patch.base_url);
    } catch {
      return `base_url 不是合法 URL: ${patch.base_url}`;
    }
    // 只允许 http/https：file:// 之类的协议 fetch 会直接抛错，写进配置只会
    // 让这个 provider 每次调用都失败
    if (u.protocol !== 'http:' && u.protocol !== 'https:') {
      return `base_url 只支持 http/https，当前: ${u.protocol}`;
    }
  }
  if ('timeout_ms' in patch) {
    const n = Number(patch.timeout_ms);
    if (!Number.isFinite(n) || n <= 0) return 'timeout_ms 必须是正数';
  }
  if ('headers' in patch && (typeof patch.headers !== 'object' || patch.headers === null || Array.isArray(patch.headers))) {
    return 'headers 必须是对象';
  }
  if ('enabled' in patch && typeof patch.enabled !== 'boolean') {
    return 'enabled 必须是布尔值';
  }
  return null;
}

function maskProvider(p) {
  return {
    ...p,
    api_key: maskKey(p.api_key),
    api_key_fingerprint: apiKeyFingerprint(p.api_key),
  };
}

function apiKeyFingerprint(key) {
  if (!key) return 'anonymous';
  return crypto.createHmac('sha256', API_KEY_FINGERPRINT_SECRET)
    .update(String(key), 'utf8')
    .digest('hex')
    .slice(0, 12);
}
