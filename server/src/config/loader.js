import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.resolve(__dirname, '..', '..', '..');
export const CONFIG_DIR = path.join(ROOT, 'config');
export const CONFIG_PATH = path.join(CONFIG_DIR, 'providers.json');
const EXAMPLE_PATH = path.join(CONFIG_DIR, 'providers.example.json');

const GATEWAY_DEFAULTS = {
  host: '127.0.0.1',
  port: 17888,
  local_api_key: '',
  admin_api_key: '',
  request_timeout_ms: 120000,
  // body 读取阶段的空闲超时:相邻两块数据之间的最大间隔。callProvider 的总超时
  // 只保护到响应头到达,之后的 JSON 解析/SSE 读取全靠这个兜住"上游发一帧后装死"。
  body_idle_ms: 120000,
  cooldown_error_ms: 60000,
  cooldown_auth_ms: 300000,
  // provider 级鉴权熔断：连续两次 401/403 后整条渠道停摆，起步 provider_auth_cooldown_ms，
  // 之后每次失败翻倍，上限 provider_auth_max_ms。换 key 成功一次即自动恢复。
  provider_auth_cooldown_ms: 1800000,
  provider_auth_max_ms: 21600000,
  // 连续失败多少次才进入冷却：单次抖动只计数不冷却，给上游自愈的机会
  failure_threshold: 3,
  max_log_entries: 500,
  routing_strategy: 'priority',
  routing_profile: 'balanced',
  // 0 关闭探索；正整数 N 表示智能路由每 N 次选择优先尝试样本最少的可用候选。
  routing_exploration_interval: 20,
  health_ewma_alpha: 0.2,
  catalog_auto_scan_enabled: false,
  catalog_scan_interval_minutes: 360,
  persistent_logs: true,
  max_log_file_bytes: 10 * 1024 * 1024,
  log_retention: 5,
  // 客户端未指定 max_tokens 时，发给 Anthropic Messages 上游的默认输出上限。
  // 上限只在没值时兜底；设大不会多计费。仅影响 anthropic-messages 上游，
  // 不影响 OpenAI/Responses 路径。可在路由级用 default_max_tokens 覆盖。
  default_max_tokens: 8192,
  network_mode: 'proxy-all',
  // Python 出口（vendor/python_egress.py）专用代理。为空时跟随 HTTP(S)_PROXY；
  // 只在 provider 标了 egress: "python" 且网关拉起 sidecar 时才被读取。
  egress_proxy: '',
  // 直连白名单：全代理模式下这些主机绕过 HTTP(S)_PROXY。内容按主机名比较，
  // 与 provider.network === 'direct' 推导出的主机合并后写入 NO_PROXY。
  // 这里只负责保存和展示，实际生效点在 scripts/start-with-proxy.ps1。
  proxy_bypass: [],
  // 模型指纹检测（npm 可选依赖 lmfpd）。默认开：它是只读的验证工具，不会改
  // 路由或配置。检测会真实调用上游让模型写几百个整数，按次计费的上游照常
  // 扣费，所以留一个总开关；关闭后面板隐藏入口、接口返回 409。
  fingerprint_enabled: true,
  // 网关助手：把脱敏后的网关状态交给外部 CLI agent 做只读分析。
  // 任务跑在临时工作区，只开放 read 工具；不接触真实密钥、不写配置。
  assistant_enabled: true,
  allowed_hosts: [],
  // 成本护栏：读总账的 UTC 日桶，日/月任一超限即「超预算」。
  // 限额 0 = 不限（默认全 0，装好之后什么都不拦）；enforce=false 只告警不拦截——
  // 成本是估算值（没配 cost_usd 的通道记 0），拿估算值硬拦必须由用户显式开启。
  budget: { daily_usd: 0, monthly_usd: 0, enforce: false },
  // 出站秘钥脱敏的总闸。默认关（保持既有行为），provider 级
  // redact_secrets 可以单独覆盖。开启后请求体里的 API key / 私钥块 /
  // 连接串密码会在发往上游前替换成 [REDACTED:类型]，命中只记类型和次数。
  redact_secrets: false,
};

