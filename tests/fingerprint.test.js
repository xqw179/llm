import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import path from 'node:path';
import { createApp } from '../server/src/app.js';
import { createFingerprintRunner, summarizeReport, resolveFpdEntry } from '../server/src/core/fingerprint.js';
import { loadConfig } from '../server/src/config/loader.js';
import { startFakeUpstream, lastReceivedRequests } from './fake-upstream.js';

const LOCAL_KEY = 'test-local-key';
const ADMIN_KEY = 'test-admin-key';
// 端口一律动态分配：node --test 会并行跑多个测试文件，写死端口会互相抢占。
let FAKE_PORT;

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'llgw-fpd-'));
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

// 假 FPD CLI：把收到的连接参数回显进报告，用来断言网关确实把定点 base URL 传下去了。
// hangMs > 0 时先睡一会儿再退出，用来测试取消。
function writeFakeCli(dir, { report, exitCode = 0, stderr = '', hangMs = 0, name = 'fake-fpd.mjs' } = {}) {
  const file = path.join(dir, name);
  const payloadLiteral = JSON.stringify(report ?? null);
  const stderrLine = stderr ? `process.stderr.write(${JSON.stringify(stderr)});` : '';
  fs.writeFileSync(file, `
import fs from 'node:fs';
const argv = process.argv.slice(2);
const argOf = (name) => { const i = argv.indexOf(name); return i === -1 ? null : argv[i + 1]; };
const out = argOf('--output');
const payload = ${payloadLiteral};
const finalReport = payload
  ? { ...payload, request: { model: argOf('-m'), baseUrl: argOf('-b'), api: argOf('-a'), repeat: Number(argOf('-n')), count: Number(argOf('--count')) } }
  : null;
if (${hangMs} > 0) await new Promise((r) => setTimeout(r, ${hangMs}));
if (out && finalReport) fs.writeFileSync(out, JSON.stringify(finalReport, null, 2));
${stderrLine}
if (finalReport) process.stdout.write(JSON.stringify(finalReport));
process.exit(${exitCode});
`, 'utf8');
  return file;
}

const CANNED_REPORT = {
  schema: 'fpd-detection-v1',
  completed_rounds: 1,
  scored_rounds: 1,
  cancelled: false,
  rounds: [{
    index: 1,
    analysis: {
      prediction: 'glm-5.3-flash',
      prediction_name: 'glm-5.3-flash',
      family_prediction: 'glm',
      family_prediction_name: 'GLM',
      probability: 0.97,
      probability_status: 'reference_calibrated',
      ranking_score: 2.93,
      evidence: { label: 'Calibrated ranking', reason: 'closed-set probability' },
      results: [
        { model: 'glm-5.3-flash', display_name: 'glm-5.3-flash', family: 'glm', family_name: 'GLM', score: 2.93, probability: 0.97 },
        { model: 'glm-5.3-flashx', display_name: 'glm-5.3-flashx', family: 'glm', family_name: 'GLM', score: 2.79, probability: 0.03 },
      ],
    },
  }],
  tokenizer: {
    verdict: {
      top: { id: 'glm-5' },
      confidence: 0.99,
      claim: { expected: ['glm-5'], vendor: 'Zhipu AI (Z.ai)', status: 'consistent' },
    },
  },
};

