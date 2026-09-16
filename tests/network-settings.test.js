import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../server/src/app.js';
import { loadConfig } from '../server/src/config/loader.js';

function tempDir() { return fs.mkdtempSync(path.join(os.tmpdir(), 'llgw-network-settings-')); }

test('旧配置加载时补齐网络模式与 sidecar 代理默认值', () => {
  const dir = tempDir();
  const configPath = path.join(dir, 'providers.json');
  fs.writeFileSync(configPath, JSON.stringify({
    gateway: { host: '127.0.0.1', port: 17888, local_api_key: 'k', admin_api_key: '' },
    providers: [], routes: {},
  }));
  const cfg = loadConfig(configPath);
  assert.equal(cfg.gateway.network_mode, 'proxy-all');
  assert.equal(cfg.gateway.mgw_proxy, '');
});

test('非法 network_mode 或 mgw_proxy 拒绝加载', () => {
  const dir = tempDir();
  const configPath = path.join(dir, 'providers.json');
  fs.writeFileSync(configPath, JSON.stringify({
    gateway: { host: '127.0.0.1', port: 17888, local_api_key: 'k', admin_api_key: '', network_mode: 'direct' },
    providers: [], routes: {},
  }));
  assert.throws(() => loadConfig(configPath), /network_mode/);

  fs.writeFileSync(configPath, JSON.stringify({
    gateway: { host: '127.0.0.1', port: 17888, local_api_key: 'k', admin_api_key: '', mgw_proxy: 'not a url' },
    providers: [], routes: {},
  }));
  assert.throws(() => loadConfig(configPath), /mgw_proxy/);
});

test('网络设置 API 校验并持久化到配置文件', async () => {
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
    const saved = await fetch(`${base}/api/network/settings`, {
      method: 'PUT', headers,
      body: JSON.stringify({ network_mode: 'split', mgw_proxy: 'http://127.0.0.1:10808' }),
    });
    assert.equal(saved.status, 200);
    const body = await saved.json();
    assert.equal(body.network_mode, 'split');
    assert.equal(body.mgw_proxy, 'http://127.0.0.1:10808');
    const onDisk = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    assert.equal(onDisk.gateway.network_mode, 'split');
    assert.equal(onDisk.gateway.mgw_proxy, 'http://127.0.0.1:10808');

    const readBack = await fetch(`${base}/api/network/settings`, { headers });
    assert.equal(readBack.status, 200);
    assert.equal((await readBack.json()).network_mode, 'split');

    const gatewayConfig = await fetch(`${base}/api/config/gateway`, { headers });
    const gatewayBody = await gatewayConfig.json();
    assert.equal(gatewayBody.network_mode, 'split');
    assert.equal(gatewayBody.mgw_proxy_env_set, false);

    const badMode = await fetch(`${base}/api/network/settings`, {
      method: 'PUT', headers, body: JSON.stringify({ network_mode: 'direct', mgw_proxy: '' }),
    });
    assert.equal(badMode.status, 400);

    const badProxy = await fetch(`${base}/api/network/settings`, {
      method: 'PUT', headers, body: JSON.stringify({ network_mode: 'split', mgw_proxy: 'not a url' }),
    });
    assert.equal(badProxy.status, 400);

    const emptyProxy = await fetch(`${base}/api/network/settings`, {
      method: 'PUT', headers, body: JSON.stringify({ network_mode: 'proxy-all', mgw_proxy: '' }),
    });
    assert.equal(emptyProxy.status, 200);
    assert.equal((await emptyProxy.json()).mgw_proxy, '');
  } finally {
    fs.unwatchFile(configPath);
    await new Promise((resolve) => server.close(resolve));
  }
});
