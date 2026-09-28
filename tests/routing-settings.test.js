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

    // 部分更新：只切 strategy，profile 与 exploration_interval 应保持原值
    const partial = await fetch(`${base}/api/routing/settings`, {
      method: 'PUT', headers,
      body: JSON.stringify({ strategy: 'priority' }),
    });
    assert.equal(partial.status, 200);
    assert.deepEqual(await partial.json(), { strategy: 'priority', profile: 'latency', exploration_interval: 10 });
    const partialSaved = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    assert.equal(partialSaved.gateway.routing_strategy, 'priority');
    assert.equal(partialSaved.gateway.routing_profile, 'latency');
    assert.equal(partialSaved.gateway.routing_exploration_interval, 10);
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

test('网关通用设置 API：白名单校验、持久化与 HealthStore 热更新', async () => {
  const dir = tempDir();
  const configPath = path.join(dir, 'providers.json');
  const app = createApp({
    gateway: {
      host: '127.0.0.1', port: 0, local_api_key: 'test-key', admin_api_key: '',
      request_timeout_ms: 1000, body_idle_ms: 1000, cooldown_error_ms: 1000,
      cooldown_auth_ms: 1000, failure_threshold: 3, max_log_entries: 10,
      routing_strategy: 'priority', routing_profile: 'balanced',
      routing_exploration_interval: 20, health_ewma_alpha: 0.2,
      catalog_auto_scan_enabled: false, catalog_scan_interval_minutes: 360,
      persistent_logs: false, max_log_file_bytes: 1024, log_retention: 1,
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
    // 合法更新：阈值、冷却时长、超时
    const ok = await fetch(`${base}/api/config/gateway`, {
      method: 'PUT', headers,
      body: JSON.stringify({ failure_threshold: 5, cooldown_error_ms: 30000, request_timeout_ms: 60000 }),
    });
    assert.equal(ok.status, 200);
    // 落盘
    const saved = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    assert.equal(saved.gateway.failure_threshold, 5);
    assert.equal(saved.gateway.cooldown_error_ms, 30000);
    // HealthStore 运行期实例同步生效（无需重启）
    assert.equal(app.health.failureThreshold, 5);
    assert.equal(app.health.cooldownErrorMs, 30000);
    // GET 回显新值
    const echoed = await fetch(`${base}/api/config/gateway`, { headers }).then((r) => r.json());
    assert.equal(echoed.failure_threshold, 5);
    assert.equal(echoed.cooldown_error_ms, 30000);

    // 白名单外字段拒绝
    const rogue = await fetch(`${base}/api/config/gateway`, {
      method: 'PUT', headers,
      body: JSON.stringify({ host: '0.0.0.0', port: 9999, local_api_key: 'evil' }),
    });
    assert.equal(rogue.status, 400);
    assert.match((await rogue.json()).error.message, /不支持的设置项/);
    const afterRogue = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    assert.equal(afterRogue.gateway.host, '127.0.0.1');
    assert.equal(afterRogue.gateway.local_api_key, 'test-key');

    // 各类非法值
    const bad = async (body) => (await fetch(`${base}/api/config/gateway`, {
      method: 'PUT', headers, body: JSON.stringify(body),
    })).status;
    assert.equal(await bad({ failure_threshold: 0 }), 400);
    assert.equal(await bad({ failure_threshold: 101 }), 400);
    assert.equal(await bad({ cooldown_error_ms: -1 }), 400);
    assert.equal(await bad({ routing_strategy: 'magic' }), 400);
    assert.equal(await bad({ routing_profile: 'magic' }), 400);
    assert.equal(await bad({ routing_exploration_interval: 1 }), 400);
    assert.equal(await bad({ health_ewma_alpha: 0 }), 400);
    assert.equal(await bad({ health_ewma_alpha: 1.5 }), 400);
    assert.equal(await bad({ persistent_logs: 'yes' }), 400);
    assert.equal(await bad({ max_log_entries: 1.5 }), 400);
  } finally {
    fs.unwatchFile(configPath);
    await new Promise((resolve) => server.close(resolve));
  }
});

test('成本配置闭环：provider/route 级 cost_usd 写入、回显与路由排序生效', async () => {
  const dir = tempDir();
  const configPath = path.join(dir, 'providers.json');
  const app = createApp({
    gateway: {
      host: '127.0.0.1', port: 0, local_api_key: 'test-key', admin_api_key: '',
      request_timeout_ms: 1000, body_idle_ms: 1000, cooldown_error_ms: 1000,
      cooldown_auth_ms: 1000, failure_threshold: 3, max_log_entries: 10,
      routing_strategy: 'adaptive', routing_profile: 'cost',
      routing_exploration_interval: 0, health_ewma_alpha: 0.2,
      catalog_auto_scan_enabled: false, catalog_scan_interval_minutes: 360,
      persistent_logs: false, max_log_file_bytes: 1024, log_retention: 1,
    },
    providers: [
      { id: 'cheap', name: 'Cheap', type: 'openai-chat', base_url: 'https://a.invalid/v1', api_key: 'k1', enabled: true },
      { id: 'pricey', name: 'Pricey', type: 'openai-chat', base_url: 'https://b.invalid/v1', api_key: 'k2', enabled: true },
    ],
    routes: {},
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
    // provider 级成本
    const setCost = async (id, cost) => fetch(`${base}/api/providers/${id}`, {
      method: 'PUT', headers, body: JSON.stringify({ cost_usd: cost }),
    });
    assert.equal((await setCost('cheap', 0.001)).status, 200);
    assert.equal((await setCost('pricey', 0.05)).status, 200);
    // 回显
    const list = await fetch(`${base}/api/providers`, { headers }).then((r) => r.json());
    const byId = Object.fromEntries(list.map((p) => [p.id, p]));
    assert.equal(byId.cheap.cost_usd, 0.001);
    assert.equal(byId.pricey.cost_usd, 0.05);
    // 落盘
    const saved = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    assert.equal(saved.providers.find((p) => p.id === 'cheap').cost_usd, 0.001);

    // 路由预览：cost profile 下便宜的那个应排第一
    await fetch(`${base}/api/routes/m`, {
      method: 'PUT', headers,
      body: JSON.stringify([
        { provider_id: 'pricey', priority: 1, enabled: true },
        { provider_id: 'cheap', priority: 2, enabled: true },
      ]),
    });
    const preview = await fetch(`${base}/api/routing/preview?model=m`, { headers }).then((r) => r.json());
    // candidates 按配置顺序排列，选中态要看 selected 字段
    assert.equal(preview.candidates.find((c) => c.selected).provider_id, 'cheap', 'cost profile 应选最便宜的');

    // route 级覆盖：把 pricey 的这条路由改成更便宜，应反超
    await fetch(`${base}/api/routes/m`, {
      method: 'PUT', headers,
      body: JSON.stringify([
        { provider_id: 'pricey', priority: 1, enabled: true, cost_usd: 0.0001 },
        { provider_id: 'cheap', priority: 2, enabled: true },
      ]),
    });
    const preview2 = await fetch(`${base}/api/routing/preview?model=m`, { headers }).then((r) => r.json());
    assert.equal(preview2.candidates.find((c) => c.selected).provider_id, 'pricey', 'route 级成本应覆盖 provider 级');

    // 非法成本被拒
    const bad = await fetch(`${base}/api/providers/cheap`, {
      method: 'PUT', headers, body: JSON.stringify({ cost_usd: -1 }),
    });
    assert.equal(bad.status, 400);
    const badRoute = await fetch(`${base}/api/routes/m`, {
      method: 'PUT', headers, body: JSON.stringify([{ provider_id: 'cheap', cost_usd: 'abc' }]),
    });
    assert.equal(badRoute.status, 400);
    // 空串=未配置，不落字段
    await fetch(`${base}/api/providers/cheap`, { method: 'PUT', headers, body: JSON.stringify({ cost_usd: '' }) });
    const saved2 = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    assert.ok(!('cost_usd' in saved2.providers.find((p) => p.id === 'cheap')), '空串不应落 cost_usd 字段');
  } finally {
    fs.unwatchFile(configPath);
    await new Promise((resolve) => server.close(resolve));
  }
});
