import { test } from 'node:test';
import { HealthStore } from '../server/src/core/health.js';
import assert from 'node:assert/strict';

// 豁免冷却是「先观察不自动切走」的显式开关：失败次数照记（观测不断），
// 但不置冷却截止时间，isAvailable 始终返回 true。用户明确要它留在候选里。
test('cooldown_disabled：失败计数照记但不进入冷却', () => {
  const h = new HealthStore({ cooldownErrorMs: 60000, failureThreshold: 2 });
  // 阈值 2，豁免开启
  h.recordFailure('p1', 'm1', 'timeout', { duration_ms: 100 }, true);
  h.recordFailure('p1', 'm1', 'timeout', { duration_ms: 100 }, true);
  h.recordFailure('p1', 'm1', 'timeout', { duration_ms: 100 }, true);
  const s = h.stats('p1', 'm1');
  assert.equal(s.consecutive_failures, 3, '失败次数必须累计');
  assert.equal(s.failures, 3);
  assert.equal(s.cooldown_until, 0, '豁免时不能置冷却截止时间');
  assert.equal(h.isAvailable('p1', 'm1'), true, '豁免条目必须始终可用');
});

test('未豁免时正常冷却（回归保护）', () => {
  const h = new HealthStore({ cooldownErrorMs: 60000, failureThreshold: 2 });
  h.recordFailure('p1', 'm1', 'timeout', { duration_ms: 100 }, false);
  h.recordFailure('p1', 'm1', 'timeout', { duration_ms: 100 }, false);
  const s = h.stats('p1', 'm1');
  assert.equal(s.consecutive_failures, 2);
  assert.ok(s.cooldown_until > 0, '未豁免时达到阈值必须进入冷却');
  assert.equal(h.isAvailable('p1', 'm1'), false);
});

test('豁免标记可通过 markCooldownDisabled 开关切换', () => {
  const h = new HealthStore({ cooldownErrorMs: 60000, failureThreshold: 1 });
  // 先不豁免，失败一次进入冷却（阈值 1）
  h.recordFailure('p1', 'm1', 'timeout', {}, false);
  assert.equal(h.isAvailable('p1', 'm1'), false);
  // 事后开启豁免：已存在的冷却状态要立刻失效
  h.markCooldownDisabled('p1', 'm1', true);
  assert.equal(h.isAvailable('p1', 'm1'), true, '事后豁免必须立刻解除冷却');
  assert.equal(h.isCooldownDisabled('p1', 'm1'), true);
  // 关掉豁免，恢复冷却语义
  h.markCooldownDisabled('p1', 'm1', false);
  assert.equal(h.isAvailable('p1', 'm1'), false, '关闭豁免后冷却状态必须恢复');
  assert.equal(h.isCooldownDisabled('p1', 'm1'), false);
});

test('快照带 cooldown_disabled 字段供前端显示', () => {
  const h = new HealthStore({ cooldownErrorMs: 60000, failureThreshold: 1 });
  h.markCooldownDisabled('p1', 'm1', true);
  const snap = h.snapshot().find((e) => e.provider_id === 'p1' && e.model === 'm1');
  assert.ok(snap, '快照必须包含该条目');
  assert.equal(snap.cooldown_disabled, true);
});
