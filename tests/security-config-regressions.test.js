import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { createApp } from '../server/src/app.js';
import { loadConfig } from '../server/src/config/loader.js';
import { gatewayExposureError } from '../server/src/middleware/auth.js';
import { buildAuthHeaders } from '../server/src/upstreams/request.js';
import { describeSecret, envReferenceName, resolveSecret } from '../server/src/security/secrets.js';
import { fetchProviderBalance } from '../server/src/upstreams/balance.js';

function baseConfig(overrides = {}) {
  return {
    gateway: {
      host: '127.0.0.1',
      port: 17888,
      local_api_key: 'client-key',
      admin_api_key: 'admin-key',
      request_timeout_ms: 1000,
      body_idle_ms: 1000,
      cooldown_error_ms: 100,
      cooldown_auth_ms: 100,
      max_log_entries: 20,
      ...(overrides.gateway || {}),
    },
    providers: overrides.providers || [],
    routes: overrides.routes || {},
  };
}

async function withGateway(cfg, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'llgw-security-test-'));
  const app = createApp(cfg, {
    configPath: path.join(dir, 'providers.json'),
    ledgerPath: path.join(dir, 'usage-ledger.json'),
  });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  try {
    await fn(`http://127.0.0.1:${server.address().port}`, app);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function bearer(key) {
  return { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' };
}

test('推理 key 与管理 key 权限互相隔离', async () => {
  await withGateway(baseConfig(), async (baseUrl) => {
    const inferenceWithClient = await fetch(`${baseUrl}/v1/models`, { headers: bearer('client-key') });
    assert.equal(inferenceWithClient.status, 200);

    const inferenceWithAdmin = await fetch(`${baseUrl}/v1/models`, { headers: bearer('admin-key') });
    assert.equal(inferenceWithAdmin.status, 401);

    const adminWithAdmin = await fetch(`${baseUrl}/api/providers`, { headers: bearer('admin-key') });
    assert.equal(adminWithAdmin.status, 200);

    const adminWithClient = await fetch(`${baseUrl}/api/providers`, { headers: bearer('client-key') });
    assert.equal(adminWithClient.status, 401);
    assert.equal((await adminWithClient.json()).error.type, 'admin_auth_failed');
  });
});

test('非回环监听未配置 admin_api_key 时管理接口应失败关闭', async () => {
  const cfg = baseConfig({ gateway: { host: '0.0.0.0', admin_api_key: '' } });
  await withGateway(cfg, async (baseUrl) => {
    const ping = await fetch(`${baseUrl}/api/ping`);
    assert.equal(ping.status, 200);

    const admin = await fetch(`${baseUrl}/api/providers`, { headers: bearer('client-key') });
    assert.equal(admin.status, 503);
    assert.equal((await admin.json()).error.type, 'admin_auth_not_configured');
  });
});

test('非回环监听拒绝公开默认 key 与共享管理 key', () => {
  assert.match(gatewayExposureError({
    host: '0.0.0.0',
    local_api_key: 'llgw-local-key-please-change',
    admin_api_key: '',
  }), /local_api_key/);
  assert.match(gatewayExposureError({
    host: '0.0.0.0',
    local_api_key: 'same-secret',
    admin_api_key: 'same-secret',
  }), /admin_api_key/);
  assert.equal(gatewayExposureError({
    host: '0.0.0.0',
    local_api_key: 'client-secret',
    admin_api_key: 'admin-secret',
  }), null);
});

test('count_tokens 拒绝非法 envelope，且特殊模型名不能命中对象原型', async () => {
  await withGateway(baseConfig(), async (baseUrl) => {
    const invalid = await fetch(`${baseUrl}/v1/messages/count_tokens`, {
      method: 'POST',
      headers: bearer('client-key'),
      body: 'null',
    });
    assert.equal(invalid.status, 400);

    for (const model of ['constructor', '__proto__', 'toString']) {
      const res = await fetch(`${baseUrl}/v1/messages/count_tokens`, {
        method: 'POST',
        headers: bearer('client-key'),
        body: JSON.stringify({ model, messages: [] }),
      });
      assert.equal(res.status, 200, model);
      assert.equal(typeof (await res.json()).input_tokens, 'number');
    }
  });
});

test('loadConfig 在启动前拒绝非法 provider 与悬空 route', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'llgw-config-test-'));
  const file = path.join(dir, 'providers.json');
  try {
    fs.writeFileSync(file, JSON.stringify({
      gateway: {},
      providers: [{ id: 'bad', type: 'openai-chat', base_url: 'file:///tmp/key' }],
      routes: {},
    }));
    assert.throws(() => loadConfig(file), /http\/https URL/);

    fs.writeFileSync(file, JSON.stringify({
      gateway: {},
      providers: [{ id: 'secret-url', type: 'openai-chat', base_url: 'https://user:secret@example.test/v1?api_key=secret' }],
      routes: {},
    }));
    assert.throws(() => loadConfig(file), /userinfo、query/);

    fs.writeFileSync(file, JSON.stringify({
      gateway: {},
      providers: [],
      routes: { model: [{ provider_id: 'missing', priority: 1 }] },
    }));
    assert.throws(() => loadConfig(file), /未知 provider_id/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('管理写入复用严格校验，且 __proto__ 可安全作为普通模型名', async () => {
  const provider = {
    id: 'p1',
    name: 'P1',
    type: 'openai-chat',
    base_url: 'http://127.0.0.1:9/v1',
    api_key: '',
    enabled: true,
    timeout_ms: 1000,
    headers: {},
    paths: {},
  };
  await withGateway(baseConfig({ providers: [provider] }), async (baseUrl) => {
    const badProvider = await fetch(`${baseUrl}/api/providers`, {
      method: 'POST',
      headers: bearer('admin-key'),
      body: JSON.stringify({ id: 'bad', type: 'openai-chat', base_url: 123 }),
    });
    assert.equal(badProvider.status, 400);

    const badRoute = await fetch(`${baseUrl}/api/routes/model`, {
      method: 'PUT',
      headers: bearer('admin-key'),
      body: JSON.stringify([null]),
    });
    assert.equal(badRoute.status, 400);

    const specialRoute = await fetch(`${baseUrl}/api/routes/${encodeURIComponent('__proto__')}`, {
      method: 'PUT',
      headers: bearer('admin-key'),
      body: JSON.stringify([{ provider_id: 'p1', priority: 1 }]),
    });
    assert.equal(specialRoute.status, 200);

    const models = await fetch(`${baseUrl}/v1/models`, { headers: bearer('client-key') });
    const ids = (await models.json()).data.map((item) => item.id);
    assert.ok(ids.includes('__proto__'));
  });
});

test('provider 列表不泄漏自定义 header，掩码回写会保留原凭据', async () => {
  const provider = {
    id: 'secret-provider',
    name: 'Secret Provider',
    type: 'openai-chat',
    base_url: 'http://127.0.0.1:9/v1',
    api_key: 'provider-api-secret',
    enabled: true,
    timeout_ms: 1000,
    headers: {
      Authorization: 'Bearer header-secret',
      'X-Api-Key': 'custom-header-key',
      'X-Region': 'internal-region',
    },
    paths: {},
  };
  const cfg = baseConfig({ providers: [provider] });

  await withGateway(cfg, async (baseUrl) => {
    const listedRes = await fetch(`${baseUrl}/api/providers`, { headers: bearer('admin-key') });
    assert.equal(listedRes.status, 200);
    const [listed] = await listedRes.json();
    const serialized = JSON.stringify(listed);
    assert.doesNotMatch(serialized, /provider-api-secret|header-secret|custom-header-key|internal-region/);
    assert.deepEqual(listed.headers, {
      Authorization: '***',
      'X-Api-Key': '***',
      'X-Region': '***',
    });

    const updateRes = await fetch(`${baseUrl}/api/providers/${provider.id}`, {
      method: 'PUT',
      headers: bearer('admin-key'),
      body: JSON.stringify({ ...listed, name: 'Renamed Provider' }),
    });
    assert.equal(updateRes.status, 200);
    assert.equal(cfg.providers[0].name, 'Renamed Provider');
    assert.equal(cfg.providers[0].api_key, 'provider-api-secret');
    assert.deepEqual(cfg.providers[0].headers, provider.headers);
  });
});

test('配置落盘失败时 provider 与 route 内存态会一起回滚', async () => {
  const provider = {
    id: 'stable',
    name: 'Stable',
    type: 'openai-chat',
    base_url: 'http://127.0.0.1:9/v1',
    api_key: '',
    enabled: true,
    timeout_ms: 1000,
    headers: {},
    paths: {},
  };
  const cfg = baseConfig({
    providers: [provider],
    routes: { model: [{ provider_id: 'stable', priority: 1, enabled: true }] },
  });

  await withGateway(cfg, async (baseUrl, app) => {
    app.saveConfig = () => { throw new Error('simulated disk failure'); };

    const addRes = await fetch(`${baseUrl}/api/providers`, {
      method: 'POST',
      headers: bearer('admin-key'),
      body: JSON.stringify({
        id: 'should-rollback',
        type: 'openai-chat',
        base_url: 'http://127.0.0.1:10/v1',
      }),
    });
    assert.equal(addRes.status, 500);
    assert.deepEqual(cfg.providers.map((item) => item.id), ['stable']);

    const deleteRes = await fetch(`${baseUrl}/api/providers/stable`, {
      method: 'DELETE',
      headers: bearer('admin-key'),
    });
    assert.equal(deleteRes.status, 500);
    assert.deepEqual(cfg.providers.map((item) => item.id), ['stable']);
    assert.deepEqual(cfg.routes.model, [{ provider_id: 'stable', priority: 1, enabled: true }]);
  });
});

test('环境变量凭据只在运行时解析，严格引用且自定义 header 同样支持', () => {
  const old = process.env.LLGW_TEST_PROVIDER_KEY;
  const oldHeader = process.env.LLGW_TEST_HEADER;
  process.env.LLGW_TEST_PROVIDER_KEY = 'runtime-provider-secret';
  process.env.LLGW_TEST_HEADER = 'runtime-header-secret';
  try {
    assert.equal(envReferenceName('${LLGW_TEST_PROVIDER_KEY}'), 'LLGW_TEST_PROVIDER_KEY');
    assert.equal(envReferenceName('prefix-${LLGW_TEST_PROVIDER_KEY}'), null);
    assert.equal(resolveSecret('${LLGW_TEST_PROVIDER_KEY}', { field: 'test' }), 'runtime-provider-secret');
    const provider = {
      id: 'env-provider', type: 'openai-chat', api_key: '${LLGW_TEST_PROVIDER_KEY}',
      headers: { 'X-Secret': '${LLGW_TEST_HEADER}', 'X-Plain': 'plain' },
    };
    const headers = buildAuthHeaders(provider);
    assert.equal(headers.Authorization, 'Bearer runtime-provider-secret');
    assert.equal(headers['X-Secret'], 'runtime-header-secret');
    assert.equal(provider.api_key, '${LLGW_TEST_PROVIDER_KEY}');
    assert.equal(provider.headers['X-Secret'], '${LLGW_TEST_HEADER}');
    assert.deepEqual(describeSecret(provider.api_key), {
      source: 'environment', variable: 'LLGW_TEST_PROVIDER_KEY', configured: true,
    });
  } finally {
    if (old === undefined) delete process.env.LLGW_TEST_PROVIDER_KEY;
    else process.env.LLGW_TEST_PROVIDER_KEY = old;
    if (oldHeader === undefined) delete process.env.LLGW_TEST_HEADER;
    else process.env.LLGW_TEST_HEADER = oldHeader;
  }
});

test('环境变量凭据不出现在管理 API，安全导出只返回掩码/引用', async () => {
  const oldLocal = process.env.LLGW_TEST_LOCAL_KEY;
  const oldAdmin = process.env.LLGW_TEST_ADMIN_KEY;
  const oldProvider = process.env.LLGW_TEST_UPSTREAM_KEY;
  process.env.LLGW_TEST_LOCAL_KEY = 'runtime-local-secret';
  process.env.LLGW_TEST_ADMIN_KEY = 'runtime-admin-secret';
  process.env.LLGW_TEST_UPSTREAM_KEY = 'runtime-upstream-secret';
  try {
    const provider = {
      id: 'env-provider', name: 'Env Provider', type: 'openai-chat',
      base_url: 'http://127.0.0.1:9/v1', api_key: '${LLGW_TEST_UPSTREAM_KEY}',
      enabled: true, timeout_ms: 1000, headers: { 'X-Token': '${LLGW_TEST_UPSTREAM_KEY}' }, paths: {},
    };
    const cfg = baseConfig({
      gateway: { local_api_key: '${LLGW_TEST_LOCAL_KEY}', admin_api_key: '${LLGW_TEST_ADMIN_KEY}' },
      providers: [provider],
    });
    await withGateway(cfg, async (baseUrl) => {
      const headers = { Authorization: 'Bearer runtime-admin-secret', 'Content-Type': 'application/json' };
      const listedRes = await fetch(`${baseUrl}/api/providers`, { headers });
      assert.equal(listedRes.status, 200);
      const listedText = await listedRes.text();
      assert.doesNotMatch(listedText, /runtime-(?:local|admin|upstream)-secret/);
      assert.match(listedText, /environment/);
      const listed = JSON.parse(listedText)[0];
      const roundTripRes = await fetch(`${baseUrl}/api/providers/env-provider`, {
        method: 'PUT', headers, body: JSON.stringify({ ...listed, name: 'Env Provider Renamed' }),
      });
      assert.equal(roundTripRes.status, 200);
      assert.equal(cfg.providers[0].api_key, '${LLGW_TEST_UPSTREAM_KEY}');

      const keyRes = await fetch(`${baseUrl}/api/providers/env-provider/key`, { headers });
      assert.equal(keyRes.status, 200);
      const key = await keyRes.json();
      assert.equal(key.api_key_source, 'environment');
      assert.equal(key.api_key_variable, 'LLGW_TEST_UPSTREAM_KEY');
      assert.doesNotMatch(JSON.stringify(key), /runtime-upstream-secret/);

      const exportRes = await fetch(`${baseUrl}/api/config/export/redacted`, { headers });
      assert.equal(exportRes.status, 200);
      const exported = await exportRes.json();
      const exportText = JSON.stringify(exported);
      assert.equal(exported.redacted, true);
      assert.match(exportText, /LLGW_TEST_UPSTREAM_KEY/);
      assert.doesNotMatch(exportText, /runtime-(?:local|admin|upstream)-secret/);

      const rawRes = await fetch(`${baseUrl}/api/config/export`, { headers });
      assert.equal(rawRes.status, 403);
      assert.equal((await rawRes.json()).error.type, 'raw_export_disabled');
      assert.equal(cfg.gateway.admin_api_key, '${LLGW_TEST_ADMIN_KEY}');
      assert.equal(cfg.providers[0].api_key, '${LLGW_TEST_UPSTREAM_KEY}');
    });
  } finally {
    if (oldLocal === undefined) delete process.env.LLGW_TEST_LOCAL_KEY;
    else process.env.LLGW_TEST_LOCAL_KEY = oldLocal;
    if (oldAdmin === undefined) delete process.env.LLGW_TEST_ADMIN_KEY;
    else process.env.LLGW_TEST_ADMIN_KEY = oldAdmin;
    if (oldProvider === undefined) delete process.env.LLGW_TEST_UPSTREAM_KEY;
    else process.env.LLGW_TEST_UPSTREAM_KEY = oldProvider;
  }
});

test('缺失环境变量返回明确但不泄密的配置错误', async () => {
  const old = process.env.LLGW_MISSING_ADMIN_KEY;
  delete process.env.LLGW_MISSING_ADMIN_KEY;
  try {
    const cfg = baseConfig({ gateway: { admin_api_key: '${LLGW_MISSING_ADMIN_KEY}' } });
    await withGateway(cfg, async (baseUrl) => {
      const res = await fetch(`${baseUrl}/api/providers`, { headers: bearer('anything') });
      assert.equal(res.status, 503);
      const body = await res.json();
      assert.equal(body.error.type, 'SECRET_ENV_MISSING');
      assert.match(body.error.message, /LLGW_MISSING_ADMIN_KEY/);
      assert.doesNotMatch(body.error.message, /anything/);
    });
  } finally {
    if (old === undefined) delete process.env.LLGW_MISSING_ADMIN_KEY;
    else process.env.LLGW_MISSING_ADMIN_KEY = old;
  }
});

test('余额查询同样解析环境变量凭据，且缺失时安全失败', async () => {
  const old = process.env.LLGW_TEST_BALANCE_KEY;
  process.env.LLGW_TEST_BALANCE_KEY = 'balance-runtime-secret';
  let seenAuth = '';
  const upstream = http.createServer((req, res) => {
    seenAuth = String(req.headers.authorization || '');
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ hard_limit_usd: 20 }));
  });
  upstream.listen(0, '127.0.0.1');
  await new Promise((resolve) => upstream.once('listening', resolve));
  try {
    const provider = {
      id: 'balance-env', type: 'openai-chat',
      base_url: `http://127.0.0.1:${upstream.address().port}/v1`,
      api_key: '${LLGW_TEST_BALANCE_KEY}', headers: {},
    };
    const result = await fetchProviderBalance(provider);
    assert.equal(result.ok, true);
    assert.equal(seenAuth, 'Bearer balance-runtime-secret');
    assert.equal(provider.api_key, '${LLGW_TEST_BALANCE_KEY}');

    delete process.env.LLGW_TEST_BALANCE_KEY;
    const missing = await fetchProviderBalance(provider);
    assert.equal(missing.ok, false);
    assert.equal(missing.errorInfo.kind, 'SECRET_ENV_MISSING');
    assert.doesNotMatch(JSON.stringify(missing), /balance-runtime-secret/);
  } finally {
    await new Promise((resolve) => upstream.close(resolve));
    if (old === undefined) delete process.env.LLGW_TEST_BALANCE_KEY;
    else process.env.LLGW_TEST_BALANCE_KEY = old;
  }
});

