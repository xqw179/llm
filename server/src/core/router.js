// 同模型多 provider 的选择。priority 是默认策略，adaptive 才会使用健康度、
// 延迟、成本和确定性的探索。返回值不携带 provider key/header，可安全用于日志。

const PROFILES = new Set(['balanced', 'reliability', 'latency', 'cost']);

function routingOptions(cfg = {}) {
  const gateway = cfg.gateway || {};
  const profile = gateway.routing_profile || cfg.routing_profile;
  return {
    strategy: gateway.routing_strategy || cfg.routing_strategy || 'priority',
    profile: PROFILES.has(profile) ? profile : 'balanced',
    explorationInterval: Number.isInteger(gateway.routing_exploration_interval)
      ? gateway.routing_exploration_interval : 20,
  };
}

// 路由条目的身份 = 站点 + 实际发往上游的模型名。同一条路由里同一个站点可以出现
// 多次，只要上游模型不同（agent2api→hy4flash 与 agent2api→deepseek…）。健康度、
// 并发租约、定向测试都按这个身份区分条目，不再只看 provider_id。

// 条目真正发往上游的模型名；没配 upstream_model 时与网关模型 ID 相同。
export function routeUpstream(model, route) {
  const upstream = typeof route?.upstream_model === 'string' ? route.upstream_model.trim() : '';
  return upstream || model;
}

// 健康度用来区分同站点多个条目的后缀。上游模型与网关模型 ID 相同（或没配）时为
// null：这类条目的 key 保持 provider::model 不变，落盘的健康历史零迁移。
export function upstreamSuffix(model, upstreamModel) {
  return upstreamModel && upstreamModel !== model ? upstreamModel : null;
}

export function routeEntryKey(providerId, model, route) {
  return JSON.stringify([providerId, routeUpstream(model, route)]);
}

export function upstreamKey(model, route) {
  return route ? upstreamSuffix(model, routeUpstream(model, route)) : null;
}

function routeEntries(cfg, model) {
  const route = typeof model === 'string' && Object.hasOwn(cfg.routes || {}, model)
    ? cfg.routes[model] : null;
  const entries = (Array.isArray(route) ? route : [])
    .filter((r) => r && r.enabled !== false)
    .map((r) => ({ route: r, provider: (cfg.providers || []).find((p) => p.id === r.provider_id) }))
    .filter((x) => x.provider && x.provider.enabled !== false);
  entries.sort((a, b) => Number(a.route.priority ?? 999) - Number(b.route.priority ?? 999)
    || a.provider.id.localeCompare(b.provider.id)
    || routeUpstream(model, a.route).localeCompare(routeUpstream(model, b.route)));
  const seen = new Set();
  return entries.filter((x) => {
    // 完全相同的条目（同站点、同上游模型）只保留排在最前的那条
    const id = routeEntryKey(x.provider.id, model, x.route);
    if (seen.has(id)) return false;
    seen.add(id);
    return true;
  });
}

