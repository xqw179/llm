// 同模型多 provider 的选择：priority 升序，跳过禁用和冷却中的。
// 返回 { provider, upstreamModel }：upstream_model 缺省时上游拿到的就是网关模型 ID，
// 配了则把统一 ID 翻译成该 provider 认识的上游真名（每条路由可以不同）。
export function pickCandidates(cfg, health, model, now) {
  const observedAt = Number.isFinite(now) ? now : (typeof health?.now === 'function' ? health.now() : Date.now());
  // 必须用 hasOwn 取 routes：model 直接来自客户端请求体，写成 "constructor"
  // 或 "toString" 时 cfg.routes[model] 会命中 Object.prototype 上的函数，
  // 后面的 .filter 立刻同步抛错。
  const route = typeof model === 'string' && Object.hasOwn(cfg.routes, model)
    ? cfg.routes[model]
    : null;
  const entries = (Array.isArray(route) ? route : [])
    .filter((r) => r.enabled !== false)
    .map((r) => ({ route: r, provider: cfg.providers.find((p) => p.id === r.provider_id) }))
    .filter((x) => x.provider && x.provider.enabled);

  entries.sort((a, b) => {
    const pa = a.route.priority ?? 999;
    const pb = b.route.priority ?? 999;
    if (pa !== pb) return pa - pb;
    return a.provider.id.localeCompare(b.provider.id);
  });

  // 同一个 provider 在 routes 里配了多条时会重复出现（而且是同一个对象引用），
  // 这会让 handler 的"是否最后一个候选"判断失准，也没有重试价值：同一个上游
  // 连续打两次几乎必然同样失败。按 id 去重，保留 priority 最靠前的那条。
  const seen = new Set();
  const unique = [];
  for (const x of entries) {
    if (seen.has(x.provider.id)) continue;
    seen.add(x.provider.id);
    unique.push(x);
  }

  const available = unique.filter((x) => health.isAvailable(x.provider.id, model, observedAt));
  if (available.length > 0) {
    // Priority remains the default and is intentionally byte-for-byte equivalent
    // in ordering. Adaptive routing is opt-in to avoid surprising existing users.
    if (cfg.gateway?.routing_strategy === 'adaptive' || cfg.routing_strategy === 'adaptive') {
      const ranked = available.slice().sort((a, b) => adaptiveScore(a, health, model) - adaptiveScore(b, health, model)
        || (a.route.priority ?? 999) - (b.route.priority ?? 999)
        || a.provider.id.localeCompare(b.provider.id));
      return ranked.map((x) => ({ provider: x.provider, route: x.route, upstreamModel: x.route.upstream_model || model }));
    }
    return available.map((x) => ({ provider: x.provider, route: x.route, upstreamModel: x.route.upstream_model || model }));
  }

  // 全部冷却中：宁可再试一次也强过直接失败，但只放行"最快能恢复"的那一个。
  // 早期实现退化为全量重试，上游整站故障时客户端要串行等 N × timeout
  // （默认 120s）才拿到错误，延迟放大是线性的且冷却期内每个请求都要付。
  const soonest = unique
    .slice()
    .sort((a, b) => health.cooldownUntil(a.provider.id, model) - health.cooldownUntil(b.provider.id, model))[0];
  return soonest
    ? [{ provider: soonest.provider, route: soonest.route, upstreamModel: soonest.route.upstream_model || model }]
    : [];
}

// Lower is better. The score deliberately combines route priority with observed
// reliability, latency and a small fairness term. Cooldown candidates are removed
// before scoring, so a recovering provider cannot steal traffic prematurely.
function adaptiveScore(candidate, health, model) {
  const priority = Number(candidate.route.priority ?? 999);
  const stats = health.stats?.(candidate.provider.id, model) || {};
  const attempts = (Number(stats.successes) || 0) + (Number(stats.failures) || 0);
  const failureRate = attempts > 0 ? (Number(stats.failures) || 0) / attempts : 0;
  const latencySeconds = Math.min(30, Math.max(0, Number(stats.ewma_latency_ms) || 0) / 1000);
  const selectionPenalty = Math.min(10, Math.max(0, Number(stats.selections) || 0) * 0.01);
  return priority + failureRate * 5 + latencySeconds * 2 + selectionPenalty;
}

// 按 provider 类型拼接上游请求 URL
export function upstreamRequestPath(provider) {
  const base = (provider.base_url || '').replace(/\/+$/, '');
  switch (provider.type) {
    case 'openai-chat':
      return base + (provider.paths?.chat || '/chat/completions');
    case 'openai-responses':
      return base + (provider.paths?.responses || '/responses');
    case 'anthropic-messages': {
      if (provider.paths?.messages) return base + provider.paths.messages;
      // Anthropic SDK 约定：向 host 追加 /v1/messages；若 base 已含 /v1 则只追加 /messages
      return base + (base.endsWith('/v1') ? '/messages' : '/v1/messages');
    }
    default:
      throw new Error(`未知 provider type: ${provider.type}`);
  }
}
