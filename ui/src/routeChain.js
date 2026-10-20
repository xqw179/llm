// 模型卡收起态的路由链摘要：一行里要同时回答「挂了几个站、谁在扛量、还能不能打出去」。
// 无 DOM 依赖，tests/routeChain.test.js 可直接跑。
//
// 三条口径和路由实际行为对齐：
//   1. 首选 = 第一条「已启用且 provider 还在」的条目。provider 被删掉的遗留条目
//      留在配置里但请求永远不会落到它，不能当首选。
//   2. 未测试（unknown）算可用：健康表里没有记录只代表没打过，不代表不可用。
//      只有冷却（cooling）才是此刻打不出去。
//   3. 空路由不算「无可路由」——那是「没挂载」，是另一种空态，由卡片单独表达。
export function summarizeRouteChain(list, providers, healthOf) {
  const known = new Set(providers.map((p) => p.id));
  const items = list.map((r) => {
    const gone = !known.has(r.provider_id);
    return {
      provider_id: r.provider_id,
      enabled: r.enabled !== false,
      gone,
      health: gone ? { className: 'unknown', label: 'provider 已删除' } : healthOf(r.provider_id),
    };
  });
  const first = items.find((i) => i.enabled && !i.gone);
  const usable = items.filter((i) => i.enabled && !i.gone && i.health.className !== 'cooling').length;
  return {
    items,
    active: first ? first.provider_id : null,
    usable,
    allBlocked: items.length > 0 && usable === 0,
  };
}
