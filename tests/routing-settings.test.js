import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../server/src/app.js';
import { loadConfig } from '../server/src/config/loader.js';

function tempDir() { return fs.mkdtempSync(path.join(os.tmpdir(), 'llgw-routing-settings-')); }

test('旧配置加载时补齐智能路由与自动目录默认值', () => {
  const dir = tempDir();
  const configPath = path.join(dir, 'providers.json');
  fs.writeFileSync(configPath, JSON.stringify({
    gateway: { host: '127.0.0.1', port: 17888, local_api_key: 'k', admin_api_key: '' },
    providers: [], routes: {},
  }));
  const cfg = loadConfig(configPath);
  assert.equal(cfg.gateway.routing_strategy, 'priority');
  assert.equal(cfg.gateway.routing_profile, 'balanced');
  assert.equal(cfg.gateway.routing_exploration_interval, 20);
  assert.equal(cfg.gateway.catalog_auto_scan_enabled, false);
  assert.equal(cfg.gateway.catalog_scan_interval_minutes, 360);
});

test('路由设置 API 校验并持久化 profile 与探索间隔', async () => {
  const dir = tempDir();
  const configPath = path.join(dir, 'providers.json');
  const app = createApp({
    gateway: {
      host: '127.0.0.1', port: 0, local_api_key: 'test-key', admin_api_key: '',
      request_timeout_ms: 1000, body_idle_ms: 1000, cooldown_error_ms: 1000,
      cooldown_auth_ms: 1000, max_log_entries: 10, routing_strategy: 'priority',
      routing_profile: 'balanced', routing_exploration_interval: 20,
      catalog_auto_scan_enabled: false, catalog_scan_interval_minutes: 360,
      health_ewma_alpha: 0.2, persistent_logs: false,
      max_log_file_bytes: 1024, log_retention: 1,
    },
    providers: [], routes: {},
  }, {
    configPath,
    ledgerPath: path.join(dir, 'ledger.json'),
    catalogPath: path.join(dir, 'catalog.json'),
    logPath: path.join(dir, 'gateway.jsonl'),
  });
  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const headers = { Authorization: 'Bearer test-key', 'Content-Type': 'application/json' };
  try {
    const updated = await fetch(`${base}/api/routing/settings`, {
      method: 'PUT', headers,
      body: JSON.stringify({ strategy: 'adaptive', profile: 'latency', exploration_interval: 10 }),
    });
    assert.equal(updated.status, 200);
    assert.deepEqual(await updated.json(), { strategy: 'adaptive', profile: 'latency', exploration_interval: 10 });
    const saved = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    assert.equal(saved.gateway.routing_profile, 'latency');
    assert.equal(saved.gateway.routing_exploration_interval, 10);

    const invalid = await fetch(`${base}/api/routing/settings`, {
      method: 'PUT', headers,
      body: JSON.stringify({ strategy: 'adaptive', profile: 'magic', exploration_interval: 1 }),
    });
    assert.equal(invalid.status, 400);
  } finally {
    fs.unwatchFile(configPath);
    await new Promise((resolve) => server.close(resolve));
  }
});

test('目录设置、变化历史、可信等级与路由预览完成管理闭环', async () => {
  const dir = tempDir();
  const configPath = path.join(dir, 'providers.json');
  const gateway = {
    host: '127.0.0.1', port: 0, local_api_key: 'test-key', admin_api_key: '',
    request_timeout_ms: 1000, body_idle_ms: 1000, cooldown_error_ms: 1000,
    cooldown_auth_ms: 1000, max_log_entries: 10, routing_strategy: 'adaptive',
    routing_profile: 'reliability', routing_exploration_interval: 20,
    catalog_auto_scan_enabled: false, catalog_scan_interval_minutes: 360,
    health_ewma_alpha: 0.2, persistent_logs: false,
    max_log_file_bytes: 1024, log_retention: 1,
  };
  const app = createApp({
    gateway,
    providers: [{ id: 'p', name: 'P', type: 'openai-chat', base_url: 'https://example.invalid/v1', api_key: 'secret-value', enabled: true, headers: { Authorization: 'hidden' }, paths: {} }],
    routes: { m: [{ provider_id: 'p', priority: 1, enabled: true }] },
  }, {
    configPath,
    ledgerPath: path.join(dir, 'ledger.json'),
    catalogPath: path.join(dir, 'catalog.json'),
    logPath: path.join(dir, 'gateway.jsonl'),
  });
  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const headers = { Authorization: 'Bearer test-key', 'Content-Type': 'application/json' };
  try {
    const settings = await fetch(`${base}/api/catalog/settings`, {
      method: 'PUT', headers, body: JSON.stringify({ enabled: true, interval_minutes: 15 }),
    });
    assert.equal(settings.status, 200);
    assert.equal((await settings.json()).scheduler.enabled, true);

    const scannedAt = new Date().toISOString();
    app.modelCatalog.replaceForProviders([{
      provider_id: 'p', ok: true, models: ['m'],
      entries: [{ provider_id: 'p', model_id: 'm', status: 'available', scanned_at: scannedAt }],
    }], { source: 'manual', scannedAt });
    const history = await fetch(`${base}/api/catalog/history`, { headers });
    const historyBody = await history.json();
    assert.equal(historyBody.events[0].type, 'model_added');

    const preview = await fetch(`${base}/api/routing/preview?model=m`, { headers });
    const previewText = await preview.text();
    assert.equal(preview.status, 200);
    assert.ok(!previewText.includes('secret-value'));
    assert.ok(!previewText.includes('example.invalid'));
    assert.ok(!previewText.includes('hidden'));
    assert.equal(JSON.parse(previewText).candidates[0].selected, true);

    let overview = await fetch(`${base}/api/overview`, { headers }).then((response) => response.json());
    assert.equal(overview.model_trust.find((item) => item.model === 'm').trust_level, 'declared');
    app.health.recordSuccess('p', 'm', { duration_ms: 10, cost: 0.001 });
    overview = await fetch(`${base}/api/overview`, { headers }).then((response) => response.json());
    assert.equal(overview.model_trust.find((item) => item.model === 'm').trust_level, 'verified');
    assert.equal(overview.routing_previews[0].candidates[0].ewma_cost_usd, 0.001);
  } finally {
    app.catalogScheduler.stop();
    fs.unwatchFile(configPath);
    await new Promise((resolve) => server.close(resolve));
  }
});
