import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../server/src/app.js';

function tempDir() { return fs.mkdtempSync(path.join(os.tmpdir(), 'llgw-catalog-scan-')); }

// 假上游：{ /v1/models } 返回模型清单
function startFakeOrigin() {
  const srv = http.createServer((req, res) => {
    if (req.url.endsWith('/models')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'fake-mini' }, { id: 'fake-pro' }] }));
      return;
    }
    res.writeHead(404);
    res.end('{"detail":"Not Found"}');
  });
  return new Promise((resolve, reject) => {
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => resolve({ srv, port: srv.address().port }));
  });
}

function makeApp(dir, providers) {
  return createApp({
    gateway: {
      host: '127.0.0.1', port: 0, local_api_key: 'test-key', admin_api_key: '',
      request_timeout_ms: 1000, body_idle_ms: 1000, cooldown_error_ms: 1000,
      cooldown_auth_ms: 1000, max_log_entries: 10, routing_strategy: 'priority',
      routing_profile: 'balanced', routing_exploration_interval: 20,
      catalog_auto_scan_enabled: false, catalog_scan_interval_minutes: 360,
      health_ewma_alpha: 0.2, persistent_logs: false,
      max_log_file_bytes: 1024, log_retention: 1,
    },
    providers,
    routes: {},
  }, {
    configPath: path.join(dir, 'providers.json'),
    ledgerPath: path.join(dir, 'ledger.json'),
    catalogPath: path.join(dir, 'catalog.json'),
    logPath: path.join(dir, 'gateway.jsonl'),
  });
}

test('单 provider 重扫：只扫描目标并返回其结果', async () => {
  const dir = tempDir();
  const origin = await startFakeOrigin();
  const providers = [
    { id: 'good', name: 'good', type: 'openai-chat', enabled: true, base_url: `http://127.0.0.1:${origin.port}/v1`, api_key: 'k' },
    { id: 'bad', name: 'bad', type: 'openai-chat', enabled: true, base_url: 'http://127.0.0.1:1/v1', api_key: 'k' },
  ];
  const app = makeApp(dir, providers);
  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const headers = { Authorization: 'Bearer test-key', 'Content-Type': 'application/json', 'X-Requested-With': 'fetch' };
  try {
    const res = await fetch(`${base}/api/catalog/scan/good`, { method: 'POST', headers });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.providers.length, 1, '只返回目标 provider');
    assert.equal(body.providers[0].provider_id, 'good');
    assert.equal(body.providers[0].ok, true);
    assert.deepEqual(body.providers[0].models, ['fake-mini', 'fake-pro']);
  } finally {
    server.close();
    origin.srv.close();
  }
});

test('单 provider 重扫：失败站点返回 FAIL 而非 500', async () => {
  const dir = tempDir();
  const providers = [
    { id: 'bad', name: 'bad', type: 'openai-chat', enabled: true, base_url: 'http://127.0.0.1:1/v1', api_key: 'k' },
  ];
  const app = makeApp(dir, providers);
  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const headers = { Authorization: 'Bearer test-key', 'Content-Type': 'application/json', 'X-Requested-With': 'fetch' };
  try {
    const res = await fetch(`${base}/api/catalog/scan/bad`, { method: 'POST', headers });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.providers[0].provider_id, 'bad');
    assert.equal(body.providers[0].ok, false);
  } finally {
    server.close();
  }
});

test('单 provider 重扫：不存在的 provider 返回 404', async () => {
  const dir = tempDir();
  const app = makeApp(dir, [{ id: 'good', name: 'good', type: 'openai-chat', enabled: true, base_url: 'http://127.0.0.1:1/v1', api_key: 'k' }]);
  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const headers = { Authorization: 'Bearer test-key', 'Content-Type': 'application/json', 'X-Requested-With': 'fetch' };
  try {
    const res = await fetch(`${base}/api/catalog/scan/nope`, { method: 'POST', headers });
    assert.equal(res.status, 404);
  } finally {
    server.close();
  }
});

test('单 provider 重扫：已禁用 provider 返回 409', async () => {
  const dir = tempDir();
  const app = makeApp(dir, [{ id: 'off', name: 'off', type: 'openai-chat', enabled: false, base_url: 'http://127.0.0.1:1/v1', api_key: 'k' }]);
  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const headers = { Authorization: 'Bearer test-key', 'Content-Type': 'application/json', 'X-Requested-With': 'fetch' };
  try {
    const res = await fetch(`${base}/api/catalog/scan/off`, { method: 'POST', headers });
    assert.equal(res.status, 409);
  } finally {
    server.close();
  }
});
