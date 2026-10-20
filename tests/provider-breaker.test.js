import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { HealthStore } from '../server/src/core/health.js';
import { pickCandidates } from '../server/src/core/router.js';

const MINUTE = 60 * 1000;

function tempFile() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'llgw-breaker-'));
  return path.join(dir, 'health.json');
}

function cfgTwoProviders() {
  return {
    providers: [
      { id: 'bad', name: 'bad', type: 'openai-chat', base_url: 'http://bad.local', enabled: true },
      { id: 'good', name: 'good', type: 'openai-chat', base_url: 'http://good.local', enabled: true },
    ],
    routes: { m1: [{ provider_id: 'bad', priority: 1 }, { provider_id: 'good', priority: 2 }] },
    gateway: { routing_strategy: 'priority' },
  };
}

test('鉴权熔断：首次只计数，第二次才锁整个 provider', () => {
  let now = 1000;
  const health = new HealthStore({ cooldownAuthMs: 5 * MINUTE, now: () => now });

  health.recordFailure('p', 'm1', 'auth_failed');
  assert.equal(health.isProviderBlocked('p'), false, '一次 403 可能只是 WAF，不该直接熔断');
  assert.equal(health.providerSnapshot()[0].auth_failures, 1);
  assert.equal(health.isAvailable('p', 'm1'), true);

  health.recordFailure('p', 'm1', 'auth_failed');
  assert.equal(health.isProviderBlocked('p'), true, '连续两次鉴权失败视为凭据确认失效');
  assert.equal(health.providerQuarantineUntil('p'), 1000 + 5 * MINUTE);
});

test('鉴权熔断是 provider 级的：同 provider 下未踩坑的模型也被拦', () => {
  const now = 5000;
  const health = new HealthStore({ cooldownAuthMs: 5 * MINUTE, now: () => now });
  // 只让 m1 撞两次 401，m2/m3 从未请求过
  health.recordFailure('p', 'm1', 'auth_failed');
  health.recordFailure('p', 'm1', 'auth_failed');

  assert.equal(health.isAvailable('p', 'm1'), false);
  assert.equal(health.isAvailable('p', 'm2'), false, 'key 失效不会只影响测过的那个模型');
  assert.equal(health.isAvailable('p', 'm3'), false);
});

test('鉴权熔断只影响该 provider，不影响其他 provider 的同名模型', () => {
  const now = 5000;
  const health = new HealthStore({ cooldownAuthMs: 5 * MINUTE, now: () => now });
  health.recordFailure('bad', 'm1', 'auth_failed');
  health.recordFailure('bad', 'm1', 'auth_failed');
  assert.equal(health.isAvailable('bad', 'm1'), false);
  assert.equal(health.isAvailable('good', 'm1'), true);
});

test('熔断到期自动放行；再次失败立即按 30 分钟档重新熔断', () => {
  let now = 1000;
  const health = new HealthStore({
    cooldownAuthMs: 5 * MINUTE, providerAuthCooldownMs: 30 * MINUTE, now: () => now,
  });
  health.recordFailure('p', 'm1', 'auth_failed');
  health.recordFailure('p', 'm1', 'auth_failed');
  assert.equal(health.isAvailable('p', 'm1'), false);

  now = 1000 + 5 * MINUTE + 1;
  assert.equal(health.isProviderBlocked('p'), false, '到期后放行一次试探');
  assert.equal(health.isAvailable('p', 'm1'), true);

  // 试探失败：第 3 次失败，退避升到 providerAuthCooldownMs
  health.recordFailure('p', 'm1', 'auth_failed');
  assert.equal(health.isProviderBlocked('p'), true);
  assert.equal(health.providerQuarantineUntil('p'), now + 30 * MINUTE);

  // 第 4 次翻倍到 60 分钟
  now += 30 * MINUTE + 1;
  health.recordFailure('p', 'm1', 'auth_failed');
  assert.equal(health.providerQuarantineUntil('p'), now + 60 * MINUTE);
});

test('退避有上限，不会无限增长', () => {
  let now = 0;
  const health = new HealthStore({
    cooldownAuthMs: MINUTE, providerAuthCooldownMs: 30 * MINUTE,
    providerAuthMaxMs: 2 * 60 * MINUTE, now: () => now,
  });
  const windows = [];
  for (let i = 0; i < 20; i += 1) {
    health.recordFailure('p', 'm1', 'auth_failed');
    const until = health.providerQuarantineUntil('p');
    if (until > 0) windows.push(until - now);
    now = until > 0 ? until + 1 : now + 1;
  }
  assert.ok(windows.length > 0);
  assert.equal(windows[windows.length - 1], 2 * 60 * MINUTE, '封顶在 providerAuthMaxMs');
});

