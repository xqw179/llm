import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../server/src/app.js';

const BASE_GATEWAY = {
  host: '127.0.0.1', port: 0, local_api_key: 'local-key', admin_api_key: 'admin-key',
  request_timeout_ms: 1000, body_idle_ms: 1000, cooldown_error_ms: 1000,
  cooldown_auth_ms: 1000, failure_threshold: 3, max_log_entries: 10,
  routing_strategy: 'priority', routing_profile: 'balanced',
  routing_exploration_interval: 20, health_ewma_alpha: 0.2,
  catalog_auto_scan_enabled: false, catalog_scan_interval_minutes: 360,
  persistent_logs: false, max_log_file_bytes: 1024, log_retention: 1,
};

test('transfer import merges routes by provider plus upstream and imports model defaults', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'llgw-transfer-api-'));
  const configPath = path.join(dir, 'providers.json');
  const app = createApp({
    gateway: { ...BASE_GATEWAY },
    providers: [{ id: 'p', name: 'Provider', type: 'openai-chat', base_url: 'https://p.invalid/v1', api_key: 'secret', enabled: true }],
    routes: {
      model: [
        { provider_id: 'p', priority: 4, enabled: true, upstream_model: 'up-a' },
        { provider_id: 'p', priority: 8, enabled: true, upstream_model: 'up-b' },
      ],
    },
    model_defaults: { model: { reasoning_effort: 'low' } },
  }, {
    configPath,
    ledgerPath: path.join(dir, 'ledger.json'),
    catalogPath: path.join(dir, 'catalog.json'),
    logPath: path.join(dir, 'gateway.jsonl'),
  });
  const server = await new Promise((resolve) => {
    const instance = app.listen(0, '127.0.0.1', () => resolve(instance));
  });
  const base = `http://127.0.0.1:${server.address().port}`;

  try {
    const response = await fetch(`${base}/api/transfer/import`, {
      method: 'POST',
      headers: { Authorization: 'Bearer admin-key', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        payload: {
          format: 'llm-local-transfer-v1',
          providers: [],
          routes: {
            model: [
              { provider_id: 'p', priority: 1, enabled: true, upstream_model: 'up-a' },
              { provider_id: 'p', priority: 2, enabled: true, upstream_model: 'up-c' },
              { provider_id: 'p', priority: 3, enabled: true, upstream_model: 'up-c' },
            ],
          },
          model_defaults: { model: { reasoning_effort: 'high' } },
        },
      }),
    });

    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), {
      imported: { providers: 0, models: 1 }, skipped: [], errors: [],
    });
    assert.deepEqual(app.cfg.routes.model.map((route) => [route.upstream_model, route.priority]), [
      ['up-a', 4], ['up-b', 8], ['up-c', 9],
    ]);
    assert.equal(app.cfg.model_defaults.model.reasoning_effort, 'high');

    const saved = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    assert.deepEqual(saved.routes.model.map((route) => [route.upstream_model, route.priority]), [
      ['up-a', 4], ['up-b', 8], ['up-c', 9],
    ]);
    assert.deepEqual(saved.model_defaults, { model: { reasoning_effort: 'high' } });
  } finally {
    app.catalogScheduler.stop();
    fs.unwatchFile(configPath);
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
