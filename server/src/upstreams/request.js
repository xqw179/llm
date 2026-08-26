import { upstreamRequestPath } from '../core/router.js';
import { classifyUpstream, classifyClientError } from '../core/classify.js';

// 组装 provider 的鉴权 header：openai 系用 Authorization: Bearer，anthropic 用 x-api-key
export function buildAuthHeaders(provider) {
  const headers = { 'Content-Type': 'application/json', ...provider.headers };
  if (provider.type === 'anthropic-messages') {
    headers['x-api-key'] = provider.api_key;
    headers['anthropic-version'] = provider.anthropic_version || '2023-06-01';
  } else {
    headers['Authorization'] = `Bearer ${provider.api_key}`;
  }
  return headers;
}

// 向单个 provider 发起请求。返回 { ok, status, contentType, isStream, res, bodyText, errorInfo }
// 出错（网络/超时）时 ok=false，errorInfo 来自 classifyClientError；
// 收到响应但状态码非 2xx 时 ok=false，errorInfo 来自 classifyUpstream。
export async function callProvider(provider, upstreamBody, { signal } = {}) {
  const url = upstreamRequestPath(provider);
  const headers = buildAuthHeaders(provider);
  const timeoutMs = provider.timeout_ms || 120000;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  if (signal) signal.addEventListener('abort', () => controller.abort());

  let res;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(upstreamBody),
      signal: controller.signal,
    });
  } catch (err) {
    clearTimeout(timer);
    return { ok: false, network: true, errorInfo: classifyClientError(err), error: err };
  }
  clearTimeout(timer);

  const contentType = res.headers.get('content-type') || '';
  const isStream = res.ok && contentType.includes('text/event-stream');

  if (res.ok) {
    return { ok: true, status: res.status, contentType, isStream, res, url };
  }

  const bodyText = await res.text().catch(() => '');
  return {
    ok: false,
    status: res.status,
    contentType,
    bodyText,
    url,
    errorInfo: classifyUpstream(res.status, contentType, bodyText),
  };
}
