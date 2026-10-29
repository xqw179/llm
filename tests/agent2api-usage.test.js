import test from 'node:test';
import assert from 'node:assert/strict';
import { collectSnapshot } from '../server/src/core/agent2api.js';

// collectSnapshot 依赖外部 Agent2API 服务，这里替换全局 fetch 注入假响应。
// 每个用例都用 withFakeRoutes 包裹并显式串行——globalThis.fetch 是进程级共享
// 状态，并发用例会互相覆盖补丁。
function fakeFetch(routes) {
  return async (url) => {
    const href = typeof url === 'string' ? url : (url?.url || String(url));
    const path = new URL(href).pathname;
    // 最长匹配：/api/accounts 是 /api/accounts/usage 的前缀
    const hit = Object.entries(routes)
      .filter(([suffix]) => path.endsWith(suffix))
      .sort((a, b) => b[0].length - a[0].length)[0];
    if (!hit) return { ok: false, status: 404, json: async () => ({}) };
    const body = typeof hit[1] === 'function' ? hit[1]() : hit[1];
    return { ok: true, status: 200, json: async () => body };
  };
}

const CFG = {
  // resolveAgent2ApiBase 只认 id === 'agent2api' 的 provider
  providers: [{ id: 'agent2api', type: 'openai-chat', base_url: 'http://127.0.0.1:3065/v1', enabled: true }],
};

const BASE_ROUTES = {
  '/health': { status: 'ok', product: 'WorkBuddy', models: 40, login: { loggedIn: true, nickname: 'acc-a' } },
  '/v1/models': { data: [{ id: 'deepseek-v4.1-flash' }] },
  '/api/accounts': {
    data: {
      accounts: [
        { id: 'a1', displayName: 'acc-a', enabled: true, available: true },
        { id: 'a2', displayName: 'acc-b', enabled: true, available: true },
      ],
    },
  },
  '/api/stats/summary': { data: { requests: 10 } },
  '/api/checkin/status': { data: { raw: { today_checked_in: true, streak_days: 3 } } },
  '/api/models/manage': { data: { models: [] } },
};

async function withFakeRoutes(routes, fn) {
  const original = globalThis.fetch;
  globalThis.fetch = fakeFetch(routes);
  try {
    await fn();
  } finally {
    globalThis.fetch = original;
  }
}

const serial = { concurrency: false };

test('usage：汇总各账号积分，只保留还有余额的权益包', serial, async () => {
  const routes = {
    ...BASE_ROUTES,
    '/api/accounts/usage': {
      data: {
        results: [
          {
            id: 'a1', name: 'acc-a', error: null,
            usage: {
              bonusLeft: 1500, planLeft: 500,
              credits: [
                { name: '已用尽包', remain: 0, total: 100, expireAt: 1 },
                { name: '晚到期的', remain: 200, total: 300, expireAt: 3000 },
                { name: '早到期的', remain: 100, total: 100, expireAt: 1000 },
                { name: '零头', remain: 0.0001, total: 10, expireAt: 500 },
              ],
            },
          },
          {
            id: 'a2', name: 'acc-b', error: 'token expired',
            usage: { bonusLeft: 9999, planLeft: 0, credits: [] },
          },
        ],
      },
    },
  };

  await withFakeRoutes(routes, async () => {
    const snap = await collectSnapshot(CFG);
    assert.equal(snap.usage.available, true);
    // 只累计没有 error 的账号
    assert.equal(snap.usage.totalLeft, 2000);
    assert.equal(snap.usage.accounts.length, 2);

    const a1 = snap.usage.accounts.find((a) => a.id === 'a1');
    assert.equal(a1.totalLeft, 2000);
    assert.equal(a1.bonusLeft, 1500);
    assert.equal(a1.planLeft, 500);
    // 已用尽（0）和零头（0.0001）都被过滤，剩下两个按到期升序
    assert.deepEqual(a1.credits.map((c) => c.name), ['早到期的', '晚到期的']);

    const a2 = snap.usage.accounts.find((a) => a.id === 'a2');
    assert.equal(a2.error, 'token expired');
    assert.equal(a2.totalLeft, 0, '出错的账号不应贡献积分');
  });
});

test('usage 接口失败时标记 unavailable，但整页仍可用', serial, async () => {
  await withFakeRoutes({ ...BASE_ROUTES }, async () => {
    const snap = await collectSnapshot(CFG);
    assert.equal(snap.available, true, '积分拉不到不该让整页不可用');
    assert.equal(snap.usage.available, false);
  });
});

test('usage 返回空 results 时给出 available 与 0', serial, async () => {
  await withFakeRoutes(
    { ...BASE_ROUTES, '/api/accounts/usage': { data: { results: [] } } },
    async () => {
      const snap = await collectSnapshot(CFG);
      assert.equal(snap.usage.available, true);
      assert.equal(snap.usage.totalLeft, 0);
      assert.deepEqual(snap.usage.accounts, []);
    },
  );
});

// ---- 模型清单与启用 ----

test('modelCatalog：按 exposed 优先排序，区分三种状态', serial, async () => {
  const routes = {
    ...BASE_ROUTES,
    '/api/accounts/usage': { data: { results: [] } },
    // /v1/models 只暴露 m-exposed，模拟配置意图与实际开放不一致
    '/v1/models': { data: [{ id: 'm-exposed' }] },
    '/api/models/manage': {
      data: {
        models: [
          { id: 'm-disabled', name: 'Disabled', enabled: false, provider: 'wb', providerLabel: 'WB' },
          { id: 'm-enabled', name: 'Enabled', enabled: true, provider: 'wb', providerLabel: 'WB' },
          { id: 'm-exposed', name: 'Exposed', enabled: true, provider: 'wb', providerLabel: 'WB', credits: 'x0.11' },
        ],
      },
    },
  };

  await withFakeRoutes(routes, async () => {
    const snap = await collectSnapshot(CFG);
    const mc = snap.modelCatalog;
    assert.equal(mc.available, true);
    assert.equal(mc.total, 3);
    assert.equal(mc.exposedCount, 1, 'exposedCount 应以 /v1/models 为准');
    assert.equal(mc.models[0].id, 'm-exposed');
    assert.equal(mc.models[0].exposed, true);
    const enabledOnly = mc.models.find((m) => m.id === 'm-enabled');
    assert.equal(enabledOnly.enabled, true);
    assert.equal(enabledOnly.exposed, false);
    const disabled = mc.models.find((m) => m.id === 'm-disabled');
    assert.equal(disabled.enabled, false);
  });
});

test('modelCatalog：manage 接口失败时标 unavailable，不影响整页', serial, async () => {
  const routes = { ...BASE_ROUTES, '/api/accounts/usage': { data: { results: [] } } };
  delete routes['/api/models/manage'];
  await withFakeRoutes(routes, async () => {
    const snap = await collectSnapshot(CFG);
    assert.equal(snap.available, true);
    assert.equal(snap.modelCatalog.available, false);
  });
});