export const PROVIDER_TYPES = ['openai-chat', 'openai-responses', 'anthropic-messages'];

// 虚拟模型分组的默认思考强度。只作用于 OpenAI Chat / Responses 上游：
//   Chat      -> reasoning_effort: 'high'
//   Responses -> reasoning: { effort: 'high' }
// Anthropic 上游永不注入（它没有 effort 概念，只能猜 thinking.budget_tokens）。
// none / minimal 是 OpenAI 自家枚举里的值，一并接受：客户端自己显式传
// reasoning_effort: 'none' 时网关必须原样放行，默认值不能把它盖掉。
// UI 只需暴露 low / medium / high 三档 + 一个「清除」，其余属于兼容面。
export const REASONING_EFFORTS = ['none', 'minimal', 'low', 'medium', 'high'];

// 把配置/接口里收到的值归一成枚举值；null/空串/'default'/'auto' 都表示
// 「不设默认」，返回 null。无法识别的值同样返回 null，由调用方决定是拒绝
// （管理接口）还是忽略（加载宽容）。
export function normalizeReasoningEffort(value) {
  if (typeof value !== 'string') return null;
  const text = value.trim().toLowerCase();
  if (!text || text === 'default' || text === 'auto') return null;
  return REASONING_EFFORTS.includes(text) ? text : null;
}

// 构造期校验：结构必须是一个 model -> { reasoning_effort } 的映射。
// 与 routes 分开存是有意的——routes[model] 是候选数组，结构不能动，
// 而默认思考强度是这个虚拟模型自身的一条标量配置。
export function normalizeModelDefaults(raw) {
  if (raw == null) return {};
  if (!isRecord(raw)) throw new Error('model_defaults 必须是对象');
  const out = {};
  for (const [model, entry] of Object.entries(raw)) {
    if (typeof model !== 'string' || !model.trim()) throw new Error('model_defaults 的模型名不能为空');
    if (!isRecord(entry)) throw new Error(`model_defaults.${model} 必须是对象`);
    if (entry.reasoning_effort == null) continue;
    const effort = normalizeReasoningEffort(entry.reasoning_effort);
    if (!effort) {
      throw new Error(`model_defaults.${model}.reasoning_effort 必须是 ${REASONING_EFFORTS.join(' / ')} 之一，或 null（不设默认）`);
    }
    // 模型名可以叫 __proto__：普通赋值会改对象原型而不是新增自有属性，
    // 这一条配置会静默消失（甚至污染原型）。defineProperty 让它成为普通属性。
    Object.defineProperty(out, model, {
      value: { reasoning_effort: effort }, configurable: true, enumerable: true, writable: true,
    });
  }
  return out;
}

// 请求编码时取某个模型的默认思考强度。没有配置、或配置为空时返回 null，
// 编码器据此决定「不注入」而不是发一个空字段。
export function reasoningEffortFor(cfg, model) {
  const store = cfg?.model_defaults;
  if (!isRecord(store) || typeof model !== 'string' || !Object.hasOwn(store, model)) return null;
  return normalizeReasoningEffort(store[model]?.reasoning_effort);
}

// 示例配置里的出厂默认 key:它本身是公开的(进了仓库和文档),继续用着等于
// 没有鉴权。启动警告与面板告警都以此为准——比"只警告空 key"严格一档,
// 因为空 key 至少还会被 index.js 的现有警告覆盖,默认值此前是无声放行的。
export const DEFAULT_LOCAL_API_KEY = 'llgw-local-key-please-change';
export const DEFAULT_ADMIN_API_KEY = 'llgw-admin-key-please-change';

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function validHttpUrl(value) {
  if (typeof value !== 'string' || !value.trim()) return false;
  try {
    const url = new URL(value);
    return (url.protocol === 'http:' || url.protocol === 'https:')
      && !url.username && !url.password && !url.search && !url.hash;
  } catch {
    return false;
  }
}