function baseCfg(port) {
  return {
    gateway: {
      host: '127.0.0.1',
      port,
      local_api_key: LOCAL_KEY,
      admin_api_key: ADMIN_KEY,
      request_timeout_ms: 5000,
      body_idle_ms: 2000,
      cooldown_error_ms: 200,
      cooldown_auth_ms: 500,
      max_log_entries: 100,
      fingerprint_enabled: true,
    },
    providers: [
      { id: 'alpha', name: 'Alpha', type: 'openai-chat', base_url: `http://127.0.0.1:${FAKE_PORT}`, api_key: 'k-alpha', enabled: true, timeout_ms: 5000 },
      { id: 'beta', name: 'Beta', type: 'openai-chat', base_url: `http://127.0.0.1:${FAKE_PORT}`, api_key: 'k-beta', enabled: true, timeout_ms: 5000 },
      { id: 'off', name: 'Disabled', type: 'openai-chat', base_url: `http://127.0.0.1:${FAKE_PORT}`, api_key: 'k-off', enabled: false, timeout_ms: 5000 },
    ],
    routes: {
      'test-model': [
        { provider_id: 'alpha', priority: 1, enabled: true },
        { provider_id: 'beta', priority: 2, enabled: true },
        { provider_id: 'off', priority: 3, enabled: true },
      ],
      // 同一站点挂两个上游模型：定点身份必须是「站点 + 上游」，只钉 provider
      // 无法区分这两条链路。上游名带 '/' 用来验证路径段编码。
      'dual-model': [
        { provider_id: 'alpha', priority: 1, enabled: true, upstream_model: 'zai/glm-5.3-flash' },
        { provider_id: 'alpha', priority: 2, enabled: true, upstream_model: 'zai/deepseek-v3' },
      ],
    },
  };
}

async function withServer(t, { fingerprintEntry } = {}) {
  const dir = tempDir();
  const port = await getFreePort();
  const app = createApp(baseCfg(port), {
    configPath: path.join(dir, 'providers.json'),
    ledgerPath: path.join(dir, 'ledger.json'),
    catalogPath: path.join(dir, 'catalog.json'),
    logPath: path.join(dir, 'gateway.jsonl'),
    fingerprintRunsDir: path.join(dir, 'fingerprint'),
    fingerprintIndexPath: path.join(dir, 'fingerprint-runs.json'),
    fingerprintEntry,
  });
  const server = app.listen(port, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => new Promise((resolve) => {
    server.closeAllConnections?.();
    server.close(resolve);
  }));
  return { app, dir, port, base: `http://127.0.0.1:${port}` };
}

async function adminJson(base, pathname, options = {}) {
  const res = await fetch(`${base}${pathname}`, {
    ...options,
    headers: { 'content-type': 'application/json', authorization: `Bearer ${ADMIN_KEY}`, ...(options.headers || {}) },
  });
  return { status: res.status, body: await res.json().catch(() => null) };
}

test.before(async () => {
  FAKE_PORT = await getFreePort();
  globalThis.__fake = await startFakeUpstream(FAKE_PORT);
});
test.after(() => globalThis.__fake?.close?.());

// ---- 定点入口 ----

test('定点入口只把请求发给指定的 provider', async (t) => {
  const { base } = await withServer(t);
  const res = await fetch(`${base}/v1/pin/beta/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${LOCAL_KEY}` },
    body: JSON.stringify({ model: 'test-model', messages: [{ role: 'user', content: 'hi' }] }),
  });
  assert.equal(res.status, 200);
  await res.json();
  // 优先级 1 是 alpha，但定点必须打到 beta
  assert.equal(lastReceivedRequests.chatHeaders.authorization, 'Bearer k-beta');
});

test('定点入口拒绝未知、已禁用、以及不属于该路由的 provider', async (t) => {
  const { base } = await withServer(t);
  const call = (pid, model = 'test-model') => fetch(`${base}/v1/pin/${pid}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${LOCAL_KEY}` },
    body: JSON.stringify({ model, messages: [{ role: 'user', content: 'hi' }] }),
  });

  const unknown = await call('nope');
  assert.equal(unknown.status, 404);
  assert.equal((await unknown.json()).error.type, 'unknown_provider');

  const disabled = await call('off');
  assert.equal(disabled.status, 409);
  assert.equal((await disabled.json()).error.type, 'provider_disabled');

  // alpha 是合法 provider，但不属于 other-model 的路由
  const wrongModel = await call('alpha', 'other-model');
  assert.equal(wrongModel.status, 400);
  assert.equal((await wrongModel.json()).error.type, 'invalid_provider');
});

