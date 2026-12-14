// Agent2API 状态代理：把本地 Agent2API 网关（默认 http://127.0.0.1:3065）的
// 只读状态转成面板能直接消费的形状。
//
// ── 为什么放在网关侧而不是让浏览器直连 ────────────────────────
// 浏览器直连 http://127.0.0.1:3065 会撞两个问题：
//   1. CORS：Agent2API 的 API 没有为跨源面板开白名单；
//   2. 部署形态：面板可能跑在别的机器上（本项目的 host 是 0.0.0.0，
//      局域网/Tailscale 访问是既有能力），此时浏览器的 127.0.0.1 指的是
//      **用户自己的机器**，不是网关所在的那台。
// 因此由服务端代为拉取，面板只认本项目的 /api。
//
// ── 只读 + 一个写入口 ───────────────────────────────────────
// 状态与诊断只做 GET 透传。唯一的写操作是签到（`runCheckin`）—— 它领的是
// 账号自己的每日积分，不改账号/模型/凭证。Agent2API 的账号增删、模型启停、
// 凭证导入仍留在它自己的面板里，本项目不越权代理。
//
// ── 鉴权：复用 provider 的 api_key ──────────────────────────
// Agent2API 的 `/api/*` 走面板鉴权：没带凭证时一律 401
// `{"error":{"type":"panel_login_required"}}`。它同时接受网关 key
// （`Authorization: Bearer <provider.api_key>`）—— 也就是本文件所用
// provider 配置里那把 key，所以这里直接复用 `resolveProviderSecrets`，
// 与转发链路（upstreams/request.js）用同一份凭据解析，不额外引入配置项。
//
// 历史坑：早期版本没带任何鉴权头，只在浏览器里登录过 Agent2API 面板的那段时间
// 能用——面板会话一过期，整页数据就全空，而且表现为「账号 0 个」而不是报错。
// 所以 401 必须显式说人话，不能退化成空数组。
//
// ── 超时与失败口径 ──────────────────────────────────────────
// 单次 4 秒足够本地回环往返；Agent2API 未启动时返回 200 + available:false
// 而不是 5xx —— 面板据此渲染「未连接」态，而不是把整页打成错误页。

import { resolveProviderSecrets } from '../security/secrets.js';

const DEFAULT_BASE = 'http://127.0.0.1:3065';
const TIMEOUT_MS = 4000;

// 上游协议探测的缓存时长。探测靠「发一个空 body 换 4xx」实现，零 token 成本，
// 但这一页 10 秒轮询一次，不缓存就是每分钟 18 次空请求打在本机伴生服务上。
// 60 秒足够让「升级 Agent2API 后多出 Anthropic 端点」在一分钟内被看到。
const PROBE_TTL_MS = 60000;
const probeCache = new Map();

// 事件日志的级别白名单：上游对未知级别不报错、只是不参与过滤，那样界面会
// 出现「选了错误却还是全部」的错觉。这里先挡一道，非法值按「不过滤」处理。
const LOG_LEVELS = ['debug', 'info', 'warn', 'error'];
// 一次诊断最多回多少条：80 条事件约 15KB，够看清最近一轮故障，又不至于把
// 面板的轮询拖成几十 KB。
const DEFAULT_LOG_LIMIT = 80;
const MAX_LOG_LIMIT = 200;
const ERROR_LIMIT = 10;
const RECORD_LIMIT = 8;

function clampLogLimit(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return DEFAULT_LOG_LIMIT;
  return Math.min(MAX_LOG_LIMIT, Math.max(1, Math.floor(n)));
}

/** 拼查询串：空值一律不传（上游把空串当「该维度不限」）。 */
function buildQuery(params) {
  const q = new URLSearchParams();
  for (const [key, value] of Object.entries(params || {})) {
    if (value === undefined || value === null || value === '') continue;
    q.set(key, String(value));
  }
  const text = q.toString();
  return text ? `?${text}` : '';
}

/**
 * 把 fetch 抛的错说成人话。
 *
 * Node 的 fetch 对连接失败一律给 `TypeError: fetch failed`，真正的原因藏在
 * `error.cause` 里（`connect ECONNREFUSED 127.0.0.1:3065`）。原样透传
 * 「fetch failed」等于什么都没说 —— 而这一页存在的意义就是让人看懂为什么连不上。
 */
