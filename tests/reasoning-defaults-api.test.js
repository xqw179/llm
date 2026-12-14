import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../server/src/app.js';

// 默认思考强度的管理接口闭环：GET/PUT /api/routes/:model/defaults，
// 以及删除路由 / 删除 provider 时的清理与诊断导出保留。
//
// 为什么单独一个文件：这些用例需要 import app.js（会拉起完整路由表），
// 与 tests/reasoning-defaults.test.js 的纯函数/编码层验证分开，失败时能
// 一眼看出是「接口层」还是「编码层」坏了。

function tempDir() { return fs.mkdtempSync(path.join(os.tmpdir(), 'llgw-reasoning-api-')); }

const BASE_GATEWAY = {
  host: '127.0.0.1', port: 0, local_api_key: 'test-key', admin_api_key: '',
  request_timeout_ms: 1000, body_idle_ms: 1000, cooldown_error_ms: 1000,
  cooldown_auth_ms: 1000, failure_threshold: 3, max_log_entries: 10,
  routing_strategy: 'priority', routing_profile: 'balanced',
  routing_exploration_interval: 20, health_ewma_alpha: 0.2,
  catalog_auto_scan_enabled: false, catalog_scan_interval_minutes: 360,
  persistent_logs: false, max_log_file_bytes: 1024, log_retention: 1,
};

async function startApp(routes) {
  const dir = tempDir();
  const configPath = path.join(dir, 'providers.json');
  const app = createApp({
    gateway: { ...BASE_GATEWAY },
    providers: [
      { id: 'chat-p', name: 'Chat', type: 'openai-chat', base_url: 'https://c.invalid/v1', api_key: 'k1', enabled: true },
      { id: 'resp-p', name: 'Resp', type: 'openai-responses', base_url: 'https://r.invalid/v1', api_key: 'k2', enabled: true },
    ],
    routes,
  }, {
    configPath,
    ledgerPath: path.join(dir, 'ledger.json'),
    catalogPath: path.join(dir, 'catalog.json'),
    logPath: path.join(dir, 'gateway.jsonl'),
  });
  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  return {
    app,
    configPath,
    base: `http://127.0.0.1:${server.address().port}`,
    headers: { Authorization: 'Bearer test-key', 'Content-Type': 'application/json' },
    close: async () => { fs.unwatchFile(configPath); await new Promise((r) => server.close(r)); },
  };
}

function onDisk(configPath) { return JSON.parse(fs.readFileSync(configPath, 'utf8')); }

test('GET/PUT /api/routes/:model/defaults 往返并落盘，且不改变 routes 数组结构', async () => {
  const ctx = await startApp({ m: [{ provider_id: 'chat-p', priority: 1, enabled: true }] });
  try {
    // 初始：没有默认值，字段仍然存在（前端不用区分「缺失」和「空」）
    const initial = await fetch(`${ctx.base}/api/routes/m/defaults`, { headers: ctx.headers });
    assert.equal(initial.status, 200);
    assert.deepEqual(await initial.json(), { model: 'm', reasoning_effort: null });

    for (const effort of ['low', 'medium', 'high']) {
      const put = await fetch(`${ctx.base}/api/routes/m/defaults`, {
        method: 'PUT', headers: ctx.headers, body: JSON.stringify({ reasoning_effort: effort }),
      });
      assert.equal(put.status, 200);
      assert.deepEqual(await put.json(), { model: 'm', reasoning_effort: effort });
      // GET 立即回声（热更新，不需要重启）
      const got = await fetch(`${ctx.base}/api/routes/m/defaults`, { headers: ctx.headers }).then((r) => r.json());
      assert.equal(got.reasoning_effort, effort);
      assert.equal(onDisk(ctx.configPath).model_defaults.m.reasoning_effort, effort);
      assert.equal(ctx.app.cfg.model_defaults.m.reasoning_effort, effort);
      // routes 结构一点没动（需求：默认值不能改 routes[model] 数组结构）
      assert.deepEqual(onDisk(ctx.configPath).routes.m, [{ provider_id: 'chat-p', priority: 1, enabled: true }]);
    }

    // 清除：UI 传 null 应把整条配置删掉，而不是留 { reasoning_effort: null }
    const clear = await fetch(`${ctx.base}/api/routes/m/defaults`, {
      method: 'PUT', headers: ctx.headers, body: JSON.stringify({ reasoning_effort: null }),
    });
    assert.equal(clear.status, 200);
    assert.deepEqual(await clear.json(), { model: 'm', reasoning_effort: null });
    assert.equal(Object.hasOwn(onDisk(ctx.configPath).model_defaults || {}, 'm'), false, '清除后不能残留空条目');
  } finally {
    await ctx.close();
  }
});