test('定点入口仍需 /v1 本地鉴权', async (t) => {
  const { base } = await withServer(t);
  const res = await fetch(`${base}/v1/pin/beta/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'test-model', messages: [{ role: 'user', content: 'hi' }] }),
  });
  assert.equal(res.status, 401);
});

test('定点入口用路径段选上游：同 provider 双上游可各自钉住', async (t) => {
  const { base } = await withServer(t);
  const call = (upstream, extra = '') => fetch(`${base}/v1/pin/alpha/u/${encodeURIComponent(upstream)}/chat/completions${extra}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${LOCAL_KEY}` },
    body: JSON.stringify({ model: 'dual-model', messages: [{ role: 'user', content: 'hi' }] }),
  });

  const first = await call('zai/glm-5.3-flash');
  assert.equal(first.status, 200);
  await first.json();
  assert.equal(lastReceivedRequests.chat?.model, 'zai/glm-5.3-flash',
    '路径段里的上游模型必须真的发给上游（含 / 的编码要能还原）');

  const second = await call('zai/deepseek-v3');
  assert.equal(second.status, 200);
  await second.json();
  assert.equal(lastReceivedRequests.chat?.model, 'zai/deepseek-v3', '第二条上游独立可选');

  // 该 provider 在该模型下不存在的上游：明确报 invalid_upstream，而不是
  // 悄悄退回第一条（那会让检测结论指向错误的链路）
  const ghost = await call('zai/not-configured');
  assert.equal(ghost.status, 400);
  assert.equal((await ghost.json()).error.type, 'invalid_upstream');
});

test('定点入口兼容旧 query 形式，并在与路径冲突时拒绝', async (t) => {
  const { base } = await withServer(t);
  const post = (url) => fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${LOCAL_KEY}` },
    body: JSON.stringify({ model: 'dual-model', messages: [{ role: 'user', content: 'hi' }] }),
  });

  // 旧调用方：/v1/pin/<provider>?upstream_model=...
  const legacy = await post(`${base}/v1/pin/alpha/chat/completions?upstream_model=${encodeURIComponent('zai/deepseek-v3')}`);
  assert.equal(legacy.status, 200);
  await legacy.json();
  assert.equal(lastReceivedRequests.chat?.model, 'zai/deepseek-v3', 'query 形式仍生效');

  // 路径与 query 同时给且不一致：拒绝，避免"看起来钉了 A 实际打了 B"
  const conflict = await post(`${base}/v1/pin/alpha/u/${encodeURIComponent('zai/deepseek-v3')}/chat/completions`
    + `?upstream_model=${encodeURIComponent('zai/glm-5.3-flash')}`);
  assert.equal(conflict.status, 400);
  assert.equal((await conflict.json()).error.type, 'invalid_upstream');
});

// ---- 管理面 ----

test('targets 接口列出模型下的 provider 及其可检测性', async (t) => {
  const { base } = await withServer(t);
  const { status, body } = await adminJson(base, '/api/fingerprint/targets?model=test-model');
  assert.equal(status, 200);
  const byId = Object.fromEntries(body.targets.map((x) => [x.provider_id, x]));
  assert.equal(byId.alpha.supported, true);
  assert.equal(byId.beta.supported, true);
  assert.equal(byId.off.enabled, false);
  assert.equal(byId.off.supported, false);
  // 未做上游映射时 upstream_model 就是网关模型 ID
  assert.equal(byId.alpha.upstream_model, 'test-model');
  assert.equal(byId.alpha.upstream_mapped, false);

  const missing = await adminJson(base, '/api/fingerprint/targets?model=ghost');
  assert.equal(missing.status, 404);
});

test('targets 接口：同 provider 多上游各成一条可选目标', async (t) => {
  const { base } = await withServer(t);
  const { status, body } = await adminJson(base, '/api/fingerprint/targets?model=dual-model');
  assert.equal(status, 200);
  assert.equal(body.targets.length, 2, '每个上游模型一个目标，而不是每个 provider 一个');
  const byUpstream = Object.fromEntries(body.targets.map((x) => [x.upstream_model, x]));
  assert.ok(byUpstream['zai/glm-5.3-flash']);
  assert.ok(byUpstream['zai/deepseek-v3']);
  for (const target of body.targets) {
    assert.equal(target.provider_id, 'alpha');
    assert.equal(target.upstream_mapped, true);
    assert.equal(target.supported, true);
    assert.equal(target.target_id, `alpha::${target.upstream_model}`, 'target_id 供前端区分下拉项');
  }
});

