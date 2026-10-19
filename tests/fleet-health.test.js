import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../server/src/app.js';
import { loadConfig, validateProviderConfig } from '../server/src/config/loader.js';
import { healthAlerts, routeRedundancy } from '../server/src/core/healthReport.js';

function tempDir() { return fs.mkdtempSync(path.join(os.tmpdir(), 'llgw-fleet-health-')); }

function gatewayConfig(overrides = {}) {
  return {
    host: '127.0.0.1', port: 0, local_api_key: 'test-key', admin_api_key: '',
    request_timeout_ms: 1000, body_idle_ms: 1000, cooldown_error_ms: 1000,
    cooldown_auth_ms: 1000, max_log_entries: 10, routing_strategy: 'priority',
    routing_profile: 'balanced', routing_exploration_interval: 20,
    catalog_auto_scan_enabled: false, catalog_scan_interval_minutes: 360,
    health_ewma_alpha: 0.2, persistent_logs: false,
    max_log_file_bytes: 1024, log_retention: 1,
    ...overrides,
  };
}

async function withApp(cfg, run) {
  const dir = tempDir();
  const configPath = path.join(dir, 'providers.json');
  const app = createApp(cfg, {
    configPath,
    ledgerPath: path.join(dir, 'ledger.json'),
    catalogPath: path.join(dir, 'catalog.json'),
    logPath: path.join(dir, 'gateway.jsonl'),
  });
  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    await run(base, app, dir);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

const headers = { Authorization: 'Bearer test-key', 'Content-Type': 'application/json' };

test('healthAlerts：样本不足不报，高失败率才报，已下线模型不报', () => {
  const routes = { 'live': [{ provider_id: 'p1' }] };
  const noisy = [{ provider_id: 'p1', model: 'live', successes: 2, failures: 3, last_error: 'network', state: 'degraded', cooldown_until: 0 }];
  assert.equal(healthAlerts(noisy, routes).length, 0, '5 次样本不该触发');

  const bad = [{ provider_id: 'p1', model: 'live', successes: 3, failures: 12, last_error: 'network', state: 'cooling', cooldown_until: 1 }];
  const alerts = healthAlerts(bad, routes);
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0].failure_rate, 0.8);
  assert.equal(alerts[0].attempts, 15);

  const orphan = [{ provider_id: 'p1', model: 'gone', successes: 0, failures: 20, last_error: 'network', state: 'cooling', cooldown_until: 0 }];
  assert.equal(healthAlerts(orphan, routes).length, 0, '已下线模型不该继续报警');
});

test('routeRedundancy：区分单候选、无候选与多候选', () => {
  const cfg = {
    providers: [
      { id: 'p1', name: 'P1', enabled: true },
      { id: 'p2', name: 'P2', enabled: true },
      { id: 'p3', name: 'P3', enabled: false },
    ],
    routes: {
      solo: [{ provider_id: 'p1', enabled: true }],
      pair: [{ provider_id: 'p1' }, { provider_id: 'p2' }],
      dead: [{ provider_id: 'p3' }],
      off: [{ provider_id: 'p1', enabled: false }],
    },
  };
  const out = routeRedundancy(cfg);
  assert.deepEqual(out.single_candidate_models.map((x) => x.model), ['solo']);
  assert.deepEqual(out.models_without_candidates, ['dead', 'off']);
  assert.equal(out.single_candidate_count, 1);
  assert.equal(out.unavailable_count, 2);
});

test('provider.group 允许为空、限长 48，非字符串拒绝', () => {
  const base = { id: 'p', type: 'openai-chat', base_url: 'https://a.example.com/v1', api_key: 'x' };
  assert.equal(validateProviderConfig({ ...base, group: '' }), null);
  assert.equal(validateProviderConfig({ ...base, group: 'Claude 专线' }), null);
  assert.match(validateProviderConfig({ ...base, group: 'x'.repeat(49) }), /48/);
  assert.match(validateProviderConfig({ ...base, group: 42 }), /字符串/);
});

test('provider.network 与 gateway.proxy_bypass 在加载期校验', () => {
  const dir = tempDir();
  const configPath = path.join(dir, 'providers.json');
  const base = {
    gateway: { host: '127.0.0.1', port: 17888, local_api_key: 'k', admin_api_key: '' },
    providers: [{ id: 'p', type: 'openai-chat', base_url: 'https://a.example.com/v1', api_key: 'x', network: 'sideways' }],
    routes: {},
  };
  fs.writeFileSync(configPath, JSON.stringify(base));
  assert.throws(() => loadConfig(configPath), /network/);

  fs.writeFileSync(configPath, JSON.stringify({
    ...base,
    gateway: { ...base.gateway, proxy_bypass: ['https://a.example.com'] },
    providers: [],
  }));
  assert.throws(() => loadConfig(configPath), /proxy_bypass/);
});

test('网络设置返回按 provider.network 推导的直连主机', async () => {
  const cfg = {
    gateway: gatewayConfig({ network_mode: 'proxy-all', proxy_bypass: ['manual.example.com', 'forced.example.com'] }),
    providers: [
      { id: 'direct', type: 'openai-chat', base_url: 'https://direct.example.com/v1', api_key: 'x', enabled: true, network: 'direct' },
      { id: 'forced', type: 'openai-chat', base_url: 'https://forced.example.com/v1', api_key: 'x', enabled: true, network: 'proxy' },
      { id: 'inherit', type: 'openai-chat', base_url: 'https://inherit.example.com/v1', api_key: 'x', enabled: true },
    ],
    routes: {},
  };
  await withApp(cfg, async (base) => {
    const res = await fetch(`${base}/api/network/settings`, { headers });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.ok(body.derived_bypass.includes('direct.example.com'), 'network=direct 的主机要自动直连');
    assert.ok(body.derived_bypass.includes('manual.example.com'), '手工白名单保留');
    assert.ok(!body.derived_bypass.includes('forced.example.com'), 'network=proxy 的主机要从白名单剔除');
    assert.ok(!body.derived_bypass.includes('inherit.example.com'), 'inherit 不参与推导');
  });
});

test('overview 同时给出失败率告警与无兜底模型', async () => {
  const cfg = {
    gateway: gatewayConfig(),
    providers: [{ id: 'p1', name: 'P1', type: 'openai-chat', base_url: 'https://p1.example.com/v1', api_key: 'x', enabled: true }],
    routes: {
      flaky: [{ provider_id: 'p1', priority: 1, enabled: true }],
      steady: [{ provider_id: 'p1', priority: 1, enabled: true }],
    },
  };
  await withApp(cfg, async (base, app) => {
    for (let i = 0; i < 12; i += 1) app.health.recordFailure('p1', 'flaky', 'network', { duration_ms: 100 });
    app.health.recordSuccess('p1', 'steady', { duration_ms: 100 });
    const res = await fetch(`${base}/api/overview`, { headers });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.health_alerts.length, 1);
    assert.equal(body.health_alerts[0].model, 'flaky');
    assert.equal(body.health_alerts[0].provider_id, 'p1');
    assert.deepEqual(body.redundancy.single_candidate_models.map((x) => x.model), ['flaky', 'steady']);
    assert.equal(body.redundancy.models_without_candidates.length, 0);
  });
});