function safeNumber(value, fallback = null) {
  // null/undefined 必须走 fallback：Number(null)===0 会让"没有样本"被当成
  // "样本值 0"，成本/延迟的配置兜底因此全部失效，cost profile 退化为
  // 按 priority 排序
  if (value == null) return fallback;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

function attemptsOf(stats) {
  return (Number(stats?.successes) || 0) + (Number(stats?.failures) || 0);
}

function configuredCost(candidate) {
  const route = candidate.route || {};
  const provider = candidate.provider || {};
  const pricing = route.pricing || provider.pricing || {};
  for (const value of [route.cost_usd, route.cost, provider.cost_usd, provider.cost,
    route.cost_per_request_usd, provider.cost_per_request_usd,
    pricing.cost_per_request_usd, pricing.cost_per_request]) {
    const n = safeNumber(value);
    if (n != null) return n;
  }
  return null;
}

function costOf(candidate, stats) {
  return safeNumber(stats?.ewma_cost_usd, null)
    ?? safeNumber(stats?.average_cost_usd, null)
    ?? configuredCost(candidate);
}

function scoreParts(candidate, health, model, available = true) {
  const stats = health?.stats?.(candidate.provider.id, model, upstreamKey(model, candidate.route)) || {};
  const attempts = attemptsOf(stats);
  const successes = Number(stats.successes) || 0;
  const failures = Number(stats.failures) || 0;
  const reliability = (successes + 1) / (attempts + 2);
  const confidence = Math.min(1, attempts / 5);
  const latency = safeNumber(stats.ewma_latency_ms, null);
  const cost = costOf(candidate, stats);
  // grace 期内的降级惩罚：连续失败未达阈值时仍可用，但评分要扣。
  // 惩罚随连续失败线性增长，达阈值前最多扣掉 reliability 权重的一半。
  const threshold = Math.max(1, Number(health?.failureThreshold) || 3);
  const consecutiveFailures = Number(stats.consecutive_failures) || 0;
  const degraded = consecutiveFailures > 0 ? Math.min(1, consecutiveFailures / threshold) : 0;
  const safetyScore = Math.round(100 * Math.max(0, Math.min(1,
    (available ? 0.1 : 0) + reliability * 0.65 * (1 - 0.5 * degraded) + confidence * 0.25)));
  return { stats, attempts, successes, failures, reliability, confidence, latency, cost, safetyScore, degraded };
}

function normalized(value, values, fallback = 0.5) {
  if (value == null) return fallback;
  const finite = values.filter((v) => v != null && Number.isFinite(v));
  if (finite.length < 2) return fallback;
  const min = Math.min(...finite); const max = Math.max(...finite);
  return max === min ? 0.5 : (value - min) / (max - min);
}

// priority 策略下的分层加权排序。候选按 priority 分层，最高优先级层
// 内按 weight 加权随机打乱顺序（作为故障转移的尝试序列），其余层按
// priority 升序跟在后面。这样既支持「同优先级负载分担」，也保留了
// 「不同 priority 做故障梯度」的故障转移能力。weight 缺省 1，配 0 或
// 负数时兜底成 1，避免配错导致候选永久不被选中。
function weightedByPriority(entries, model) {
  const sorted = [...entries].sort((a, b) => Number(a.route.priority ?? 999) - Number(b.route.priority ?? 999));
  const top = Number(sorted[0].route.priority ?? 999);
  const toOut = (x) => ({ provider: x.provider, route: x.route, upstreamModel: routeUpstream(model, x.route) });
  const tier = sorted.filter((x) => Number(x.route.priority ?? 999) === top);
  const rest = sorted.filter((x) => Number(x.route.priority ?? 999) !== top);
  if (tier.length <= 1) return [...tier, ...rest].map(toOut);
  const weighted = tier.map((x) => {
    const w = Number(x.route.weight);
    const weight = Number.isFinite(w) && w > 0 ? w : 1;
    return { x, weight, key: Math.random() ** (1 / weight) };
  });
  // 全部权重相等时保持配置顺序 + id 字母序（确定性），只在权重真的有差异
  // 时才随机：默认配置下用户预期的是稳定可预测的排序，随机化会让
  // 相同配置每次请求选不同的 provider，排障困难。
  const allEqual = weighted.every((e) => e.weight === weighted[0].weight);
  if (allEqual) {
    return [...tier, ...rest]
      .sort((a, b) => (Number(a.route.priority ?? 999) - Number(b.route.priority ?? 999))
        || a.provider.id.localeCompare(b.provider.id)
        || routeUpstream(model, a.route).localeCompare(routeUpstream(model, b.route)))
      .map(toOut);
  }
  // 权重有差异时按指数分布抽样：权重越大越可能排前，但每个候选都保留
  // 在序列里，handler 依次尝试，第一个失败还能转移到序列的下一个。
  weighted.sort((a, b) => b.key - a.key);
  return [...weighted.map((e) => e.x), ...rest].map(toOut);
}

function profileWeights(profile) {
  switch (profile) {
    case 'reliability': return { reliability: 0.65, latency: 0.1, cost: 0.05, priority: 0.2 };
    case 'latency': return { reliability: 0.2, latency: 0.6, cost: 0.05, priority: 0.15 };
    case 'cost': return { reliability: 0.2, latency: 0.1, cost: 0.55, priority: 0.15 };
    default: return { reliability: 0.35, latency: 0.25, cost: 0.15, priority: 0.25 };
  }
}

function reasonFor(profile, parts, { exploration = false, coldStart = false } = {}) {
  if (exploration) return `探索：优先抽样当前样本最少的可用 provider（${profile}）`;
  if (coldStart) return `冷启动：当前没有历史样本，按 priority=${parts.priority} 确定性选择`;
  const labels = {
    reliability: `可靠性 ${Math.round(parts.reliability * 100)}%`,
    latency: parts.latency == null ? '延迟暂无样本' : `EWMA 延迟 ${Math.round(parts.latency)}ms`,
    cost: parts.cost == null ? '成本暂无样本' : `估算成本 ${Number(parts.cost.toFixed(6))} USD`,
  };
  return `${profile} profile：${labels[profile] || labels.reliability}，安全评分 ${parts.safetyScore}/100`;
}

function decorate(entries, health, model, options, availableIds) {
  const parts = entries.map((x) => scoreParts(x, health, model,
    availableIds.has(routeEntryKey(x.provider.id, model, x.route))));
  const latencyValues = parts.map((s) => s.latency);
  const costValues = parts.map((s) => s.cost);
  const weights = profileWeights(options.profile);
  const maxWeight = Math.max(weights.reliability, weights.latency, weights.cost, weights.priority);
  const totalSelections = typeof health?.selectionCount === 'function'
    ? health.selectionCount(model) : parts.reduce((n, s) => n + (Number(s.stats.selections) || 0), 0);
  // 冷启动判定：无历史样本时按 priority 兜底，避免新部署全压到同一个
  // provider。但如果候选里已有配置了静态成本（cost_usd）的，成本差异是
  // 已知信息，不该被 priority 抹平——cost profile 下让配置成本参与排序。
  const hasConfiguredCost = entries.some((x) => configuredCost(x) != null);
  const coldStart = !hasConfiguredCost && parts.some((s) => s.attempts === 0);
  const explorationDue = options.explorationInterval >= 2
    && (totalSelections + 1) % options.explorationInterval === 0;
  const leastSampledIndex = parts.reduce((best, p, i) => {
    if (best < 0) return i;
    const b = parts[best];
    const priorityDelta = Number(entries[i].route.priority ?? 999) - Number(entries[best].route.priority ?? 999);
    const providerDelta = entries[i].provider.id.localeCompare(entries[best].provider.id);
    const upstreamDelta = routeUpstream(model, entries[i].route)
      .localeCompare(routeUpstream(model, entries[best].route));
    return p.attempts < b.attempts
      || (p.attempts === b.attempts && (priorityDelta < 0
        || (priorityDelta === 0 && (providerDelta < 0
          || (providerDelta === 0 && upstreamDelta < 0))))) ? i : best;
  }, -1);
  return entries.map((candidate, index) => {
    const p = parts[index];
    const reliabilityLoss = 1 - p.reliability;
    const latencyNorm = normalized(p.latency, latencyValues);
    const costNorm = normalized(p.cost, costValues);
    // 降级惩罚：grace 期内不排除候选，但按 degraded 比例扣分。罚分挂到当前
    // profile 的最大权重上，保证「刚失败过」的 provider 在任何 profile 下都
    // 无法仅凭最强项（如极低延迟）压过健康候选——可用不等于该优先。
    const degradedPenalty = maxWeight * p.degraded;
    // priority 不参与加权求和。它是静态配置信息，与实测维度量纲不同：
    // 归一化后「priority=1 vs 2」的差距和「1000ms vs 10ms」的差距被拉平，
    // 一个慢 100 倍的 provider 能靠 priority=1 抹平延迟劣势，adaptive 就
    // 名存实亡。priority 只在实测维度全同分时作为 tiebreaker（见排序处）。
    const score = weights.reliability * reliabilityLoss + weights.latency * latencyNorm
      + weights.cost * costNorm + degradedPenalty;
    const forcedExplore = explorationDue && index === leastSampledIndex;
    const forcedCold = !explorationDue && coldStart && p.attempts === 0;
    return {
      provider: candidate.provider,
      route: candidate.route,
      upstreamModel: routeUpstream(model, candidate.route),
      score: Number(score.toFixed(8)),
      safety_score: p.safetyScore,
      selection_reason: reasonFor(options.profile, { ...p, priority: candidate.route.priority ?? 999 }, {
        exploration: forcedExplore, coldStart: forcedCold,
      }),
      routing_profile: options.profile,
      exploration: forcedExplore,
      cold_start: forcedCold,
      available: availableIds.has(routeEntryKey(candidate.provider.id, model, candidate.route)),
      stats: p.stats,
    };
  });
}

export function pickCandidates(cfg, health, model, now) {
  const observedAt = Number.isFinite(now) ? now : (typeof health?.now === 'function' ? health.now() : Date.now());
  const unique = routeEntries(cfg, model);
  const available = unique.filter((x) => health?.isAvailable?.(x.provider.id, model, observedAt, upstreamKey(model, x.route)) !== false);
  const options = routingOptions(cfg);
  if (available.length > 0) {
    if (options.strategy !== 'adaptive') {
      // priority 策略：按 priority 分层，同层内按 weight 加权抽样。
      // 全部同优先级时 weight 才真正发挥作用——这是「主备 + 负载分担」
      // 的常见配法：同 priority 分散流量，不同 priority 做故障梯度。
      return weightedByPriority(available, model);
    }
    const decorated = decorate(available, health, model, options, new Set(available.map((x) => routeEntryKey(x.provider.id, model, x.route))));
    const forced = decorated.find((x) => x.exploration || x.cold_start);
    return decorated.slice().sort((a, b) => (a === forced ? -1 : 0) - (b === forced ? -1 : 0)
      || a.score - b.score || Number(a.route.priority ?? 999) - Number(b.route.priority ?? 999)
      || a.provider.id.localeCompare(b.provider.id)
      || routeUpstream(model, a.route).localeCompare(routeUpstream(model, b.route)));
  }
  // 幂等兜底：全部候选都在冷却时挑最早恢复的那个试一次。但 provider 级
  // 鉴权熔断是「确定性不可用」——key 失效时再试必然 401，试一次只是把
  // 失败延迟几百毫秒并继续打穿上游。这类候选直接排除，让请求快速失败。
  const notBlocked = unique.filter((x) => health?.isProviderBlocked?.(x.provider.id, observedAt) !== true);
  const soonest = notBlocked.slice().sort((a, b) => (health?.cooldownUntil?.(a.provider.id, model, upstreamKey(model, a.route)) ?? 0)
    - (health?.cooldownUntil?.(b.provider.id, model, upstreamKey(model, b.route)) ?? 0)
    || Number(a.route.priority ?? 999) - Number(b.route.priority ?? 999)
      || a.provider.id.localeCompare(b.provider.id)
      || routeUpstream(model, a.route).localeCompare(routeUpstream(model, b.route)))[0];
  return soonest ? [{ provider: soonest.provider, route: soonest.route, upstreamModel: routeUpstream(model, soonest.route),
    selection_reason: '所有候选均在冷却中：选择最早恢复的 provider', safety_score: 0, available: false }] : [];
}

// 配置层面该模型有多少条启用中的路由。用来区分「压根没配」和「配了但全被
// 熔断」——两者对客户端都是空候选，但一个是配置错误、一个是上游凭据问题，
// 返回 404 会把后者误导成前者。
export function configuredRouteCount(cfg, model) {
  return routeEntries(cfg, model).length;
}

// 只读路由预览：不返回 key、headers 或 URL，可直接作为管理 API 的响应数据。
export function previewRoute(cfg, health, model, now) {
  const options = routingOptions(cfg);
  const unique = routeEntries(cfg, model);
  const observedAt = Number.isFinite(now) ? now : (typeof health?.now === 'function' ? health.now() : Date.now());
  const availableIds = new Set(unique.filter((x) => health?.isAvailable?.(x.provider.id, model, observedAt, upstreamKey(model, x.route)) !== false)
    .map((x) => routeEntryKey(x.provider.id, model, x.route)));
  const availableEntries = unique.filter((x) => availableIds.has(routeEntryKey(x.provider.id, model, x.route)));
  // 与实际请求完全共用 pickCandidates 的冷却兜底：全部不可用时，预览也要
  // 标出最早恢复的那个候选，而不能把 priority 第一项虚标为 selected。
  const actualCandidates = pickCandidates(cfg, health, model, observedAt);
  const actual = actualCandidates[0];
  // adaptive 的 decorate() 先保留配置顺序，真正排序发生在 pickCandidates；
  // 预览必须使用同一排序后的候选，尤其探索时 selected 的 rank 必须是 1。
  const decorated = options.strategy === 'adaptive'
    ? decorate(availableEntries, health, model, options, availableIds)
    : availableEntries.map((x) => ({ provider: x.provider, route: x.route, upstreamModel: routeUpstream(model, x.route),
      available: true, safety_score: scoreParts(x, health, model, true).safetyScore,
      selection_reason: 'priority 模式：按配置 priority 顺序', score: Number(x.route.priority ?? 999) }));
  const decoratedById = new Map(decorated.map((x) => [routeEntryKey(x.provider.id, model, x.route), x]));
  const ranked = actualCandidates
    .filter((x) => availableIds.has(routeEntryKey(x.provider.id, model, x.route)))
    .map((x) => decoratedById.get(routeEntryKey(x.provider.id, model, x.route)) || x);
  const order = new Map(ranked.map((x, i) => [routeEntryKey(x.provider.id, model, x.route), i]));
  const selectedId = actual ? routeEntryKey(actual.provider.id, model, actual.route) : null;
  if (selectedId && !order.has(selectedId)) order.set(selectedId, 0);
  return {
    model, strategy: options.strategy, profile: options.profile,
    candidates: unique.map((x) => {
      const id = routeEntryKey(x.provider.id, model, x.route);
      const item = ranked.find((r) => routeEntryKey(r.provider.id, model, r.route) === id);
      const stats = item?.stats || health?.stats?.(x.provider.id, model, upstreamKey(model, x.route)) || {};
      return {
        provider_id: x.provider.id, provider_name: x.provider.name || x.provider.id,
        upstream_model: routeUpstream(model, x.route), priority: x.route.priority ?? 999,
        available: availableIds.has(id), selected: id === selectedId,
        rank: order.has(id) ? order.get(id) + 1 : null,
        score: item?.score ?? null, safety_score: item?.safety_score ?? 0,
        attempts: attemptsOf(stats), successes: Number(stats.successes) || 0,
        failures: Number(stats.failures) || 0, ewma_latency_ms: stats.ewma_latency_ms ?? null,
        ewma_cost_usd: stats.ewma_cost_usd ?? null,
        selection_reason: item?.selection_reason || (actual && routeEntryKey(actual.provider.id, model, actual.route) === id
          ? (actual.selection_reason || '所有候选均在冷却中：选择最早恢复的 provider') : '当前不可用'),
      };
    }),
  };
}

export const routePreview = previewRoute;
export const previewCandidates = previewRoute;

export function upstreamRequestPath(provider) {
  const base = (provider.base_url || '').replace(/\/+$/, '');
  switch (provider.type) {
    case 'openai-chat': return base + (provider.paths?.chat || '/chat/completions');
    case 'openai-responses': return base + (provider.paths?.responses || '/responses');
    case 'anthropic-messages':
      if (provider.paths?.messages) return base + provider.paths.messages;
      return base + (base.endsWith('/v1') ? '/messages' : '/v1/messages');
    default: throw new Error(`未知 provider type: ${provider.type}`);
  }
}
