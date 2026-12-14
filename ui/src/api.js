// 管理面板只调用 /api，存的是独立 admin_api_key。升级前版本使用的存储名仍
// 作为一次性兼容来源，用户保存后迁移到新名称。
const ADMIN_KEY_STORAGE = 'llgw_admin_api_key';
const LEGACY_KEY_STORAGE = 'llgw_local_api_key';

export function getAdminKey() {
  return localStorage.getItem(ADMIN_KEY_STORAGE)
    || localStorage.getItem(LEGACY_KEY_STORAGE)
    || '';
}

export function setAdminKey(key) {
  const value = key || '';
  if (value) localStorage.setItem(ADMIN_KEY_STORAGE, value);
  else localStorage.removeItem(ADMIN_KEY_STORAGE);
  localStorage.removeItem(LEGACY_KEY_STORAGE);
}

async function request(path, options = {}) {
  const key = getAdminKey();
  const headers = { 'Content-Type': 'application/json', ...(options.headers || {}) };
  if (key) headers['Authorization'] = `Bearer ${key}`;

  const { timeoutMs = 130000, signal: callerSignal, ...fetchOptions } = options;
  const controller = new AbortController();
  const relayAbort = () => controller.abort(callerSignal?.reason);
  if (callerSignal?.aborted) relayAbort();
  else callerSignal?.addEventListener('abort', relayAbort, { once: true });
  const timer = setTimeout(() => controller.abort(new Error(`请求超过 ${timeoutMs}ms`)), timeoutMs);

  let res;
  let text;
  try {
    res = await fetch(path, { ...fetchOptions, headers, signal: controller.signal });
    text = await res.text();
  } catch (err) {
    if (controller.signal.aborted && !callerSignal?.aborted) {
      throw new Error(`请求超时（${Math.round(timeoutMs / 1000)} 秒）`);
    }
    throw err;
  } finally {
    clearTimeout(timer);
    callerSignal?.removeEventListener('abort', relayAbort);
  }
  let body;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = { raw: text };
  }
  if (!res.ok) {
    const err = new Error(body?.error?.message || `HTTP ${res.status}`);
    err.status = res.status;
    err.body = body;
    throw err;
  }
  return body;
}