test('PUT defaults：非法档位 400、缺字段 400、无此路由 404，失败不改内存态', async () => {
  const ctx = await startApp({ m: [{ provider_id: 'chat-p', priority: 1, enabled: true }] });
  try {
    const put = (body) => fetch(`${ctx.base}/api/routes/m/defaults`, {
      method: 'PUT', headers: ctx.headers, body: JSON.stringify(body),
    });
    assert.equal((await put({ reasoning_effort: 'ultra' })).status, 400);
    assert.equal((await put({ reasoning_effort: 5 })).status, 400);
    assert.equal((await put({})).status, 400, '缺 reasoning_effort 必须明说，不能当成清除');
    assert.equal((await put([])).status, 400);
    assert.equal(ctx.app.cfg.model_defaults?.m, undefined, '失败的写入不能改内存态');

    const missing = await fetch(`${ctx.base}/api/routes/nope/defaults`, { headers: ctx.headers });
    assert.equal(missing.status, 404);
    const missingPut = await fetch(`${ctx.base}/api/routes/nope/defaults`, {
      method: 'PUT', headers: ctx.headers, body: JSON.stringify({ reasoning_effort: 'high' }),
    });
    assert.equal(missingPut.status, 404, '没有路由的模型不该写进默认表');
    assert.equal(Object.hasOwn(ctx.app.cfg.model_defaults || {}, 'nope'), false);

    // 空串 / 'default' / 'auto' 都按「清除」处理：面板清空下拉框时发的是空串
    await put({ reasoning_effort: 'high' });
    for (const raw of ['', 'default', 'auto', '  ']) {
      const res = await put({ reasoning_effort: raw });
      assert.equal(res.status, 200, `${JSON.stringify(raw)} 应被当作清除`);
      assert.equal((await res.json()).reasoning_effort, null);
    }
  } finally {
    await ctx.close();
  }
});

test('DELETE /api/routes/:model 与删除 provider 都会清理对应 model_defaults', async () => {
  const ctx = await startApp({
    keep: [{ provider_id: 'chat-p', priority: 1, enabled: true }],
    gone: [{ provider_id: 'resp-p', priority: 1, enabled: true }],
  });
  try {
    const setDefaults = (model, effort) => fetch(`${ctx.base}/api/routes/${model}/defaults`, {
      method: 'PUT', headers: ctx.headers, body: JSON.stringify({ reasoning_effort: effort }),
    });
    assert.equal((await setDefaults('keep', 'low')).status, 200);
    assert.equal((await setDefaults('gone', 'high')).status, 200);

    // 删路由 -> 同名的默认值一起消失
    const del = await fetch(`${ctx.base}/api/routes/gone`, { method: 'DELETE', headers: ctx.headers });
    assert.equal(del.status, 204);
    assert.equal(Object.hasOwn(onDisk(ctx.configPath).model_defaults || {}, 'gone'), false);
    assert.equal(onDisk(ctx.configPath).model_defaults.keep.reasoning_effort, 'low', '其它模型的默认值不受影响');

    // 删 provider -> 因此变空的路由和它的默认值一起消失
    const delProvider = await fetch(`${ctx.base}/api/providers/chat-p`, { method: 'DELETE', headers: ctx.headers });
    assert.equal(delProvider.status, 204);
    assert.equal(Object.hasOwn(onDisk(ctx.configPath).routes || {}, 'keep'), false);
    assert.equal(Object.hasOwn(onDisk(ctx.configPath).model_defaults || {}, 'keep'), false, '路由消失时默认值必须一起清掉');
  } finally {
    await ctx.close();
  }
});

test('诊断包与脱敏配置导出保留 model_defaults', async () => {
  const ctx = await startApp({ m: [{ provider_id: 'chat-p', priority: 1, enabled: true }] });
  try {
    await fetch(`${ctx.base}/api/routes/m/defaults`, {
      method: 'PUT', headers: ctx.headers, body: JSON.stringify({ reasoning_effort: 'medium' }),
    });
    const diag = await fetch(`${ctx.base}/api/diagnostics`, { headers: ctx.headers }).then((r) => r.json());
    assert.deepEqual(diag.model_defaults, { m: { reasoning_effort: 'medium' } });
    const exported = await fetch(`${ctx.base}/api/config/export/redacted`, { headers: ctx.headers }).then((r) => r.json());
    assert.deepEqual(exported.model_defaults, { m: { reasoning_effort: 'medium' } });
  } finally {
    await ctx.close();
  }
});

test('模型名 __proto__：defaults 能存能读能清，且不污染对象原型', async () => {
  const ctx = await startApp(JSON.parse('{"__proto__":[{"provider_id":"chat-p","priority":1,"enabled":true}]}'));
  try {
    const url = `${ctx.base}/api/routes/${encodeURIComponent('__proto__')}/defaults`;
    const put = await fetch(url, {
      method: 'PUT', headers: ctx.headers, body: JSON.stringify({ reasoning_effort: 'high' }),
    });
    assert.equal(put.status, 200);
    assert.deepEqual(await put.json(), { model: '__proto__', reasoning_effort: 'high' });
    assert.equal(({}).reasoning_effort, undefined, '原型不能被改写');

    const got = await fetch(url, { headers: ctx.headers }).then((r) => r.json());
    assert.equal(got.reasoning_effort, 'high');

    const clear = await fetch(url, {
      method: 'PUT', headers: ctx.headers, body: JSON.stringify({ reasoning_effort: null }),
    });
    assert.equal(clear.status, 200);
    assert.equal((await clear.json()).reasoning_effort, null);
  } finally {
    await ctx.close();
  }
});