function describeFetchError(error) {
  if (!error) return 'unreachable';
  if (error.name === 'AbortError') return 'timeout';
  const cause = error.cause;
  if (cause) {
    const code = cause.code || cause.errors?.[0]?.code;
    const text = cause.message || cause.errors?.[0]?.message;
    // ECONNREFUSED 是最常见的一种：服务没起 / 端口不对
    if (code === 'ECONNREFUSED') return 'connect ECONNREFUSED（目标未监听，服务可能没启动）';
    if (code === 'ENOTFOUND') return 'ENOTFOUND（域名解析失败）';
    if (code === 'ECONNRESET') return 'ECONNRESET（连接被重置）';
    if (text) return text;
  }
  return error.message || 'unreachable';
}

/** 把一次 getJson 的失败结果说成人话：有 error 用 error，否则报 HTTP 状态码。 */
function failReason(result) {
  if (!result || result.ok) return null;
  return result.error || (result.status ? `HTTP ${result.status}` : null);
}

/** 从 provider 配置里推导 Agent2API 的根地址（去掉末尾的 /v1）。 */
export function resolveAgent2ApiBase(cfg) {
  const provider = (cfg?.providers || []).find((item) => item?.id === 'agent2api');
  const raw = provider?.base_url || DEFAULT_BASE;
  return String(raw).replace(/\/+$/, '').replace(/\/v1$/, '');
}

// ── 上游支持哪些协议 ───────────────────────────────────────────
// Agent2API 同时提供 OpenAI Chat / Responses 和 Anthropic Messages 三套端点，
// 但版本之间的差异是全有或全无：3.x 才开始有 /v1/messages。网关侧要不要配
// 一个 agent2api-anthropic provider，取决于这个探测结果 —— 配了但没有端点，
// 等于给路由塞一条注定 404 的备胎。
//
// 探测方式：发**空 body**。合法的部署会以 400（缺字段）拒绝，而没挂这条路由
// 的部署以 404 拒绝。两者的区别就是「端点存在」。空 body 不会产生任何模型
// 调用，零 token 成本 —— 这一点很重要，因为这一页是 10 秒轮询的。
const PROTOCOL_PROBES = [
  { key: 'openai-chat', path: '/v1/chat/completions', label: 'OpenAI Chat' },
  { key: 'openai-responses', path: '/v1/responses', label: 'OpenAI Responses' },
  { key: 'anthropic-messages', path: '/v1/messages', label: 'Anthropic Messages' },
  { key: 'anthropic-count-tokens', path: '/v1/messages/count_tokens', label: 'Anthropic 计数' },
];

/**
 * 探测一次上游协议能力。
 *
 * 判定口径只看**状态码类别**，不看正文：400/401/422 都表示「路由存在，只是
 * 请求不合法」；404 表示「路由不存在」。401 也算存在——没配 key 的部署照样
 * 有这条路由，把 401 报成不支持会让人误以为要升级。
 */
