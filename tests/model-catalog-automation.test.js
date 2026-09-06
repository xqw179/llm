import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createModelCatalog, loadCatalog } from '../server/src/core/modelCatalog.js';
import { createModelCatalogScheduler } from '../server/src/core/modelCatalogScheduler.js';
import { createApp } from '../server/src/app.js';

function tempPath() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'llgw-catalog-v2-'));
  return path.join(dir, 'model-catalog.json');
}

test('模型目录 v1/数组格式可读，v2 只保存安全字段并记录增删/失败/恢复事件', () => {
  const catalogPath = tempPath();
  fs.writeFileSync(catalogPath, JSON.stringify({
    version: 1,
    entries: [{ provider_id: 'p', model_id: 'old', status: 'available', scanned_at: '2026-01-01T00:00:00.000Z', body: 'secret' }],
  }));
  const catalog = createModelCatalog(catalogPath);
  assert.deepEqual(loadCatalog(catalogPath)[0].model_id, 'old');

  catalog.replaceForProviders([{
    provider_id: 'p', ok: true, models: ['old', 'new'],
    entries: [{ provider_id: 'p', model_id: 'old', status: 'available', scanned_at: '2026-01-02T00:00:00.000Z', body: 'do-not-save' },
      { provider_id: 'p', model_id: 'new', status: 'available', scanned_at: '2026-01-02T00:00:00.000Z' }],
  }], { source: 'scheduled', scannedAt: '2026-01-02T00:00:00.000Z' });
  catalog.replaceForProviders([{
    provider_id: 'p', ok: true, models: ['new'],
    entries: [{ provider_id: 'p', model_id: 'new', status: 'available', scanned_at: '2026-01-03T00:00:00.000Z' }],
  }], { source: 'scheduled', scannedAt: '2026-01-03T00:00:00.000Z' });
  catalog.replaceForProviders([{
    provider_id: 'p', ok: false, models: [], error: 'network_error (HTTP 500)',
    entries: [{ provider_id: 'p', model_id: '', status: 'error', scanned_at: '2026-01-04T00:00:00.000Z', error: 'network_error (HTTP 500)' }],
  }], { source: 'scheduled', scannedAt: '2026-01-04T00:00:00.000Z' });
  catalog.replaceForProviders([{
    provider_id: 'p', ok: true, models: ['new'],
    entries: [{ provider_id: 'p', model_id: 'new', status: 'available', scanned_at: '2026-01-05T00:00:00.000Z' }],
  }], { source: 'scheduled', scannedAt: '2026-01-05T00:00:00.000Z' });

  const saved = JSON.parse(fs.readFileSync(catalogPath, 'utf8'));
  assert.equal(saved.version, 2);
  assert.ok(saved.entries.every((entry) => Object.keys(entry).every((key) =>
    ['provider_id', 'model_id', 'status', 'scanned_at', 'source', 'error'].includes(key))));
  assert.ok(!JSON.stringify(saved).includes('do-not-save'));
  assert.ok(!JSON.stringify(saved).includes('secret'));
  assert.deepEqual(catalog.events().map((event) => event.type), [
    'model_added', 'model_removed', 'scan_failed', 'scan_recovered',
  ]);
  assert.ok(catalog.events().every((event) => !('url' in event) && !('headers' in event) && !('key' in event) && !('body' in event)));
});

test('模型目录调度器默认关闭，支持热更新，手动运行不重叠', async () => {
  const catalog = createModelCatalog(tempPath());
  const cfg = { catalog_auto_scan_enabled: false, catalog_scan_interval_minutes: 5 };
  let active = 0;
  let maxActive = 0;
  const scheduler = createModelCatalogScheduler({
    catalog,
    config: () => cfg,
    providers: () => [{ id: 'p', enabled: true }],
    scanner: async () => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => setTimeout(resolve, 15));
      active -= 1;
      return [{ provider_id: 'p', ok: true, models: ['luna'], entries: [{
        provider_id: 'p', model_id: 'luna', status: 'available', scanned_at: new Date().toISOString(),
      }] }];
    },
  });

  assert.equal(scheduler.status().enabled, false);
  scheduler.start();
  assert.equal(scheduler.status().started, true);
  assert.equal(scheduler.status().next_run_at, null);
  const first = scheduler.runNow();
  const second = scheduler.runNow();
  assert.strictEqual(first, second);
  await first;
  assert.equal(maxActive, 1);
  assert.equal(scheduler.status().skipped_overlapping, 1);
  assert.equal(catalog.events()[0].model_id, 'luna');

  cfg.catalog_auto_scan_enabled = true;
  cfg.catalog_scan_interval_minutes = 10;
  scheduler.updateConfig();
  assert.equal(scheduler.status().enabled, true);
  assert.equal(scheduler.status().interval_minutes, 10);
  scheduler.stop();
  assert.equal(scheduler.status().next_run_at, null);
});

