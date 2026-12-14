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

test('healthAlerts：同 provider 不同 upstream 精确匹配，孤儿条目被过滤', () => {
  // 一条路由里同一站点挂了两个上游模型：告警必须按 (provider, upstream) 配对
  const routes = {
    'gw-model': [
      { provider_id: 'p1', upstream_model: 'zai/glm-5.3-flash' },
      { provider_id: 'p1', upstream_model: 'zai/deepseek-v3' },
    ],
  };
  const badBase = {
    provider_id: 'p1', model: 'gw-model', successes: 0, failures: 20,
    last_error: 'network', state: 'cooling', cooldown_until: 0,
  };
  // 上游仍挂在路由上 -> 报警，且带上上游身份
  const live = healthAlerts([{ ...badBase, upstream_model: 'zai/deepseek-v3' }], routes);
  assert.equal(live.length, 1);
  assert.equal(live[0].upstream_model, 'zai/deepseek-v3');

  // 上游已被改掉（孤儿）-> 不报警，哪怕 provider_id 还在路由里
  assert.equal(healthAlerts([{ ...badBase, upstream_model: 'zai/removed-model' }], routes).length, 0,
    '被移除的上游留下的记录是孤儿，不当成当前风险');

  // 遗留 base key（没有 upstream_model）：只有该站点仍有一条「上游名 == 网关 ID」
  // 的条目时才代表现役条目
  assert.equal(healthAlerts([{ ...badBase }], routes).length, 0,
    '同站点条目都配了 upstream_model 时，base key 记录已是孤儿');

  const withBaseRoute = { 'gw-model': [{ provider_id: 'p1' }, { provider_id: 'p1', upstream_model: 'zai/deepseek-v3' }] };
  const baseAlerts = healthAlerts([{ ...badBase }], withBaseRoute);
  assert.equal(baseAlerts.length, 1, '未配 upstream_model 的条目仍由 base key 代表');
  assert.equal(baseAlerts[0].upstream_model, null);

  // 同 provider、另一个上游健康，但本上游失败：告警只落在失败的那条上
  const mixed = healthAlerts([
    { ...badBase, upstream_model: 'zai/glm-5.3-flash' },
    { ...badBase, upstream_model: 'zai/deepseek-v3', successes: 20, failures: 0, state: 'ok' },
  ], routes);
  assert.deepEqual(mixed.map((x) => x.upstream_model), ['zai/glm-5.3-flash']);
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

test('routeRedundancy：同 provider 多上游仍算单候选，不冒充故障转移', () => {
  const cfg = {
    providers: [
      { id: 'p1', name: 'P1', enabled: true },
      { id: 'p2', name: 'P2', enabled: true },
    ],
    routes: {
      // 同站点双上游：路由条目 2 条，但 distinct provider 只有 1 个
      dual: [
        { provider_id: 'p1', upstream_model: 'zai/glm-5.3-flash' },
        { provider_id: 'p1', upstream_model: 'zai/deepseek-v3' },
      ],
      // 同站点双上游 + 另一个站点：2 个 distinct provider，才算有兜底
      mixed: [
        { provider_id: 'p1', upstream_model: 'zai/glm-5.3-flash' },
        { provider_id: 'p1', upstream_model: 'zai/deepseek-v3' },
        { provider_id: 'p2' },
      ],
    },
  };
  const out = routeRedundancy(cfg);
  assert.deepEqual(out.single_candidate_models.map((x) => x.model), ['dual'],
    '同站点多上游不是真冗余：key/站点一挂就一起不可用');
  assert.deepEqual(out.models_without_candidates, []);
  const dual = out.single_candidate_models[0];
  assert.deepEqual(dual.provider_ids, ['p1']);
  assert.equal(dual.route_count, 2, '仍报出该站点上的路由条目数，供面板说明');
  assert.deepEqual(dual.upstream_models, ['zai/glm-5.3-flash', 'zai/deepseek-v3']);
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

test('overview：同 provider 双上游的健康、告警、冗余都按上游身份区分', async () => {
  const cfg = {
    gateway: gatewayConfig(),
    providers: [
      { id: 'p1', name: 'P1', type: 'openai-chat', base_url: 'https://p1.example.com/v1', api_key: 'x', enabled: true },
      { id: 'p2', name: 'P2', type: 'openai-chat', base_url: 'https://p2.example.com/v1', api_key: 'x', enabled: true },
    ],
    routes: {
      // 同站点双上游：healthy 上游成功、broken 上游持续失败
      dual: [
        { provider_id: 'p1', priority: 1, upstream_model: 'zai/healthy-model' },
        { provider_id: 'p1', priority: 2, upstream_model: 'zai/broken-model' },
      ],
      // 真正的双 provider：两个上游都健康
      spread: [
        { provider_id: 'p1', priority: 1, upstream_model: 'zai/a-model' },
        { provider_id: 'p2', priority: 2, upstream_model: 'zai/b-model' },
      ],
    },
  };
  await withApp(cfg, async (base, app) => {
    app.health.recordSuccess('p1', 'dual', { duration_ms: 100 }, 'zai/healthy-model');
    for (let i = 0; i < 12; i += 1) {
      app.health.recordFailure('p1', 'dual', 'network', { duration_ms: 100 }, false, 'zai/broken-model');
    }
    app.health.recordSuccess('p1', 'spread', { duration_ms: 100 }, 'zai/a-model');
    app.health.recordSuccess('p2', 'spread', { duration_ms: 100 }, 'zai/b-model');

    const res = await fetch(`${base}/api/overview`, { headers });
    assert.equal(res.status, 200);
    const body = await res.json();

    // 健康判定精确到上游：只有 healthy-model 成功过，dual 仍算 verified
    // （至少一条上游被验证），但 broken 上游的失败不能被 healthy 的成功掩盖。
    assert.ok(body.healthy_models.includes('dual'), 'dual 至少有一条上游成功过');
    assert.ok(body.healthy_models.includes('spread'));

    // 告警只落在失败的那条上游上，且带 upstream_model 身份
    assert.equal(body.health_alerts.length, 1);
    assert.equal(body.health_alerts[0].model, 'dual');
    assert.equal(body.health_alerts[0].provider_id, 'p1');
    assert.equal(body.health_alerts[0].upstream_model, 'zai/broken-model');

    // 冗余按 distinct provider：dual 只有 p1，spread 有 p1+p2
    assert.deepEqual(body.redundancy.single_candidate_models.map((x) => x.model), ['dual']);
    assert.deepEqual(body.redundancy.single_candidate_models[0].provider_ids, ['p1']);
    assert.equal(body.redundancy.models_without_candidates.length, 0);

    // healthy_routes 指出被验证的具体上游，而不是只按模型聚合
    const dualHealthy = body.healthy_routes.find((x) => x.model === 'dual');
    assert.deepEqual(dualHealthy.targets.map((x) => x.upstream_model), ['zai/healthy-model'],
      '只有成功过的上游被列出，失败上游不冒充健康');
  });
});

test('overview：另一个上游的成功不能替孤儿记录背书', async () => {
  const cfg = {
    gateway: gatewayConfig(),
    providers: [{ id: 'p1', name: 'P1', type: 'openai-chat', base_url: 'https://p1.example.com/v1', api_key: 'x', enabled: true }],
    routes: {
      // 配置里只剩一条上游；健康记录里还留着一条已被改掉的旧上游
      model: [{ provider_id: 'p1', priority: 1, upstream_model: 'zai/current-model' }],
    },
  };
  await withApp(cfg, async (base, app) => {
    // 旧上游失败 20 次（孤儿）：不该产生告警，也不该把模型标成 recent_failure
    for (let i = 0; i < 20; i += 1) {
      app.health.recordFailure('p1', 'model', 'network', { duration_ms: 100 }, false, 'zai/removed-model');
    }
    const before = await (await fetch(`${base}/api/overview`, { headers })).json();
    assert.equal(before.health_alerts.length, 0, '孤儿记录不报警');
    assert.deepEqual(before.healthy_models, [], '孤儿记录不构成健康');
    const trust = before.model_trust.find((x) => x.model === 'model');
    assert.equal(trust.recent_failure, false, '孤儿失败不该长期把模型标成 recent_failure');

    // 现役上游成功一次 -> 才算 verified
    app.health.recordSuccess('p1', 'model', { duration_ms: 50 }, 'zai/current-model');
    const after = await (await fetch(`${base}/api/overview`, { headers })).json();
    assert.deepEqual(after.healthy_models, ['model']);
    assert.equal(after.model_trust.find((x) => x.model === 'model').trust_level, 'verified');
  });
});