async function probeProtocols(base, cfg, { refresh = false } = {}) {
  const cached = probeCache.get(base);
  if (!refresh && cached && Date.now() - cached.at < PROBE_TTL_MS) return cached.value;

  const rows = await Promise.all(PROTOCOL_PROBES.map(async (probe) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
    try {
      const res = await fetch(`${base}${probe.path}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json', ...authHeaders(cfg) },
        body: '{}',
        signal: controller.signal,
      });
      // 消费掉 body：不读会把 socket 留在半开状态，几十次探测后连接池会堆积。
      try { await res.text(); } catch { /* 忽略读取失败，结论只看状态码 */ }
      const supported = res.status !== 404 && res.status !== 405;
      return {
        key: probe.key,
        label: probe.label,
        path: probe.path,
        supported,
        status: res.status,
        // 401 单独标出来：端点存在，但探测用的 key 不被它接受。
        // 这与「不支持」是两件事，面板要分开说，否则会误导人去升级版本。
        authRejected: res.status === 401 || res.status === 403,
      };
    } catch (error) {
      return {
        key: probe.key,
        label: probe.label,
        path: probe.path,
        supported: false,
        status: null,
        error: describeFetchError(error),
      };
    } finally {
      clearTimeout(timer);
    }
  }));

  const value = {
    checkedAt: new Date().toISOString(),
    protocols: rows,
    // 一句话结论：面板顶部直接显示，不用自己数哪几行是绿的。
    summary: rows.filter((r) => r.supported).map((r) => r.key),
  };
  probeCache.set(base, { at: Date.now(), value });
  return value;
}

/**
 * 网关自己是怎么接 agent2api 的。
 *
 * 这是「配置意图」而非探测：哪些 provider 指向上游、各是什么协议、被哪几个
 * 模型的路由用到、优先级多少。上游支持 Anthropic 而网关没配对应 provider
 * 时，`hints` 会直接给出可执行的补配建议 —— 这个页面存在的意义就是让人看懂
 * 「为什么某个协议没走通」，而不是再去翻 providers.json。
 *
 * 同站点可能挂多个 provider（agent2api 用 openai-chat，agent2api-anthropic
 * 用 anthropic-messages），所以按 **origin** 认亲，不按 id 前缀。
 */
function summarizeGatewayWiring(cfg, base) {
  let origin;
  try {
    origin = new URL(base).origin;
  } catch {
    origin = null;
  }
  const providers = (cfg?.providers || []).filter((p) => {
    if (!p || !p.base_url) return false;
    try {
      return new URL(String(p.base_url)).origin === origin;
    } catch {
      return false;
    }
  });

  const routes = cfg?.routes || {};
  const models = [];
  for (const provider of providers) {
    for (const [model, list] of Object.entries(routes)) {
      for (const entry of Array.isArray(list) ? list : []) {
        if (entry?.provider_id !== provider.id) continue;
        models.push({
          model,
          providerId: provider.id,
          type: provider.type,
          priority: entry.priority ?? null,
          enabled: entry.enabled !== false && provider.enabled !== false,
          upstreamModel: entry.upstream_model || model,
        });
      }
    }
  }
  models.sort((a, b) => a.model.localeCompare(b.model) || (a.priority ?? 999) - (b.priority ?? 999));

  const wiredTypes = new Set(providers.filter((p) => p.enabled !== false).map((p) => p.type));
  const hints = [];
  if (!wiredTypes.has('anthropic-messages')) {
    hints.push('上游支持 Anthropic Messages，但网关没有指向它的 anthropic-messages provider —— 补一条（例如 id: agent2api-anthropic）即可让 Claude Code 类客户端直连这条通道。');
  }
  if (!wiredTypes.has('openai-responses')) {
    hints.push('缺 openai-responses provider：走 /v1/responses 的客户端（Codex 类）目前只能落到别的站点。');
  }

  return {
    available: true,
    origin,
    providers: providers.map((p) => ({
      id: p.id,
      name: p.name || p.id,
      type: p.type,
      enabled: p.enabled !== false,
      baseUrl: p.base_url,
    })),
    wiredTypes: [...wiredTypes],
    models,
    hints,
  };
}

/**
 * 取 Agent2API 的鉴权头。
 *
 * 用 provider 自己的 api_key（`sk-local` 这类网关 key）——Agent2API 的
 * `/api/*` 与 `/v1/*` 共用同一把 key。key 为空时不发鉴权头：匿名部署
 * （未启用 API Key 认证）下多发一个空 Bearer 反而会被判成无效凭证。
 */
function authHeaders(cfg) {
  const provider = (cfg?.providers || []).find((item) => item?.id === 'agent2api');
  if (!provider) return {};
  const resolved = resolveProviderSecrets(provider);
  const headers = { ...resolved.headers };
  if (resolved.api_key) headers.Authorization = `Bearer ${resolved.api_key}`;
  return headers;
}

/** 401/403 要说清楚原因：它意味着凭据缺失或过期，不是「Agent2API 没数据」。 */
function describeAuthFailure(status) {
  return status === 401 || status === 403
    ? `Agent2API 鉴权失败（HTTP ${status}）：检查 config/providers.json 里 agent2api 的 api_key 是否与 Agent2API 面板一致`
    : null;
}

async function getJson(base, path, cfg) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(`${base}${path}`, {
      headers: { Accept: 'application/json', ...authHeaders(cfg) },
      signal: controller.signal,
    });
    if (!res.ok) {
      const authError = describeAuthFailure(res.status);
      return { ok: false, status: res.status, ...(authError ? { error: authError } : {}) };
    }
    return { ok: true, status: res.status, body: await res.json() };
  } catch (error) {
    return { ok: false, error: describeFetchError(error) };
  } finally {
    clearTimeout(timer);
  }
}

// 写操作单独一个 helper：它会被面板的按钮直接触发，所以错误信息必须原样带回
// ——上游的「缺少模型 id」这类提示只有原样透出才有诊断价值。
async function postJson(base, path, payload, cfg) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(`${base}${path}`, {
      method: 'POST',
      headers: { Accept: 'application/json', 'Content-Type': 'application/json', ...authHeaders(cfg) },
      body: JSON.stringify(payload ?? {}),
      signal: controller.signal,
    });
    let body = null;
    try { body = await res.json(); } catch { /* 非 JSON 响应 */ }
    const authError = res.ok ? null : describeAuthFailure(res.status);
    return { ok: res.ok, status: res.status, body, ...(authError ? { error: authError } : {}) };
  } catch (error) {
    return { ok: false, error: describeFetchError(error) };
  } finally {
    clearTimeout(timer);
  }
}

/** 把账号的模型级限流表压成 `{count, nextResetAt, message}`；没有限流返回 null。 */
function summarizeRateLimits(table) {
  if (!table || typeof table !== 'object') return null;
  const rows = Object.values(table).filter((row) => row && typeof row === 'object');
  if (!rows.length) return null;
  const resets = rows.map((row) => Number(row.resetAt) || 0).filter((ms) => ms > 0);
  const latest = rows.find((row) => String(row.message || '').trim()) || rows[0];
  return {
    count: rows.length,
    nextResetAt: resets.length ? Math.min(...resets) : null,
    message: latest?.message || null,
  };
}

/**
 * 汇总面板需要的一份快照。
 * 各子请求并发，任一失败只让对应字段为 null，不影响其它字段。
 */
export async function collectSnapshot(cfg, options = {}) {
  const base = resolveAgent2ApiBase(cfg);
  // 解构顺序必须与下面 Promise.all 的数组顺序逐位对应：manage 在前、usage 在后。
  const [health, models, accounts, stats, checkin, manage, usage, protocols] = await Promise.all([
    getJson(base, '/health', cfg),
    getJson(base, '/v1/models', cfg),
    getJson(base, '/api/accounts', cfg),
    getJson(base, '/api/stats/summary', cfg),
    getJson(base, '/api/checkin/status', cfg),
    getJson(base, '/api/models/manage', cfg),
    // 每账号剩余积分。单独一份，失败时只让积分卡片显示「取不到」，
    // 不拖垮整页（下面的 usage 字段会标 available:false）。
    getJson(base, '/api/accounts/usage', cfg),
    // 上游支持哪些协议。纯状态码探测、零 token 成本、带 60s 缓存，
    // 所以跟着快照一起刷，不需要「点一下才探测」。
    probeProtocols(base, cfg, { refresh: options.refreshProbes === true }),
  ]);

  const reachable = health.ok || models.ok || accounts.ok || stats.ok;
  if (!reachable) {
    return {
      available: false,
      base,
      reason: health.error || 'unreachable',
    };
  }

  const h = health.body || {};
  const login = h.login || {};
  const modelList = (models.body?.data || []).map((item) => item?.id).filter(Boolean);
  const accountList = (accounts.body?.data?.accounts || []).map((item) => ({
    id: item?.id,
    name: item?.displayName,
    enabled: item?.enabled !== false,
    // 注意：Agent2API 对部分 provider（workbuddy）把 available 恒置为 true，
    // 这个字段只代表「没被启用开关关掉」，不代表 token 还活着。真正的活口
    // 证据在签到状态/请求日志里，所以这一页把报错与日志一并摆出来。
    available: item?.available !== false,
    edition: item?.editionLabel || item?.edition || null,
    expiresAt: item?.expiresAt ?? null,
    checkinAt: item?.checkinAt ?? null,
    limiters: item?.limiters ?? null,
    // 模型级 429 冷却：账号看着「正常」，实际上正被限流，请求全在排队/失败。
    // 这里给个摘要，面板不用把整张 rateLimits 表铺开。
    rateLimited: summarizeRateLimits(item?.rateLimits),
  }));

  // 签到状态：上游把真正的进度放在 raw 里（today_checked_in / streak_days），
  // 顶层 continuousDays 在 WorkBuddy 上是 null，不能只读顶层。
  const ci = checkin.body?.data || {};
  const raw = ci.raw || {};

  return {
    available: true,
    base,
    status: h.status ?? null,
    product: h.product ?? null,
    loggedIn: Boolean(login.loggedIn),
    accountName: login.nickname || null,
    accountType: login.accountType || null,
    tokenExpiresAt: h.tokenExpiresAt ?? login.tokenExpiresAt ?? null,
    canRefresh: Boolean(h.canRefresh ?? login.canRefresh),
    // models 是上游声明的总数；exposed 是真正对 /v1 开放的那几个
    declaredModels: typeof h.models === 'number' ? h.models : null,
    exposedModels: modelList,
    accounts: accountList,
    stats: stats.ok ? (stats.body?.data ?? null) : null,
    checkin: checkin.ok ? {
      available: true,
      active: raw.active !== false,
      activityName: raw.activity_name || null,
      todayCheckedIn: Boolean(raw.today_checked_in),
      todayCredit: raw.today_credit ?? null,
      dailyCredit: raw.daily_credit ?? null,
      streakDays: raw.streak_days ?? ci.continuousDays ?? null,
      season: raw.season ?? null,
      endTime: ci.endTime || raw.end_time || null,
      dates: Array.isArray(raw.checkin_dates) ? raw.checkin_dates : [],
    } : { available: false },
    // 积分：上游按账号返回 { bonusLeft, planLeft, credits[] }。
    // credits 是逐笔发放的权益包（各有到期日），面板只铺开还未用尽的那些——
    // 用尽的包动辄几十条，全列出来会把页面撑爆。
    usage: usage.ok ? summarizeUsage(usage.body?.data) : { available: false },
    // 模型清单：/api/models/manage 里的 models 是上游声明的全部模型（含未启用的），
    // exposedModels 才是当前对 /v1 开放的那几个。面板据此做「新增模型」——
    // 这里说的新增是「从已声明的模型里启用更多」，不是凭空定义一个新模型。
    modelCatalog: manage.ok ? summarizeModels(manage.body?.data, modelList) : { available: false },
    // 上游支持的协议（状态码探测）。面板据此判断「能不能用 Anthropic 端点」。
    upstream: { available: true, ...protocols },
    // 网关自己接了几个 provider、各走什么协议、被哪些模型用到。
    // 与 upstream 对照着看，就能发现「上游支持但网关没配」这种缺口。
    wiring: summarizeGatewayWiring(cfg, base),
  };
}

/**
 * 把 /api/models/manage 压成面板要的形状。
 * exposed 以 /v1/models 的实际返回为准——它是唯一能证明「真的能用」的证据；
 * manage 里的 enabled 只是配置意图，两者偶尔会不一致。
 */
function summarizeModels(manage, exposedIds) {
  const list = Array.isArray(manage?.models) ? manage.models : [];
  const exposed = new Set(exposedIds || []);
  const models = list.map((m) => ({
    id: m?.id || '',
    name: m?.name || m?.id || '',
    provider: m?.provider || null,
    providerLabel: m?.providerLabel || null,
    enabled: m?.enabled !== false,
    exposed: exposed.has(m?.id),
    credits: m?.credits || null,
    capabilities: m?.capabilities || null,
  })).filter((m) => m.id);
  return {
    available: true,
    total: models.length,
    exposedCount: models.filter((m) => m.exposed).length,
    models: models.sort((a, b) => Number(b.exposed) - Number(a.exposed)
      || Number(b.enabled) - Number(a.enabled)
      || a.id.localeCompare(b.id)),
  };
}

/**
 * 把 /api/accounts/usage 压成面板好渲染的形状。
 * 只保留还有余额的权益包，按到期时间升序（快过期的排前面，提醒先用）。
 */
function summarizeUsage(data) {
  const results = Array.isArray(data?.results) ? data.results : [];
  const accounts = [];
  let totalLeft = 0;
  for (const row of results) {
    const u = row?.usage || {};
    const bonus = Number(u.bonusLeft) || 0;
    const plan = Number(u.planLeft) || 0;
    const left = row?.error ? 0 : bonus + plan;
    if (!row?.error) totalLeft += left;
    const credits = (Array.isArray(u.credits) ? u.credits : [])
      .filter((c) => (Number(c?.remain) || 0) > 0.001)
      .map((c) => ({
        name: c?.name || '',
        remain: Number(c?.remain) || 0,
        total: Number(c?.total) || 0,
        expireAt: c?.expireAt ?? null,
      }))
      .sort((a, b) => (a.expireAt ?? 0) - (b.expireAt ?? 0));
    accounts.push({
      id: row?.id || null,
      name: row?.name || null,
      error: row?.error ? String(row.error).slice(0, 120) : null,
      bonusLeft: bonus,
      planLeft: plan,
      totalLeft: left,
      credits,
    });
  }
  return {
    available: true,
    totalLeft,
    unlimited: Boolean(data?.unlimited),
    accounts,
  };
}

/**
 * 拉一份**诊断**快照：事件日志 + 失败请求 + 签到台账。
 *
 * 面板上看不到的东西全在这里 —— 账号页只有「正常/异常」两格，而真正的原因
 * （429 冷却、凭证过期、签到被上游拒绝）只写在这几处。四份各自独立失败，
 * 一份挂了不影响其余，`errors` 里逐项写明哪份没拉到。
 */
export async function collectDiagnostics(cfg, options = {}) {
  const base = resolveAgent2ApiBase(cfg);
  const limit = clampLogLimit(options.limit);
  const level = LOG_LEVELS.includes(options.level) ? options.level : '';
  const category = typeof options.category === 'string' ? options.category.trim() : '';
  const keyword = typeof options.keyword === 'string' ? options.keyword.trim() : '';

  const [logStats, logs, errors, records, schedules] = await Promise.all([
    // 计数必须单独问 /api/logs/stats：`/api/logs` 返回的 data.levels 是
    // **级别名列表**（给筛选下拉用的），不是各级别条数。拿它当计数用，
    // 页头的「错误 17」就会永远显示 0。
    getJson(base, '/api/logs/stats', cfg),
    getJson(base, `/api/logs${buildQuery({ limit, level, category, keyword })}`, cfg),
    // 「失败请求」固定只取状态=error 的那批：这是面板最需要一眼看到的东西，
    // 页面上不给筛成功 —— 成功日志在观测页里已经有了。
    getJson(base, `/api/stats/requests${buildQuery({ status: 'error', limit: ERROR_LIMIT })}`, cfg),
    getJson(base, `/api/checkin-records${buildQuery({ limit: RECORD_LIMIT })}`, cfg),
    // 自动签到计划：「为什么有两个账号从没签到过」的答案常常在这里 ——
    // 计划是关的，或者只勾了其中一家 provider。
    getJson(base, '/api/checkin-schedules', cfg),
  ]);

  if (!logs.ok && !errors.ok && !records.ok && !schedules.ok) {
    return {
      available: false,
      base,
      reason: failReason(logs) || failReason(errors) || failReason(records) || 'unreachable',
    };
  }

  const logData = logs.body?.data || {};
  return {
    available: true,
    base,
    // 页头「哪里出了问题」的计数：整体量 + 各级别量，都由上游算好
    logStats: {
      total: logData.total ?? null,
      matched: logData.matched ?? null,
      max: logData.max ?? null,
      // 级别名列表，只用来填筛选下拉
      levels: logData.levels || null,
      // 真正的计数来自 /api/logs/stats；拉不到时给 null，界面显示「—」
      byLevel: logStats.ok ? (logStats.body?.data?.byLevel || null) : null,
      byCategory: logStats.ok ? (logStats.body?.data?.byCategory || null) : null,
    },
    categories: logData.categories || null,
    // 回显实际生效的筛选条件（非法值已被收敛掉），排查「我筛了怎么没变」时有用
    filters: {
      level,
      category,
      keyword,
      limit,
    },
    logs: (logData.entries || []).map((item) => ({
      id: item?.id ?? null,
      ts: item?.ts ?? null,
      level: item?.level || 'info',
      category: item?.category || null,
      message: item?.message || '',
      data: item?.data ?? null,
    })),
    // 失败请求：只留面板要摆的几列，正文（prompt/completion）绝不透传
    requestErrors: (errors.body?.data?.entries || []).map((item) => ({
      id: item?.id || null,
      ts: item?.ts ?? null,
      status: item?.status ?? null,
      model: item?.model || null,
      providerLabel: item?.providerLabel || item?.provider || null,
      accountName: item?.accountName || null,
      durationMs: item?.durationMs ?? null,
      error: item?.error || null,
    })),
    requestErrorTotal: errors.body?.data?.matched ?? null,
    // 签到台账：每个账号每轮一条，含失败原文
    checkinRecords: (records.body?.data?.records || []).map((item) => ({
      rowId: item?.rowId ?? null,
      accountId: item?.accountId || null,
      ts: item?.ts ?? null,
      date: item?.date || null,
      accountName: item?.accountName || null,
      provider: item?.provider || null,
      outcome: item?.outcome || null,
      ok: Boolean(item?.ok),
      message: item?.message || null,
      error: item?.error || null,
      source: item?.source || null,
      reason: item?.reason || null,
    })),
    // 自动签到计划：enabled=false 就是「除了手动点，没人替你签」
    schedule: schedules.ok ? normalizeSchedule(schedules.body?.data) : null,
    // 哪一份没拉到：界面据此在对应区块下写一行「读取失败」，而不是整页空白
    errors: {
      logs: failReason(logs),
      requestErrors: failReason(errors),
      checkinRecords: failReason(records),
      schedule: failReason(schedules),
    },
  };
}

/** 自动签到计划压成一句话能说清的形状。 */
function normalizeSchedule(data) {
  if (!data || typeof data !== 'object') return null;
  const last = data.lastResult || data.schedules?.[0]?.lastResult || null;
  return {
    enabled: Boolean(data.enabled),
    time: data.time || data.schedules?.[0]?.time || null,
    running: Boolean(data.running),
    nextRunAt: data.nextRunAt ?? null,
    lastFiredDate: data.lastFiredDate || null,
    lastFiredToday: Boolean(data.lastFiredToday),
    providers: Array.isArray(data.providers) ? data.providers : [],
    lastResult: last ? {
      at: last.at ?? null,
      date: last.date || null,
      reason: last.reason || null,
      total: last.total ?? null,
      succeeded: last.succeeded ?? null,
      failedCount: last.failedCount ?? null,
      skipped: last.skipped ?? null,
      failed: Array.isArray(last.failed) ? last.failed : [],
    } : null,
  };
}

/** 把上游一条签到结果行压成面板能直接渲染的形状。 */
function normalizeCheckinRow(row) {
  const claim = row?.claim || null;
  const message = claim?.msg || row?.error || null;
  // 「今天已完成」的判据照抄上游：success / alreadyCompleted / 文案含「已签到/已领取」。
  // 面板自己判一遍是为了在批量结果里逐行标色，不依赖整批的 succeeded 计数。
  const alreadyCheckedIn = Boolean(
    claim && claim.success !== true
    && (claim.alreadyCompleted === true || /已签到|已领取/.test(String(claim.msg || ''))),
  );
  return {
    id: row?.id || null,
    name: row?.name || row?.id || null,
    ok: claim?.success === true,
    alreadyCheckedIn,
    message,
    code: claim?.code ?? null,
  };
}

/**
 * 触发一次手动签到。
 *
 * 与快照不同，这是**写操作**：它会用账号登录态向上游发起领取请求。
 * 因此只在用户点按钮时调用，绝不在轮询里跑。
 *
 * ── 走哪条上游路由 ──────────────────────────────────────────
 * `POST /api/accounts/checkin`，不是 `POST /api/checkin`。后者只认「全局当前
 * 账号」，既不能指定账号、也**不写**账号的 checkinAt —— 面板上点了签到、
 * 账号列表里的「已签到」却还是旧值，正是那个原因。前者按 id 单签、不给 id
 * 就签全部可签账号，且两种路径都会落 checkinAt（见上游 run_checkin）。
 *
 * `id` 为空 = 全部可签账号（串行，上游自己控速）；给了 id = 只签这一个。
 */
/**
 * 启用 / 停用一个模型。
 *
 * 这里的「新增模型」= 把上游已声明但未开放的模型接到 /v1 上，不是凭空定义
 * 新模型——Agent2API 的模型必须映射到 provider 的真实能力，凭空造一个只会
 * 得到一路 404。
 *
 * 改完回读 /v1/models 确认真的生效：manage 里的 enabled 只是配置意图，
 * /v1 的实际返回才是「能用」的证据。
 */
export async function setModelEnabled(cfg, { id, enabled } = {}) {
  const modelId = typeof id === 'string' ? id.trim() : '';
  if (!modelId) return { ok: false, error: '缺少模型 id' };
  if (typeof enabled !== 'boolean') return { ok: false, error: 'enabled 必须是布尔值' };

  const base = resolveAgent2ApiBase(cfg);
  const out = await postJson(base, '/api/models/state', { id: modelId, enabled }, cfg);
  if (!out.ok) {
    const message = out.body?.error?.message || out.body?.error || out.error || `HTTP ${out.status || '?'}`;
    return { ok: false, error: String(message).slice(0, 200) };
  }
  const after = await getJson(base, '/v1/models', cfg);
  const exposed = after.ok
    ? (after.body?.data || []).map((m) => m?.id).filter(Boolean)
    : null;
  return { ok: true, id: modelId, enabled, exposed };
}

export async function runCheckin(cfg, { id = null } = {}) {
  const base = resolveAgent2ApiBase(cfg);
  const targetId = typeof id === 'string' && id.trim() ? id.trim() : null;
  const controller = new AbortController();
  // 签到要等上游响应；批量是串行的，比单账号慢得多，60 秒兜底。
  const timer = setTimeout(() => controller.abort(), 60000);
  try {
    const res = await fetch(`${base}/api/accounts/checkin`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json', ...authHeaders(cfg) },
      body: JSON.stringify(targetId ? { id: targetId } : {}),
      signal: controller.signal,
    });
    let body = null;
    try {
      body = await res.json();
    } catch {
      body = null;
    }
    if (!res.ok || body?.success === false) {
      const message = body?.error || body?.message || `HTTP ${res.status}`;
      return { ok: false, alreadyCheckedIn: false, message, results: [] };
    }

    const data = body?.data || {};
    const results = (data.results || []).map(normalizeCheckinRow);
    // 整批的结论：有一条真领到就是成功；全都没领到但都「今天已签到」也算
    // 幂等成功（上游 succeeded 把两种都算进去了，这里信它的计数）。
    const succeeded = Number(data.succeeded || 0);
    const total = Number(data.total || results.length);
    const alreadyAll = results.length > 0 && results.every((item) => item.alreadyCheckedIn);
    const anyError = results.some((item) => item.message && !item.ok && !item.alreadyCheckedIn);
    return {
      ok: succeeded > 0 && !anyError,
      alreadyCheckedIn: alreadyAll,
      total,
      succeeded,
      active: Number(data.active || 0),
      skipped: Number(data.skipped || 0),
      message: summarizeCheckin(results, { succeeded, total, alreadyAll }),
      results,
    };
  } catch (error) {
    return {
      ok: false,
      alreadyCheckedIn: false,
      message: error?.name === 'AbortError' ? '请求超时' : describeFetchError(error),
      results: [],
    };
  } finally {
    clearTimeout(timer);
  }
}

/** 一句话说清这批签到到底发生了什么（界面的徽章文案）。 */
function summarizeCheckin(results, { succeeded, total, alreadyAll }) {
  if (!results.length) return '没有可签到的账号';
  if (alreadyAll) return `今天都已签到（${results.length} 个账号）`;
  const failed = results.filter((item) => !item.ok && !item.alreadyCheckedIn);
  if (failed.length) {
    const first = failed[0];
    return `${failed.length}/${total} 个账号签到失败：${first.name || first.id} ${first.message || ''}`.trim();
  }
  return `签到完成：${succeeded}/${total} 个账号`;
}
