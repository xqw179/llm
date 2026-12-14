import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createModelCatalog, catalogView, scanProviders } from '../server/src/core/modelCatalog.js';
import { createApp } from '../server/src/app.js';

function tempDir() { return fs.mkdtempSync(path.join(os.tmpdir(), 'llgw-catalog-')); }

test('模型目录扫描限制并发，且只持久化安全字段', async () => {
  const dir = tempDir();
  const catalog = createModelCatalog(path.join(dir, 'model-catalog.json'));
  const providers = Array.from({ length: 7 }, (_, i) => ({ id: `p${i}`, enabled: true }));
  let active = 0; let maxActive = 0;
  const results = await scanProviders(providers, {
    concurrency: 3,
    fetcher: async (provider) => {
      active += 1; maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => setTimeout(resolve, 3));
      active -= 1;
      if (provider.id === 'p6') return { ok: false, status: 0, errorInfo: { kind: 'SECRET_ENV_MISSING' }, message: 'secret-should-not-persist' };
      if (provider.id === 'p5') return { ok: false, status: 429, errorInfo: { kind: 'rate_limit' }, message: 'secret-should-not-persist' };
      return { ok: true, models: ['z-model', 'a-model', 'a-model'] };
    },
  });
  assert.equal(maxActive, 3);
  catalog.replaceForProviders(results);
  const saved = JSON.parse(fs.readFileSync(catalog.path, 'utf8'));
  assert.ok(saved.entries.every((e) => Object.keys(e).every((key) => ['provider_id', 'model_id', 'status', 'scanned_at', 'error'].includes(key))));
  assert.ok(!JSON.stringify(saved).includes('secret-should-not-persist'));
  assert.match(saved.entries.find((e) => e.provider_id === 'p5').error, /^rate_limit/);
  assert.equal(saved.entries.find((e) => e.provider_id === 'p6').error, 'SECRET_ENV_MISSING');
  assert.equal(catalogView(catalog.entries()).by_provider.length, 7);
  assert.equal(catalogView(catalog.entries()).models.length, 2);
});

test('目录 API 提供首页三类模型和 Python 出口状态', async () => {
  const dir = tempDir();
  const app = createApp({
    gateway: { host: '127.0.0.1', port: 0, local_api_key: 'test-key', max_log_entries: 10 },
    providers: [{ id: 'p', name: 'P', type: 'openai-chat', base_url: 'https://api.example.com/v1', api_key: '', enabled: true, egress: 'python' }],
    routes: { registered: [{ provider_id: 'p', priority: 1, enabled: true }] },
  }, { configPath: path.join(dir, 'providers.json'), ledgerPath: path.join(dir, 'ledger.json'), catalogPath: path.join(dir, 'model-catalog.json') });
  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  try {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/overview`, { headers: { Authorization: 'Bearer test-key' } });
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.counts.providers, 1);
    assert.deepEqual(body.registered_models, ['registered']);
    assert.deepEqual(body.healthy_models, [], '未实际成功请求的已注册模型不能标为健康');
    assert.equal(body.sidecar.required, true);
    assert.ok(['online', 'offline'].includes(body.sidecar.status));
    assert.match(body.sidecar.reason, /sidecar|8788|Python 出口/);

    app.health.recordSuccess('p', 'registered', { duration_ms: 12 });
    const verified = await fetch(`http://127.0.0.1:${server.address().port}/api/overview`, { headers: { Authorization: 'Bearer test-key' } });
    assert.deepEqual((await verified.json()).healthy_models, ['registered']);
  } finally { await new Promise((resolve) => server.close(resolve)); }
});
