import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { HealthStore } from '../server/src/core/health.js';
import { pickCandidates } from '../server/src/core/router.js';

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

test('恢复时区分未采样和实测零值，成本优先选路不变', (t) => {
  const file = tempFile();
  t.after(() => fs.rmSync(path.dirname(file), { recursive: true, force: true }));
  const first = new HealthStore({ persistPath: file });
  first.recordSuccess('paid', 'm1');
  first.recordSuccess('cheap', 'm1', { cost_usd: 0.01 });
  first.recordSuccess('paid', 'm2', { duration_ms: 0, cost_usd: 0 });
  assert.equal(first.flush(), true);

  const second = new HealthStore({ persistPath: file });
  assert.equal(second.load(), 3);
  const missing = second.stats('paid', 'm1');
  const zero = second.stats('paid', 'm2');
  assert.equal(missing.ewma_latency_ms, null);
  assert.equal(missing.ewma_cost_usd, null);
  assert.equal(missing.last_cost_usd, null);
  assert.equal(zero.ewma_latency_ms, 0);
  assert.equal(zero.ewma_cost_usd, 0);
  assert.equal(zero.last_cost_usd, 0);

  const cfg = {
    gateway: { routing_strategy: 'adaptive', routing_profile: 'cost' },
    providers: [{ id: 'paid', cost_usd: 0.05 }, { id: 'cheap', cost_usd: 0.01 }],
    routes: { m1: [{ provider_id: 'paid', priority: 1 }, { provider_id: 'cheap', priority: 2 }] },
  };
  const order = (store) => pickCandidates(cfg, store, 'm1').map((x) => x.provider.id);
  assert.deepEqual(order(first), ['cheap', 'paid']);
  assert.deepEqual(order(second), order(first));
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

test('同 provider 不同 upstream 健康记录落盘后仍独立，旧条目格式不变', () => {
  const file = tempFile();
  const now = Date.now();
  const first = new HealthStore({ persistPath: file, persistDebounceMs: 0, failureThreshold: 1, now: () => now });
  first.recordFailure('p', 'group', 'network', {}, false, 'model-a');
  first.recordSuccess('p', 'group', { duration_ms: 10 }, 'model-b');
  first.recordSuccess('legacy', 'group', { duration_ms: 20 });
  assert.equal(first.flush(), true);

  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  const legacy = raw.entries.find((entry) => entry.provider_id === 'legacy');
  assert.equal(Object.hasOwn(legacy, 'upstream_model'), false);
  const second = new HealthStore({ persistPath: file, persistDebounceMs: 0, now: () => now + 1 });
  assert.equal(second.load(), 3);
  assert.equal(second.stats('p', 'group', 'model-a').failures, 1);
  assert.equal(second.stats('p', 'group', 'model-b').successes, 1);
  assert.equal(second.stats('legacy', 'group').successes, 1);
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
