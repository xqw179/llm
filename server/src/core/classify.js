// 把上游错误分类，决定是否允许向同模型下一个 provider 降级切换
export function classifyUpstream(status, contentType, bodyText) {
  const body = (bodyText || '').slice(0, 4096);
  const lower = body.toLowerCase();
  const isHtml = (contentType || '').includes('text/html');
  const looksCf = isHtml && (lower.includes('cloudflare') || lower.includes('you have been blocked'));

  if (looksCf) {
    return { kind: 'cloudflare_block', retriable: true, authFailure: false };
  }
  if (status === 429) return { kind: 'rate_limit', retriable: true, authFailure: false };
  if (status === 408) return { kind: 'timeout', retriable: true, authFailure: false };
  if (status >= 500) return { kind: 'upstream_5xx', retriable: true, authFailure: false };
  if (status === 401 || status === 403) {
    // 上游 JSON 鉴权错误：换 provider 有意义，但给该组合更长的冷却，避免砸坏凭证
    return { kind: 'auth_failed', retriable: true, authFailure: true };
  }
  if (status === 404) return { kind: 'not_found', retriable: true, authFailure: false };
  if (status === 400) {
    // clientCaused:请求本身非法,是客户端/网关编码的问题,不是上游故障。
    // handler 据此跳过健康度记录——provider 可能好得很,把 400 记进健康度
    // 会把一个健康 provider 推进冷却,殃及同模型的所有正常流量。
    // max_tokens 过小这类探测不兼容不能降级为"故障"，但也不该无限换 provider。
    // 注意 max_output_tokens 并不包含子串 max_tokens：Atria 这类上游只报前者，
    // 漏掉的话一次 4 token 的探测会被判成 bad_request —— 既不故障转移，还会让
    // 「免费雷达」把整站模型标死。
    if (/max_(output_)?tokens|max_completion_tokens|output limit/.test(lower)) {
      return { kind: 'probe_incompatible', retriable: true, authFailure: false, clientCaused: true };
    }
    return { kind: 'bad_request', retriable: false, authFailure: false, clientCaused: true };
  }
  if (status >= 400) return { kind: 'upstream_error', retriable: false, authFailure: false };
  return { kind: 'unknown', retriable: false, authFailure: false };
}

export function classifyClientError(err) {
  if (err && err.name === 'AbortError') return { kind: 'timeout', retriable: true, authFailure: false };
  return { kind: 'network', retriable: true, authFailure: false };
}
