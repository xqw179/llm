import { summarizeRouteChain } from './routeChain.js';

// 模型卡的排序口径：先按「要不要动手」，组内再按名字。
//
// 原来纯字母序。于是 15 个模型里「打不出去」的和「候选全在失败」的散落在列表
// 中段，只能靠逐个扫红标去找——管理页的第一屏本该回答「现在哪里坏了」，而不是
// 「字母 A 到 Z」。健康的那批仍然按字母排，所以按名找模型的手感没变。
//
// 分档（数越小越靠前）：
//   0 无可路由   —— 挂了路由，但此刻一条都发不出去（全禁用/全冷却/全熔断）
//   1 候选全在失败 —— 发得出去，但每一条都在连续失败，实际调用大概率失败
//   2 正常
//   3 未挂载     —— 没有路由，是配置待补而不是故障，排最后免得挤占故障位

export const BUCKET = {
  NO_ROUTE: 0,
  AT_RISK: 1,
  OK: 2,
  UNMOUNTED: 3,
};

// 「需要处理」只算 0 和 1：未挂载的模型不接流量，坏不了任何请求。
const PROBLEM_BUCKETS = new Set([BUCKET.NO_ROUTE, BUCKET.AT_RISK]);

export function bucketOf(chain, mounted) {
  if (!mounted) return BUCKET.UNMOUNTED;
  if (chain.usable === 0) return BUCKET.NO_ROUTE;
  if (chain.atRisk) return BUCKET.AT_RISK;
  return BUCKET.OK;
}

// 一次算完排序与分档：调用方既要按风险排，又要数「几个需要处理」、按标记过滤，
// 分开算会把同一份 health 遍历三遍，也容易出现口径不一致。
export function rankModels(models, routes, providers, healthInfo) {
  const rows = models.map((model) => {
    const list = routes[model] || [];
    const chain = summarizeRouteChain(
      list,
      providers,
      (providerId, upstreamModel) => healthInfo(model, providerId, upstreamModel),
      model,
    );
    return { model, chain, bucket: bucketOf(chain, list.length > 0) };
  });
  // 稳定：同档内保持字母序，用户对「健康那批」的位置记忆不会被打乱
  rows.sort((a, b) => a.bucket - b.bucket || a.model.localeCompare(b.model));
  return rows;
}

export function isProblem(bucket) {
  return PROBLEM_BUCKETS.has(bucket);
}

export function countProblems(rows) {
  return rows.filter((r) => isProblem(r.bucket)).length;
}