// POST/PUT 与启动加载共用的 provider 校验规则。partial=true 时只检查出现的
// 字段；完整配置则要求 id/type/base_url。返回 null 表示合法。
export function validateProviderConfig(provider, { partial = false } = {}) {
  if (!isRecord(provider)) return 'provider 必须是对象';
  if (!partial || Object.hasOwn(provider, 'id')) {
    if (typeof provider.id !== 'string' || !provider.id.trim()) return 'id 必须是非空字符串';
    if (provider.id.length > 128 || /[\/\\\u0000-\u001f]/.test(provider.id)) {
      return 'id 最长 128 字符，且不能包含路径分隔符或控制字符';
    }
  }
  if (!partial || Object.hasOwn(provider, 'type')) {
    if (!PROVIDER_TYPES.includes(provider.type)) {
      return `type 必须是 ${PROVIDER_TYPES.join(' / ')} 之一，当前: ${provider.type}`;
    }
  }
  if (!partial || Object.hasOwn(provider, 'base_url')) {
    if (!validHttpUrl(provider.base_url)) return 'base_url 必须是合法且不含 userinfo、query 或 fragment 的 http/https URL';
  }
  if (Object.hasOwn(provider, 'name') && typeof provider.name !== 'string') return 'name 必须是字符串';
  if (Object.hasOwn(provider, 'api_key') && typeof provider.api_key !== 'string') return 'api_key 必须是字符串';
  if (Object.hasOwn(provider, 'enabled') && typeof provider.enabled !== 'boolean') return 'enabled 必须是布尔值';
  // 站内分组：同一个站点、不同 key 属于不同套餐/分组（default / vip / 专线…），
  // 可用模型和倍率都不一样。它只是人话标签，不参与路由决策——路由仍然按
  // provider id 选；但没有这个字段时，面板只能显示「小水管 (副本)」。
  // 空串等同"未设置"：表单在未填时会原样回传 ''，不能因此拒绝保存。
  if (Object.hasOwn(provider, 'group') && provider.group != null && String(provider.group).trim() !== '') {
    if (typeof provider.group !== 'string') return 'group 必须是字符串';
    if (provider.group.trim().length > 48) return 'group 最长 48 字符';
  }
  // 出站策略：inherit 跟随网关；direct 绕过代理直连；proxy 强制走代理。
  // 代理本身是进程级环境变量（NODE_USE_ENV_PROXY），所以这一项改动需要重启
  // 网关才会重新计算 NO_PROXY，面板上会明确提示。
  if (Object.hasOwn(provider, 'network') && provider.network != null) {
    if (!['inherit', 'direct', 'proxy'].includes(provider.network)) {
      return 'network 必须是 inherit / direct / proxy 之一';
    }
  }
  // 出站实现：默认用 Node 的 fetch 直发；python 表示交给本机 Python 出口
  // （vendor/python_egress.py）代发。适合 Node 直连被拦、但 Python 能通的上游。
  // 只影响这一跳怎么发出去，路由、健康度和用量统计都不变。
  if (Object.hasOwn(provider, 'egress') && provider.egress != null) {
    if (!['node', 'python'].includes(provider.egress)) {
      return 'egress 必须是 node 或 python';
    }
  }
  // 出站秘钥脱敏：provider 级显式开关，未表态（undefined）时继承
  // gateway.redact_secrets。非法值必须拒绝，否则 "true"/1 这类会静默失效。
  if (Object.hasOwn(provider, 'redact_secrets') && provider.redact_secrets != null
      && typeof provider.redact_secrets !== 'boolean') {
    return 'redact_secrets 必须是布尔值';
  }
  if (Object.hasOwn(provider, 'timeout_ms')) {
    if (!Number.isFinite(provider.timeout_ms) || provider.timeout_ms <= 0) return 'timeout_ms 必须是正数';
  }
  if (Object.hasOwn(provider, 'max_concurrency') && provider.max_concurrency != null) {
    if (!Number.isInteger(provider.max_concurrency) || provider.max_concurrency <= 0) return 'max_concurrency 必须是正整数';
  }
  if (Object.hasOwn(provider, 'headers')) {
    if (!isRecord(provider.headers)) return 'headers 必须是对象';
    for (const [name, value] of Object.entries(provider.headers)) {
      if (!name || !['string', 'number', 'boolean'].includes(typeof value)) {
        return 'headers 的键不能为空，值必须是字符串、数字或布尔值';
      }
    }
  }
  if (Object.hasOwn(provider, 'paths')) {
    if (!isRecord(provider.paths)) return 'paths 必须是对象';
    for (const value of Object.values(provider.paths)) {
      if (typeof value !== 'string' || !value.startsWith('/') || /[?#]/.test(value)) {
        return 'paths 中的路径必须以 / 开头，且不能包含 query 或 fragment';
      }
    }
  }
  // 成本估算（每请求美元）：adaptive 的 cost profile 与观测页成本统计都读它。
  // 只接受非负数字符串或数字，空值表示未配置。route 级可用 routes 配置覆盖。
  if (Object.hasOwn(provider, 'cost_usd') && provider.cost_usd !== '' && provider.cost_usd != null) {
    const n = Number(provider.cost_usd);
    if (!Number.isFinite(n) || n < 0) return 'cost_usd 必须是非负数字';
  }
  return null;
}

function validateGateway(gateway) {
  if (!isRecord(gateway)) throw new Error('gateway 必须是对象');
  // budget 是嵌套对象，`{...GATEWAY_DEFAULTS, ...overrides}` 的浅合并补不进内层
  // 默认值：用户只写 {"daily_usd":5} 时 enforce 会是 undefined。这里就地规范化，
  // 保证下游（handler / 管理接口 / 面板）拿到的结构永远完整。
  if (gateway.budget != null) {
    if (!isRecord(gateway.budget)) throw new Error('gateway.budget 必须是对象');
    for (const field of ['daily_usd', 'monthly_usd']) {
      const v = gateway.budget[field];
      if (v != null && (!Number.isFinite(Number(v)) || Number(v) < 0)) {
        throw new Error(`gateway.budget.${field} 必须是非负数（0 表示不限）`);
      }
    }
    if (gateway.budget.enforce != null && typeof gateway.budget.enforce !== 'boolean') {
      throw new Error('gateway.budget.enforce 必须是布尔值');
    }
    gateway.budget = {
      daily_usd: Number(gateway.budget.daily_usd) || 0,
      monthly_usd: Number(gateway.budget.monthly_usd) || 0,
      enforce: gateway.budget.enforce === true,
    };
  }
  if (typeof gateway.host !== 'string' || !gateway.host.trim()) throw new Error('gateway.host 必须是非空字符串');
  if (!Number.isInteger(gateway.port) || gateway.port < 1 || gateway.port > 65535) {
    throw new Error('gateway.port 必须是 1-65535 的整数');
  }
  for (const field of ['request_timeout_ms', 'body_idle_ms', 'cooldown_error_ms', 'cooldown_auth_ms',
    'provider_auth_cooldown_ms', 'provider_auth_max_ms']) {
    if (!Number.isFinite(gateway[field]) || gateway[field] <= 0) throw new Error(`gateway.${field} 必须是正数`);
  }
  if (gateway.provider_auth_max_ms < gateway.provider_auth_cooldown_ms) {
    throw new Error('gateway.provider_auth_max_ms 不能小于 provider_auth_cooldown_ms');
  }
  if (!Number.isInteger(gateway.failure_threshold) || gateway.failure_threshold < 1 || gateway.failure_threshold > 100) {
    throw new Error('gateway.failure_threshold 必须是 1-100 的整数');
  }
  if (!Number.isInteger(gateway.max_log_entries) || gateway.max_log_entries <= 0) {
    throw new Error('gateway.max_log_entries 必须是正整数');
  }
  if (!['priority', 'adaptive'].includes(gateway.routing_strategy)) {
    throw new Error('gateway.routing_strategy 必须是 priority 或 adaptive');
  }
  if (!['balanced', 'reliability', 'latency', 'cost'].includes(gateway.routing_profile)) {
    throw new Error('gateway.routing_profile 必须是 balanced、reliability、latency 或 cost');
  }
  if (!Number.isInteger(gateway.routing_exploration_interval) || gateway.routing_exploration_interval < 0
      || gateway.routing_exploration_interval === 1) {
    throw new Error('gateway.routing_exploration_interval 必须是 0 或不小于 2 的整数');
  }
  if (typeof gateway.catalog_auto_scan_enabled !== 'boolean') {
    throw new Error('gateway.catalog_auto_scan_enabled 必须是布尔值');
  }
  if (!Number.isInteger(gateway.catalog_scan_interval_minutes)
      || gateway.catalog_scan_interval_minutes < 5 || gateway.catalog_scan_interval_minutes > 10080) {
    throw new Error('gateway.catalog_scan_interval_minutes 必须是 5-10080 的整数');
  }
  if (typeof gateway.persistent_logs !== 'boolean') throw new Error('gateway.persistent_logs 必须是布尔值');
  if (!Number.isInteger(gateway.max_log_file_bytes) || gateway.max_log_file_bytes <= 0) {
    throw new Error('gateway.max_log_file_bytes 必须是正整数');
  }
  if (!Number.isInteger(gateway.log_retention) || gateway.log_retention <= 0) {
    throw new Error('gateway.log_retention 必须是正整数');
  }
  if (!Number.isInteger(gateway.default_max_tokens) || gateway.default_max_tokens <= 0) {
    throw new Error('gateway.default_max_tokens 必须是正整数');
  }
  if (!Number.isFinite(gateway.health_ewma_alpha) || gateway.health_ewma_alpha <= 0 || gateway.health_ewma_alpha > 1) {
    throw new Error('gateway.health_ewma_alpha 必须大于 0 且不超过 1');
  }
  if (!['proxy-all', 'split'].includes(gateway.network_mode)) {
    throw new Error('gateway.network_mode 必须是 proxy-all 或 split');
  }
  if (typeof gateway.egress_proxy !== 'string') throw new Error('gateway.egress_proxy 必须是字符串');
  if (gateway.egress_proxy && !validHttpUrl(gateway.egress_proxy)) {
    throw new Error('gateway.egress_proxy 必须是合法且不含 userinfo、query 或 fragment 的 http/https URL，或空字符串');
  }
  // NO_PROXY 是逗号分隔的主机名列表；写进 URL 或带端口/路径都不会被匹配到，
  // 与其让它在启动脚本里静默失效，不如在加载期直接拒绝。
  if (gateway.proxy_bypass != null) {
    if (!Array.isArray(gateway.proxy_bypass)) throw new Error('gateway.proxy_bypass 必须是字符串数组');
    for (const host of gateway.proxy_bypass) {
      if (typeof host !== 'string' || !host.trim()) throw new Error('gateway.proxy_bypass 的条目必须是非空字符串');
      if (/[\/\s@?#]/.test(host)) throw new Error(`gateway.proxy_bypass 的条目必须是主机名（不能带协议、端口或路径）: ${host}`);
    }
  }
  if (typeof gateway.fingerprint_enabled !== 'boolean') {
    throw new Error('gateway.fingerprint_enabled 必须是布尔值');
  }
  if (typeof gateway.assistant_enabled !== 'boolean') {
    throw new Error('gateway.assistant_enabled 必须是布尔值');
  }
  if (typeof gateway.redact_secrets !== 'boolean') {
    throw new Error('gateway.redact_secrets 必须是布尔值');
  }
  if (gateway.allowed_hosts != null) {
    if (!Array.isArray(gateway.allowed_hosts) || gateway.allowed_hosts.some((h) => typeof h !== 'string')) {
      throw new Error('gateway.allowed_hosts 必须是字符串数组');
    }
    for (const entry of gateway.allowed_hosts) {
      if (!entry.trim() || !/^\.[a-z0-9.-]+$/i.test(entry.trim())) {
        throw new Error('gateway.allowed_hosts 的每一项必须是以点开头的域名后缀，例如 ".example.com"');
      }
    }
  }
  for (const field of ['local_api_key', 'admin_api_key']) {
    if (typeof gateway[field] !== 'string') throw new Error(`gateway.${field} 必须是字符串`);
  }
}

function validateRoutes(routes, providerIds) {
  if (!isRecord(routes)) throw new Error('routes 必须是对象');
  for (const [model, entries] of Object.entries(routes)) {
    if (!model.trim()) throw new Error('routes 的模型名不能为空');
    if (!Array.isArray(entries)) throw new Error(`route ${model} 必须是数组`);
    for (const [index, entry] of entries.entries()) {
      if (!isRecord(entry)) throw new Error(`route ${model}[${index}] 必须是对象`);
      if (typeof entry.provider_id !== 'string' || !providerIds.has(entry.provider_id)) {
        throw new Error(`route ${model}[${index}] 引用了未知 provider_id: ${entry.provider_id}`);
      }
      if (entry.priority != null && (!Number.isFinite(entry.priority) || entry.priority <= 0)) {
        throw new Error(`route ${model}[${index}].priority 必须是正数`);
      }
      if (entry.enabled != null && typeof entry.enabled !== 'boolean') {
        throw new Error(`route ${model}[${index}].enabled 必须是布尔值`);
      }
      if (entry.upstream_model != null && typeof entry.upstream_model !== 'string') {
        throw new Error(`route ${model}[${index}].upstream_model 必须是字符串`);
      }
      if (entry.max_concurrency != null && (!Number.isInteger(entry.max_concurrency) || entry.max_concurrency <= 0)) {
        throw new Error(`route ${model}[${index}].max_concurrency 必须是正整数`);
      }
      // 豁免自动冷却：用户明确要让该条目失败后也留在候选里，只观察不切走
      if (entry.cooldown_disabled != null && typeof entry.cooldown_disabled !== 'boolean') {
        throw new Error(`route ${model}[${index}].cooldown_disabled 必须是布尔值`);
      }
      if (entry.default_max_tokens != null && (!Number.isInteger(entry.default_max_tokens) || entry.default_max_tokens <= 0)) {
        throw new Error(`route ${model}[${index}].default_max_tokens 必须是正整数`);
      }
    }
  }
}

// configPath 可覆盖，默认才是真实的 config/providers.json。
// 测试/隔离场景必须显式传入一个临时路径，绝不能让测试触发对真实配置文件的写入
// —— 这里曾经因为 saveConfig 硬编码 CONFIG_PATH，导致一次测试运行直接覆盖了
// 用户手工配置的真实 providers.json（教训见 tests/gateway.test.js 的隔离方式）。
export function loadConfig(configPath = CONFIG_PATH) {
  if (!fs.existsSync(configPath)) {
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    fs.copyFileSync(EXAMPLE_PATH, configPath);
    console.warn(`[config] ${configPath} not found, copied from providers.example.json. Please fill in real API keys via the admin panel or this file.`);
  }
  const raw = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  if (!isRecord(raw)) throw new Error('配置文件根节点必须是对象');
  if (raw.gateway != null && !isRecord(raw.gateway)) throw new Error('gateway 必须是对象');
  if (raw.providers != null && !Array.isArray(raw.providers)) throw new Error('providers 必须是数组');
  if (raw.routes != null && !isRecord(raw.routes)) throw new Error('routes 必须是对象');
  const rawGateway = raw.gateway || {};
  const gatewayOverrides = { ...rawGateway };
  // 兼容旧配置名：运行时只保留 failure_threshold 作为唯一阈值来源。
  if (!Object.hasOwn(gatewayOverrides, 'failure_threshold')
      && Object.hasOwn(gatewayOverrides, 'max_consecutive_failures')) {
    gatewayOverrides.failure_threshold = gatewayOverrides.max_consecutive_failures;
  }
  delete gatewayOverrides.max_consecutive_failures;
  // CowAgent sidecar 已移除：旧配置里的开关直接丢弃，启动时不再拉起任何
  // Python 编排进程。保留未知键只会让面板和导出里出现一个没人读的配置项。
  delete gatewayOverrides.cowagent_enabled;
  // 旧版把 Python 出口写死成 "Merge Gateway 反代"，配置键也叫 mgw_proxy。
  // 泛化后改名为 egress_proxy；旧配置里已有的值照常沿用，不让升级丢掉代理设置。
  if (!Object.hasOwn(gatewayOverrides, 'egress_proxy') && Object.hasOwn(gatewayOverrides, 'mgw_proxy')) {
    gatewayOverrides.egress_proxy = gatewayOverrides.mgw_proxy;
  }
  delete gatewayOverrides.mgw_proxy;
  const cfg = {
    gateway: { ...GATEWAY_DEFAULTS, ...gatewayOverrides },
    providers: Array.isArray(raw.providers) ? raw.providers : [],
    routes: raw.routes && typeof raw.routes === 'object' ? raw.routes : {},
    // 虚拟模型分组 -> { reasoning_effort }。与 routes 平级单独存，不改变
    // routes[model] 的数组结构（那是候选列表，语义完全不同）。
    // 只保留真正有值的条目：空对象会被序列化回磁盘，让导出/面板出现
    // 一堆没有意义的 "model": {}。
    model_defaults: normalizeModelDefaults(raw.model_defaults),
  };
  validateGateway(cfg.gateway);
  const providerIds = new Set();
  for (const p of cfg.providers) {
    // 双下划线开头的是面板内部标记（模板注入的 __missing、拖拽临时用的
    // __xxx）。它们曾被 PUT 全量合并写进磁盘，之后再随列表响应扩散。这里
    // 静默剔除而不是报错：历史配置里已经躺着这些键，网关卡在启动上比起
    // 一个视图标记严重得多。
    if (p && typeof p === 'object' && !Array.isArray(p)) {
      for (const key of Object.keys(p)) if (key.startsWith('__')) delete p[key];
    }
    const invalid = validateProviderConfig(p);
    if (invalid) throw new Error(`provider ${p?.id || '<unknown>'}: ${invalid}`);
    if (providerIds.has(p.id)) throw new Error(`provider id 重复: ${p.id}`);
    providerIds.add(p.id);
    p.enabled = p.enabled !== false;
    p.timeout_ms = p.timeout_ms ?? cfg.gateway.request_timeout_ms;
    p.headers = p.headers || {};
    p.paths = p.paths || {};
  }
  validateRoutes(cfg.routes, providerIds);
  return cfg;
}

export function saveConfig(cfg, configPath = CONFIG_PATH) {
  const tmp = configPath + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(cfg, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, configPath);
}

// 把 fresh 的内容就地合并进 cfg，不替换 cfg 对象本身。
// 网关里有一批组件在启动时捕获了 cfg 引用（localAuth、DNS rebinding 防护、
// HealthStore 的冷却参数），热重载若用 `app.cfg = fresh` 整体替换引用，这些
// 组件会继续读旧配置——旧 local_api_key 永远有效、新 key 反而被拒。
// 返回 true 表示内容有变化；HealthStore 的冷却参数和失败阈值由调用方同步更新。
export function mergeConfigInPlace(cfg, fresh) {
  const comparable = (value) => ({
    ...value,
    gateway: { ...value.gateway, host: cfg.gateway.host, port: cfg.gateway.port },
  });
  const changed = JSON.stringify(comparable(cfg)) !== JSON.stringify(comparable(fresh));
  if (!changed) return false;

  // host/port 是启动时绑定的 socket 参数，运行中不能靠热重载迁移监听。
  // 保留旧值也让 stop/restart 始终能定位实际监听端口；改动会在下一次进程
  // 启动时由 loadConfig 读取生效。
  cfg.gateway = {
    ...cfg.gateway,
    ...fresh.gateway,
    host: cfg.gateway.host,
    port: cfg.gateway.port,
  };
  cfg.providers = fresh.providers;
  cfg.routes = fresh.routes;
  // model_defaults 与 routes 一起替换：热重载后默认思考强度必须和新路由
  // 同一时刻生效，不能一条新一条旧。
  cfg.model_defaults = fresh.model_defaults || {};
  return true;
}

export function maskKey(key) {
  if (!key) return '';
  if (key.length <= 8) return '***';
  return key.slice(0, 4) + '...' + key.slice(-4);
}
