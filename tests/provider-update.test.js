import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../server/src/app.js';
import { loadConfig } from '../server/src/config/loader.js';

function tempDir() { return fs.mkdtempSync(path.join(os.tmpdir(), 'llgw-upd-')); }

async function withApp(run) {
  const dir = tempDir();
  const configPath = path.join(dir, 'providers.json');
  const app = createApp(oneProviderConfig(), {
    configPath,
    ledgerPath: path.join(dir, 'ledger.json'),
    catalogPath: path.join(dir, 'model-catalog.json'),
  });
  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = (p, init = {}) => fetch(base + p, {
    ...init,
    headers: { 'content-type': 'application/json', authorization: 'Bearer admin-key', ...(init.headers || {}) },
  });
  const put = (body) => call('/api/providers/a', { method: 'PUT', body: JSON.stringify(body) });
  const onDisk = () => JSON.parse(fs.readFileSync(configPath, 'utf8'));
  try {
    await run({ app, call, put, onDisk, configPath });
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

function oneProviderConfig() {
  return {
    gateway: { host: '127.0.0.1', port: 0, local_api_key: 'test-key', admin_api_key: 'admin-key', max_log_entries: 10 },
    providers: [
      { id: 'a', name: 'A', type: 'openai-chat', base_url: 'http://127.0.0.1:18001/v1', api_key: 'sk-old', enabled: true },
    ],
    routes: { m: [{ provider_id: 'a', priority: 1, enabled: true }] },
  };
}

// 连续两次鉴权失败 = 熔断（第一次只计数），与 health.js 的语义一致
function tripBreaker(app) {
  app.health.recordProviderAuthFailure('a');
  app.health.recordProviderAuthFailure('a');
  assert.equal(app.health.isProviderBlocked('a'), true, '夹具前置：provider 应已熔断');
}

test('换新 key：解除熔断、响应 auth_cleared=true、磁盘落新值', async () => {
  await withApp(async ({ app, put, onDisk }) => {
    tripBreaker(app);
    const res = await put({ api_key: 'sk-brand-new' });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.auth_cleared, true, '换 key 必须回报已解熔断');
    assert.equal(app.health.isProviderBlocked('a'), false, '换 key 后不该继续 503 provider_auth_blocked');
    assert.equal(onDisk().providers[0].api_key, 'sk-brand-new');
    assert.ok(!String(body.api_key || '').includes('brand-new'), '响应必须仍是掩码');
  });
});

test('只改 name / base_url：不解熔断，响应 auth_cleared=false', async () => {
  await withApp(async ({ app, put }) => {
    tripBreaker(app);
    const res = await put({ name: '改名了', base_url: 'http://127.0.0.1:18009/v1' });
    assert.equal(res.status, 200);
    assert.equal((await res.json()).auth_cleared, false, '改名字不能当换 key 用');
    assert.equal(app.health.isProviderBlocked('a'), true, '熔断必须保留');
  });
});

test('api_key 只有前后空白不同：不算换 key，且磁盘不落空白', async () => {
  await withApp(async ({ app, put, onDisk }) => {
    tripBreaker(app);
    const res = await put({ api_key: '  sk-old  ' });
    assert.equal(res.status, 200);
    assert.equal((await res.json()).auth_cleared, false, '多敲空格不是换 key');
    assert.equal(app.health.isProviderBlocked('a'), true);
    assert.equal(onDisk().providers[0].api_key, 'sk-old', 'trim 后与旧值相同，不该带空白落盘');
  });
});

test('api_key 前后带换行的真新 key：trim 后落盘并解除熔断', async () => {
  await withApp(async ({ app, put, onDisk }) => {
    tripBreaker(app);
    const res = await put({ api_key: '\n  sk-with-newline  \n' });
    assert.equal(res.status, 200);
    assert.equal((await res.json()).auth_cleared, true);
    assert.equal(onDisk().providers[0].api_key, 'sk-with-newline', '首尾空白/换行必须被 trim 掉');
    assert.equal(app.health.isProviderBlocked('a'), false);
  });
});

test('PUT 不接受运行时派生字段：auth_blocked/quarantine_until/__missing 不落盘', async () => {
  await withApp(async ({ put, onDisk }) => {
    const res = await put({
      name: 'B',
      auth_blocked: true,
      auth_failures: 7,
      quarantine_until: Date.now() + 600000,
      remaining_ms: 600000,
      __missing: ['openai-responses'],
      api_key_fingerprint: 'deadbeef',
      api_key_source: 'environment',
      api_key_variable: 'NOPE',
    });
    assert.equal(res.status, 200);
    const saved = onDisk().providers[0];
    for (const key of ['auth_blocked', 'auth_failures', 'quarantine_until', 'remaining_ms', '__missing',
      'api_key_fingerprint', 'api_key_source', 'api_key_variable']) {
      assert.equal(Object.hasOwn(saved, key), false, `${key} 是派生/视图字段，不能进配置文件`);
    }
    assert.equal(saved.name, 'B');
  });
});

test('PUT 清理 cost/group 后不残留 $ 前缀控制标记', async () => {
  await withApp(async ({ put, onDisk }) => {
    assert.equal((await put({ cost_usd: 0.5, group: 'vip' })).status, 200);
    assert.equal(onDisk().providers[0].cost_usd, 0.5);
    assert.equal(onDisk().providers[0].group, 'vip');
    assert.equal((await put({ cost_usd: '', group: '' })).status, 200);
    const saved = onDisk().providers[0];
    assert.equal(Object.hasOwn(saved, 'cost_usd'), false, '空串等于清除');
    assert.equal(Object.hasOwn(saved, 'group'), false);
    assert.deepEqual(Object.keys(saved).filter((k) => k.startsWith('$')), [], '控制标记不能落盘');
  });
});

test('loadConfig 静默剔除历史遗留的 __ 前缀键，不因此拒绝启动', () => {
  const dir = tempDir();
  const file = path.join(dir, 'providers.json');
  fs.writeFileSync(file, JSON.stringify({
    gateway: { local_api_key: 'k', admin_api_key: 'ak' },
    providers: [{
      id: 'p', name: 'P', type: 'openai-chat', base_url: 'http://127.0.0.1:18001/v1',
      api_key: 'sk-p', __missing: ['openai-responses'], __draft: true,
    }],
    routes: {},
  }));
  const cfg = loadConfig(file);
  assert.equal(Object.hasOwn(cfg.providers[0], '__missing'), false);
  assert.equal(Object.hasOwn(cfg.providers[0], '__draft'), false);
  assert.equal(cfg.providers[0].id, 'p');
});

test('换 key 后响应携带实时熔断状态：auth_blocked=false / remaining_ms=0', async () => {
  await withApp(async ({ app, put }) => {
    tripBreaker(app);
    const body = await (await put({ api_key: 'sk-fresh' })).json();
    assert.equal(body.auth_cleared, true);
    assert.equal(body.auth_blocked, false, '前端据此判断该说「已解除」还是「仍生效」');
    assert.equal(body.remaining_ms, 0);
  });
});

test('只改 name 且仍在熔断中：响应回报 auth_blocked=true 与非零 remaining_ms', async () => {
  await withApp(async ({ app, put }) => {
    tripBreaker(app);
    const body = await (await put({ name: '只改名' })).json();
    assert.equal(body.auth_cleared, false);
    assert.equal(body.auth_blocked, true);
    assert.ok(body.remaining_ms > 0, '前端要能显示剩余时间');
  });
});

test('本来没熔断的 provider 换 key：auth_cleared=false 且 auth_blocked=false', async () => {
  await withApp(async ({ put }) => {
    const body = await (await put({ api_key: 'sk-fresh2' })).json();
    assert.equal(body.auth_cleared, false, '没熔断就无所谓解除，不该谎报');
    assert.equal(body.auth_blocked, false);
  });
});
