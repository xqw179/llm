import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import path from 'node:path';
import { createApp } from '../server/src/app.js';
import {
  createTaskRunner, sanitizeConfig, sliceLogs, parseModelList, TASK_TEMPLATES,
} from '../server/src/core/assistant.js';
import { loadConfig } from '../server/src/config/loader.js';

const LOCAL_KEY = 'test-local-key';
const ADMIN_KEY = 'test-admin-key';

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'llgw-assist-'));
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

// 假 cmd CLI：回显收到的参数，并输出一条 result 行。
// 同时记录 cwd，用来断言任务确实跑在隔离的临时目录里。
// 写成带 shebang 的可执行脚本——runner 是直接 spawn 这个路径的，
// 不像真实 cmd 那样有 npm 生成的启动器。
function writeFakeCmd(dir, { resultText = 'analysis result', exitCode = 0, stderr = '', delayMs = 0 } = {}) {
  const file = path.join(dir, 'fake-cmd.mjs');
  fs.writeFileSync(file, `#!/usr/bin/env node
import fs from 'node:fs';
const argv = process.argv.slice(2);
const argOf = (n) => { const i = argv.indexOf(n); return i === -1 ? null : argv[i + 1]; };
if (${delayMs} > 0) await new Promise((r) => setTimeout(r, ${delayMs}));
// 把 cwd 和可见文件记到临时文件，供测试断言隔离性。
// 快照内容也在子进程活着时读出来——任务结束后工作区会被清理，那时再读就没了。
fs.writeFileSync('/tmp/llgw-fake-cmd-cwd-${process.pid}.txt', JSON.stringify({
  cwd: process.cwd(),
  files: fs.readdirSync(process.cwd()),
  prompt: argOf('-p'),
  filesInCwd: fs.readdirSync(process.cwd()),
  template: argOf('-p')?.slice(0, 40),
  tools: argv.filter((a, i) => argv[i - 1] === '--tools-enable'),
  hasYolo: argv.includes('--yolo'),
}, null, 2));
${stderr ? `process.stderr.write(${JSON.stringify(stderr)});` : ''}
process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', finalText: ${JSON.stringify(resultText)}, usage: { inputTokens: 100, outputTokens: 10 } }) + '\\n');
process.exit(${exitCode});
`, 'utf8');
  fs.chmodSync(file, 0o755);
  return file;
}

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
      assistant_enabled: true,
    },
    providers: [
      {
        id: 'alpha', name: 'Alpha', type: 'openai-chat',
        base_url: 'http://127.0.0.1:1/v1', api_key: 'sk-super-secret-value',
        enabled: true, timeout_ms: 5000,
      },
      {
        id: 'off', name: 'Off', type: 'openai-chat',
        base_url: 'http://127.0.0.1:2/v1', api_key: 'mg_another-secret',
        enabled: false, timeout_ms: 5000,
      },
    ],
    routes: { 'm1': [{ provider_id: 'alpha', priority: 1, enabled: true }] },
  };
}

async function withServer(t, { assistantCmd } = {}) {
  const dir = tempDir();
  const port = await getFreePort();
  const logPath = path.join(dir, 'gateway.jsonl');
  fs.writeFileSync(logPath, [
    JSON.stringify({ type: 'request', final_status: 200, model: 'm1' }),
    JSON.stringify({ type: 'request', final_status: 500, model: 'm1' }),
  ].join('\n') + '\n');

  const app = createApp(baseCfg(port), {
    configPath: path.join(dir, 'providers.json'),
    ledgerPath: path.join(dir, 'ledger.json'),
    catalogPath: path.join(dir, 'catalog.json'),
    logPath,
    fingerprintRunsDir: path.join(dir, 'fp'),
    fingerprintIndexPath: path.join(dir, 'fp.json'),
    assistantTaskDir: path.join(dir, 'tasks'),
    assistantCmd,
  });
  const server = app.listen(port, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => new Promise((resolve) => {
    server.closeAllConnections?.();
    server.close(resolve);
  }));
  return { app, dir, port, logPath, base: `http://127.0.0.1:${port}` };
}

