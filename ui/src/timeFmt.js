// 日志时间展示：今天只显示时分秒，跨天补日期，消除"09:30:01 是哪天"的歧义。
export function fmtLogTime(at) {
  const d = new Date(at);
  if (Number.isNaN(d.getTime())) return '-';
  const sameDay = new Date().toDateString() === d.toDateString();
  if (sameDay) return d.toLocaleTimeString();
  return d.toLocaleString([], { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });
}