test('检测入队后以定点 base URL 调用 CLI，并解析出摘要', async (t) => {
  const dir = tempDir();
  const entry = writeFakeCli(dir, { report: CANNED_REPORT });
  const { app, base, port } = await withServer(t, { fingerprintEntry: entry });

  const { status, body } = await adminJson(base, '/api/fingerprint/run', {
    method: 'POST',
    body: JSON.stringify({ model: 'test-model', provider_id: 'beta', rounds: 1, count: 3 }),
  });
  assert.equal(status, 200);
  // 入队即返回，不阻塞到检测结束
  assert.equal(body.run.status, 'queued');
  assert.equal(body.run.base_url, `http://127.0.0.1:${port}/v1/pin/beta`);

  const finished = await app.fingerprint.waitFor(body.run.id);
  assert.equal(finished.status, 'done');
  assert.equal(finished.summary.prediction, 'glm-5.3-flash');
  assert.equal(finished.summary.family, 'GLM');
  assert.equal(finished.summary.probability, 0.97);
  assert.equal(finished.summary.tokenizer.id, 'glm-5');
  assert.equal(finished.summary.tokenizer.status, 'consistent');
  assert.equal(finished.summary.candidates.length, 2);

  // 报告原文件保留，供离线重算；且确实收到了定点 base URL
  const report = app.fingerprint.report(body.run.id);
  assert.equal(report.request.baseUrl, `http://127.0.0.1:${port}/v1/pin/beta`);
  assert.equal(report.request.api, 'cc');
});

test('自动模式（不指定 provider）用网关默认入口', async (t) => {
  const dir = tempDir();
  const entry = writeFakeCli(dir, { report: CANNED_REPORT });
  const { app, base, port } = await withServer(t, { fingerprintEntry: entry });

  const { body } = await adminJson(base, '/api/fingerprint/run', {
    method: 'POST',
    body: JSON.stringify({ model: 'test-model', rounds: 1 }),
  });
  const finished = await app.fingerprint.waitFor(body.run.id);
  assert.equal(finished.status, 'done');
  assert.equal(finished.base_url, `http://127.0.0.1:${port}/v1`);
  assert.equal(app.fingerprint.report(body.run.id).request.baseUrl, `http://127.0.0.1:${port}/v1`);
});

test('同 provider 双上游：base URL 带 /u/<upstream> 路径段，运行记录写明上游身份', async (t) => {
  const dir = tempDir();
  const entry = writeFakeCli(dir, { report: CANNED_REPORT });
  const { app, base, port } = await withServer(t, { fingerprintEntry: entry });

  const runFor = async (upstream) => {
    const { status, body } = await adminJson(base, '/api/fingerprint/run', {
      method: 'POST',
      body: JSON.stringify({ model: 'dual-model', provider_id: 'alpha', upstream_model: upstream, rounds: 1, count: 3 }),
    });
    assert.equal(status, 200, `入队 ${upstream} 应成功`);
    return { body, finished: await app.fingerprint.waitFor(body.run.id) };
  };

  const first = await runFor('zai/glm-5.3-flash');
  // lmfpd 拒绝带 query 的 base URL，所以上游只能走路径段；'/' 必须编码成 %2F
  const expectedBase = `http://127.0.0.1:${port}/v1/pin/alpha/u/zai%2Fglm-5.3-flash`;
  assert.equal(first.body.run.base_url, expectedBase);
  assert.equal(first.body.run.upstream_model, 'zai/glm-5.3-flash', '记录里保留未编码的上游名');
  assert.equal(first.body.run.target_id, 'alpha::zai/glm-5.3-flash');
  assert.equal(first.finished.status, 'done');
  assert.equal(app.fingerprint.report(first.body.run.id).request.baseUrl, expectedBase,
    'CLI 实际收到的 base URL 必须带上游路径段');

  // 同一 provider 的另一条上游独立入队、独立成记录
  const second = await runFor('zai/deepseek-v3');
  const secondBase = `http://127.0.0.1:${port}/v1/pin/alpha/u/zai%2Fdeepseek-v3`;
  assert.equal(second.body.run.base_url, secondBase);
  assert.equal(second.body.run.upstream_model, 'zai/deepseek-v3');
  assert.notEqual(second.body.run.id, first.body.run.id);
  assert.equal(app.fingerprint.report(second.body.run.id).request.baseUrl, secondBase);

  // 记录索引里两条都在，各自的身份不互相覆盖
  const records = app.fingerprint.runs();
  assert.deepEqual(records.map((r) => r.upstream_model).sort(), ['zai/deepseek-v3', 'zai/glm-5.3-flash']);

  // 不存在的上游：入队被拒，不能退回第一条（会让结论指向错误链路）
  const ghost = await adminJson(base, '/api/fingerprint/run', {
    method: 'POST',
    body: JSON.stringify({ model: 'dual-model', provider_id: 'alpha', upstream_model: 'zai/nope' }),
  });
  assert.equal(ghost.status, 400);
  assert.equal(ghost.body.error.type, 'invalid_upstream');
});