async function adminJson(base, pathname, options = {}) {
  const res = await fetch(`${base}${pathname}`, {
    ...options,
    headers: { 'content-type': 'application/json', authorization: `Bearer ${ADMIN_KEY}`, ...(options.headers || {}) },
  });
  return { status: res.status, body: await res.json().catch(() => null) };
}

// ---- 安全边界：这是本模块存在的理由，优先测 ----

test('sanitizeConfig 清掉所有密钥字段', () => {
  const cfg = baseCfg(1);
  cfg.gateway.local_api_key = 'local-secret-abc';
  cfg.gateway.admin_api_key = 'admin-secret-xyz';
  cfg.providers[0].headers = { Authorization: 'Bearer leaked', 'X-Api-Key': 'also-leaked', 'User-Agent': 'keep-me' };

  const clean = sanitizeConfig(cfg);
  const text = JSON.stringify(clean);

  assert.ok(!text.includes('sk-super-secret-value'), 'provider api_key 未脱敏');
  assert.ok(!text.includes('mg_another-secret'), '停用 provider 的 key 未脱敏');
  assert.ok(!text.includes('local-secret-abc'), 'local_api_key 未脱敏');
  assert.ok(!text.includes('admin-secret-xyz'), 'admin_api_key 未脱敏');
  assert.ok(!text.includes('Bearer leaked'), 'headers 里的认证头未脱敏');
  assert.ok(!text.includes('also-leaked'), 'headers 里的 key 未脱敏');
  // 非敏感字段必须保留，否则分析没有意义
  assert.equal(clean.providers[0].headers['User-Agent'], 'keep-me');
  assert.equal(clean.providers[0].id, 'alpha');
  assert.equal(clean.providers[1].enabled, false);
});

test('sanitizeConfig 不修改原始配置对象', () => {
  const cfg = baseCfg(1);
  sanitizeConfig(cfg);
  assert.equal(cfg.providers[0].api_key, 'sk-super-secret-value', '原始配置被意外修改');
});

test('sliceLogs 只取尾部并截断超长行', () => {
  const dir = tempDir();
  const p = path.join(dir, 'gw.jsonl');
  const lines = Array.from({ length: 50 }, (_, i) => JSON.stringify({ i }));
  lines.push(JSON.stringify({ big: 'x'.repeat(5000) }));
  fs.writeFileSync(p, lines.join('\n') + '\n');

  const out = sliceLogs(p, { lines: 5, maxLineChars: 100 });
  const got = out.split('\n');
  assert.equal(got.length, 5);
  assert.ok(got[got.length - 1].includes('<truncated>'), '超长行未截断');
  assert.ok(got[got.length - 1].length < 200);
});

test('sliceLogs 对不存在的文件返回空串而不是抛错', () => {
  assert.equal(sliceLogs('/nonexistent/path/xyz.jsonl'), '');
});

test('任务跑在隔离的临时工作区，只开放 read 工具，不带 --yolo', async (t) => {
  const dir = tempDir();
  const entry = writeFakeCmd(dir);
  const { app, base } = await withServer(t, { assistantCmd: entry });

  const { status, body } = await adminJson(base, '/api/assistant/run', {
    method: 'POST', body: JSON.stringify({ template: 'health' }),
  });
  assert.equal(status, 200);
  const done = await app.assistant.waitFor(body.task.id);
  assert.equal(done.status, 'done');
  assert.equal(done.result, 'analysis result');

  const probe = JSON.parse(fs.readFileSync(`/tmp/llgw-fake-cmd-cwd-${process.pid}.txt`, 'utf8'));
  // cwd 必须是临时目录，不能是仓库根目录
  assert.ok(probe.cwd.includes('llgw-task-'), `cwd 不是隔离目录: ${probe.cwd}`);
  assert.ok(!probe.cwd.includes('llm-local'), 'cwd 泄漏到项目目录');
  // 数据内联在 prompt 里，且必须已脱敏
  assert.ok(probe.prompt.includes('alpha'), 'prompt 里缺少配置数据');
  assert.ok(!probe.prompt.includes('sk-super-secret-value'), 'prompt 含真实密钥');
  assert.ok(!probe.prompt.includes('mg_another-secret'), '停用 provider 的密钥泄漏');
  assert.ok(probe.prompt.includes('<REDACTED>'), '脱敏占位符缺失');
  // 权限约束：不给任何工具，且绝不能带 --yolo
  assert.equal(probe.hasYolo, false, '不应带 --yolo');
  assert.deepEqual(probe.tools, [''], '不应开放任何工具');

  fs.rmSync(`/tmp/llgw-fake-cmd-cwd-${process.pid}.txt`, { force: true });
});

