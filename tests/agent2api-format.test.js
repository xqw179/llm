import test from 'node:test';
import assert from 'node:assert/strict';
import { fmtClock, fmtNum, fmtPct, fmtTime } from '../ui/src/agent2apiFormat.js';

// 这些函数原本贴在 Agent2ApiPage 文件顶部，弹窗拆出去后必须共用一份，
// 否则页面和弹窗对同一个时间戳会显示成两种样子。

test('fmtTime：0/空/null 给破折号，而不是 1970 年', () => {
  assert.equal(fmtTime(0), '—');
  assert.equal(fmtTime(null), '—');
  assert.equal(fmtTime(undefined), '—');
  assert.equal(fmtTime(''), '—');
  assert.equal(fmtTime('not-a-date'), '—');
  assert.notEqual(fmtTime(1793000000000), '—');
});

test('fmtClock：只要时分秒，跨天不夹带日期', () => {
  const at = new Date(2026, 9, 26, 9, 5, 7).getTime();
  const text = fmtClock(at);
  assert.equal(/\d{1,2}:\d{2}:\d{2}/.test(text), true, `实际：${text}`);
  assert.equal(text.includes('2026'), false, `不该带年份：${text}`);
  assert.equal(fmtClock(0), '—');
});

test('fmtNum：千位/百万位缩写，非法值不炸', () => {
  assert.equal(fmtNum(0), '0');
  assert.equal(fmtNum(999), '999');
  assert.equal(fmtNum(1500), '1.5k');
  assert.equal(fmtNum(2_400_000), '2.40M');
  assert.equal(fmtNum('abc'), '—');
  assert.equal(fmtNum(undefined), '—');
});

test('fmtPct：0~1 小数转百分数', () => {
  assert.equal(fmtPct(0), '0.0%');
  assert.equal(fmtPct(0.834), '83.4%');
  assert.equal(fmtPct(null), '—');
});