test('未指定上游时按该站点在路由里的第一条入队，并记录实际钉住的上游', async (t) => {
  const dir = tempDir();
  const entry = writeFakeCli(dir, { report: CANNED_REPORT });
  const { app, base, port } = await withServer(t, { fingerprintEntry: entry });

  const { body } = await adminJson(base, '/api/fingerprint/run', {
    method: 'POST',
    body: JSON.stringify({ model: 'dual-model', provider_id: 'alpha', rounds: 1 }),
  });
  assert.equal(body.run.upstream_model, 'zai/glm-5.3-flash', '记录写明实际钉住的上游，事后可追溯');
  assert.equal(body.run.base_url, `http://127.0.0.1:${port}/v1/pin/alpha/u/zai%2Fglm-5.3-flash`);
  assert.equal((await app.fingerprint.waitFor(body.run.id)).status, 'done');
});

test('CLI 无有效样本时标记为失败，而不是假装成功', async (t) => {
  const dir = tempDir();
  const empty = { ...CANNED_REPORT, scored_rounds: 0, rounds: [{ index: 1 }] };
  const entry = writeFakeCli(dir, { report: empty });
  const { app, base } = await withServer(t, { fingerprintEntry: entry });

  const { body } = await adminJson(base, '/api/fingerprint/run', {
    method: 'POST',
    body: JSON.stringify({ model: 'test-model', rounds: 1 }),
  });
  const finished = await app.fingerprint.waitFor(body.run.id);
  assert.equal(finished.status, 'failed');
  assert.match(finished.error, /有效样本/);
});

test('CLI 崩溃时把失败原因带回，不抛到 HTTP 层', async (t) => {
  const dir = tempDir();
  const entry = writeFakeCli(dir, { report: null, exitCode: 3, stderr: 'boom: upstream refused\n' });
  const { app, base } = await withServer(t, { fingerprintEntry: entry });

  const { body } = await adminJson(base, '/api/fingerprint/run', {
    method: 'POST',
    body: JSON.stringify({ model: 'test-model', rounds: 1 }),
  });
  const finished = await app.fingerprint.waitFor(body.run.id);
  assert.equal(finished.status, 'failed');
  assert.match(finished.error, /boom: upstream refused/);
});

test('run 接口校验模型与 provider，并在功能关闭时拒绝', async (t) => {
  const { app, base } = await withServer(t);

  const noModel = await adminJson(base, '/api/fingerprint/run', { method: 'POST', body: JSON.stringify({}) });
  assert.equal(noModel.status, 400);

  const ghost = await adminJson(base, '/api/fingerprint/run', { method: 'POST', body: JSON.stringify({ model: 'ghost' }) });
  assert.equal(ghost.status, 404);

  const badProvider = await adminJson(base, '/api/fingerprint/run', {
    method: 'POST', body: JSON.stringify({ model: 'test-model', provider_id: 'nope' }),
  });
  assert.equal(badProvider.status, 400);

  const disabledProvider = await adminJson(base, '/api/fingerprint/run', {
    method: 'POST', body: JSON.stringify({ model: 'test-model', provider_id: 'off' }),
  });
  assert.equal(disabledProvider.status, 400);
  assert.equal(disabledProvider.body.error.type, 'unsupported_provider');

  app.cfg.gateway.fingerprint_enabled = false;
  const disabled = await adminJson(base, '/api/fingerprint/run', {
    method: 'POST', body: JSON.stringify({ model: 'test-model' }),
  });
  assert.equal(disabled.status, 409);
  assert.equal(disabled.body.error.type, 'fingerprint_disabled');
});

