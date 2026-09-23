import test from 'node:test';
import assert from 'node:assert/strict';
import { ConcurrencyLimiter, concurrencyLimits } from '../server/src/core/concurrency.js';

test('acquire：未达上限时成功，provider 与 route 计数各加 1', () => {
  const limiter = new ConcurrencyLimiter({ now: () => 100 });
  const lease = limiter.acquire({ providerId: 'p', routeKey: 'm::p', providerLimit: 2, routeLimit: 3 });
  assert.ok(lease);
  assert.deepEqual(limiter.snapshot(), { providers: { p: 1 }, routes: { 'm::p': 1 } });
  assert.equal(lease.acquired_at, 100);
});

test('acquire：provider 级达到上限返回 null', () => {
  const limiter = new ConcurrencyLimiter();
  const a = limiter.acquire({ providerId: 'p', routeKey: 'm1::p', providerLimit: 1, routeLimit: 5 });
  assert.ok(a);
  assert.equal(limiter.acquire({ providerId: 'p', routeKey: 'm2::p', providerLimit: 1, routeLimit: 5 }), null,
    'route 槽还有，但 provider 槽满了必须拒绝');
  // 拒绝时计数不变
  assert.deepEqual(limiter.snapshot(), { providers: { p: 1 }, routes: { 'm1::p': 1 } });
});

test('acquire：route 级达到上限返回 null', () => {
  const limiter = new ConcurrencyLimiter();
  const a = limiter.acquire({ providerId: 'p1', routeKey: 'm::p', providerLimit: 5, routeLimit: 1 });
  assert.ok(a);
  assert.equal(limiter.acquire({ providerId: 'p2', routeKey: 'm::p', providerLimit: 5, routeLimit: 1 }), null,
    'provider 槽还有，但 route 槽满了必须拒绝');
  assert.deepEqual(limiter.snapshot(), { providers: { p1: 1 }, routes: { 'm::p': 1 } });
});

test('acquire：同一 provider 下多个 route 独立计数', () => {
  const limiter = new ConcurrencyLimiter();
  const a = limiter.acquire({ providerId: 'p', routeKey: 'm1::p', providerLimit: 2, routeLimit: 1 });
  const b = limiter.acquire({ providerId: 'p', routeKey: 'm2::p', providerLimit: 2, routeLimit: 1 });
  assert.ok(a && b);
  assert.deepEqual(limiter.snapshot(), { providers: { p: 2 }, routes: { 'm1::p': 1, 'm2::p': 1 } });
});

test('acquire：route 计数在同一 routeKey 上累加，跨 provider 共享 routeKey 也累加', () => {
  const limiter = new ConcurrencyLimiter();
  limiter.acquire({ providerId: 'p1', routeKey: 'm::p1', providerLimit: 5, routeLimit: 2 });
  limiter.acquire({ providerId: 'p2', routeKey: 'm::p1', providerLimit: 5, routeLimit: 2 });
  assert.equal(limiter.acquire({ providerId: 'p3', routeKey: 'm::p1', providerLimit: 5, routeLimit: 2 }), null,
    'routeKey 计数与 providerId 无关，按 key 聚合');
  assert.deepEqual(limiter.snapshot(), {
    providers: { p1: 1, p2: 1 },
    routes: { 'm::p1': 2 },
  });
});

test('acquire：上限为 0/负数/非整数/缺失时表示不限制', () => {
  const limiter = new ConcurrencyLimiter();
  for (const limit of [0, -1, 1.5, NaN, 'abc', null, undefined]) {
    const lease = limiter.acquire({ providerId: 'p', routeKey: 'm::p', providerLimit: limit, routeLimit: limit });
    assert.ok(lease, `limit=${JSON.stringify(limit)} 应视为不限制`);
  }
  assert.deepEqual(limiter.snapshot(), { providers: { p: 7 }, routes: { 'm::p': 7 } });
});

test('acquire：provider 与 route 上限同时为 0 时仍可获取', () => {
  const limiter = new ConcurrencyLimiter();
  assert.ok(limiter.acquire({ providerId: 'p', routeKey: 'm::p', providerLimit: 0, routeLimit: 0 }));
});

test('release：计数归零后键从快照中删除', () => {
  const limiter = new ConcurrencyLimiter();
  const lease = limiter.acquire({ providerId: 'p', routeKey: 'm::p', providerLimit: 1, routeLimit: 1 });
  lease.release();
  assert.deepEqual(limiter.snapshot(), { providers: {}, routes: {} });
});

test('release：多个租约时只减自己的计数', () => {
  const limiter = new ConcurrencyLimiter();
  const a = limiter.acquire({ providerId: 'p', routeKey: 'm::p', providerLimit: 3, routeLimit: 3 });
  const b = limiter.acquire({ providerId: 'p', routeKey: 'm::p', providerLimit: 3, routeLimit: 3 });
  a.release();
  assert.deepEqual(limiter.snapshot(), { providers: { p: 1 }, routes: { 'm::p': 1 } });
  b.release();
  assert.deepEqual(limiter.snapshot(), { providers: {}, routes: {} });
});

test('release：重复调用只减一次（幂等）', () => {
  const limiter = new ConcurrencyLimiter();
  const a = limiter.acquire({ providerId: 'p', routeKey: 'm::p', providerLimit: 2, routeLimit: 2 });
  const b = limiter.acquire({ providerId: 'p', routeKey: 'm::p', providerLimit: 2, routeLimit: 2 });
  a.release();
  a.release();
  a.release();
  assert.deepEqual(limiter.snapshot(), { providers: { p: 1 }, routes: { 'm::p': 1 } },
    '重复 release 不能把别人的计数也减掉');
  b.release();
  assert.deepEqual(limiter.snapshot(), { providers: {}, routes: {} });
});

