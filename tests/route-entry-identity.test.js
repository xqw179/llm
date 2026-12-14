// 路由条目身份（provider_id + upstream_model）的接口级集成测试。
//
// 为什么独立成文件、且自带假上游：
// - 条目身份是「站点 + 实际发往上游的模型名」，同一 provider 可以挂两条不同
//   upstream_model。tests/fake-upstream.js 的行为由 provider 级 header 决定
//   （x-fake-behavior），一个 provider 下两条上游会拿到同一个行为，无法表达
//   「第一条上游 500、第二条成功」。这里用本文件内的假上游，按请求体里的
//   model 决定成败，才能真正验证故障转移落在哪一条上游。
// - 全部通过 createApp + 临时配置/存储目录启动，端口一律 listen(0)，不读写
//   真实 config/providers.json，也不复制 providers.example.json；结束前停掉
//   scheduler、解除 watchFile、刷盘并删临时目录。
//
// 覆盖：
//   1. PUT /api/routes/:model 保留同 provider 不同 upstream_model 的两条路由，
//      拒绝完全重复身份（含「缺省上游 == 显式写网关模型 ID」），并保留
//      default_max_tokens。
//   2. POST /api/test 按 upstream_model 精确打到指定上游；非法上游被拒且
//      不会发出任何上游请求。
//   3. POST /api/health/reset 只清所选 provider/model/upstream 的健康记录，
//      同站点另一条上游与同 provider 其它模型都不受影响。
//   4. 正常请求在 up-a 失败后转移到同 provider 的 up-b；failure_threshold=1
//      时 up-a 立刻冷却，但不会拦住不同 upstream 的条目。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../server/src/app.js';

const BASE_GATEWAY = {
  host: '127.0.0.1', port: 0,
  local_api_key: 'local-key', admin_api_key: 'admin-key',
  request_timeout_ms: 3000, body_idle_ms: 3000,
  cooldown_error_ms: 60000, cooldown_auth_ms: 60000,
  provider_auth_cooldown_ms: 60000, provider_auth_max_ms: 120000,
  failure_threshold: 3, max_log_entries: 200,
  routing_strategy: 'priority', routing_profile: 'balanced',
  routing_exploration_interval: 20, health_ewma_alpha: 0.2,
  catalog_auto_scan_enabled: false, catalog_scan_interval_minutes: 360,
  persistent_logs: false, max_log_file_bytes: 1024, log_retention: 1,
  default_max_tokens: 8192,
};

