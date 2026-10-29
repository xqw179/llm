// Agent2API 页与诊断弹窗共用的数字/时间格式。
// 拆出来是因为这些函数原来散在页面文件顶部，弹窗一拆就要么复制要么跨文件导，
// 复制迟早两边显示不一致。

/** 完整日期时间；0/空给破折号（上游大量字段是 0 表示「没有」）。 */
export function fmtTime(ms) {
  if (!ms) return '—';
  const d = new Date(Number(ms));
  return Number.isNaN(d.getTime()) ? '—' : d.toLocaleString();
}

/** 只要时分秒，用在表格里（日期在 title 上）。 */
export function fmtClock(ms) {
  if (!ms) return '—';
  const d = new Date(Number(ms));
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleTimeString(undefined, { hour12: false });
}

/** 大数字缩写：请求量和 token 都是六七位，原样铺满表格读不出量级。 */
export function fmtNum(n) {
  if (!Number.isFinite(Number(n))) return '—';
  const v = Number(n);
  if (v >= 1e6) return `${(v / 1e6).toFixed(2)}M`;
  if (v >= 1e3) return `${(v / 1e3).toFixed(1)}k`;
  return String(v);
}

/** 上游给的是 0~1 的小数，不是百分数。 */
export function fmtPct(v) {
  // null/undefined 先挡掉：Number(null) 是 0，直接算会显示成「0.0%」，
  // 把「没有数据」说成「命中率为零」—— 缓存率这种指标这两者差别很大。
  if (v === null || v === undefined || v === '') return '—';
  return Number.isFinite(Number(v)) ? `${(Number(v) * 100).toFixed(1)}%` : '—';
}
