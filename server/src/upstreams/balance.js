// Provider 余额查询适配层。各家余额接口形态不统一，这里按统一结构归一：
// 返回 { ok, balance?, used?, total?, currency?, note?, raw, status }。
// ok=false 时给 { ok:false, status, message }，由调用方决定如何呈现。
//
// 设计参考 fetchProviderModels：用 provider 自己的 key/base_url 调上游，
// 适配器只负责"把上游的余额响应翻译成统一结构"，不关心鉴权（buildAuthHeaders 统一处理）。
// 已知口径（2026-08-27 实测）：
//   - OpenAI 风格 /v1/dashboard/billing/subscription + /v1/dashboard/billing/usage：
//     pie 支持；just/go 返回 hard_limit=1亿（无限量占位，无法反映真实剩余）。
//   - xqapi /v1/credits：直接给 balance/total_balance（credits 单位）。
//   - merge、1pkapi、nvidia：所有候选端点 404，不支持余额查询。

import { resolveProviderSecrets } from '../security/secrets.js';

const TIMEOUT_MS = 15000;

async function fetchJson(url, provider, { method = 'GET' } = {}) {
  // 余额接口基本都是 OpenAI 风格，一律用 Authorization: Bearer 鉴权，
  // 不复用 buildAuthHeaders——它对 anthropic-messages 类型会改发 x-api-key，
  // 导致 gorouter 等站的余额接口返回 401。这里强制 Bearer + 透传 provider.headers。
  let resolved;
  try {
    resolved = resolveProviderSecrets(provider);
  } catch (error) {
    return { status: 0, text: '', ok: false, error };
  }
  const headers = { Accept: 'application/json' };
  if (resolved.api_key) headers['Authorization'] = `Bearer ${resolved.api_key}`;
  if (resolved.headers) Object.assign(headers, resolved.headers);
  delete headers['Content-Type']; // GET 无 body
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(url, { method, headers, signal: controller.signal });
    const text = await res.text().catch(() => '');
    return { status: res.status, text, ok: res.ok };
  } catch (err) {
    return { status: 0, text: '', ok: false, error: err };
  } finally {
    clearTimeout(timer);
  }
}

// OpenAI 风格：subscription 给额度上限，usage 给已用量（美分）。两者差值=剩余。
// 注意：New API 系常见 hard_limit=100000000（1 亿）占位表示"无限量"，
// 此时 usage 同样无意义，按 unknown 处理避免误导。
async function fetchOpenAIBilling(base, provider) {
  const sub = await fetchJson(base + '/dashboard/billing/subscription', provider);
  if (!sub.ok) return secretAwareFailure(sub, '余额接口不可用（subscription 请求失败）');

  let subJson;
  try { subJson = JSON.parse(sub.text); } catch {
    return { ok: false, status: sub.status, message: 'subscription 响应不是 JSON（可能被站点防护页拦截）' };
  }
  const total = Number(subJson.hard_limit_usd ?? subJson.system_hard_limit_usd ?? subJson.soft_limit_usd);
  if (!Number.isFinite(total)) {
    return { ok: false, status: sub.status, message: 'subscription 响应缺少 hard_limit_usd 字段' };
  }
  // 1 亿占位 = 无限量套餐，usage 在这种站点也是假的，不查
  if (total >= 100000000) {
    return { ok: true, status: sub.status, note: 'unlimited', raw: subJson, currency: 'USD' };
  }

  const usage = await fetchJson(base + '/dashboard/billing/usage', provider);
  if (!usage.ok) {
    // 有 subscription 没 usage：只给总额，标记 used 未知
    return { ok: true, status: sub.status, total, currency: 'USD', raw: subJson, note: 'usage 不可用' };
  }
  let usageJson;
  try { usageJson = JSON.parse(usage.text); } catch {
    return { ok: true, status: sub.status, total, currency: 'USD', raw: subJson, note: 'usage 响应不是 JSON' };
  }
  const usedCents = Number(usageJson.total_usage ?? 0);
  const used = usedCents / 100; // OpenAI 风格 usage 单位是美分
  return { ok: true, status: sub.status, total, used, balance: total - used, currency: 'USD', raw: { subscription: subJson, usage: usageJson } };
}

// xqapi 风格 /v1/credits：直接给 balance/total_balance（credits 单位）
async function fetchCredits(base, provider) {
  const r = await fetchJson(base + '/credits', provider);
  if (!r.ok) return secretAwareFailure(r, '余额接口不可用（/credits 请求失败）');
  let json;
  try { json = JSON.parse(r.text); } catch {
    return { ok: false, status: r.status, message: '/credits 响应不是 JSON' };
  }
  const balance = Number(json.balance ?? json.total_balance ?? json.data?.balance ?? NaN);
  if (!Number.isFinite(balance)) {
    return { ok: false, status: r.status, message: '/credits 响应缺少 balance 字段' };
  }
  return { ok: true, status: r.status, balance, currency: json.currency || 'credits', raw: json };
}

function secretAwareFailure(result, fallbackMessage) {
  if (result.error?.code === 'SECRET_ENV_MISSING') {
    return {
      ok: false,
      status: 0,
      message: result.error.message,
      errorInfo: { kind: 'SECRET_ENV_MISSING', retriable: false },
    };
  }
  return { ok: false, status: result.status, message: fallbackMessage };
}

/**
 * 查询 provider 余额。按 base_url 自动选适配器；未匹配的返回 not_supported。
 * 返回统一结构：
 *   { ok:true, balance?, used?, total?, currency?, note?, raw, status, url }
 *   { ok:false, status?, message, not_supported? }
 */
export async function fetchProviderBalance(provider) {
  const base = (provider.base_url || '').replace(/\/+$/, '');
  // base_url 可能是 .../v1 也可能不带 /v1，统一取到 /v1 根
  const v1Base = base.endsWith('/v1') ? base : base + '/v1';
  const rootBase = base.endsWith('/v1') ? base.slice(0, -3) : base;

  // merge 走本地反代（base_url 已是 http://127.0.0.1:8788/v1），实测所有余额端点 404
  if (provider.id === 'merge' || /merge\.dev|127\.0\.0\.1:8788/.test(provider.base_url)) {
    return { ok: false, not_supported: true, message: 'Merge Gateway 不开放余额查询接口' };
  }
  // 1pkapi、nvidia 实测全 404
  if (/1pkapi\.com/.test(provider.base_url)) {
    return { ok: false, not_supported: true, message: '1pkapi 不提供余额查询接口' };
  }
  if (/integrate\.api\.nvidia\.com/.test(provider.base_url)) {
    return { ok: false, not_supported: true, message: 'NVIDIA 不提供余额查询接口' };
  }

  // xqapi 用 /v1/credits
  if (/xqapi\.com/.test(provider.base_url)) {
    const out = await fetchCredits(v1Base, provider);
    return { ...out, url: v1Base + '/credits' };
  }

  // 其余 openai-chat 系默认试 OpenAI 风格 billing
  if (provider.type === 'openai-chat' || provider.type === 'openai-responses') {
    const out = await fetchOpenAIBilling(v1Base, provider);
    return { ...out, url: v1Base + '/dashboard/billing/subscription' };
  }

  // anthropic-messages 系也试 OpenAI 风格（gorouter 实测支持）
  if (provider.type === 'anthropic-messages') {
    const out = await fetchOpenAIBilling(v1Base, provider);
    return { ...out, url: v1Base + '/dashboard/billing/subscription' };
  }

  return { ok: false, not_supported: true, message: '该 provider 类型暂不支持余额查询' };
}