test('任意模型成功即解除 provider 熔断', () => {
  const now = 1000;
  const health = new HealthStore({ cooldownAuthMs: 5 * MINUTE, now: () => now });
  health.recordFailure('p', 'm1', 'auth_failed');
  health.recordFailure('p', 'm1', 'auth_failed');
  assert.equal(health.isProviderBlocked('p'), true);

  // m9 从未失败过，它成功了说明凭据是好的（可能刚换了 key）
  health.recordSuccess('p', 'm9');
  assert.equal(health.isProviderBlocked('p'), false);
  assert.equal(health.isAvailable('p', 'm1'), true, '熔断解除后模型级冷却仍按自己的记录走');
  assert.equal(health.providerSnapshot()[0].auth_failures, 0);
});

test('非鉴权类失败不会触发 provider 熔断', () => {
  const now = 1000;
  const health = new HealthStore({ cooldownErrorMs: 100, now: () => now, failureThreshold: 2 });
  for (let i = 0; i < 10; i += 1) health.recordFailure('p', 'm1', 'upstream_5xx');
  assert.equal(health.isProviderBlocked('p'), false);
  assert.equal(health.providerSnapshot().length, 0, '只有鉴权失败才会产生 provider 记录');
});

test('reset 同时解除 provider 级熔断', () => {
  const now = 1000;
  const health = new HealthStore({ cooldownAuthMs: 5 * MINUTE, now: () => now });
  health.recordFailure('p', 'm1', 'auth_failed');
  health.recordFailure('p', 'm1', 'auth_failed');
  assert.equal(health.isProviderBlocked('p'), true);
  health.reset('p');
  assert.equal(health.isProviderBlocked('p'), false);
  assert.equal(health.isAvailable('p', 'm1'), true);
});

test('provider 熔断随健康快照一起落盘，重启后不重新踩坑', () => {
  const file = tempFile();
  const now = Date.now();
  const first = new HealthStore({ persistPath: file, persistDebounceMs: 0, cooldownAuthMs: 5 * MINUTE, now: () => now });
  first.recordFailure('p', 'm1', 'auth_failed');
  first.recordFailure('p', 'm1', 'auth_failed');
  assert.equal(first.flush(), true);

  const second = new HealthStore({ persistPath: file, persistDebounceMs: 0, cooldownAuthMs: 5 * MINUTE, now: () => now });
  second.load();
  assert.equal(second.isProviderBlocked('p'), true);
  assert.equal(second.isAvailable('p', 'm2'), false);

  // 已过期的熔断在恢复时归零，不会把重启后的可用性卡死
  const later = new HealthStore({
    persistPath: file, persistDebounceMs: 0, cooldownAuthMs: 5 * MINUTE, now: () => now + 10 * MINUTE,
  });
  later.load();
  assert.equal(later.isProviderBlocked('p'), false);
});

test('路由：被熔断的 provider 不再兜底重试，直接把流量交给健康候选', () => {
  const now = 1000;
  const health = new HealthStore({ cooldownAuthMs: 5 * MINUTE, now: () => now });
  const cfg = cfgTwoProviders();
  health.recordFailure('bad', 'm1', 'auth_failed');
  health.recordFailure('bad', 'm1', 'auth_failed');

  const picked = pickCandidates(cfg, health, 'm1', now);
  assert.equal(picked.length, 1, '熔断的 bad 不进候选');
  assert.equal(picked[0].provider.id, 'good');
});

test('路由：全部候选都熔断时返回空，由 handler 报 503 而不是 404', () => {
  const now = 1000;
  const health = new HealthStore({ cooldownAuthMs: 5 * MINUTE, now: () => now });
  const cfg = cfgTwoProviders();
  for (const id of ['bad', 'good']) {
    health.recordFailure(id, 'm1', 'auth_failed');
    health.recordFailure(id, 'm1', 'auth_failed');
  }
  assert.deepEqual(pickCandidates(cfg, health, 'm1', now), []);
});

test('路由：模型级冷却（非鉴权）仍保留兜底重试，行为不变', () => {
  const now = 1000;
  const health = new HealthStore({ cooldownErrorMs: 1000, now: () => now, failureThreshold: 1 });
  const cfg = { ...cfgTwoProviders(), routes: { m1: [{ provider_id: 'bad', priority: 1 }] } };
  health.recordFailure('bad', 'm1', 'upstream_5xx');
  assert.equal(health.isAvailable('bad', 'm1'), false);
  const picked = pickCandidates(cfg, health, 'm1', now);
  assert.equal(picked.length, 1, '纯冷却仍试一次，避免上游抖一下就完全不回包');
  assert.equal(picked[0].provider.id, 'bad');
});