test('模型目录调度器会实际触发 timer，热更新可启停并重排下一次扫描', async () => {
  const catalog = createModelCatalog(tempPath());
  const pending = new Map();
  const delays = [];
  let nextId = 0;
  const timerApi = {
    setTimeout(fn, delay) {
      const id = ++nextId;
      pending.set(id, fn);
      delays.push(delay);
      return id;
    },
    clearTimeout(id) { pending.delete(id); },
  };
  const cfg = { catalog_auto_scan_enabled: true, catalog_scan_interval_minutes: 5 };
  let scans = 0;
  const scheduler = createModelCatalogScheduler({
    catalog,
    config: () => cfg,
    providers: [{ id: 'p', enabled: true }],
    timerApi,
    scanner: async () => {
      scans += 1;
      return [{ provider_id: 'p', ok: true, models: ['luna'], entries: [{
        provider_id: 'p', model_id: 'luna', status: 'available', scanned_at: new Date().toISOString(),
      }] }];
    },
  });
  scheduler.start();
  assert.equal(pending.size, 1);
  assert.equal(delays[0], 5 * 60 * 1000);
  const firstTimer = pending.keys().next().value;
  const firstCallback = pending.get(firstTimer);
  pending.delete(firstTimer);
  firstCallback();
  while (scheduler.status().running) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(scans, 1);
  assert.equal(pending.size, 1, '完成后应安排下一次扫描');

  cfg.catalog_auto_scan_enabled = false;
  scheduler.updateConfig();
  assert.equal(pending.size, 0, '关闭配置应清除待执行 timer');
  cfg.catalog_auto_scan_enabled = true;
  cfg.catalog_scan_interval_minutes = 10;
  scheduler.updateConfig();
  assert.equal(pending.size, 1);
  assert.equal(delays.at(-1), 10 * 60 * 1000);
  scheduler.stop();
});

test('目录相关 API 不返回 api_key/header/base_url 或原始错误正文', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'llgw-catalog-api-'));
  const catalogPath = path.join(dir, 'model-catalog.json');
  const app = createApp({
    gateway: { host: '127.0.0.1', port: 0, local_api_key: 'test-key', admin_api_key: '', max_log_entries: 10 },
    providers: [{ id: 'p', name: 'P', type: 'openai-chat', base_url: 'https://upstream.invalid/v1', api_key: 'RAW_PROVIDER_KEY', enabled: true, headers: { Authorization: 'RAW_HEADER' } }],
    routes: { registered: [{ provider_id: 'p', priority: 1, enabled: true }] },
  }, { configPath: path.join(dir, 'providers.json'), ledgerPath: path.join(dir, 'ledger.json'), catalogPath });
  app.modelCatalog.replaceForProviders([{
    provider_id: 'p', ok: false, models: [], error: 'RAW_ERROR_BODY should never be persisted',
    entries: [{ provider_id: 'p', model_id: '', status: 'error', scanned_at: new Date().toISOString(),
      error: 'RAW_ERROR_BODY should never be persisted', url: 'https://secret.invalid', header: 'RAW_HEADER', key: 'RAW_PROVIDER_KEY', body: 'RAW_BODY' }],
  }]);
  const inMemoryEntry = app.modelCatalog.entries()[0];
  assert.deepEqual(Object.keys(inMemoryEntry).sort(), ['error', 'model_id', 'provider_id', 'scanned_at', 'status']);
  assert.equal(inMemoryEntry.error, 'unknown_error');
  const server = await new Promise((resolve) => { const listener = app.listen(0, '127.0.0.1', () => resolve(listener)); });
  try {
    for (const endpoint of ['/api/catalog', '/api/overview', '/api/catalog/history']) {
      const response = await fetch(`http://127.0.0.1:${server.address().port}${endpoint}`, { headers: { Authorization: 'Bearer test-key' } });
      // history is optional until the route is wired by the host app; when
      // present it must obey the same redaction contract as catalog/overview.
      assert.ok(response.status === 200 || (endpoint === '/api/catalog/history' && response.status === 404));
      if (response.status !== 200) continue;
      const body = await response.text();
      for (const secret of ['RAW_PROVIDER_KEY', 'RAW_HEADER', 'upstream.invalid', 'RAW_ERROR_BODY', 'RAW_BODY']) {
        assert.equal(body.includes(secret), false, `${endpoint} 不应包含 ${secret}`);
      }
    }
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
