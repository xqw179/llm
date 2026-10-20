import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../server/src/app.js';

function tempDir() { return fs.mkdtempSync(path.join(os.tmpdir(), 'llgw-del-')); }

async function withApp(cfg, run) {
  const dir = tempDir();
  const app = createApp(cfg, {
    configPath: path.join(dir, 'providers.json'),
    ledgerPath: path.join(dir, 'ledger.json'),
    catalogPath: path.join(dir, 'model-catalog.json'),
  });
  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = (p, init = {}) => fetch(base + p, {
    ...init,
    headers: { 'content-type': 'application/json', authorization: 'Bearer admin-key', ...(init.headers || {}) },
  });
  try {
    await run({ app, call, base });
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

function twoProviderConfig() {
  return {
    gateway: { host: '127.0.0.1', port: 0, local_api_key: 'test-key', admin_api_key: 'admin-key', max_log_entries: 10 },
    providers: [
      { id: 'a', name: 'A', type: 'openai-chat', base_url: 'http://127.0.0.1:18001/v1', api_key: 'sk-a', enabled: true },
      { id: 'b', name: 'B', type: 'openai-chat', base_url: 'http://127.0.0.1:18002/v1', api_key: 'sk-b', enabled: true },
    ],
    routes: {
      // 只有 a：删 a 之后这条路由必须整条消失，否则模型会留在 /v1/models 里
      // 且每次调用都 404
      only_a: [{ provider_id: 'a', priority: 1, enabled: true }],
      // 主备：删 a 之后要留下 b，不能连模型一起删
      both: [{ provider_id: 'a', priority: 1, enabled: true }, { provider_id: 'b', priority: 2, enabled: true }],
      // 用户提前注册的占位模型：本来就是空的，不该被这次删除牵连
      placeholder: [],
    },
  };
}

test('删除 provider：只被它引用的模型整条移除，主备路由保留其他候选', async () => {
  await withApp(twoProviderConfig(), async ({ app, call }) => {
    const res = await call('/api/providers/a', { method: 'DELETE' });
    assert.equal(res.status, 204);

    assert.equal(Object.hasOwn(app.cfg.routes, 'only_a'), false, '空壳模型必须整条删掉');
    assert.deepEqual(app.cfg.routes.both.map((r) => r.provider_id), ['b']);
    assert.deepEqual(app.cfg.routes.placeholder, [], '原本就空的占位模型不能被误删');
    assert.equal(app.cfg.providers.some((p) => p.id === 'a'), false);
  });
});

test('删除 provider 后 /v1/models 不再列出失去全部候选的模型', async () => {
  await withApp(twoProviderConfig(), async ({ call, base }) => {
    const before = await (await call('/v1/models', { headers: { authorization: 'Bearer test-key' } })).json();
    assert.ok(before.data.some((m) => m.id === 'only_a'));

    await call('/api/providers/a', { method: 'DELETE' });

    const after = await (await fetch(`${base}/v1/models`, { headers: { authorization: 'Bearer test-key' } })).json();
    const ids = after.data.map((m) => m.id);
    assert.equal(ids.includes('only_a'), false, '没有候选的模型不该出现在列表里');
    assert.equal(ids.includes('both'), true, '还有 b 候选，模型要留下');
    assert.equal(ids.includes('placeholder'), true, '占位模型是用户主动注册的，保留');
  });
});

test('删除 provider 时清掉它的健康记录与模型目录条目', async () => {
  await withApp(twoProviderConfig(), async ({ app, call }) => {
    app.health.recordSuccess('a', 'only_a', { duration_ms: 12 });
    app.health.recordFailure('a', 'both', 'upstream_5xx');
    app.health.recordSuccess('b', 'both', { duration_ms: 20 });
    app.modelCatalog.replaceForProviders([{
      provider_id: 'a', ok: true, models: ['m1'],
      entries: [{ provider_id: 'a', model_id: 'm1', status: 'available', scanned_at: new Date().toISOString() }],
    }, {
      provider_id: 'b', ok: true, models: ['m2'],
      entries: [{ provider_id: 'b', model_id: 'm2', status: 'available', scanned_at: new Date().toISOString() }],
    }]);

    assert.ok(app.health.snapshot().some((h) => h.provider_id === 'a'));
    await call('/api/providers/a', { method: 'DELETE' });

    assert.equal(app.health.snapshot().filter((h) => h.provider_id === 'a').length, 0, '健康页不该出现幽灵条目');
    assert.equal(app.health.snapshot().filter((h) => h.provider_id === 'b').length, 1, '其他 provider 的健康记录保留');
    assert.equal(app.modelCatalog.entries().filter((e) => e.provider_id === 'a').length, 0);
    assert.equal(app.modelCatalog.entries().filter((e) => e.provider_id === 'b').length, 1);
  });
});

test('模型目录 removeProvider 幂等：不存在的 provider 不会写盘也不会报错', () => {
  const dir = tempDir();
  const app = createApp(twoProviderConfig(), {
    configPath: path.join(dir, 'providers.json'),
    ledgerPath: path.join(dir, 'ledger.json'),
    catalogPath: path.join(dir, 'model-catalog.json'),
  });
  assert.equal(app.modelCatalog.removeProvider('never-existed'), false);
  assert.equal(app.modelCatalog.removeProvider(''), false);
  assert.equal(app.modelCatalog.removeProvider(null), false);
});