test('管理面要求 admin 鉴权', async (t) => {
  const { base } = await withServer(t);
  const res = await fetch(`${base}/api/fingerprint`);
  assert.equal(res.status, 401);
});

test('取消与清空记录接口', async (t) => {
  const dir = tempDir();
  const entry = writeFakeCli(dir, { report: CANNED_REPORT, hangMs: 30000 });
  const { app, base } = await withServer(t, { fingerprintEntry: entry });

  const { body } = await adminJson(base, '/api/fingerprint/run', {
    method: 'POST', body: JSON.stringify({ model: 'test-model', rounds: 1 }),
  });
  for (let i = 0; i < 40 && app.fingerprint.get(body.run.id)?.status !== 'running'; i += 1) {
    await new Promise((r) => setTimeout(r, 25));
  }
  const cancelled = await adminJson(base, `/api/fingerprint/runs/${body.run.id}/cancel`, { method: 'POST' });
  assert.equal(cancelled.status, 200);
  const finished = await app.fingerprint.waitFor(body.run.id);
  assert.equal(finished.status, 'cancelled');

  // 已结束的记录不能再取消
  const again = await adminJson(base, `/api/fingerprint/runs/${body.run.id}/cancel`, { method: 'POST' });
  assert.equal(again.status, 409);
  assert.equal(again.body.error.type, 'not_cancellable');

  const cleared = await adminJson(base, '/api/fingerprint/runs', { method: 'DELETE' });
  assert.equal(cleared.status, 200);
  assert.equal(app.fingerprint.runs().length, 0);
});

// ---- 核心模块 ----

test('summarizeReport 只取最后一个有分析的轮次', () => {
  const report = {
    completed_rounds: 3,
    scored_rounds: 2,
    rounds: [
      { index: 1, analysis: { prediction_name: 'old', results: [] } },
      { index: 2 },
      { index: 3, analysis: { prediction_name: 'new', family_prediction_name: 'GLM', results: [{ display_name: 'x', score: 1, probability: 0.5 }] } },
    ],
  };
  const s = summarizeReport(report);
  assert.equal(s.prediction, 'new');
  assert.equal(s.family, 'GLM');
  assert.equal(s.candidates.length, 1);
  assert.equal(s.tokenizer, null);
});

test('配置校验要求 fingerprint_enabled 为布尔值', () => {
  const dir = tempDir();
  const cfgPath = path.join(dir, 'providers.json');
  const cfg = baseCfg(18888);
  cfg.gateway.fingerprint_enabled = 'yes';
  fs.writeFileSync(cfgPath, JSON.stringify(cfg));
  assert.throws(() => loadConfig(cfgPath), /fingerprint_enabled 必须是布尔值/);
});

test('未安装 lmfpd 时状态标记为不可用，入队直接拒绝', async () => {
  const dir = tempDir();
  const runner = createFingerprintRunner({
    runsDir: path.join(dir, 'runs'),
    indexPath: path.join(dir, 'index.json'),
    fpdEntry: null,
    resolveTarget: () => ({ baseUrl: 'http://127.0.0.1:1/v1', apiKey: 'k', kind: 'cc' }),
  });
  assert.equal(runner.status().available, false);
  await assert.rejects(() => runner.run({ model: 'm' }), /未安装/);
});

