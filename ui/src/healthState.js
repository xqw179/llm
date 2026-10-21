// 健康胶囊的文案与颜色，口径只认后端 health.state()：
// blocked > cooling > degraded > ok。
//
// 这里曾经只有一个判断：available。但 available 回答的是「此刻冷却有没有
// 挡住它」，不是「最近打不打得通」。于是「连续失败 22 次、冷却已过期」的条目
// 在路由页被画成绿色「可用」，而观测页同一份数据写的是「告警 22/3」——
// 两个页面对同一个模型给出相反结论，比缺功能更容易误导。

export function formatHealthSpan(seconds) {
  const s = Math.max(0, Math.ceil(seconds));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.ceil(s / 60)}m`;
  const h = Math.floor(s / 3600);
  const m = Math.round((s % 3600) / 60);
  return m > 0 ? `${h}h${m}m` : `${h}h`;
}

export function describeHealth(entry, now = Date.now()) {
  if (!entry) return { className: 'unknown', label: '未测试' };
  // 兼容老快照：没有 state 字段时按 available 推断，至少不会比原来更错
  const state = entry.state || (entry.available ? 'ok' : 'cooling');

  if (state === 'blocked') {
    const left = Math.max(0, Math.ceil(((entry.provider_blocked_until || 0) - now) / 1000));
    return { className: 'blocked', label: left > 0 ? `鉴权熔断 ${formatHealthSpan(left)}` : '鉴权熔断' };
  }
  if (state === 'cooling') {
    const left = Math.max(0, Math.ceil(((entry.cooldown_until || 0) - now) / 1000));
    return { className: 'cooling', label: left > 0 ? `冷却 ${formatHealthSpan(left)}` : '冷却' };
  }
  if (state === 'degraded') {
    const n = Number(entry.consecutive_failures) || 0;
    return { className: 'degraded', label: n > 0 ? `连续失败 ${n} 次` : '不稳定' };
  }
  return { className: 'ok', label: '可用' };
}

// 请求此刻还能不能落到这条路由上。router 在冷却和 provider 级熔断期间都会跳过，
// 所以这两个状态不算「可用候选」——否则会得出「还有两个候选」的假结论。
export function isRoutable(className) {
  return className !== 'cooling' && className !== 'blocked';
}
