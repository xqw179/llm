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
