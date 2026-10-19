// 运维闭环的两个"体检"结果：失败率告警与路由冗余。
// 放在独立模块里，是因为 /api/overview（面板首页）和 /api/diagnostics（离线
// 诊断包）必须给出同一套结论——两处各算一遍迟早会分叉，排障时最难解释的就是
// "面板说没事、诊断包说有事"。

// 低于这个样本量不报警：1 次失败 1 次成功就是 50%，纯噪声。
export const ALERT_MIN_SAMPLES = 10;
// 失败率达到这个比例才提示。上游偶发 5xx 很常见，20% 是"明显不对"的起点。
export const ALERT_FAILURE_RATE = 0.2;

/**
 * 按 (provider, model) 汇总健康快照，返回仍然挂在路由上的高失败率组合。
 * 已经下线的模型不参与——那是历史垃圾，不是当前风险。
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
    if (!Array.isArray(route) || !route.some((item) => item?.provider_id === entry.provider_id)) continue;
    alerts.push({
      model: entry.model,
      provider_id: entry.provider_id,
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
    if (usable.length === 0) none.push(model);
    else if (usable.length === 1) {
      single.push({ model, provider_id: usable[0].provider_id, provider_name: providerById.get(usable[0].provider_id).name || usable[0].provider_id });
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
