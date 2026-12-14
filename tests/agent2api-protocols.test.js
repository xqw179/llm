import test from 'node:test';
import assert from 'node:assert/strict';
import { collectSnapshot } from '../server/src/core/agent2api.js';

// 协议端点探测 + 网关接线摘要。
//
// 要防的是一类**误判**，不是崩溃：
//   1. 上游有 /v1/messages，网关却没配 anthropic-messages provider —— 这时端口
//      列表要显示「上游可用 / 网关未接」，并给出一条补配建议；
//   2. 上游没这个端点（404），网关却配了 provider —— 要显示「上游不存在」，
//      否则那条路由是个注定 404 的备胎，还占着故障转移的顺序；
//   3. 401 不能被当成「不支持」：它恰恰证明路由在，只是 key 不对。
//
// 探测靠空 body 换 4xx 实现，所以这里也顺带断言「探测请求不带 messages」——
// 一旦有人把探测改成真发一条消息，这段测试会立刻发现（假 fetch 会看见 body）。

const serial = { concurrency: false };

function fakeFetch(routes, calls = []) {
  return async (url, init = {}) => {
    const href = typeof url === 'string' ? url : (url?.url || String(url));
    const path = new URL(href).pathname;
    calls.push({ path, method: init.method || 'GET', body: init.body ?? null });
    const hit = Object.entries(routes)
      .filter(([suffix]) => path.endsWith(suffix))
      .sort((a, b) => b[0].length - a[0].length)[0];
    if (!hit) return { ok: false, status: 404, text: async () => '', json: async () => ({}) };
    const value = hit[1];
    const status = typeof value === 'number' ? value : 200;
    const body = typeof value === 'number' ? {} : value;
    return {
      ok: status >= 200 && status < 300,
      status,
      text: async () => JSON.stringify(body),
      json: async () => body,
    };
  };
}

const HEALTH = { status: 'ok', product: 'WorkBuddy', models: 18, login: { loggedIn: true, nickname: 'acc-a' } };

// 一个「3.x 之后」的上游：三套端点都有，空 body 一律 400（缺字段）
const FULL_ROUTES = {
  '/health': HEALTH,
  '/v1/models': { data: [{ id: 'glm-5.3' }] },
  '/api/accounts': { data: { accounts: [] } },
  '/api/stats/summary': { data: {} },
  '/api/checkin/status': { data: { raw: {} } },
  '/api/models/manage': { data: { models: [] } },
  '/api/accounts/usage': { data: { results: [] } },
  // 探测端点：按最长匹配，这四个 key 各自命中
  '/v1/chat/completions': 400,
  '/v1/responses': 400,
  '/v1/messages/count_tokens': { input_tokens: 9 },
  '/v1/messages': 400,
};

function cfgWith(providers, routes = {}) {
  return {
    providers: [
      { id: 'agent2api', type: 'openai-chat', base_url: 'http://127.0.0.1:3065/v1', enabled: true, api_key: 'k' },
      ...providers,
    ],
    routes,
  };
}

async function withFetch(routes, fn, calls = []) {
  const original = globalThis.fetch;
  globalThis.fetch = fakeFetch(routes, calls);
  try {
    return await fn();
  } finally {
    globalThis.fetch = original;
  }
}

test('探测：空 body 得到 400 也算端点存在，404 才算不存在', serial, async () => {
  const routes = { ...FULL_ROUTES };
  delete routes['/v1/messages'];
  delete routes['/v1/messages/count_tokens'];
  routes['/v1/messages'] = 404;
  routes['/v1/messages/count_tokens'] = 404;

  const snap = await withFetch(routes, () => collectSnapshot(cfgWith([]), { refreshProbes: true }));
  const byKey = Object.fromEntries(snap.upstream.protocols.map((p) => [p.key, p]));

  assert.equal(byKey['openai-chat'].supported, true, '400 表示路由存在');
  assert.equal(byKey['openai-responses'].supported, true);
  assert.equal(byKey['anthropic-messages'].supported, false, '404 表示端点不存在');
  assert.equal(byKey['anthropic-messages'].status, 404);
  assert.deepEqual(snap.upstream.summary, ['openai-chat', 'openai-responses']);
});

test('探测：401 算「端点存在但 key 被拒」，不能报成不支持', serial, async () => {
  const routes = { ...FULL_ROUTES, '/v1/messages': 401 };
  const snap = await withFetch(routes, () => collectSnapshot(cfgWith([]), { refreshProbes: true }));
  const anthropic = snap.upstream.protocols.find((p) => p.key === 'anthropic-messages');

  assert.equal(anthropic.supported, true);
  assert.equal(anthropic.authRejected, true);
});