test('任务完成后清理临时工作区', async (t) => {
  const dir = tempDir();
  const entry = writeFakeCmd(dir);
  const { app, base } = await withServer(t, { assistantCmd: entry });

  const { body } = await adminJson(base, '/api/assistant/run', {
    method: 'POST', body: JSON.stringify({ template: 'logs' }),
  });
  await app.assistant.waitFor(body.task.id);

  const probe = JSON.parse(fs.readFileSync(`/tmp/llgw-fake-cmd-cwd-${process.pid}.txt`, 'utf8'));
  assert.equal(fs.existsSync(probe.cwd), false, '临时工作区未清理');
  fs.rmSync(`/tmp/llgw-fake-cmd-cwd-${process.pid}.txt`, { force: true });
});

// ---- 接口行为 ----

test('列出模板与状态', async (t) => {
  const dir = tempDir();
  const entry = writeFakeCmd(dir);
  const { base } = await withServer(t, { assistantCmd: entry });

  const { status, body } = await adminJson(base, '/api/assistant');
  assert.equal(status, 200);
  assert.equal(body.enabled, true);
  assert.equal(body.status.available, true);
  const ids = body.templates.map((x) => x.id).sort();
  assert.deepEqual(ids, Object.keys(TASK_TEMPLATES).sort());
});

test('拒绝未知模板与已关闭功能', async (t) => {
  const dir = tempDir();
  const entry = writeFakeCmd(dir);
  const { app, base } = await withServer(t, { assistantCmd: entry });

  const bad = await adminJson(base, '/api/assistant/run', {
    method: 'POST', body: JSON.stringify({ template: 'nope' }),
  });
  assert.equal(bad.status, 400);
  assert.equal(bad.body.error.type, 'invalid_template');

  app.cfg.gateway.assistant_enabled = false;
  const off = await adminJson(base, '/api/assistant/run', {
    method: 'POST', body: JSON.stringify({ template: 'health' }),
  });
  assert.equal(off.status, 409);
  assert.equal(off.body.error.type, 'assistant_disabled');
});

test('CLI 缺失时返回 503 而不是崩溃', async (t) => {
  const { base } = await withServer(t, { assistantCmd: null });
  // assistantCmd=null 时走真实 resolveCmd；若本机没装 cmd 则 503
  const { status, body } = await adminJson(base, '/api/assistant/run', {
    method: 'POST', body: JSON.stringify({ template: 'health' }),
  });
  // 装了 cmd 的机器上会入队成功，所以只断言不是 5xx 崩溃
  assert.ok(status === 200 || status === 503, `意外状态 ${status}`);
  if (status === 503) assert.equal(body.error.type, 'cli_unavailable');
});

test('CLI 报错时把原因带回', async (t) => {
  const dir = tempDir();
  const entry = writeFakeCmd(dir, { resultText: '', exitCode: 3, stderr: 'boom: model unavailable\n' });
  const { app, base } = await withServer(t, { assistantCmd: entry });

  const { body } = await adminJson(base, '/api/assistant/run', {
    method: 'POST', body: JSON.stringify({ template: 'health' }),
  });
  const done = await app.assistant.waitFor(body.task.id);
  assert.equal(done.status, 'failed');
  assert.match(done.error, /boom: model unavailable/);
});

