// 统一的 API 客户端：本地网关鉴权 key 存在 localStorage，每次请求带上。
const KEY_STORAGE = 'llgw_local_api_key';

export function getLocalKey() {
  return localStorage.getItem(KEY_STORAGE) || '';
}

export function setLocalKey(key) {
  localStorage.setItem(KEY_STORAGE, key || '');
}

async function request(path, options = {}) {
  const key = getLocalKey();
  const headers = { 'Content-Type': 'application/json', ...(options.headers || {}) };
  if (key) headers['Authorization'] = `Bearer ${key}`;

  const res = await fetch(path, { ...options, headers });
  const text = await res.text();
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
  ping: () => request('/api/ping'),
  gatewayConfig: () => request('/api/config/gateway'),

  listProviders: () => request('/api/providers'),
  createProvider: (p) => request('/api/providers', { method: 'POST', body: JSON.stringify(p) }),
  updateProvider: (id, patch) => request(`/api/providers/${encodeURIComponent(id)}`, { method: 'PUT', body: JSON.stringify(patch) }),
  deleteProvider: (id) => request(`/api/providers/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  duplicateProvider: (id, payload) => request(`/api/providers/${encodeURIComponent(id)}/duplicate`, { method: 'POST', body: JSON.stringify(payload) }),
  providerModels: (id) => request(`/api/providers/${encodeURIComponent(id)}/models`, { method: 'POST' }),
  probeFree: (id) => request(`/api/providers/${encodeURIComponent(id)}/probe-free`, { method: 'POST' }),
  providerBalance: (id) => request(`/api/providers/${encodeURIComponent(id)}/balance`),
  providerKey: (id) => request(`/api/providers/${encodeURIComponent(id)}/key`, { cache: 'no-store' }),

  listRoutes: () => request('/api/routes'),
  setRoute: (model, list) => request(`/api/routes/${encodeURIComponent(model)}`, { method: 'PUT', body: JSON.stringify(list) }),
  deleteRoute: (model) => request(`/api/routes/${encodeURIComponent(model)}`, { method: 'DELETE' }),

  health: () => request('/api/health'),
  resetHealth: (provider_id, model) => request('/api/health/reset', { method: 'POST', body: JSON.stringify({ provider_id, model }) }),

  logs: (limit = 100) => request(`/api/logs?limit=${limit}`),
  logsSince: (seq) => request(`/api/logs?after_seq=${seq}`),
  clearLogs: () => request('/api/logs', { method: 'DELETE' }),

  test: (payload) => request('/api/test', { method: 'POST', body: JSON.stringify(payload) }),

  spend: () => request('/api/spend'),

  // token 用量总账（服务端持久累计，跨重启不清零）
  // sinceDays：只统计最近 N 天有调用的组；不传返回全量
  usage: (sinceDays) => request(`/api/usage${sinceDays ? `?since_days=${sinceDays}` : ''}`),
  clearUsage: () => request('/api/usage', { method: 'DELETE' }),
};
