// 默认思考强度的端到端接线：配置 -> createApp -> 真实 /v1 入口 -> handler 编码
// -> 本地假上游实际收到什么。
//
// 为什么单独一个文件（而不是补进 reasoning-defaults.test.js）：
//   * reasoning-defaults.test.js 直接调用 canonicalToChatRequest 等编码函数，
//     证明的是「编码器会补字段」；这里证明的是「handler 真的把默认值传给了编码器，
//     并且在三种协议入口下发出的字段形状正确」。后者一旦断线（例如 handler 忘了传
//     reasoningEffort），编码层测试全绿但线上功能完全不生效。
//   * reasoning-defaults-api.test.js 只覆盖管理接口往返，不经过 /v1 推理链路。
//
// 上游是本地 node:http 服务器（端口 0），按协议路径分别记录真实请求体；
// 配置、健康快照、总账、日志、目录缓存全部落在临时目录，跑完删除。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { createApp } from '../server/src/app.js';

const LOCAL_KEY = 'test-key';

// 假上游：只回非流式 JSON，响应形状按目标协议给全，避免网关走“响应解析失败”
// 的重试/故障转移分支（那样断言的就变成错误处理，而不是编码字段了）。
function startFakeUpstream() {
  const requests = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.setEncoding('utf8');
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      let body = null;
      try { body = JSON.parse(raw); } catch { body = raw; }
      requests.push({ path: req.url, method: req.method, body });
      res.setHeader('Content-Type', 'application/json');
      const model = body?.model ?? 'fake';
      if (req.url === '/chat/completions') {
        return res.end(JSON.stringify({
          id: 'fake-chat-1',
          model,
          choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
        }));
      }
      if (req.url === '/responses') {
        return res.end(JSON.stringify({
          id: 'fake-resp-1',
          model,
          status: 'completed',
          output_text: 'ok',
          output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'ok' }] }],
          usage: { input_tokens: 3, output_tokens: 2, total_tokens: 5 },
        }));
      }
      if (req.url === '/v1/messages') {
        return res.end(JSON.stringify({
          id: 'fake-msg-1',
          type: 'message',
          role: 'assistant',
          model,
          content: [{ type: 'text', text: 'ok' }],
          stop_reason: 'end_turn',
          usage: { input_tokens: 3, output_tokens: 2 },
        }));
      }
      res.statusCode = 404;
      return res.end(JSON.stringify({ error: { message: `unexpected path ${req.url}` } }));
    });
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, requests, port: server.address().port });
    });
  });
}

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'llgw-reasoning-integration-'));
}

// 假上游 <-> 网关共用一份配置。model_defaults 走真实 loadConfig，因此这里写入的
// 值必须是接口/加载期接受的枚举（这也是想把「加载期归一」一起覆盖到）。
function buildConfig(upstreamBase) {
  const provider = (id, type) => ({
    id, name: id, type, base_url: upstreamBase, api_key: `key-${id}`, enabled: true,
  });
  const route = (providerId) => [{ provider_id: providerId, priority: 1, enabled: true }];
  return {
    gateway: {
      host: '127.0.0.1',
      // loadConfig 要求 1-65535 的整数；真实监听由 app.listen(0) 决定，这里不占用。
      port: 17899,
      local_api_key: LOCAL_KEY,
      admin_api_key: '',
      request_timeout_ms: 5000,
      body_idle_ms: 5000,
      max_log_entries: 50,
      routing_strategy: 'priority',
      routing_profile: 'balanced',
      routing_exploration_interval: 0,
      catalog_auto_scan_enabled: false,
      persistent_logs: false,
      // 这两个子系统的 CLI/扫描与本次验证无关，关掉以免测试环境拉起外部进程。
      fingerprint_enabled: false,
      assistant_enabled: false,
    },
    providers: [
      provider('chat-p', 'openai-chat'),
      provider('resp-p', 'openai-responses'),
      provider('anth-p', 'anthropic-messages'),
    ],
    routes: {
      // 有默认值，分别打到三种上游
      'chat-default': route('chat-p'),
      'resp-default': route('resp-p'),
      'anth-default': route('anth-p'),
      // 没有默认值：用来证明「字段是默认值带来的」，不是网关无条件添加
      'chat-plain': route('chat-p'),
      // 跨协议入口：客户端协议与上游协议不同
      'chat-crossover': route('resp-p'),
      'resp-crossover': route('chat-p'),
      'anth-crossover': route('anth-p'),
      // 仅用于管理接口写入默认值的往返
      'chat-admin': route('chat-p'),
    },
    model_defaults: {
      'chat-default': { reasoning_effort: 'high' },
      'resp-default': { reasoning_effort: 'high' },
      'anth-default': { reasoning_effort: 'high' },
      'chat-crossover': { reasoning_effort: 'high' },
      'resp-crossover': { reasoning_effort: 'high' },
      'anth-crossover': { reasoning_effort: 'high' },
    },
  };
}

