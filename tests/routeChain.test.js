import test from 'node:test';
import assert from 'node:assert/strict';
import { summarizeRouteChain } from '../ui/src/routeChain.js';

// 收起态那一行胶囊是用户对路由的全部可见信息，口径错了会直接误判「这模型能不能用」。
const health = (map) => (providerId) => map[providerId] || { className: 'unknown', label: '未测试' };

test('active 取第一条启用且 provider 存在的条目', () => {
  const chain = summarizeRouteChain(
    [{ provider_id: 'a', enabled: true }, { provider_id: 'b', enabled: true }],
    [{ id: 'a' }, { id: 'b' }],
    health({}),
  );
  assert.equal(chain.active, 'a');
  assert.equal(chain.items.length, 2);
});

test('首条被禁用时，active 顺延到下一条启用的', () => {
  const chain = summarizeRouteChain(
    [{ provider_id: 'a', enabled: false }, { provider_id: 'b', enabled: true }],
    [{ id: 'a' }, { id: 'b' }],
    health({}),
  );
  assert.equal(chain.active, 'b');
});

test('provider 已删除的遗留条目永远不是首选', () => {
  const chain = summarizeRouteChain(
    [{ provider_id: 'ghost', enabled: true }, { provider_id: 'b', enabled: true }],
    [{ id: 'b' }],
    health({}),
  );
  assert.equal(chain.active, 'b');
  assert.equal(chain.items[0].gone, true);
  assert.equal(chain.items[0].health.label, 'provider 已删除');
});

test('冷却中的条目不算可用，但仍然可以是 active（路由会先试它再降级）', () => {
  const chain = summarizeRouteChain(
    [{ provider_id: 'a', enabled: true }, { provider_id: 'b', enabled: true }],
    [{ id: 'a' }, { id: 'b' }],
    health({ a: { className: 'cooling', label: '冷却 60s' }, b: { className: 'ok', label: '可用' } }),
  );
  assert.equal(chain.active, 'a');
  assert.equal(chain.usable, 1);
  assert.equal(chain.allBlocked, false);
});

test('未测试（unknown）算可用：没打过不等于打不通', () => {
  const chain = summarizeRouteChain(
    [{ provider_id: 'a', enabled: true }],
    [{ id: 'a' }],
    health({}),
  );
  assert.equal(chain.usable, 1);
  assert.equal(chain.allBlocked, false);
});

test('全部禁用或全部冷却时 allBlocked 为真', () => {
  const disabled = summarizeRouteChain(
    [{ provider_id: 'a', enabled: false }],
    [{ id: 'a' }],
    health({}),
  );
  assert.equal(disabled.allBlocked, true);
  assert.equal(disabled.active, null);

  const cooling = summarizeRouteChain(
    [{ provider_id: 'a', enabled: true }, { provider_id: 'b', enabled: true }],
    [{ id: 'a' }, { id: 'b' }],
    health({ a: { className: 'cooling', label: '冷却' }, b: { className: 'cooling', label: '冷却' } }),
  );
  assert.equal(cooling.allBlocked, true);
});

test('空路由不算 allBlocked：那是「未挂载」，不是「打不出去」', () => {
  const chain = summarizeRouteChain([], [], health({}));
  assert.equal(chain.allBlocked, false);
  assert.equal(chain.active, null);
  assert.deepEqual(chain.items, []);
});

test('enabled 缺省视为启用（历史配置里没有这个字段）', () => {
  const chain = summarizeRouteChain([{ provider_id: 'a' }], [{ id: 'a' }], health({}));
  assert.equal(chain.items[0].enabled, true);
  assert.equal(chain.active, 'a');
});

test('全部候选都在连续失败时 atRisk：能发请求，但大概率失败', () => {
  const chain = summarizeRouteChain(
    [{ provider_id: 'a', enabled: true }, { provider_id: 'b', enabled: true }],
    [{ id: 'a' }, { id: 'b' }],
    health({
      a: { className: 'degraded', label: '连续失败 22 次' },
      b: { className: 'degraded', label: '连续失败 3 次' },
    }),
  );
  // degraded 仍可路由，所以不是 allBlocked——这正是它隐蔽的地方
  assert.equal(chain.usable, 2);
  assert.equal(chain.degraded, 2);
  assert.equal(chain.healthy, 0);
  assert.equal(chain.allBlocked, false);
  assert.equal(chain.atRisk, true);
});

test('只要有一条是干净的，就不算 atRisk', () => {
  const chain = summarizeRouteChain(
    [{ provider_id: 'a', enabled: true }, { provider_id: 'b', enabled: true }],
    [{ id: 'a' }, { id: 'b' }],
    health({
      a: { className: 'degraded', label: '连续失败 5 次' },
      b: { className: 'ok', label: '可用' },
    }),
  );
  assert.equal(chain.atRisk, false);
  assert.equal(chain.healthy, 1);
  assert.equal(chain.degraded, 1);
});

test('degraded 旁边若只有未测试的候选，也不标 atRisk（还没失败过，不是故障）', () => {
  const chain = summarizeRouteChain(
    [{ provider_id: 'a', enabled: true }, { provider_id: 'b', enabled: true }],
    [{ id: 'a' }, { id: 'b' }],
    health({ a: { className: 'degraded', label: '连续失败 2 次' } }),
  );
  assert.equal(chain.usable, 2);
  assert.equal(chain.atRisk, false);
});

test('provider 级熔断不算可用候选（router 会跳过它）', () => {
  const blocked = summarizeRouteChain(
    [{ provider_id: 'a', enabled: true }, { provider_id: 'b', enabled: true }],
    [{ id: 'a' }, { id: 'b' }],
    health({
      a: { className: 'blocked', label: '鉴权熔断 30m' },
      b: { className: 'blocked', label: '鉴权熔断 30m' },
    }),
  );
  assert.equal(blocked.usable, 0);
  assert.equal(blocked.allBlocked, true);
  assert.equal(blocked.atRisk, false);

  const mixed = summarizeRouteChain(
    [{ provider_id: 'a', enabled: true }, { provider_id: 'b', enabled: true }],
    [{ id: 'a' }, { id: 'b' }],
    health({ a: { className: 'blocked', label: '鉴权熔断' }, b: { className: 'ok', label: '可用' } }),
  );
  assert.equal(mixed.usable, 1);
  assert.equal(mixed.allBlocked, false);
});

test('被禁用的条目不计入 usable / degraded', () => {
  const chain = summarizeRouteChain(
    [{ provider_id: 'a', enabled: false }, { provider_id: 'b', enabled: true }],
    [{ id: 'a' }, { id: 'b' }],
    health({
      a: { className: 'degraded', label: '连续失败 9 次' },
      b: { className: 'degraded', label: '连续失败 1 次' },
    }),
  );
  assert.equal(chain.degraded, 1);
  assert.equal(chain.atRisk, true);
});
