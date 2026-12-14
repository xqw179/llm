// 运维闭环的两个"体检"结果：失败率告警与路由冗余。
// 放在独立模块里，是因为 /api/overview（面板首页）和 /api/diagnostics（离线
// 诊断包）必须给出同一套结论——两处各算一遍迟早会分叉，排障时最难解释的就是
// "面板说没事、诊断包说有事"。

import { routeUpstream } from './router.js';

// 低于这个样本量不报警：1 次失败 1 次成功就是 50%，纯噪声。
export const ALERT_MIN_SAMPLES = 10;
// 失败率达到这个比例才提示。上游偶发 5xx 很常见，20% 是"明显不对"的起点。
export const ALERT_FAILURE_RATE = 0.2;

/**
 * 健康条目实际对应的上游模型名。
 *
 * 健康快照的身份是「站点 + 实际发往上游的模型名」。旧版本落盘、以及没配
 * upstream_model 的条目没有这个字段，按 base key 语义视为与网关模型同名。
 */
export function healthUpstream(entry, model = entry?.model) {
  const upstream = typeof entry?.upstream_model === 'string' ? entry.upstream_model.trim() : '';
  return upstream || model;
}

/**
 * 健康条目是否仍对应某条现役路由。
 *
 * 必须精确到上游：同一站点可以挂多个 upstream_model，只看 provider_id 会让
 * 「另一个上游留下的失败记录」冒充当前条目的风险，也会让已被改成别的上游的
 * 遗留记录永远报警。
 */
export function healthEntryMatchesRoute(entry, routeList, model = entry?.model) {
  const upstream = healthUpstream(entry, model);
  return (Array.isArray(routeList) ? routeList : []).some((item) => item
    && item.provider_id === entry?.provider_id
    && routeUpstream(model, item) === upstream);
}

/**
 * 按 (provider, upstream_model, model) 汇总健康快照，返回仍然挂在路由上的
 * 高失败率组合。已经下线的模型 / 已改掉的上游不参与——那是历史垃圾，不是
 * 当前风险。
 */
export function healthAlerts(snapshot, routes = {}) {
  const alerts = [];
  for (const entry of Array.isArray(snapshot) ? snapshot : []) {
    const successes = Number(entry?.successes) || 0;
    const failures = Number(entry?.failures) || 0;
    const attempts = successes + failures;
    if (attempts < ALERT_MIN_SAMPLES) continue;
    const rate = failures / attempts;
    if (rate < ALERT_FAILURE_RATE) continue;
    const route = routes[entry.model];
    // 条目的上游模型被改掉或移除后，旧的健康记录成了孤儿，不再算当前风险。
    // 遗留 base key（没有 upstream_model）同样要精确匹配：只有仍有一条
    // upstream 与网关模型 ID 相同的路由时它才代表现役条目。
    if (!healthEntryMatchesRoute(entry, route)) continue;
    alerts.push({
      model: entry.model,
      provider_id: entry.provider_id,
      upstream_model: entry.upstream_model || null,
      attempts,
      failures,
      failure_rate: Number(rate.toFixed(4)),
      last_error: entry.last_error || null,
      state: entry.state,
      cooldown_until: entry.cooldown_until || 0,
      last_failure_at: entry.last_failure_at || null,
    });
  }
  return alerts.sort((a, b) => b.failure_rate - a.failure_rate || b.attempts - a.attempts);
}

/**
 * 路由冗余：只统计真正可用的候选（route.enabled 且 provider.enabled）。
 *
 * 候选按 **distinct provider** 计，而不是路由条数：同一站点挂两个
 * upstream_model 只是两条上游模型映射，key 与站点仍是同一个，站点故障时
 * 两条一起不可用，并没有真正的故障转移能力。
 *
 * 单候选意味着这个模型没有故障转移能力；零候选意味着它现在根本不可用，
 * 两者要分开报——前者是风险，后者已经是故障。
 */
export function routeRedundancy(cfg) {
  const providers = Array.isArray(cfg?.providers) ? cfg.providers : [];
  const providerById = new Map(providers.map((p) => [p.id, p]));
  const single = [];
  const none = [];
  for (const [model, list] of Object.entries(cfg?.routes || {})) {
    const usable = (Array.isArray(list) ? list : []).filter((entry) => entry
      && entry.enabled !== false
      && providerById.has(entry.provider_id)
      && providerById.get(entry.provider_id).enabled !== false);
    const providerIds = [...new Set(usable.map((entry) => entry.provider_id))];
    if (providerIds.length === 0) none.push(model);
    else if (providerIds.length === 1) {
      const providerId = providerIds[0];
      single.push({
        model,
        provider_id: providerId,
        provider_name: providerById.get(providerId).name || providerId,
        provider_ids: providerIds,
        route_count: usable.length,
        upstream_models: [...new Set(usable.map((entry) => routeUpstream(model, entry)))],
      });
    }
  }
  const byModel = (a, b) => a.model.localeCompare(b.model);
  return {
    single_candidate_models: single.sort(byModel),
    models_without_candidates: none.sort(),
    single_candidate_count: single.length,
    unavailable_count: none.length,
  };
}
