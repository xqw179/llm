import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { UsageLedger } from '../server/src/core/usageLedger.js';
import { createApp } from '../server/src/app.js';

function tempFile(name) {
  return path.join(fs.mkdtempSync(path.join(os.tmpdir(), `llgw-observe-${name}-`)), 'data.json');
}

test('UsageLedger snapshot：每个 group 的 cache_hit_rate 与 totals 口径一致', () => {
  const ledger = new UsageLedger(tempFile('ledger'));
  ledger.record('m1', 'p1', 'codex', { input: 100, output: 10, cache_read: 25 });
  ledger.record('m1', 'p1', 'codex', { input: 50, output: 5, cache_read: 15 });

  const snapshot = ledger.snapshot();
  const group = snapshot.groups[0];
  assert.equal(group.input_tokens, 150);
  assert.equal(group.cache_read_tokens, 40);
  assert.equal(group.cache_hit_rate, 40 / 150);
  assert.equal(snapshot.totals.cache_hit_rate, 40 / 150);
});

test('GET /api/spend：明确标识当前进程日志环口径并遵守上限', async () => {
  const configPath = tempFile('config');
  const app = createApp({
    gateway: { host: '127.0.0.1', port: 0, local_api_key: 'test-key', max_log_entries: 2 },
    providers: [],
    routes: {},
  }, { configPath, ledgerPath: tempFile('ledger') });
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  try {
    app.logs.add({ model: 'm', provider_id: 'p', final_status: 200, cost: 1 });
    app.logs.add({ model: 'm', provider_id: 'p', final_status: 200, cost: 2 });
    app.logs.add({ model: 'm', provider_id: '__proto__', final_status: 200, cost: 4 });

    const res = await fetch(`http://127.0.0.1:${server.address().port}/api/spend`, {
      headers: { Authorization: 'Bearer test-key' },
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.scope, 'current_process_log_ring');
    assert.equal(body.max_log_entries, 2);
    assert.equal(body.retained_entries, 2);
    assert.equal(body.total_calls, 2);
    assert.equal(body.total_cost, 6);
    assert.deepEqual(body.providers, [
      { id: '__proto__', cost: 4, calls: 1 },
      { id: 'p', cost: 2, calls: 1 },
    ]);
    assert.match(body.note, /当前进程内存日志环/);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('管理 async 路由 rejected Promise：返回 500 而不是悬挂', async () => {
  const app = createApp({
    gateway: { host: '127.0.0.1', port: 0, local_api_key: 'test-key', max_log_entries: 10 },
    // 非字符串 base_url 会让 modelsRequestPath 抛出 rejected Promise，
    // 用来验证 Express 4 管理路由的统一 async guard。
    providers: [{ id: 'broken', name: 'Broken', type: 'openai-chat', base_url: 123, api_key: '' }],
    routes: {},
  }, { configPath: tempFile('config-async'), ledgerPath: tempFile('ledger-async') });
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  try {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/api/providers/broken/models`, {
      method: 'POST',
      headers: { Authorization: 'Bearer test-key', 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(res.status, 500);
    assert.deepEqual(await res.json(), {
      error: { type: 'internal_error', message: '网关内部错误，请查看服务端日志' },
    });
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