test('管理 API 校验并持久化 provider/route 并发上限', async () => {
  const provider = {
    id: 'limited', name: 'Limited', type: 'openai-chat',
    base_url: 'http://127.0.0.1:9/v1', api_key: '', enabled: true,
    timeout_ms: 1000, headers: {}, paths: {},
  };
  const cfg = baseConfig({ providers: [provider], routes: { model: [{ provider_id: 'limited', priority: 1, enabled: true }] } });
  await withGateway(cfg, async (baseUrl) => {
    const providerRes = await fetch(`${baseUrl}/api/providers/limited`, {
      method: 'PUT', headers: bearer('admin-key'), body: JSON.stringify({ max_concurrency: 3 }),
    });
    assert.equal(providerRes.status, 200);
    assert.equal((await providerRes.json()).max_concurrency, 3);

    const routeRes = await fetch(`${baseUrl}/api/routes/model`, {
      method: 'PUT', headers: bearer('admin-key'),
      body: JSON.stringify([{ provider_id: 'limited', priority: 1, enabled: true, max_concurrency: 2 }]),
    });
    assert.equal(routeRes.status, 200);
    assert.equal((await routeRes.json())[0].max_concurrency, 2);

    const invalid = await fetch(`${baseUrl}/api/routes/model`, {
      method: 'PUT', headers: bearer('admin-key'),
      body: JSON.stringify([{ provider_id: 'limited', max_concurrency: 0 }]),
    });
    assert.equal(invalid.status, 400);
  });
});
