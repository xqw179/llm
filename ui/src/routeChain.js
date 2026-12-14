import { isRoutable } from './healthState.js';
import { normalizeUpstreamModel } from './routeIdentity.js';

// 模型卡收起态的路由链摘要：一行里要同时回答「挂了几个站、谁在扛量、还能不能打出去」。
// 无 DOM 依赖，tests/routeChain.test.js 可直接跑。
//
// 四条口径和路由实际行为对齐：
//   1. 首选 = 第一条「已启用且 provider 还在」的条目。provider 被删掉的遗留条目
//      留在配置里但请求永远不会落到它，不能当首选。
//   2. 未测试（unknown）算可用：健康表里没有记录只代表没打过，不代表不可用。
//      只有冷却（cooling）和 provider 级熔断（blocked）才是此刻打不出去。
//   3. 空路由不算「无可路由」——那是「没挂载」，是另一种空态，由卡片单独表达。
//   4. usable 只说「能不能发出去」，不说「发出去会不会成」。degraded（连续失败
//      但尚未冷却）照样能发，所以单独计数：全部候选都在连续失败时给 atRisk，
//      这是「绿灯但一直在挂」的唯一可见信号。
//
// 同一站点可能挂多个上游模型（同一个 provider_id 出现多次）：items 带 key
// （provider + upstream），active 仍是 provider_id 以便旧调用方/样式沿用，
// 但「哪一条是首选」要看 activeKey。
export function summarizeRouteChain(list, providers, healthOf, model = '') {
  const known = new Set(providers.map((p) => p.id));
  const items = list.map((r) => {
    const gone = !known.has(r.provider_id);
    const upstream = normalizeUpstreamModel(model, r.upstream_model);
    return {
      provider_id: r.provider_id,
      upstream_model: upstream,
      // 同 provider 多上游时唯一：provider::upstream
      key: `${r.provider_id}::${upstream}`,
      enabled: r.enabled !== false,
      gone,
      health: gone ? { className: 'unknown', label: 'provider 已删除' } : healthOf(r.provider_id, upstream || undefined),
    };
  });
  const first = items.find((i) => i.enabled && !i.gone);
  const live = items.filter((i) => i.enabled && !i.gone);
  const usable = live.filter((i) => isRoutable(i.health.className)).length;
  const healthy = live.filter((i) => i.health.className === 'ok').length;
  const degraded = live.filter((i) => i.health.className === 'degraded').length;
  return {
    items,
    active: first ? first.provider_id : null,
    activeKey: first ? first.key : null,
    usable,
    healthy,
    degraded,
    allBlocked: items.length > 0 && usable === 0,
    // 每一个还能发出去的候选都在连续失败：接口不会报「无可路由」，
    // 但请求大概率失败，比全冷却更难察觉。
    atRisk: usable > 0 && degraded === usable,
  };
}