test('取消排队中的任务', async () => {
  const dir = tempDir();
  const entry = writeFakeCmd(dir, { delayMs: 800 });
  const runner = createTaskRunner({
    taskDir: path.join(dir, 'tasks'),
    indexPath: path.join(dir, 'tasks', 'index.json'),
    resolveCmd: () => entry,
    buildSnapshot: () => ({ config: {}, logs: '' }),
  });
  const a = await runner.run({ template: 'health' });
  const b = await runner.run({ template: 'logs' });
  assert.equal(runner.status().queued, 1);
  assert.equal(runner.cancel(b.id), true);
  assert.equal((await runner.waitFor(b.id)).status, 'cancelled');
  assert.equal((await runner.waitFor(a.id)).status, 'done');
});

test('取消正在运行的任务并释放队列', async () => {
  const dir = tempDir();
  const entry = writeFakeCmd(dir, { delayMs: 30000 });
  const runner = createTaskRunner({
    taskDir: path.join(dir, 'tasks'),
    indexPath: path.join(dir, 'tasks', 'index.json'),
    resolveCmd: () => entry,
    buildSnapshot: () => ({ config: {}, logs: '' }),
  });
  const task = await runner.run({ template: 'health' });
  for (let i = 0; i < 60 && runner.get(task.id)?.status !== 'running'; i += 1) {
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.equal(runner.get(task.id).status, 'running');
  assert.equal(runner.cancel(task.id), true);
  assert.equal((await runner.waitFor(task.id)).status, 'cancelled');
  for (let i = 0; i < 80 && runner.status().running; i += 1) {
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.equal(runner.status().running, null);
});

test('超时后杀掉子进程并标记失败', async () => {
  const dir = tempDir();
  const entry = writeFakeCmd(dir, { delayMs: 30000 });
  const runner = createTaskRunner({
    taskDir: path.join(dir, 'tasks'),
    indexPath: path.join(dir, 'tasks', 'index.json'),
    resolveCmd: () => entry,
    timeoutMs: 400,
    buildSnapshot: () => ({ config: {}, logs: '' }),
  });
  const task = await runner.run({ template: 'health' });
  const done = await runner.waitFor(task.id);
  assert.equal(done.status, 'failed');
  assert.match(done.error, /超时/);
});

test('队列串行执行', async () => {
  const dir = tempDir();
  const entry = writeFakeCmd(dir, { delayMs: 150 });
  const runner = createTaskRunner({
    taskDir: path.join(dir, 'tasks'),
    indexPath: path.join(dir, 'tasks', 'index.json'),
    resolveCmd: () => entry,
    buildSnapshot: () => ({ config: {}, logs: '' }),
  });
  const t1 = await runner.run({ template: 'health' });
  const t2 = await runner.run({ template: 'logs' });
  const [r1, r2] = await Promise.all([runner.waitFor(t1.id), runner.waitFor(t2.id)]);
  assert.equal(r1.status, 'done');
  assert.equal(r2.status, 'done');
  // 索引落盘后可重新加载
  const reloaded = createTaskRunner({
    taskDir: path.join(dir, 'tasks'),
    indexPath: path.join(dir, 'tasks', 'index.json'),
    resolveCmd: () => entry,
    buildSnapshot: () => ({ config: {}, logs: '' }),
  });
  assert.equal(reloaded.tasks().length, 2);
});

test('管理面要求 admin 鉴权', async (t) => {
  const dir = tempDir();
  const entry = writeFakeCmd(dir);
  const { base } = await withServer(t, { assistantCmd: entry });
  const res = await fetch(`${base}/api/assistant`);
  assert.equal(res.status, 401);
});

test('配置校验要求 assistant_enabled 为布尔值', () => {
  const dir = tempDir();
  const cfgPath = path.join(dir, 'providers.json');
  const cfg = baseCfg(18888);
  cfg.gateway.assistant_enabled = 'yes';
  fs.writeFileSync(cfgPath, JSON.stringify(cfg));
  assert.throws(() => loadConfig(cfgPath), /assistant_enabled 必须是布尔值/);
});

// ---- 模型列表 ----

test('parseModelList 只认带描述的模型行，标出免费项', () => {
  const text = [
    'Available models  ·  96 models',
    '',
    'Open Source',
    '',
    'deepseek/deepseek-v4-pro               hybrid-attention long-context reasoning',
    'reflection/beam:free                   FREE reasoning model for coding',
    'poolside/laguna-s-2.1-free             FREE open-weight agentic coding',
    '',
    'Stealth',
    '',
    'stealth/glyph-cluster:free             FREE stealth reasoning model',
    '',
    'Decision models (headless only)',
    '',
    'typesafe/jev  typed questions in, probabilities out, $0.042 per 1M input tokens',
  ].join('\n');

  const models = parseModelList(text);
  const ids = models.map((m) => m.id);
  assert.ok(ids.includes('deepseek/deepseek-v4-pro'), '漏掉普通模型');
  assert.ok(ids.includes('reflection/beam:free'), '漏掉免费模型');
  assert.ok(!ids.includes('Open Source'), '把分类标题当成了模型');
  assert.ok(!ids.includes('Stealth'), '把分类标题当成了模型');
  const beam = models.find((m) => m.id === 'reflection/beam:free');
  assert.equal(beam.free, true);
  const pro = models.find((m) => m.id === 'deepseek/deepseek-v4-pro');
  assert.equal(pro.free, false);
});

test('parseModelList 对空输入返回空数组', () => {
  assert.deepEqual(parseModelList(''), []);
  assert.deepEqual(parseModelList(null), []);
});

test('模型接口返回列表并缓存', async (t) => {
  const dir = tempDir();
  // 假 CLI 同时支持 --list-models
  const entry = path.join(dir, 'fake-cmd-list.mjs');
  fs.writeFileSync(entry, `#!/usr/bin/env node
const argv = process.argv.slice(2);
if (argv.includes('--list-models')) {
  process.stdout.write('Available models  ·  2 models\\n\\nOpen Source\\n\\nmodel-a/x    some description\\nmodel-b/y:free    FREE model\\n');
  process.exit(0);
}
process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', finalText: 'ok', usage: {} }) + '\\n');
process.exit(0);
`, 'utf8');
  fs.chmodSync(entry, 0o755);

  const { base } = await withServer(t, { assistantCmd: entry });
  const first = await adminJson(base, '/api/assistant/models');
  assert.equal(first.status, 200);
  assert.equal(first.body.available, true);
  assert.deepEqual(first.body.models.map((m) => m.id), ['model-a/x', 'model-b/y:free']);
  assert.equal(first.body.models[1].free, true);

  // 第二次应命中缓存（结果一致）
  const second = await adminJson(base, '/api/assistant/models');
  assert.deepEqual(second.body.models, first.body.models);
});

test('未装 CLI 时模型接口返回空列表而不是报错', async (t) => {
  const dir = tempDir();
  const { app, base } = await withServer(t, { assistantCmd: path.join(dir, 'nonexistent') });
  const res = await adminJson(base, '/api/assistant/models');
  assert.equal(res.status, 200);
  assert.deepEqual(res.body.models, []);
});

test('run 接口把 model 透传给任务', async (t) => {
  const dir = tempDir();
  const entry = writeFakeCmd(dir);
  const { app, base } = await withServer(t, { assistantCmd: entry });

  const { body } = await adminJson(base, '/api/assistant/run', {
    method: 'POST', body: JSON.stringify({ template: 'health', model: 'deepseek/deepseek-v4-pro' }),
  });
  assert.equal(body.task.model, 'deepseek/deepseek-v4-pro');
  const done = await app.assistant.waitFor(body.task.id);
  assert.equal(done.status, 'done');
  assert.equal(done.model, 'deepseek/deepseek-v4-pro');
});