export const api = {
  ping: () => request('/api/ping', { timeoutMs: 5000 }),
  gatewayConfig: () => request('/api/config/gateway'),
  setGatewayConfig: (patch) => request('/api/config/gateway', { method: 'PUT', body: JSON.stringify(patch) }),
  networkSettings: () => request('/api/network/settings'),
  setNetworkSettings: (settings) => request('/api/network/settings', { method: 'PUT', body: JSON.stringify(settings) }),
  overview: () => request('/api/overview'),
  diagnostics: () => request('/api/diagnostics'),
  catalog: () => request('/api/catalog'),
  catalogHistory: (limit = 50) => request(`/api/catalog/history?limit=${limit}`),
  catalogSettings: () => request('/api/catalog/settings'),
  setCatalogSettings: (settings) => request('/api/catalog/settings', { method: 'PUT', body: JSON.stringify(settings) }),
  scanCatalog: () => request('/api/catalog/scan', { method: 'POST', timeoutMs: 180000 }),
  scanProvider: (providerId) => request(`/api/catalog/scan/${encodeURIComponent(providerId)}`, { method: 'POST', timeoutMs: 60000 }),
  routingSettings: () => request('/api/routing/settings'),
  setRoutingSettings: (settings) => request('/api/routing/settings', { method: 'PUT', body: JSON.stringify(settings) }),
  routingPreview: (model) => request(`/api/routing/preview?model=${encodeURIComponent(model)}`),

  listProviders: () => request('/api/providers'),
  createProvider: (p) => request('/api/providers', { method: 'POST', body: JSON.stringify(p) }),
  updateProvider: (id, patch) => request(`/api/providers/${encodeURIComponent(id)}`, { method: 'PUT', body: JSON.stringify(patch) }),
  deleteProvider: (id) => request(`/api/providers/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  duplicateProvider: (id, payload) => request(`/api/providers/${encodeURIComponent(id)}/duplicate`, { method: 'POST', body: JSON.stringify(payload) }),
  providerModels: (id) => request(`/api/providers/${encodeURIComponent(id)}/models`, { method: 'POST' }),
  providerBalance: (id) => request(`/api/providers/${encodeURIComponent(id)}/balance`),
  providerKey: (id) => request(`/api/providers/${encodeURIComponent(id)}/key`, { cache: 'no-store' }),

  listRoutes: () => request('/api/routes'),
  setRoute: (model, list) => request(`/api/routes/${encodeURIComponent(model)}`, { method: 'PUT', body: JSON.stringify(list) }),
  deleteRoute: (model) => request(`/api/routes/${encodeURIComponent(model)}`, { method: 'DELETE' }),
  // 单个模型的默认思考强度（reasoning_effort）。服务端旧版本没有这两个接口时
  // 前端按 404 处理，隐藏该控件而不是让整个路由页报错。
  routeDefaults: (model) => request(`/api/routes/${encodeURIComponent(model)}/defaults`),
  setRouteDefaults: (model, defaults) => request(`/api/routes/${encodeURIComponent(model)}/defaults`, {
    method: 'PUT',
    body: JSON.stringify(defaults),
  }),

  // Agent2API（本地登录态网关）的只读状态镜像
  agent2api: () => request('/api/agent2api', { timeoutMs: 12000 }),
  agent2apiBase: () => request('/api/agent2api/base', { timeoutMs: 5000 }),
  // 诊断：事件日志 / 失败请求 / 签到台账。过滤参数为空时不传，等价于「不限」
  agent2apiDiagnostics: ({ level = '', category = '', keyword = '', limit = 80 } = {}) => {
    const q = new URLSearchParams();
    if (level) q.set('level', level);
    if (category) q.set('category', category);
    if (keyword) q.set('keyword', keyword);
    if (limit) q.set('limit', String(limit));
    const qs = q.toString();
    return request(`/api/agent2api/diagnostics${qs ? `?${qs}` : ''}`, { timeoutMs: 15000 });
  },
  // 签到是写操作（会向上游领取积分），只在用户点按钮时调用。
  // 传 id = 只签那个账号，不传 = 签全部可签账号（上游串行执行）
  agent2apiCheckin: (id = null) => request('/api/agent2api/checkin', {
    method: 'POST',
    body: JSON.stringify(id ? { id } : {}),
    timeoutMs: 70000,
  }),

  // 启用/停用模型：把上游已声明但未开放的模型接到 /v1 上（写操作，按需点击）。
  agent2apiModelState: (id, enabled) => request('/api/agent2api/models/state', {
    method: 'POST',
    body: JSON.stringify({ id, enabled }),
    timeoutMs: 30000,
  }),

  // 批量迁移：导出含明文 key（自用迁移）或脱敏（分享结构）；
  // 导入按 id 合并，已存在的默认跳过
  transferExport: (ids = null, includeSecrets = false) => {
    const q = new URLSearchParams();
    if (ids && ids.length) q.set('ids', ids.join(','));
    if (includeSecrets) q.set('include_secrets', 'true');
    const qs = q.toString();
    return request(`/api/transfer/export${qs ? `?${qs}` : ''}`);
  },
  transferImport: (payload, { overwrite = false, preview = false } = {}) =>
    request('/api/transfer/import', { method: 'POST', body: JSON.stringify({ payload, overwrite, preview }) }),

  health: () => request('/api/health'),
  // upstream_model：同一站点在同一个模型下挂了多条时，只重置指定那一条
  resetHealth: (provider_id, model, upstream_model = null) => request('/api/health/reset', {
    method: 'POST',
    body: JSON.stringify({ provider_id, model, ...(upstream_model ? { upstream_model } : {}) }),
  }),
  // 只解 provider 级鉴权熔断，保留成功率/延迟等实测统计
  unblockProvider: (provider_id) => request('/api/health/unblock', { method: 'POST', body: JSON.stringify({ provider_id }) }),
  providerHealth: () => request('/api/health/providers'),

  logs: (limit = 100) => request(`/api/logs?limit=${limit}`),
  logsSince: (seq) => request(`/api/logs?after_seq=${seq}`),
  clearLogs: () => request('/api/logs', { method: 'DELETE' }),
  logStatus: () => request('/api/logs/status'),

  test: (payload) => request('/api/test', { method: 'POST', body: JSON.stringify(payload) }),

  // token 用量总账（服务端持久累计，跨重启不清零）
  // sinceDays：period_totals / days 是精确日桶；groups 保留活跃组兼容视图
  usage: (sinceDays) => request(`/api/usage${sinceDays ? `?since_days=${sinceDays}` : ''}`),
  // 成本护栏状态：已花/限额/是否超限，与请求侧 402 判定同源（都是 summarizeBudget）
  budget: () => request('/api/budget'),
  clearUsage: () => request('/api/usage', { method: 'DELETE' }),

  // 模型指纹检测：入队后立刻返回，检测在服务端子进程里跑，前端轮询 fingerprint() 看进度。
  fingerprint: () => request('/api/fingerprint', { timeoutMs: 15000 }),
  fingerprintTargets: (model) => request(`/api/fingerprint/targets?model=${encodeURIComponent(model)}`),
  runFingerprint: (payload) => request('/api/fingerprint/run', { method: 'POST', body: JSON.stringify(payload), timeoutMs: 30000 }),
  cancelFingerprint: (id) => request(`/api/fingerprint/runs/${encodeURIComponent(id)}/cancel`, { method: 'POST' }),
  clearFingerprints: () => request('/api/fingerprint/runs', { method: 'DELETE' }),

  // 网关助手：只读分析，任务入队后轮询。
  assistant: () => request('/api/assistant', { timeoutMs: 15000 }),
  assistantModels: () => request('/api/assistant/models', { timeoutMs: 40000 }),
  runAssistant: (payload) => request('/api/assistant/run', { method: 'POST', body: JSON.stringify(payload), timeoutMs: 30000 }),
  cancelAssistant: (id) => request(`/api/assistant/tasks/${encodeURIComponent(id)}/cancel`, { method: 'POST' }),
  clearAssistant: () => request('/api/assistant/tasks', { method: 'DELETE' }),
};
