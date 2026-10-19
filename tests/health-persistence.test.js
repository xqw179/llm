import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { HealthStore } from '../server/src/core/health.js';

function tempFile() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'llgw-health-persist-'));
  return path.join(dir, 'health.json');
}

test('健康状态落盘后新实例能恢复计数与未到期冷却', () => {
  const file = tempFile();
  const first = new HealthStore({ persistPath: file, persistDebounceMs: 0, cooldownErrorMs: 60000 });
  for (let i = 0; i < 4; i += 1) first.recordFailure('p1', 'm1', 'network', { duration_ms: 100 });
  first.recordSuccess('p2', 'm1', { duration_ms: 250 });
  assert.equal(first.flush(), true);
  assert.ok(fs.existsSync(file));

  const second = new HealthStore({ persistPath: file, persistDebounceMs: 0, cooldownErrorMs: 60000 });
  const restored = second.load();
  assert.equal(restored, 2);
  const p1 = second.stats('p1', 'm1');
  assert.equal(p1.failures, 4);
  assert.equal(p1.last_error, 'network');
  assert.ok(p1.cooldown_until > Date.now(), '未到期冷却要一起恢复');
  assert.equal(second.isAvailable('p1', 'm1'), false);
  assert.equal(second.stats('p2', 'm1').successes, 1);
});

test('过期条目与已到期冷却在恢复时被丢弃', () => {
  const file = tempFile();
  const now = Date.now();
  fs.writeFileSync(file, JSON.stringify({
    format: 'llm-local-health-v1',
    saved_at: now,
    entries: [
      { provider_id: 'old', model: 'm1', successes: 5, failures: 5, last_failure_at: now - 30 * 24 * 3600 * 1000, cooldown_until: now - 1 },
      { provider_id: 'fresh', model: 'm1', successes: 1, failures: 1, last_failure_at: now - 1000, cooldown_until: now - 5000 },
    ],
  }));
  const store = new HealthStore({ persistPath: file, persistDebounceMs: 0 });
  assert.equal(store.load(), 1, '只保留最近有活动的条目');
  assert.equal(store.stats('old', 'm1').successes, 0);
  // 冷却已过期：归零，避免出现 available=false 但时间戳在过去的矛盾状态
  assert.equal(store.stats('fresh', 'm1').cooldown_until, 0);
  assert.equal(store.isAvailable('fresh', 'm1'), true);
});

test('损坏的落盘文件不影响启动', () => {
  const file = tempFile();
  fs.writeFileSync(file, '{"entries":[{"provider_id":');
  const store = new HealthStore({ persistPath: file, persistDebounceMs: 0 });
  assert.equal(store.load(), 0);
  assert.equal(store.snapshot().length, 0);
});

test('无 persistPath 时纯内存，不写盘', () => {
  const store = new HealthStore();
  store.recordFailure('p1', 'm1', 'network');
  assert.equal(store.flush(), false);
});
