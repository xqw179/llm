import test from 'node:test';
import assert from 'node:assert/strict';
import {
  checkinAtLabel, checkinBadge, expiryHint, fmtAgo, levelLabel, levelTone,
  summarizeCheckinResult, summarizeLevels,
} from '../ui/src/agent2apiLogs.js';

// 这些函数决定「界面说的是不是实话」：相对时间算错会让人误判故障新鲜度，
// 签到三态混成两态会把「早就签过」显示成失败。全部注入 now，不依赖真实时钟。

const NOW = 1793000000000; // 固定基准，避免跨秒/跨天抖动

test('fmtAgo 分档：刚刚 / 分钟 / 小时 / 天', () => {
  assert.equal(fmtAgo(NOW - 30 * 1000, NOW), '刚刚');
  assert.equal(fmtAgo(NOW - 5 * 60 * 1000, NOW), '5 分钟前');
  assert.equal(fmtAgo(NOW - 3 * 3600 * 1000, NOW), '3 小时前');
  assert.equal(fmtAgo(NOW - 2 * 86400 * 1000, NOW), '2 天前');
  // 时钟回拨（上游 ts 比本机快）不能显示「-1 分钟前」
  assert.equal(fmtAgo(NOW + 5000, NOW), '刚刚');
  // 空值给空串，而不是 NaN
  assert.equal(fmtAgo(null, NOW), '');
  assert.equal(fmtAgo(undefined, NOW), '');
});

test('expiryHint 只在快到期时告警', () => {
  assert.deepEqual(expiryHint(NOW - 1000, NOW), { tone: 'err', text: '已过期' });
  assert.deepEqual(expiryHint(NOW + 2 * 86400 * 1000, NOW), { tone: 'warn', text: '还剩 2 天' });
  assert.deepEqual(expiryHint(NOW + 10 * 86400 * 1000, NOW), { tone: 'ok', text: '还剩 10 天' });
  assert.deepEqual(expiryHint(NOW + 3 * 3600 * 1000, NOW), { tone: 'warn', text: '还剩 3 小时' });
  assert.deepEqual(expiryHint(NOW + 20 * 3600 * 1000, NOW), { tone: 'ok', text: '还剩 20 小时' });
  assert.equal(expiryHint(0, NOW), null, '没有到期时间就不该编一个');
});

test('checkinBadge 区分成功 / 已签到 / 失败三态', () => {
  assert.deepEqual(checkinBadge({ ok: true, outcome: 'success' }), { tone: 'ok', label: '成功' });
  // 「今天已签到」是正常幂等结果，标中性不标红 —— 标红会让人以为签到一直坏着
  assert.deepEqual(checkinBadge({ ok: true, outcome: 'already' }), { tone: 'muted', label: '已签到' });
  assert.deepEqual(checkinBadge({ ok: false, outcome: 'failed' }), { tone: 'err', label: '失败' });
  assert.deepEqual(checkinBadge(null), { tone: 'err', label: '失败' });
});

test('summarizeLevels 数得清各级别，未知级别归 other', () => {
  const out = summarizeLevels([
    { level: 'error' }, { level: 'error' }, { level: 'warn' },
    { level: 'info' }, { level: 'debug' }, { level: 'trace' }, {},
  ]);
  assert.deepEqual(out, { error: 2, warn: 1, info: 1, debug: 1, other: 2 });
  assert.deepEqual(summarizeLevels([]), { error: 0, warn: 0, info: 0, debug: 0, other: 0 });
});

test('levelTone / levelLabel 不给未知级别编造含义', () => {
  assert.equal(levelTone('error'), 'err');
  assert.equal(levelTone('warn'), 'warn');
  assert.equal(levelTone('info'), 'muted');
  // 上游以后加了新级别，界面不能把它涂成红色假警报
  assert.equal(levelTone('fatal'), 'muted');
  assert.equal(levelLabel('error'), '错误');
  assert.equal(levelLabel('fatal'), 'fatal');
  assert.equal(levelLabel(''), '—');
});

test('summarizeCheckinResult 永远给得出一个结论', () => {
  assert.equal(summarizeCheckinResult({ ok: true, message: '签到完成：1/1 个账号' }), '签到完成：1/1 个账号');
  assert.equal(summarizeCheckinResult({ ok: true }), '签到成功');
  assert.equal(summarizeCheckinResult({ ok: false, alreadyCheckedIn: true }), '今天已签到');
  assert.equal(summarizeCheckinResult({ ok: false }), '签到失败');
  assert.equal(summarizeCheckinResult(null), '签到失败');
});

test('checkinAtLabel 把「从未签到」和「刚签到」分开', () => {
  assert.deepEqual(checkinAtLabel(0, NOW), { text: '从未', hint: '' });
  assert.deepEqual(checkinAtLabel(null, NOW), { text: '从未', hint: '' });
  const hit = checkinAtLabel(NOW - 60 * 1000, NOW);
  assert.equal(hit.hint, '1 分钟前');
  assert.equal(typeof hit.text, 'string');
  assert.notEqual(hit.text, '从未');
});
