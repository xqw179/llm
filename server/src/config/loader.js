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
  mgw_proxy: '',
  // 直连白名单：全代理模式下这些主机绕过 HTTP(S)_PROXY。内容按主机名比较，
  // 与 provider.network === 'direct' 推导出的主机合并后写入 NO_PROXY。
  // 这里只负责保存和展示，实际生效点在 scripts/start-with-proxy.ps1。
  proxy_bypass: [],
  // CowAgent 多 Agent 编排 sidecar（9899）。默认关：它要额外装 Python 依赖、
  // 占一个端口，只有真要用 agent 编排时才开。开了之后每个 agent 的模型都走
  // 本网关出口，复用优先级/健康度/冷却与用量统计。
  cowagent_enabled: false,
  allowed_hosts: [],
};

export const PROVIDER_TYPES = ['openai-chat', 'openai-responses', 'anthropic-messages'];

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
  // 出站策略：inherit 跟随网关；direct 绕过代理直连；proxy 强制走代理。
  // 代理本身是进程级环境变量（NODE_USE_ENV_PROXY），所以这一项改动需要重启
  // 网关才会重新计算 NO_PROXY，面板上会明确提示。
  if (Object.hasOwn(provider, 'network') && provider.network != null) {
    if (!['inherit', 'direct', 'proxy'].includes(provider.network)) {
      return 'network 必须是 inherit / direct / proxy 之一';
    }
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
  if (typeof gateway.host !== 'string' || !gateway.host.trim()) throw new Error('gateway.host 必须是非空字符串');
  if (!Number.isInteger(gateway.port) || gateway.port < 1 || gateway.port > 65535) {
    throw new Error('gateway.port 必须是 1-65535 的整数');
  }
  for (const field of ['request_timeout_ms', 'body_idle_ms', 'cooldown_error_ms', 'cooldown_auth_ms']) {
    if (!Number.isFinite(gateway[field]) || gateway[field] <= 0) throw new Error(`gateway.${field} 必须是正数`);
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
  if (typeof gateway.mgw_proxy !== 'string') throw new Error('gateway.mgw_proxy 必须是字符串');
  if (gateway.mgw_proxy && !validHttpUrl(gateway.mgw_proxy)) {
    throw new Error('gateway.mgw_proxy 必须是合法且不含 userinfo、query 或 fragment 的 http/https URL，或空字符串');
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
  if (typeof gateway.cowagent_enabled !== 'boolean') {
    throw new Error('gateway.cowagent_enabled 必须是布尔值');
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

// 模型分组校验。规则引用不存在的路由是配置错误而非可忽略的拼写问题：
// 分组的作用就是"从这里挑模型"，挑出一个网关不认识的 ID，agent 下一次
// 调用必然 404，而那时已经看不出是哪次改动造成的。
function validateAgentModelGroups(groups, routes) {
  if (groups == null) return;
  if (!isRecord(groups)) throw new Error('agent_model_groups 必须是对象');
  const routeIds = new Set(Object.keys(routes || {}));
  for (const [name, group] of Object.entries(groups)) {
    if (!isRecord(group)) throw new Error(`agent_model_groups.${name} 必须是对象`);
    const models = group.models;
    if (!Array.isArray(models) || models.length === 0) {
      throw new Error(`agent_model_groups.${name}.models 必须是非空数组`);
    }
    for (const [index, model] of models.entries()) {
      if (typeof model !== 'string' || !model.trim()) {
        throw new Error(`agent_model_groups.${name}.models[${index}] 必须是非空字符串`);
      }
      if (!routeIds.has(model.trim())) {
        throw new Error(`agent_model_groups.${name}.models[${index}] 引用了未配置的模型路由: ${model}`);
      }
    }
    if (group.fallback_models != null) {
      if (!Array.isArray(group.fallback_models)) {
        throw new Error(`agent_model_groups.${name}.fallback_models 必须是数组`);
      }
      for (const [index, model] of group.fallback_models.entries()) {
        if (typeof model !== 'string' || !model.trim()) {
          throw new Error(`agent_model_groups.${name}.fallback_models[${index}] 必须是非空字符串`);
        }
        if (!routeIds.has(model.trim())) {
          throw new Error(`agent_model_groups.${name}.fallback_models[${index}] 引用了未配置的模型路由: ${model}`);
        }
      }
    }
    if (group.description != null && typeof group.description !== 'string') {
      throw new Error(`agent_model_groups.${name}.description 必须是字符串`);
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
  const cfg = {
    gateway: { ...GATEWAY_DEFAULTS, ...gatewayOverrides },
    providers: Array.isArray(raw.providers) ? raw.providers : [],
    routes: raw.routes && typeof raw.routes === 'object' ? raw.routes : {},
    // 模型分组规则：给 agent 编排层用的"这一组有哪些模型、按什么顺序兜底"。
    // 定义在网关侧（这里）而不是 sidecar 里，是为了让分组和路由同源 ——
    // 分组里的模型名必须真的是 routes 的键，否则分到个不存在的模型只会 404。
    agent_model_groups: raw.agent_model_groups && typeof raw.agent_model_groups === 'object' ? raw.agent_model_groups : {},
  };
  validateGateway(cfg.gateway);
  validateAgentModelGroups(cfg.agent_model_groups, cfg.routes);
  const providerIds = new Set();
  for (const p of cfg.providers) {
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
  return true;
}

export function maskKey(key) {
  if (!key) return '';
  if (key.length <= 8) return '***';
  return key.slice(0, 4) + '...' + key.slice(-4);
}