test('队列串行执行，且 waitFor 能等到终态', async () => {
  const dir = tempDir();
  const entry = writeFakeCli(dir, { report: CANNED_REPORT });
  const runner = createFingerprintRunner({
    runsDir: path.join(dir, 'runs'),
    indexPath: path.join(dir, 'index.json'),
    fpdEntry: entry,
    resolveTarget: ({ providerId }) => ({ baseUrl: `http://127.0.0.1:1/v1/pin/${providerId || 'auto'}`, apiKey: 'k', kind: 'cc' }),
  });
  const a = await runner.run({ model: 'm1', providerId: 'p1' });
  const b = await runner.run({ model: 'm2', providerId: 'p2' });
  assert.equal(a.status, 'queued');
  assert.equal(b.status, 'queued');
  const [ra, rb] = await Promise.all([runner.waitFor(a.id), runner.waitFor(b.id)]);
  assert.equal(ra.status, 'done');
  assert.equal(rb.status, 'done');
  assert.equal(runner.runs().length, 2);
  // 索引落盘后仍可读回
  const reloaded = createFingerprintRunner({
    runsDir: path.join(dir, 'runs'),
    indexPath: path.join(dir, 'index.json'),
    fpdEntry: entry,
    resolveTarget: () => ({ baseUrl: 'http://127.0.0.1:1/v1', apiKey: 'k', kind: 'cc' }),
  });
  assert.equal(reloaded.runs().length, 2);
});

test('取消排队中的检测：立刻出队并标记为已取消', async () => {
  const dir = tempDir();
  const entry = writeFakeCli(dir, { report: CANNED_REPORT, hangMs: 1500 });
  const runner = createFingerprintRunner({
    runsDir: path.join(dir, 'runs'),
    indexPath: path.join(dir, 'index.json'),
    fpdEntry: entry,
    resolveTarget: () => ({ baseUrl: 'http://127.0.0.1:1/v1', apiKey: 'k', kind: 'cc' }),
  });
  const first = await runner.run({ model: 'm1' });
  const second = await runner.run({ model: 'm2' });
  assert.equal(runner.status().queued, 1);
  assert.equal(runner.cancel(second.id), true);
  const cancelled = await runner.waitFor(second.id);
  assert.equal(cancelled.status, 'cancelled');
  // 先跑的那个不受影响
  const done = await runner.waitFor(first.id);
  assert.equal(done.status, 'done');
});

test('取消正在运行的检测：杀掉子进程并标记为已取消', async () => {
  const dir = tempDir();
  const entry = writeFakeCli(dir, { report: CANNED_REPORT, hangMs: 30000 });
  const runner = createFingerprintRunner({
    runsDir: path.join(dir, 'runs'),
    indexPath: path.join(dir, 'index.json'),
    fpdEntry: entry,
    resolveTarget: () => ({ baseUrl: 'http://127.0.0.1:1/v1', apiKey: 'k', kind: 'cc' }),
  });
  const run = await runner.run({ model: 'm1' });
  // 等它真正进入 running（子进程已起）
  for (let i = 0; i < 40 && runner.get(run.id)?.status !== 'running'; i += 1) {
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.equal(runner.get(run.id).status, 'running');
  assert.equal(runner.cancel(run.id), true);
  const done = await runner.waitFor(run.id);
  assert.equal(done.status, 'cancelled');

  // waitFor 在终态时即返回，队列槽位的释放发生在其后一帧。这里等槽位空出来，
  // 再确认队列没被卡死——这才是取消真正要保证的性质。
  for (let i = 0; i < 80 && runner.status().running; i += 1) {
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.equal(runner.status().running, null);
});

test('取消未知 id 返回 false', async () => {
  const dir = tempDir();
  const entry = writeFakeCli(dir, { report: CANNED_REPORT });
  const runner = createFingerprintRunner({
    runsDir: path.join(dir, 'runs'),
    indexPath: path.join(dir, 'index.json'),
    fpdEntry: entry,
    resolveTarget: () => ({ baseUrl: 'http://127.0.0.1:1/v1', apiKey: 'k', kind: 'cc' }),
  });
  assert.equal(runner.cancel('nope'), false);
});

test('真实安装位置可解析（本机已装 lmfpd）', () => {
  // 仅断言解析契约：装了应返回路径，没装返回 null，两种情况都不该抛。
  const entry = resolveFpdEntry();
  assert.ok(entry === null || entry.endsWith('fpd.js'));
});
