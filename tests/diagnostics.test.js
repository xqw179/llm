import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../server/src/app.js';

const SECRET = 'sk-diagnostics-must-not-leak-123';

function tempDir() { return fs.mkdtempSync(path.join(os.tmpdir(), 'llgw-diagnostics-')); }

test('诊断包包含运行时/健康/告警并且不泄露凭据', async () => {
  const dir = tempDir();
  const app = createApp({
    gateway: {
      host: '127.0.0.1', port: 0, local_api_key: 'test-key', admin_api_key: '',
      request_timeout_ms: 1000, body_idle_ms: 1000, cooldown_error_ms: 1000,
      cooldown_auth_ms: 1000, max_log_entries: 10, routing_strategy: 'priority',
      routing_profile: 'balanced', routing_exploration_interval: 20,
      catalog_auto_scan_enabled: false, catalog_scan_interval_minutes: 360,
      health_ewma_alpha: 0.2, persistent_logs: false, max_log_file_bytes: 1024,
      log_retention: 1, proxy_bypass: [],
    },
    providers: [{
      id: 'p1', name: 'P1', type: 'openai-chat',
      base_url: 'https://p1.example.com/v1', api_key: SECRET, enabled: true,
      headers: { 'X-Api-Key': SECRET },
    }],
    routes: { m1: [{ provider_id: 'p1', priority: 1, enabled: true }] },
  }, {
    configPath: path.join(dir, 'providers.json'),
    ledgerPath: path.join(dir, 'ledger.json'),
    catalogPath: path.join(dir, 'catalog.json'),
    logPath: path.join(dir, 'gateway.jsonl'),
  });
  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    app.health.recordFailure('p1', 'm1', 'auth_failed', { duration_ms: 30 });
    const res = await fetch(`${base}/api/diagnostics`, {
      headers: { Authorization: 'Bearer test-key' },
    });
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-disposition') || '', /llm-gateway-diagnostics-/);
    const text = await res.text();
    assert.ok(!text.includes(SECRET), '诊断包不能包含真实 key');
    const body = JSON.parse(text);
    assert.equal(body.format, 'llm-local-diagnostics-v1');
    assert.equal(body.redacted, true);
    assert.equal(body.runtime.node, process.versions.node);
    assert.ok(Array.isArray(body.health_alerts));
    assert.ok(Array.isArray(body.health));
    assert.equal(body.counts.routes, 1);
    assert.deepEqual(body.redundancy.single_candidate_models.map((x) => x.model), ['m1']);
    assert.equal(body.config.providers[0].api_key === SECRET, false);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('诊断包需要管理 key', async () => {
  const dir = tempDir();
  const app = createApp({
    gateway: {
      host: '127.0.0.1', port: 0, local_api_key: 'test-key', admin_api_key: 'admin-key',
      request_timeout_ms: 1000, body_idle_ms: 1000, cooldown_error_ms: 1000,
      cooldown_auth_ms: 1000, max_log_entries: 10, routing_strategy: 'priority',
      routing_profile: 'balanced', routing_exploration_interval: 20,
      catalog_auto_scan_enabled: false, catalog_scan_interval_minutes: 360,
      health_ewma_alpha: 0.2, persistent_logs: false, max_log_file_bytes: 1024,
      log_retention: 1,
    },
    providers: [], routes: {},
  }, {
    configPath: path.join(dir, 'providers.json'),
    ledgerPath: path.join(dir, 'ledger.json'),
    catalogPath: path.join(dir, 'catalog.json'),
    logPath: path.join(dir, 'gateway.jsonl'),
  });
  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const anon = await fetch(`${base}/api/diagnostics`);
    assert.equal(anon.status, 401);
    const wrong = await fetch(`${base}/api/diagnostics`, { headers: { Authorization: 'Bearer test-key' } });
    assert.equal(wrong.status, 401);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
