import test from 'node:test';
import assert from 'node:assert/strict';
import { describeHealth, isRoutable, formatHealthSpan } from '../ui/src/healthState.js';

// 这一层是把后端 state() 翻译成人话。之前路由页只看 available，导致
// 「连续失败 22 次但冷却已过期」被画成绿色可用，和观测页的「告警 22/3」矛盾。
const now = 1_700_000_000_000;

test('没有记录 = 未测试，不能当成可用', () => {
  assert.deepEqual(describeHealth(undefined, now), { className: 'unknown', label: '未测试' });
});

test('state=ok 显示可用', () => {
  const h = describeHealth({ state: 'ok', available: true, consecutive_failures: 0 }, now);
  assert.equal(h.className, 'ok');
  assert.equal(h.label, '可用');
});

test('连续失败但未冷却 = degraded，必须和可用区分开', () => {
  const h = describeHealth({ state: 'degraded', available: true, consecutive_failures: 22 }, now);
  assert.equal(h.className, 'degraded');
  assert.equal(h.label, '连续失败 22 次');
});

test('冷却显示剩余时间，单位按量级切换', () => {
  assert.equal(describeHealth({ state: 'cooling', cooldown_until: now + 45_000 }, now).label, '冷却 45s');
  assert.equal(describeHealth({ state: 'cooling', cooldown_until: now + 300_000 }, now).label, '冷却 5m');
  // 冷却已过期还标 cooling：不显示负数秒，退化成「冷却」也比「冷却 -3s」强
  assert.equal(describeHealth({ state: 'cooling', cooldown_until: now - 3_000 }, now).label, '冷却');
});

test('provider 级熔断单独成态，并带剩余时间', () => {
  const h = describeHealth({ state: 'blocked', available: false, provider_blocked_until: now + 1_800_000 }, now);
  assert.equal(h.className, 'blocked');
  assert.equal(h.label, '鉴权熔断 30m');
  // 老快照没有 provider_blocked_until：至少给出结论，不显示 0s
  assert.equal(describeHealth({ state: 'blocked' }, now).label, '鉴权熔断');
});

test('兼容没有 state 的老快照：按 available 推断', () => {
  assert.equal(describeHealth({ available: true }, now).className, 'ok');
  assert.equal(describeHealth({ available: false, cooldown_until: now + 60_000 }, now).className, 'cooling');
});

test('冷却与熔断不可路由，degraded 仍可路由', () => {
  assert.equal(isRoutable('ok'), true);
  assert.equal(isRoutable('unknown'), true);
  assert.equal(isRoutable('degraded'), true);
  assert.equal(isRoutable('cooling'), false);
  assert.equal(isRoutable('blocked'), false);
});

test('时长格式化', () => {
  assert.equal(formatHealthSpan(9), '9s');
  assert.equal(formatHealthSpan(60), '1m');
  assert.equal(formatHealthSpan(3_600), '1h');
  assert.equal(formatHealthSpan(3_900), '1h5m');
  assert.equal(formatHealthSpan(-5), '0s');
});