let ctx = null;

test.before(async () => {
  const upstream = await startFakeUpstream();
  const dir = tempDir();
  const configPath = path.join(dir, 'providers.json');
  fs.writeFileSync(configPath, JSON.stringify(buildConfig(`http://127.0.0.1:${upstream.port}`), null, 2));

  // 第一个参数传 null：让 createApp 走真实 loadConfig(configPath)，
  // 这样 model_defaults 的加载期归一也在覆盖范围内。
  const app = createApp(null, {
    configPath,
    ledgerPath: path.join(dir, 'usage-ledger.json'),
    catalogPath: path.join(dir, 'model-catalog.json'),
    logPath: path.join(dir, 'gateway.jsonl'),
    healthPath: path.join(dir, 'providers.health.json'),
    fingerprintRunsDir: path.join(dir, 'fingerprint'),
    fingerprintIndexPath: path.join(dir, 'fingerprint-runs.json'),
    assistantTaskDir: path.join(dir, 'assistant'),
  });
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  ctx = {
    app,
    dir,
    configPath,
    upstream,
    base: `http://127.0.0.1:${server.address().port}`,
    server,
  };
});

test.after(async () => {
  if (!ctx) return;
  const { app, server, upstream, configPath, dir } = ctx;
  fs.unwatchFile(configPath); // createApp 的配置热重载轮询
  try { app.catalogScheduler?.stop?.(); } catch { /* 已停止 */ }
  try { app.health?.flush?.(); } catch { /* 持久化失败不影响测试结论 */ }
  try { app.ledger?.flush?.(); } catch { /* 同上 */ }
  await new Promise((resolve) => server.close(resolve));
  await new Promise((resolve) => upstream.server.close(resolve));
  fs.rmSync(dir, { recursive: true, force: true });
  ctx = null;
});

function lastRequestFor(model) {
  const hits = ctx.upstream.requests.filter((r) => r.body?.model === model);
  assert.equal(hits.length > 0, true, `上游没有收到 model=${model} 的请求`);
  return hits[hits.length - 1];
}