// 本机假上游：按请求体里的 model 决定成功/失败，记录每一次调用。
// 只实现 chat/completions 一种形状——本文件不测 cross-protocol 编码。
async function startFakeUpstream({ failModels = new Set() } = {}) {
  const requests = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.setEncoding('utf8');
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      let body = null;
      try { body = JSON.parse(raw || '{}'); } catch { body = null; }
      const model = body?.model ?? null;
      requests.push({ path: req.url, model, body });
      if (failModels.has(model)) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { type: 'server_error', message: `fake failure for ${model}` } }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        id: `fake-${model}`,
        object: 'chat.completion',
        model,
        choices: [{ index: 0, message: { role: 'assistant', content: `echo:${model}` }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
      }));
    });
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return {
    baseUrl: `http://127.0.0.1:${server.address().port}`,
    requests,
    async close() {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

async function startHarness({ routes = {}, providers = [], gateway = {}, failModels = [] } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'llgw-route-identity-'));
  const fake = await startFakeUpstream({ failModels: new Set(failModels) });
  const configPath = path.join(dir, 'providers.json');
  const app = createApp({
    gateway: { ...BASE_GATEWAY, ...gateway },
    providers: providers.map((provider) => ({ ...provider, base_url: fake.baseUrl })),
    routes,
  }, {
    configPath,
    ledgerPath: path.join(dir, 'usage-ledger.json'),
    catalogPath: path.join(dir, 'model-catalog.json'),
    logPath: path.join(dir, 'gateway.jsonl'),
    fingerprintRunsDir: path.join(dir, 'fingerprint-runs'),
    fingerprintIndexPath: path.join(dir, 'fingerprint-index.json'),
    assistantTaskDir: path.join(dir, 'assistant-tasks'),
  });
  const server = await new Promise((resolve) => {
    const instance = app.listen(0, '127.0.0.1', () => resolve(instance));
  });
  return {
    dir,
    app,
    fake,
    configPath,
    base: `http://127.0.0.1:${server.address().port}`,
    adminHeaders: { Authorization: `Bearer ${BASE_GATEWAY.admin_api_key}`, 'Content-Type': 'application/json' },
    localHeaders: { Authorization: `Bearer ${BASE_GATEWAY.local_api_key}`, 'Content-Type': 'application/json' },
    async close() {
      app.catalogScheduler.stop();
      fs.unwatchFile(configPath);
      // 把去抖中的健康/总账写入刷到临时目录，再删目录，避免留下 ENOENT 告警。
      app.health.flush();
      app.ledger.flush();
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
      await fake.close();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

const idOf = (providerId, p, upstream) => JSON.stringify([providerId, p, upstream ?? null]);

test('PUT /api/routes：同 provider 不同 upstream_model 可共存，完全重复身份被拒，default_max_tokens 保留', async () => {
  const ctx = await startHarness({
    providers: [{ id: 'shared', name: 'Shared', type: 'openai-chat', api_key: 'k-shared', enabled: true }],
  });
  try {
    const model = 'identity-model';
    const url = `${ctx.base}/api/routes/${encodeURIComponent(model)}`;
    const put = await fetch(url, {
      method: 'PUT',
      headers: ctx.adminHeaders,
      body: JSON.stringify([
        { provider_id: 'shared', upstream_model: 'up-a', priority: 1, default_max_tokens: 1234, enabled: true },
        { provider_id: 'shared', upstream_model: 'up-b', priority: 2, enabled: true },
      ]),
    });
    const putText = await put.text();
    assert.equal(put.status, 200, `PUT /api/routes/${model} 返回 ${put.status}: ${putText}`);
    const saved = JSON.parse(putText);
    assert.equal(saved.length, 2, '同 provider 的两条不同上游必须都被保留');
    const shape = (list) => list.map((entry) => [
      entry.provider_id, entry.upstream_model ?? null, entry.default_max_tokens ?? null, entry.priority,
    ]);
    assert.deepEqual(shape(saved), [
      ['shared', 'up-a', 1234, 1],
      ['shared', 'up-b', null, 2],
    ]);
    assert.ok(saved.every((entry) => entry.enabled === true));

    // 落盘：写入的是临时 configPath，内容与响应一致
    const onDisk = JSON.parse(fs.readFileSync(ctx.configPath, 'utf8'));
    assert.deepEqual(shape(onDisk.routes[model]), [
      ['shared', 'up-a', 1234, 1],
      ['shared', 'up-b', null, 2],
    ]);

    // GET /api/routes 回声同一份路由
    const all = await fetch(`${ctx.base}/api/routes`, { headers: ctx.adminHeaders }).then((res) => res.json());
    assert.deepEqual(all[model], saved);

    // 原样再保存一次（面板的常见行为）：default_max_tokens 不能丢
    const rePut = await fetch(url, { method: 'PUT', headers: ctx.adminHeaders, body: JSON.stringify(saved) });
    const rePutText = await rePut.text();
    assert.equal(rePut.status, 200, `重复保存应成功: ${rePutText}`);
    assert.equal(JSON.parse(rePutText)[0].default_max_tokens, 1234, 'default_max_tokens 必须在再保存后保留');

    // 完全重复身份：400，且内存态与磁盘都不被改动
    const beforeMemory = JSON.stringify(ctx.app.cfg.routes[model]);
    const beforeDisk = fs.readFileSync(ctx.configPath, 'utf8');
    const duplicate = await fetch(url, {
      method: 'PUT',
      headers: ctx.adminHeaders,
      body: JSON.stringify([
        { provider_id: 'shared', upstream_model: 'up-a', priority: 1 },
        { provider_id: 'shared', upstream_model: 'up-a', priority: 2 },
      ]),
    });
    const duplicateText = await duplicate.text();
    assert.equal(duplicate.status, 400);
    assert.equal(JSON.parse(duplicateText).error.type, 'duplicate_route');
    assert.equal(JSON.stringify(ctx.app.cfg.routes[model]), beforeMemory, '被拒的写入不能改内存态');
    assert.equal(fs.readFileSync(ctx.configPath, 'utf8'), beforeDisk, '被拒的写入不能改磁盘');

    // 身份归一：缺省 upstream_model 与显式写网关模型 ID 是同一个身份
    const implicit = await fetch(url, {
      method: 'PUT',
      headers: ctx.adminHeaders,
      body: JSON.stringify([
        { provider_id: 'shared', priority: 1 },
        { provider_id: 'shared', upstream_model: model, priority: 2 },
      ]),
    });
    const implicitText = await implicit.text();
    assert.equal(implicit.status, 400);
    assert.equal(JSON.parse(implicitText).error.type, 'duplicate_route', '缺省上游与显式网关模型 ID 必须视为同一身份');
    assert.equal(JSON.stringify(ctx.app.cfg.routes[model]), beforeMemory, '第二次被拒的写入同样不能改内存态');
  } finally {
    await ctx.close();
  }
});

test('POST /api/test：upstream_model 决定实际打到的上游，非法上游被拒且不发请求', async () => {
  const model = 'probe-model';
  const ctx = await startHarness({
    providers: [{ id: 'shared', name: 'Shared', type: 'openai-chat', api_key: 'k-shared', enabled: true }],
    routes: {
      [model]: [
        { provider_id: 'shared', priority: 1, enabled: true, upstream_model: 'up-a' },
        { provider_id: 'shared', priority: 2, enabled: true, upstream_model: 'up-b' },
      ],
    },
  });
  try {
    const post = (payload) => fetch(`${ctx.base}/api/test`, {
      method: 'POST', headers: ctx.adminHeaders, body: JSON.stringify(payload),
    });

    // 指定 up-b：up-a 是优先级第一条，如果参数没生效就会打到 up-a
    const targeted = await post({ model, provider_id: 'shared', upstream_model: 'up-b', kind: 'chat', prompt: 'ping' });
    const targetedText = await targeted.text();
    assert.equal(targeted.status, 200, `定向测试应成功: ${targetedText}`);
    const targetedJson = JSON.parse(targetedText);
    assert.equal(targetedJson.model, model, '客户端只应看到网关模型 ID');
    assert.equal(targetedJson.choices?.[0]?.message?.content, 'echo:up-b');
    assert.deepEqual(ctx.fake.requests.map((entry) => entry.model), ['up-b'], '必须只打指定上游，不能落到第一条 up-a');

    // 不指定 upstream_model：沿用旧行为取该站点在路由里的第一条
    const first = await post({ model, provider_id: 'shared', kind: 'chat', prompt: 'ping' });
    await first.text();
    assert.equal(first.status, 200);
    assert.deepEqual(ctx.fake.requests.map((entry) => entry.model), ['up-b', 'up-a']);

    // 非法上游：400 且在路由校验阶段就返回，不能悄悄退回第一条
    const invalid = await post({
      model, provider_id: 'shared', upstream_model: 'up-missing', kind: 'chat', prompt: 'ping',
    });
    const invalidText = await invalid.text();
    assert.equal(invalid.status, 400, `非法上游必须 400: ${invalidText}`);
    assert.equal(JSON.parse(invalidText).error.type, 'invalid_provider');
    assert.deepEqual(ctx.fake.requests.map((entry) => entry.model), ['up-b', 'up-a'], '被拒的定向测试不能发出上游请求');
  } finally {
    await ctx.close();
  }
});

test('POST /api/health/reset：只清所选 provider/model/upstream 的健康记录', async () => {
  const model = 'reset-model';
  const ctx = await startHarness({
    providers: [{ id: 'shared', name: 'Shared', type: 'openai-chat', api_key: 'k-shared', enabled: true }],
    routes: {
      [model]: [
        { provider_id: 'shared', priority: 1, enabled: true, upstream_model: 'up-a' },
        { provider_id: 'shared', priority: 2, enabled: true, upstream_model: 'up-b' },
      ],
      'sibling-model': [{ provider_id: 'shared', priority: 1, enabled: true }],
    },
    failModels: ['up-a'],
  });
  try {
    const pin = (upstream) => fetch(`${ctx.base}/v1/pin/shared/u/${encodeURIComponent(upstream)}/chat/completions`, {
      method: 'POST',
      headers: ctx.localHeaders,
      body: JSON.stringify({ model, messages: [{ role: 'user', content: 'ping' }] }),
    });
    // 真实请求制造健康记录：up-a 失败、up-b 成功、同 provider 的另一个模型成功
    const failed = await pin('up-a');
    await failed.text();
    assert.equal(failed.status, 500);
    const ok = await pin('up-b');
    await ok.text();
    assert.equal(ok.status, 200);
    const sibling = await fetch(`${ctx.base}/v1/chat/completions`, {
      method: 'POST',
      headers: ctx.localHeaders,
      body: JSON.stringify({ model: 'sibling-model', messages: [{ role: 'user', content: 'ping' }] }),
    });
    await sibling.text();
    assert.equal(sibling.status, 200);

    const keySet = (list) => new Set(list.map((entry) => idOf(entry.provider_id, entry.model, entry.upstream_model)));
    const before = await fetch(`${ctx.base}/api/health`, { headers: ctx.adminHeaders }).then((res) => res.json());
    assert.ok(keySet(before).has(idOf('shared', model, 'up-a')), '前置：up-a 失败记录应存在');
    assert.ok(keySet(before).has(idOf('shared', model, 'up-b')), '前置：up-b 成功记录应存在');
    assert.ok(keySet(before).has(idOf('shared', 'sibling-model', null)), '前置：同 provider 其它模型记录应存在');

    const reset = await fetch(`${ctx.base}/api/health/reset`, {
      method: 'POST',
      headers: ctx.adminHeaders,
      body: JSON.stringify({ provider_id: 'shared', model, upstream_model: 'up-a' }),
    });
    const resetText = await reset.text();
    assert.equal(reset.status, 200, `reset 应成功: ${resetText}`);
    const after = keySet(JSON.parse(resetText));
    assert.equal(after.has(idOf('shared', model, 'up-a')), false, '目标上游的健康记录必须消失');
    assert.ok(after.has(idOf('shared', model, 'up-b')), '同站点另一条上游不能被一起清掉');
    assert.ok(after.has(idOf('shared', 'sibling-model', null)), '同 provider 其它模型的记录不能被一起清掉');

    const snapshot = JSON.parse(resetText);
    const upB = snapshot.find((entry) => entry.provider_id === 'shared'
      && entry.model === model && entry.upstream_model === 'up-b');
    assert.equal(upB.successes, 1);
    assert.equal(upB.consecutive_failures, 0);
    // 复位是删记录，不是快照过滤：内存里的统计归零
    const upA = ctx.app.health.stats('shared', model, 'up-a');
    assert.equal(upA.failures, 0);
    assert.equal(upA.consecutive_failures, 0);
    assert.equal(upA.cooldown_until, 0);

    // GET /api/health 与 reset 响应同一份状态
    const viaGet = JSON.parse(JSON.stringify(
      await fetch(`${ctx.base}/api/health`, { headers: ctx.adminHeaders }).then((res) => res.json()),
    ));
    assert.deepEqual(keySet(viaGet), after);
  } finally {
    await ctx.close();
  }
});

test('正常请求在同一 provider 的两个上游间故障转移：失败阈值不拦不同 upstream 条目', async () => {
  const model = 'failover-entry-model';
  const ctx = await startHarness({
    providers: [{ id: 'shared', name: 'Shared', type: 'openai-chat', api_key: 'k-shared', enabled: true }],
    routes: {
      [model]: [
        { provider_id: 'shared', priority: 1, enabled: true, upstream_model: 'up-a' },
        { provider_id: 'shared', priority: 2, enabled: true, upstream_model: 'up-b' },
      ],
    },
    // 阈值压到 1：up-a 一次失败就进入冷却。不同 upstream 的条目仍必须能接住。
    gateway: { failure_threshold: 1, cooldown_error_ms: 60000 },
    failModels: ['up-a'],
  });
  try {
    const call = () => fetch(`${ctx.base}/v1/chat/completions`, {
      method: 'POST',
      headers: ctx.localHeaders,
      body: JSON.stringify({ model, messages: [{ role: 'user', content: 'hi' }] }),
    });

    const first = await call();
    const firstText = await first.text();
    assert.equal(first.status, 200, `故障转移后应成功: ${firstText}`);
    const firstJson = JSON.parse(firstText);
    assert.equal(firstJson.model, model);
    assert.equal(firstJson.choices?.[0]?.message?.content, 'echo:up-b');
    assert.deepEqual(ctx.fake.requests.map((entry) => entry.model), ['up-a', 'up-b'], '必须先试 up-a，再转移到 up-b');

    // 健康度按「站点 + 上游模型」分开记：失败只落在 up-a，成功只落在 up-b
    const upA = ctx.app.health.stats('shared', model, 'up-a');
    assert.equal(upA.failures, 1);
    assert.equal(upA.consecutive_failures, 1);
    assert.ok(upA.cooldown_until > Date.now(), '阈值=1 时 up-a 已进入冷却');
    const upB = ctx.app.health.stats('shared', model, 'up-b');
    assert.equal(upB.successes, 1);
    assert.equal(upB.consecutive_failures, 0);

    // 请求日志证实这次成功来自 up-b，且 attempts 记录了 up-a 的 500
    const okLog = ctx.app.logs.list(10).find((entry) => entry.model === model && entry.final_status === 200);
    assert.ok(okLog, '应有一条成功请求日志');
    assert.equal(okLog.upstream_model, 'up-b');
    assert.deepEqual(okLog.attempts.map((attempt) => [attempt.provider_id, attempt.status, attempt.kind]),
      [['shared', 500, 'upstream_5xx']]);

    // up-a 已在冷却中：第二次请求应直接走 up-b（不消耗 up-a 的重试）
    const second = await call();
    await second.text();
    assert.equal(second.status, 200);
    assert.deepEqual(ctx.fake.requests.map((entry) => entry.model), ['up-a', 'up-b', 'up-b']);
    assert.equal(ctx.app.health.stats('shared', model, 'up-b').successes, 2);
  } finally {
    await ctx.close();
  }
});
