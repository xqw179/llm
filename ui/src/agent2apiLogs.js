// Agent2API 页的纯展示函数。
//
// 单独拆出来是为了能被 node --test 直接 import —— 页面组件依赖 React 与浏览器
// 环境，跑不了单测；而这些「时间怎么显示、徽章什么颜色」的判断最容易写错
// （时区、负数、null、未知枚举），恰恰最值得测。

const LEVEL_TONE = { error: 'err', warn: 'warn', info: 'muted', debug: 'muted' };
const LEVEL_LABEL = { error: '错误', warn: '警告', info: '信息', debug: '调试' };

/** 日志级别 → 徽章色调；未知级别一律走中性，不冒充错误。 */
export function levelTone(level) {
  return LEVEL_TONE[level] || 'muted';
}

/** 日志级别 → 中文标签；未知级别原样返回（空值给「—」）。 */
export function levelLabel(level) {
  if (!level) return '—';
  return LEVEL_LABEL[level] || String(level);
}

/**
 * 相对时间：日志表里「3 分钟前」比绝对时间更容易扫。
 * `now` 可注入，测试不依赖真实时钟。时钟回拨（diff < 0）按「刚刚」处理，
 * 不显示负分钟数。
 */
export function fmtAgo(ms, now = Date.now()) {
  if (!ms) return '';
  const diff = Number(now) - Number(ms);
  if (!Number.isFinite(diff)) return '';
  if (diff <= 0) return '刚刚';
  const min = Math.floor(diff / 60000);
  if (min < 1) return '刚刚';
  if (min < 60) return `${min} 分钟前`;
  const hour = Math.floor(min / 60);
  if (hour < 24) return `${hour} 小时前`;
  return `${Math.floor(hour / 24)} 天前`;
}

/**
 * 到期还剩多久。tone 只用于徽章配色：3 天内/6 小时内算 warn，
 * 已过期算 err（调用方据此上红色）。
 */
export function expiryHint(ms, now = Date.now()) {
  if (!ms) return null;
  const left = Number(ms) - Number(now);
  if (!Number.isFinite(left)) return null;
  if (left <= 0) return { tone: 'err', text: '已过期' };
  const days = Math.floor(left / 86400000);
  const hours = Math.floor((left % 86400000) / 3600000);
  if (days >= 1) return { tone: days <= 3 ? 'warn' : 'ok', text: `还剩 ${days} 天` };
  return { tone: hours <= 6 ? 'warn' : 'ok', text: `还剩 ${hours} 小时` };
}

/**
 * 签到台账一行 → 徽章。
 *
 * 三态而不是两态：`outcome === 'already'` 是「今天早就签过了」，属于正常
 * 幂等结果，不该跟真失败一样标红 —— 那会让人以为签到一直坏着。
 */
export function checkinBadge(record) {
  const item = record || {};
  if (!item.ok) return { tone: 'err', label: '失败' };
  if (item.outcome === 'already') return { tone: 'muted', label: '已签到' };
  return { tone: 'ok', label: '成功' };
}

/**
 * 本地数一遍各级别条数。上游 `/api/logs/stats` 给的是全量统计，
 * 而表格里是筛选后的子集 —— 页头要显示「这一屏里有几条错误」时用这个。
 */
export function summarizeLevels(entries) {
  const out = { error: 0, warn: 0, info: 0, debug: 0, other: 0 };
  for (const item of entries || []) {
    const level = item?.level;
    if (Object.prototype.hasOwnProperty.call(out, level) && level !== 'other') out[level] += 1;
    else out.other += 1;
  }
  return out;
}

/**
 * 签到结果的整批口径 → 徽章文案。
 *
 * 服务端已经给了一句 message，这里只兜底「服务端没给」或「结果比预期怪」的情况，
 * 保证按钮旁边永远有个能读的结论，而不是一片空白。
 */
export function summarizeCheckinResult(result) {
  const item = result || {};
  if (item.message) return item.message;
  if (item.alreadyCheckedIn) return '今天已签到';
  if (item.ok) return '签到成功';
  return '签到失败';
}

/** 账号行上的「最近签到」文案：从没签到过要和「刚签到」区分开。 */
export function checkinAtLabel(ms, now = Date.now()) {
  if (!ms) return { text: '从未', hint: '' };
  const d = new Date(Number(ms));
  if (Number.isNaN(d.getTime())) return { text: '从未', hint: '' };
  return { text: d.toLocaleString(), hint: fmtAgo(ms, now) };
}