test('探测：请求是空 body，绝不带 messages（零 token 成本）', serial, async () => {
  const calls = [];
  await withFetch(FULL_ROUTES, () => collectSnapshot(cfgWith([]), { refreshProbes: true }), calls);

  // /v1/models 是正常的 GET 拉清单，不属于探测；只挑那四条协议路径。
  const PROBE_PATHS = new Set(['/v1/chat/completions', '/v1/responses', '/v1/messages', '/v1/messages/count_tokens']);
  const probes = calls.filter((c) => PROBE_PATHS.has(c.path));
  assert.ok(probes.length >= 4, `应当发出 4 条协议探测，实际 ${probes.length}`);
  for (const call of probes) {
    assert.equal(call.method, 'POST');
    assert.deepEqual(JSON.parse(call.body), {}, `${call.path} 的探测 body 必须为空对象`);
  }
});

test('探测缓存：TTL 内二次调用不再打上游，refresh 才重探', serial, async () => {
  const calls = [];
  const cfg = cfgWith([]);
  await withFetch(FULL_ROUTES, async () => {
    await collectSnapshot(cfg, { refreshProbes: true });
    const afterFirst = calls.filter((c) => c.path === '/v1/messages').length;
    assert.equal(afterFirst, 1);

    await collectSnapshot(cfg); // 命中缓存
    assert.equal(calls.filter((c) => c.path === '/v1/messages').length, 1, '缓存期内不应重复探测');

    await collectSnapshot(cfg, { refreshProbes: true }); // 显式刷新
    assert.equal(calls.filter((c) => c.path === '/v1/messages').length, 2);
  }, calls);
});

test('接线：上游支持 Anthropic 而网关没配 —— 给提示且标「未接」', serial, async () => {
  const snap = await withFetch(FULL_ROUTES, () => collectSnapshot(cfgWith([]), { refreshProbes: true }));

  assert.deepEqual(snap.wiring.wiredTypes, ['openai-chat']);
  assert.equal(snap.wiring.providers.length, 1);
  assert.ok(
    snap.wiring.hints.some((h) => h.includes('anthropic-messages')),
    '缺少 anthropic provider 时必须给出补配建议',
  );
});

test('接线：加了 anthropic-messages provider 后提示消失，并按 origin 归到同站', serial, async () => {
  const providers = [
    {
      id: 'agent2api-anthropic', name: 'Agent2API · anthropic', type: 'anthropic-messages',
      base_url: 'http://127.0.0.1:3065/v1', enabled: true, api_key: 'k',
    },
  ];
  const routes = {
    'glm-5.3': [
      { provider_id: 'agent2api', priority: 1, enabled: true },
      { provider_id: 'agent2api-anthropic', priority: 2, enabled: true },
    ],
  };
  const snap = await withFetch(FULL_ROUTES, () => collectSnapshot(cfgWith(providers, routes), { refreshProbes: true }));

  assert.equal(snap.wiring.origin, 'http://127.0.0.1:3065');
  assert.equal(snap.wiring.providers.length, 2, '两个同 origin 的 provider 都要列出来');
  assert.deepEqual(snap.wiring.wiredTypes.sort(), ['anthropic-messages', 'openai-chat']);
  assert.equal(
    snap.wiring.hints.some((h) => h.includes('上游支持 Anthropic Messages，但网关没有')),
    false,
    '已经配了 anthropic-messages，这条建议就不该再出现',
  );

  // 路由占用要能看出「同一个模型挂了两个协议，优先级不同」
  const glm = snap.wiring.models.filter((m) => m.model === 'glm-5.3');
  assert.equal(glm.length, 2);
  assert.deepEqual(glm.map((m) => m.priority), [1, 2]);
  assert.deepEqual(glm.map((m) => m.type).sort(), ['anthropic-messages', 'openai-chat']);
});

test('接线：provider 被禁用时不算「已接」，提示照旧给出', serial, async () => {
  const providers = [{
    id: 'agent2api-anthropic', name: 'x', type: 'anthropic-messages',
    base_url: 'http://127.0.0.1:3065/v1', enabled: false, api_key: 'k',
  }];
  const snap = await withFetch(FULL_ROUTES, () => collectSnapshot(cfgWith(providers), { refreshProbes: true }));

  assert.deepEqual(snap.wiring.wiredTypes, ['openai-chat'], '禁用的 provider 不算接线');
  assert.ok(snap.wiring.hints.some((h) => h.includes('anthropic-messages')));
});

test('接线：别的 origin 的 provider 不混进来', serial, async () => {
  const providers = [{
    id: 'other', name: 'other', type: 'anthropic-messages',
    base_url: 'https://api.other.com/v1', enabled: true, api_key: 'k',
  }];
  const snap = await withFetch(FULL_ROUTES, () => collectSnapshot(cfgWith(providers), { refreshProbes: true }));

  assert.deepEqual(snap.wiring.providers.map((p) => p.id), ['agent2api']);
});

test('未连接时不摆协议表：available=false 且带原因', serial, async () => {
  const snap = await withFetch({}, () => collectSnapshot(cfgWith([]), { refreshProbes: true }));
  assert.equal(snap.available, false);
  assert.ok(snap.reason, '未连接必须给原因，不能只给空表');
});