async function callV1(endpoint, body) {
  const res = await fetch(`${ctx.base}${endpoint}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${LOCAL_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  assert.equal(res.status, 200, `${endpoint} 期望 200，实得 ${res.status}: ${text}`);
  return JSON.parse(text);
}

function chatBody(model, extra = {}) {
  return { model, messages: [{ role: 'user', content: 'hello' }], ...extra };
}

test('默认值经真实 /v1 入口到达 OpenAI Chat 上游：reasoning_effort（扁平字段）', async () => {
  const body = await callV1('/v1/chat/completions', chatBody('chat-default'));
  assert.equal(body.choices?.[0]?.message?.content, 'ok', '客户端应拿到正常响应');

  const received = lastRequestFor('chat-default');
  assert.equal(received.path, '/chat/completions', '必须打到 OpenAI Chat 端点');
  assert.equal(received.body.reasoning_effort, 'high', 'Chat 上游要收到扁平的 reasoning_effort');
  assert.equal(Object.hasOwn(received.body, 'reasoning'), false, 'Chat 上游不能收到 Responses 的 reasoning 容器');
  assert.equal(received.body.messages?.[0]?.content, 'hello', '请求主体内容不得被默认值改动');
});

test('默认值经真实 /v1/responses 入口到达 OpenAI Responses 上游：reasoning.effort（对象）', async () => {
  await callV1('/v1/responses', { model: 'resp-default', input: 'hello' });

  const received = lastRequestFor('resp-default');
  assert.equal(received.path, '/responses', '必须打到 Responses 端点');
  assert.deepEqual(received.body.reasoning, { effort: 'high' }, 'Responses 上游要收到 reasoning.effort');
  assert.equal(Object.hasOwn(received.body, 'reasoning_effort'), false, 'Responses 上游不能收到 Chat 的扁平字段');
});

test('Anthropic 上游：有默认值的模型也不注入 thinking / budget_tokens', async () => {
  await callV1('/v1/messages', {
    model: 'anth-default',
    messages: [{ role: 'user', content: 'hello' }],
    max_tokens: 64,
  });

  const received = lastRequestFor('anth-default');
  assert.equal(received.path, '/v1/messages', '必须打到 Anthropic 端点');
  assert.equal(Object.hasOwn(received.body, 'thinking'), false, 'Anthropic 上游不能收到网关推断的 thinking');
  assert.equal(JSON.stringify(received.body).includes('budget_tokens'), false, '不能出现任何 budget_tokens');
  assert.equal(Object.hasOwn(received.body, 'reasoning_effort'), false);
  assert.equal(Object.hasOwn(received.body, 'reasoning'), false);
  assert.equal(received.body.max_tokens, 64, '其它请求字段不受影响');
});

test('Anthropic 上游：跨协议（chat 入口）同样不推断 thinking', async () => {
  await callV1('/v1/chat/completions', chatBody('anth-crossover'));

  const received = lastRequestFor('anth-crossover');
  assert.equal(received.path, '/v1/messages', 'chat 入口转 Anthropic 上游');
  assert.equal(Object.hasOwn(received.body, 'thinking'), false);
  assert.equal(JSON.stringify(received.body).includes('budget_tokens'), false);
});

test('显式请求值压过 model_defaults（同协议：chat / responses）', async () => {
  await callV1('/v1/chat/completions', chatBody('chat-default', { reasoning_effort: 'low' }));
  assert.equal(lastRequestFor('chat-default').body.reasoning_effort, 'low', '显式 low 不能被默认 high 覆盖');

  // 显式 'none'：属于兼容面，默认值同样不能盖掉
  await callV1('/v1/chat/completions', chatBody('chat-default', { reasoning_effort: 'none' }));
  assert.equal(lastRequestFor('chat-default').body.reasoning_effort, 'none');

  await callV1('/v1/responses', {
    model: 'resp-default',
    input: 'hello',
    reasoning: { effort: 'minimal', summary: 'auto' },
  });
  const received = lastRequestFor('resp-default');
  assert.deepEqual(received.body.reasoning, { effort: 'minimal', summary: 'auto' },
    '显式 reasoning 原样保留（包括 effort 之外的成员）');
  assert.equal(Object.hasOwn(received.body, 'reasoning_effort'), false);
});

test('显式请求值跨协议换形状：chat 扁平 -> responses 对象，responses 对象 -> chat 扁平', async () => {
  await callV1('/v1/chat/completions', chatBody('chat-crossover', { reasoning_effort: 'medium' }));
  const toResponses = lastRequestFor('chat-crossover');
  assert.equal(toResponses.path, '/responses');
  assert.deepEqual(toResponses.body.reasoning, { effort: 'medium' }, '跨协议显式值必须换成 reasoning.effort');
  assert.equal(Object.hasOwn(toResponses.body, 'reasoning_effort'), false, '不能把入口协议的扁平字段一起发出去');

  await callV1('/v1/responses', {
    model: 'resp-crossover',
    input: 'hello',
    reasoning: { effort: 'low' },
  });
  const toChat = lastRequestFor('resp-crossover');
  assert.equal(toChat.path, '/chat/completions');
  assert.equal(toChat.body.reasoning_effort, 'low', '跨协议显式值必须换成 reasoning_effort');
  assert.equal(Object.hasOwn(toChat.body, 'reasoning'), false, '不能把入口协议的容器对象一起发出去');
});

test('没有默认值的模型：网关卡不添加任何 reasoning 字段（对照组）', async () => {
  await callV1('/v1/chat/completions', chatBody('chat-plain'));

  const received = lastRequestFor('chat-plain');
  assert.equal(Object.hasOwn(received.body, 'reasoning_effort'), false, '无默认值时不能注入 reasoning_effort');
  assert.equal(Object.hasOwn(received.body, 'reasoning'), false);
});

test('管理接口写入的默认值立即影响 /v1 编码，清除后字段消失', async () => {
  const put = (effort) => fetch(`${ctx.base}/api/routes/chat-admin/defaults`, {
    method: 'PUT',
    headers: { Authorization: `Bearer ${LOCAL_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ reasoning_effort: effort }),
  });

  const set = await put('medium');
  assert.equal(set.status, 200, `PUT defaults 应成功: ${await set.text()}`);

  await callV1('/v1/chat/completions', chatBody('chat-admin'));
  assert.equal(lastRequestFor('chat-admin').body.reasoning_effort, 'medium', '面板写入的默认值必须立刻生效');

  const clear = await put(null);
  assert.equal(clear.status, 200, `清除默认值应成功: ${await clear.text()}`);

  await callV1('/v1/chat/completions', chatBody('chat-admin'));
  assert.equal(Object.hasOwn(lastRequestFor('chat-admin').body, 'reasoning_effort'), false,
    '清除后不能残留上一次的默认值');
});