test('release：跨 provider/route 的租约互不影响', () => {
  const limiter = new ConcurrencyLimiter();
  const a = limiter.acquire({ providerId: 'p1', routeKey: 'm1::p1', providerLimit: 1, routeLimit: 1 });
  const b = limiter.acquire({ providerId: 'p2', routeKey: 'm2::p2', providerLimit: 1, routeLimit: 1 });
  a.release();
  assert.deepEqual(limiter.snapshot(), { providers: { p2: 1 }, routes: { 'm2::p2': 1 } });
  b.release();
  assert.deepEqual(limiter.snapshot(), { providers: {}, routes: {} });
});

test('release 后可以重新 acquire 到上限', () => {
  const limiter = new ConcurrencyLimiter();
  for (let round = 0; round < 3; round += 1) {
    const a = limiter.acquire({ providerId: 'p', routeKey: 'm::p', providerLimit: 1, routeLimit: 1 });
    assert.ok(a, `第 ${round} 轮必须能重新获取`);
    assert.equal(limiter.acquire({ providerId: 'p', routeKey: 'm::p', providerLimit: 1, routeLimit: 1 }), null);
    a.release();
  }
});

test('acquire 返回的租约携带 acquired_at 时间戳', () => {
  let now = 1000;
  const limiter = new ConcurrencyLimiter({ now: () => now });
  const a = limiter.acquire({ providerId: 'p', routeKey: 'm::p', providerLimit: 2, routeLimit: 2 });
  assert.equal(a.acquired_at, 1000);
  now = 2000;
  const b = limiter.acquire({ providerId: 'p', routeKey: 'm::p', providerLimit: 2, routeLimit: 2 });
  assert.equal(b.acquired_at, 2000, '后续租约用最新的时钟');
});

test('route 级与 provider 级限制交叉组合：provider 2 / route 1', () => {
  const limiter = new ConcurrencyLimiter();
  const a = limiter.acquire({ providerId: 'p', routeKey: 'm1::p', providerLimit: 2, routeLimit: 1 });
  assert.ok(a);
  // 同 route 第二个：route 槽满 -> 拒绝
  assert.equal(limiter.acquire({ providerId: 'p', routeKey: 'm1::p', providerLimit: 2, routeLimit: 1 }), null);
  // 换 route 但同 provider：provider 槽还剩 1 个 -> 允许
  const b = limiter.acquire({ providerId: 'p', routeKey: 'm2::p', providerLimit: 2, routeLimit: 1 });
  assert.ok(b);
  // provider 槽已满
  assert.equal(limiter.acquire({ providerId: 'p', routeKey: 'm3::p', providerLimit: 2, routeLimit: 1 }), null);
  assert.deepEqual(limiter.snapshot(), { providers: { p: 2 }, routes: { 'm1::p': 1, 'm2::p': 1 } });
});

test('快照在无活动租约时返回空结构', () => {
  const limiter = new ConcurrencyLimiter();
  assert.deepEqual(limiter.snapshot(), { providers: {}, routes: {} });
});

test('concurrencyLimits：provider 与 route 各自的 max_concurrency 优先于 concurrency_limit', () => {
  assert.deepEqual(concurrencyLimits(
    { max_concurrency: 3, concurrency_limit: 9 },
    { max_concurrency: 5, concurrency_limit: 7 },
  ), { providerLimit: 3, routeLimit: 5 });
});

test('concurrencyLimits：缺 max_concurrency 时回退 concurrency_limit', () => {
  assert.deepEqual(concurrencyLimits(
    { concurrency_limit: 9 },
    { concurrency_limit: 7 },
  ), { providerLimit: 9, routeLimit: 7 });
});

test('concurrencyLimits：两者都没有时返回 undefined（表示不限制）', () => {
  assert.deepEqual(concurrencyLimits({}, {}), { providerLimit: undefined, routeLimit: undefined });
  assert.deepEqual(concurrencyLimits(undefined, undefined), { providerLimit: undefined, routeLimit: undefined });
  assert.deepEqual(concurrencyLimits(null, null), { providerLimit: undefined, routeLimit: undefined });
});

test('concurrencyLimits：0 值被保留（与 undefined 语义不同，交给 acquire 判定）', () => {
  assert.deepEqual(concurrencyLimits({ max_concurrency: 0 }, { max_concurrency: 0 }),
    { providerLimit: 0, routeLimit: 0 });
});

test('端到端：故障转移场景下槽位正确流转', () => {
  const limiter = new ConcurrencyLimiter();
  const limits = { providerLimit: 1, routeLimit: 1 };
  // 第一个请求占用 p1
  const l1 = limiter.acquire({ providerId: 'p1', routeKey: 'm::p1', ...limits });
  assert.ok(l1);
  // p1 满了，故障转移到 p2
  const l2 = limiter.acquire({ providerId: 'p2', routeKey: 'm::p2', ...limits });
  assert.ok(l2);
  // 两个 provider 都满
  assert.equal(limiter.acquire({ providerId: 'p1', routeKey: 'm::p1', ...limits }), null);
  assert.equal(limiter.acquire({ providerId: 'p2', routeKey: 'm::p2', ...limits }), null);
  // p1 请求完成释放，新的请求可以再次使用 p1
  l1.release();
  const l3 = limiter.acquire({ providerId: 'p1', routeKey: 'm::p1', ...limits });
  assert.ok(l3);
  l2.release();
  l3.release();
  assert.deepEqual(limiter.snapshot(), { providers: {}, routes: {} });
});
