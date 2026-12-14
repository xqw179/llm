import { upstreamRequestPath } from '../core/router.js';
import { classifyUpstream, classifyClientError } from '../core/classify.js';
import { resolveProviderSecrets } from '../security/secrets.js';
import { egressRequest } from '../core/python-egress.js';

// Error/model-list responses are control-plane data, not model output. Keep a
// bounded copy so a provider cannot make the gateway retain an arbitrarily
// large body while it is trying to classify the response.
const MAX_ERROR_BODY_BYTES = 256 * 1024;
const MAX_MODEL_LIST_BODY_BYTES = 8 * 1024 * 1024;

function positiveTimeout(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function bodyReadErrorInfo(err) {
  if (err?.code === 'BODY_TIMEOUT') {
    return { kind: 'body_timeout', retriable: true, authFailure: false };
  }
  if (err?.code === 'BODY_TOO_LARGE') {
    return { kind: 'body_too_large', retriable: true, authFailure: false };
  }
  return { kind: 'body_read_error', retriable: true, authFailure: false };
}

function bodyReadMessage(err) {
  if (err?.code === 'BODY_TIMEOUT') return '上游响应体读取超时';
  if (err?.code === 'BODY_TOO_LARGE') return '上游响应体超过大小限制';
  return '读取上游响应体失败';
}

// Read a fetch Response body with a total timeout and byte ceiling. A
// TextDecoder is kept per response and flushed at EOF, so a UTF-8 code point
// split across chunks is never truncated or decoded with the next request.
async function readResponseTextBounded(response, { timeoutMs, maxBytes, abort }) {
  if (!response.body) return '';
  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let total = 0;
  let text = '';
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    abort?.();
    void reader.cancel().catch(() => {});
  }, positiveTimeout(timeoutMs, 120000));

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value?.byteLength || 0;
      if (total > maxBytes) {
        const err = new Error(`上游响应体超过 ${maxBytes} 字节仍未结束`);
        err.code = 'BODY_TOO_LARGE';
        abort?.();
        await reader.cancel().catch(() => {});
        throw err;
      }
      text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
    return text;
  } catch (err) {
    if (timedOut) {
      const timeoutError = new Error(`上游响应体在 ${positiveTimeout(timeoutMs, 120000)}ms 内未读完`);
      timeoutError.code = 'BODY_TIMEOUT';
      throw timeoutError;
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

// 组装 provider 的鉴权 header：openai 系用 Authorization: Bearer，anthropic 用 x-api-key。
// api_key 为空表示匿名上游（如 OpenCode Zen 的免登录免费模型、Ollama 等）：此时完全
// 不发送鉴权头——发一个残缺的 "Bearer " 或 undefined 凭证会被上游直接判成无效密钥。
export function buildAuthHeaders(provider) {
  // Resolve into a throw-away copy. The provider object held by cfg retains
  // the ${ENV_VAR} reference and is therefore safe to persist/reload.
  const resolved = resolveProviderSecrets(provider);
  const headers = { 'Content-Type': 'application/json', ...resolved.headers };
  if (resolved.type === 'anthropic-messages') {
    if (resolved.api_key) headers['x-api-key'] = resolved.api_key;
    headers['anthropic-version'] = provider.anthropic_version || '2023-06-01';
  } else if (resolved.api_key) {
    headers['Authorization'] = `Bearer ${resolved.api_key}`;
  }
  return headers;
}

// 向单个 provider 发起请求。返回 { ok, status, contentType, isStream, res, bodyText, errorInfo, abort }
// 出错（网络/超时）时 ok=false，errorInfo 来自 classifyClientError；
// 收到响应但状态码非 2xx 时 ok=false，errorInfo 来自 classifyUpstream。
//
// signal 是调用方（handler）的客户端断开信号：客户端一走就取消上游请求，
// 否则上游会继续把整轮回复生成完并全额计费。
//
// 超时分两段：连接/响应头阶段用 timeout_ms 总超时；响应头到达后清掉总超时，
// 换成 IDLE_TIMEOUT_MS 空闲超时（由调用方在读流时靠 abort 触发）。早期实现
// 在响应头到达时清掉 timer 就再无任何超时保护，上游发一帧后永久静默会让
// 客户端连接和上游 socket 一起无限期挂着 —— 半开连接在真实环境里很常见。
export async function callProvider(provider, upstreamBody, { signal } = {}) {
  const url = upstreamRequestPath(provider);
  let headers;
  try {
    headers = buildAuthHeaders(provider);
  } catch (err) {
    return {
      ok: false,
      secretError: true,
      errorInfo: { kind: err.code || 'secret_resolution_failed', retriable: false, authFailure: false },
      message: err.code === 'SECRET_ENV_MISSING' ? err.message : 'provider 凭据解析失败',
      error: err,
    };
  }
  // egress=python 的 provider 由 sidecar 代发这一跳：URL 变成本机出口，原始
  // origin 与 token 作为请求头传给 sidecar。没标 egress 的 provider 原样返回。
  const egress = egressRequest(provider, url, headers);
  const fetchUrl = egress.url;
  const fetchHeaders = egress.headers;
  const timeoutMs = positiveTimeout(provider.timeout_ms, 120000);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  // once:true 很关键：signal 由整个请求生命周期共享，不摘掉监听器的话
  // 每次故障转移都会往同一个 signal 上再挂一个，长会话里会累积泄漏。
  const onExternalAbort = () => controller.abort();
  if (signal) {
    if (signal.aborted) {
      clearTimeout(timer);
      return { ok: false, aborted: true, errorInfo: { kind: 'client_aborted', retriable: false } };
    }
    signal.addEventListener('abort', onExternalAbort, { once: true });
  }
  const cleanupSignal = () => signal?.removeEventListener('abort', onExternalAbort);

  let res;
  try {
    res = await fetch(fetchUrl, {
      method: 'POST',
      headers: fetchHeaders,
      body: JSON.stringify(upstreamBody),
      signal: controller.signal,
    });
  } catch (err) {
    clearTimeout(timer);
    cleanupSignal();
    // 客户端主动断开和上游超时都表现为 AbortError，必须区分：前者不是上游
    // 故障，不该记进 provider 健康度，也不该触发故障转移。
    if (signal?.aborted) {
      return { ok: false, aborted: true, errorInfo: { kind: 'client_aborted', retriable: false }, error: err };
    }
    return { ok: false, network: true, errorInfo: classifyClientError(err), error: err };
  }
  clearTimeout(timer);

  const contentType = res.headers.get('content-type') || '';
  const isStream = res.ok && contentType.includes('text/event-stream');

  if (res.ok) {
    // 流式响应把 abort 句柄交给调用方：读流阶段的空闲超时和客户端断开
    // 都要靠它取消上游，否则 body 读取阶段完全没有超时保护。
    return {
      ok: true, status: res.status, contentType, isStream, res, url,
      abort: () => { cleanupSignal(); controller.abort(); },
      cleanup: cleanupSignal,
    };
  }

  let bodyText = '';
  try {
    bodyText = await readResponseTextBounded(res, {
      timeoutMs,
      maxBytes: MAX_ERROR_BODY_BYTES,
      abort: () => controller.abort(),
    });
  } catch (err) {
    cleanupSignal();
    // The same signal covers headers and body. Do not classify a downstream
    // disconnect as an upstream failure that should affect health/failover.
    if (signal?.aborted) {
      return { ok: false, aborted: true, errorInfo: { kind: 'client_aborted', retriable: false }, error: err };
    }
    return {
      ok: false,
      status: res.status,
      contentType,
      bodyText: '',
      url,
      errorInfo: bodyReadErrorInfo(err),
      error: err,
    };
  }
  cleanupSignal();
  return {
    ok: false,
    status: res.status,
    contentType,
    bodyText,
    url,
    errorInfo: classifyUpstream(res.status, contentType, bodyText),
  };
}

// 模型列表探测地址：OpenAI 系和 Anthropic 都提供 GET {base}/models 风格接口，
// 区别只在 base 不含 /v1 时要不要补（Anthropic 官方是 /v1/models）。paths.models
// 覆盖留给个别路径不规范的中转站。
export function modelsRequestPath(provider) {
  const base = (provider.base_url || '').replace(/\/+$/, '');
  if (provider.paths?.models) return base + provider.paths.models;
  return base + (base.endsWith('/v1') ? '/models' : '/v1/models');
}

// Anthropic 的 token 精确计数端点。POST {base}/v1/messages/count_tokens,
// 请求体与 /v1/messages 同形状(不含 stream/max_tokens)。任何失败都返回
// ok:false,由调用方退回本地估算 —— 计数失败不该让客户端的请求报错。
export async function countTokensUpstream(provider, body) {
  const base = (provider.base_url || '').replace(/\/+$/, '');
  const url = base + (base.endsWith('/v1') ? '/messages/count_tokens' : '/v1/messages/count_tokens');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);
  try {
    const headers = buildAuthHeaders(provider); // 自带 Content-Type: application/json
    const egress = egressRequest(provider, url, headers);
    const res = await fetch(egress.url, { method: 'POST', headers: egress.headers, body: JSON.stringify(body), signal: controller.signal });
    const bodyText = await readResponseTextBounded(res, {
      timeoutMs: 15000,
      maxBytes: MAX_ERROR_BODY_BYTES,
      abort: () => controller.abort(),
    });
    if (!res.ok) return { ok: false, status: res.status };
    let json;
    try { json = JSON.parse(bodyText); } catch { json = null; }
    if (typeof json?.input_tokens !== 'number') return { ok: false, status: res.status };
    return { ok: true, input_tokens: json.input_tokens };
  } catch {
    return { ok: false };
  } finally {
    clearTimeout(timer);
  }
}

// 用 provider 自己的 key 拉上游模型列表。返回
// { ok:true, status, url, models:[id...] } 或 { ok:false, status, errorInfo, message }
export async function fetchProviderModels(provider) {
  const url = modelsRequestPath(provider);
  const timeoutMs = Math.min(positiveTimeout(provider.timeout_ms, 120000), 30000);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  let res;
  try {
    const headers = buildAuthHeaders(provider);
    delete headers['Content-Type']; // GET 无 body，避免个别严格网关挑剔
    const egress = egressRequest(provider, url, headers);
    res = await fetch(egress.url, { method: 'GET', headers: egress.headers, signal: controller.signal });
  } catch (err) {
    clearTimeout(timer);
    if (err?.code === 'SECRET_ENV_MISSING') {
      return { ok: false, status: 0, url, errorInfo: { kind: err.code, retriable: false }, message: err.message };
    }
    const info = classifyClientError(err);
    return { ok: false, status: 0, errorInfo: info, message: info?.message || err.message };
  }
  clearTimeout(timer);

  let bodyText = '';
  try {
    bodyText = await readResponseTextBounded(res, {
      timeoutMs,
      maxBytes: MAX_MODEL_LIST_BODY_BYTES,
      abort: () => controller.abort(),
    });
  } catch (err) {
    return {
      ok: false,
      status: res.status,
      url,
      errorInfo: bodyReadErrorInfo(err),
      message: bodyReadMessage(err),
    };
  }
  if (!res.ok) {
    const errorInfo = classifyUpstream(res.status, res.headers.get('content-type') || '', bodyText);
    return { ok: false, status: res.status, errorInfo, message: errorInfo?.message || `HTTP ${res.status}` };
  }

  let json;
  try {
    json = JSON.parse(bodyText);
  } catch {
    return { ok: false, status: res.status, errorInfo: { kind: 'bad_response' }, message: '响应不是 JSON（可能被站点防护页拦截）' };
  }
  // 兼容三种常见形状：{data:[{id}]}（OpenAI/Anthropic 官方格式）、纯对象数组、字符串数组
  const arr = Array.isArray(json) ? json : Array.isArray(json?.data) ? json.data : [];
  const models = arr
    .map((m) => (typeof m === 'string' ? m : m?.id))
    .filter((x) => typeof x === 'string' && x.length > 0)
    .sort();
  return { ok: true, status: res.status, url, models };
}
