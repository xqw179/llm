import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../server/src/app.js';
import { startFakeUpstream, lastReceivedRequests } from './fake-upstream.js';

const FAKE_PORT = 18801;
const GW_PORT = 18888;

// 关键隔离：这个测试会通过 admin API（duplicate/create/update/delete provider、
// routes 增删改）真实触发 app.saveConfig()。必须让它写到一个临时文件，
// 绝不能落在真实的 config/providers.json —— 之前这里没隔离，一次测试运行
// 直接覆盖过用户手工配置的真实 provider 列表。
const TEST_CONFIG_PATH = path.join(os.tmpdir(), `llgw-test-config-${process.pid}-${Date.now()}.json`);

let fakeServer;
let gwServer;
let baseUrl;
let app;

test.before(async () => {
  fakeServer = await startFakeUpstream(FAKE_PORT);

  const cfg = {
    gateway: {
      host: '127.0.0.1',
      port: GW_PORT,
      local_api_key: 'test-local-key',
      request_timeout_ms: 5000,
      cooldown_error_ms: 200,
      cooldown_auth_ms: 500,
      max_log_entries: 100,
    },
    providers: [
      {
        id: 'primary', name: 'Primary (会失败)', type: 'openai-chat',
        base_url: `http://127.0.0.1:${FAKE_PORT}`, api_key: 'k1', enabled: true,
        timeout_ms: 5000, headers: { 'x-fake-behavior': '403' },
      },
      {
        id: 'secondary', name: 'Secondary (会成功)', type: 'openai-chat',
        base_url: `http://127.0.0.1:${FAKE_PORT}`, api_key: 'k2', enabled: true,
        timeout_ms: 5000, headers: { 'x-fake-behavior': 'ok' },
      },
      {
        id: 'anth', name: 'Anthropic Fake', type: 'anthropic-messages',
        base_url: `http://127.0.0.1:${FAKE_PORT}`, api_key: 'k3', enabled: true,
        timeout_ms: 5000, headers: { 'x-fake-behavior': 'ok' },
      },
      {
        id: 'resp', name: 'Responses Fake', type: 'openai-responses',
        base_url: `http://127.0.0.1:${FAKE_PORT}`, api_key: 'k4', enabled: true,
        timeout_ms: 5000, headers: { 'x-fake-behavior': 'ok' },
      },
      {
        id: 'cf', name: 'Cloudflare 403', type: 'openai-chat',
        base_url: `http://127.0.0.1:${FAKE_PORT}`, api_key: 'k5', enabled: true,
        timeout_ms: 5000, headers: { 'x-fake-behavior': 'cloudflare' },
      },
      {
        id: 'chat-tool', name: 'Chat Tool Call Fake', type: 'openai-chat',
        base_url: `http://127.0.0.1:${FAKE_PORT}`, api_key: 'k6', enabled: true,
        timeout_ms: 5000, headers: { 'x-fake-behavior': 'tool-call' },
      },
      {
        id: 'resp-tool', name: 'Responses Tool Call Fake', type: 'openai-responses',
        base_url: `http://127.0.0.1:${FAKE_PORT}`, api_key: 'k7', enabled: true,
        timeout_ms: 5000, headers: { 'x-fake-behavior': 'tool-call' },
      },
      {
        id: 'anth-tool', name: 'Anthropic Tool Use Fake', type: 'anthropic-messages',
        base_url: `http://127.0.0.1:${FAKE_PORT}`, api_key: 'k8', enabled: true,
        timeout_ms: 5000, headers: { 'x-fake-behavior': 'tool-call' },
      },
    ],
    routes: {
      'failover-model': [
        { provider_id: 'primary', priority: 1, enabled: true },
        { provider_id: 'secondary', priority: 2, enabled: true },
      ],
      'anth-model': [{ provider_id: 'anth', priority: 1, enabled: true }],
      'resp-model': [{ provider_id: 'resp', priority: 1, enabled: true }],
      'cf-only-model': [{ provider_id: 'cf', priority: 1, enabled: true }],
      'stream-model': [{ provider_id: 'secondary', priority: 1, enabled: true }],
      'chat-tool-model': [{ provider_id: 'chat-tool', priority: 1, enabled: true }],
      'resp-tool-model': [{ provider_id: 'resp-tool', priority: 1, enabled: true }],
      'anth-tool-model': [{ provider_id: 'anth-tool', priority: 1, enabled: true }],
    },
  };

  app = createApp(cfg, { configPath: TEST_CONFIG_PATH });
  await new Promise((resolve) => {
    gwServer = app.listen(GW_PORT, '127.0.0.1', resolve);
  });
  baseUrl = `http://127.0.0.1:${GW_PORT}`;
});

test.after(async () => {
  await new Promise((r) => gwServer.close(r));
  await new Promise((r) => fakeServer.close(r));
  fs.rmSync(TEST_CONFIG_PATH, { force: true });
  fs.rmSync(TEST_CONFIG_PATH + '.tmp', { force: true });
});

test('隔离保护：测试全程不应写到真实的 config/providers.json', () => {
  const realConfigPath = path.join(import.meta.dirname, '..', 'config', 'providers.json');
  if (!fs.existsSync(realConfigPath)) return; // 真实配置文件不存在时无需检查
  const raw = fs.readFileSync(realConfigPath, 'utf8');
  // 只要真实配置里出现了本测试套件专用的 provider id，就说明隔离失效了
  assert.ok(!raw.includes('"Primary (会失败)"'), '真实 config/providers.json 被测试数据污染了！saveConfig 隔离失效');
  assert.ok(!raw.includes('"fake-key-'), '真实 config/providers.json 出现了测试假 key');
});

function authHeaders() {
  return { Authorization: 'Bearer test-local-key', 'Content-Type': 'application/json' };
}

test('未带本地鉴权应 401', async () => {
  const res = await fetch(`${baseUrl}/v1/chat/completions`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'x', messages: [] }),
  });
  assert.equal(res.status, 401);
});

test('chat: 首选 provider 403 应自动故障转移到第二个并成功', async () => {
  const res = await fetch(`${baseUrl}/v1/chat/completions`, {
    method: 'POST', headers: authHeaders(),
    body: JSON.stringify({ model: 'failover-model', messages: [{ role: 'user', content: 'hi' }] }),
  });
  assert.equal(res.status, 200);
  const json = await res.json();
  assert.equal(json.choices[0].message.content, 'echo:hi');
});

test('responses: 非流式请求应返回 output_text', async () => {
  const res = await fetch(`${baseUrl}/v1/responses`, {
    method: 'POST', headers: authHeaders(),
    body: JSON.stringify({ model: 'resp-model', input: 'ping' }),
  });
  assert.equal(res.status, 200);
  const json = await res.json();
  assert.equal(json.output_text, 'echo:ping');
});

test('messages: 非流式请求应返回 content block', async () => {
  const res = await fetch(`${baseUrl}/v1/messages`, {
    method: 'POST', headers: authHeaders(),
    body: JSON.stringify({ model: 'anth-model', messages: [{ role: 'user', content: 'yo' }] }),
  });
  assert.equal(res.status, 200);
  const json = await res.json();
  assert.equal(json.content[0].text, 'echo:yo');
});

test('chat 客户端请求 messages 模型：网关内部适配协议', async () => {
  const res = await fetch(`${baseUrl}/v1/chat/completions`, {
    method: 'POST', headers: authHeaders(),
    body: JSON.stringify({ model: 'anth-model', messages: [{ role: 'user', content: 'cross' }] }),
  });
  assert.equal(res.status, 200);
  const json = await res.json();
  assert.equal(json.object, 'chat.completion');
  assert.equal(json.choices[0].message.content, 'echo:cross');
});

test('messages 客户端请求 chat-only 模型：网关适配回 anthropic 格式', async () => {
  const res = await fetch(`${baseUrl}/v1/messages`, {
    method: 'POST', headers: authHeaders(),
    body: JSON.stringify({ model: 'stream-model', messages: [{ role: 'user', content: 'x' }], max_tokens: 16 }),
  });
  assert.equal(res.status, 200);
  const json = await res.json();
  assert.equal(json.type, 'message');
  assert.equal(json.content[0].text, 'echo:x');
});

test('cloudflare 403 且无其他 provider：应返回明确错误而不是假装成功', async () => {
  const res = await fetch(`${baseUrl}/v1/chat/completions`, {
    method: 'POST', headers: authHeaders(),
    body: JSON.stringify({ model: 'cf-only-model', messages: [{ role: 'user', content: 'x' }] }),
  });
  assert.equal(res.status, 403);
  const json = await res.json();
  assert.equal(json.error.attempts[0].kind, 'cloudflare_block');
});

test('不存在的模型：404 no_provider', async () => {
  const res = await fetch(`${baseUrl}/v1/chat/completions`, {
    method: 'POST', headers: authHeaders(),
    body: JSON.stringify({ model: 'does-not-exist', messages: [{ role: 'user', content: 'x' }] }),
  });
  assert.equal(res.status, 404);
});

test('chat 流式：应收到多个 chunk 并以 [DONE] 结束', async () => {
  const res = await fetch(`${baseUrl}/v1/chat/completions`, {
    method: 'POST', headers: authHeaders(),
    body: JSON.stringify({ model: 'stream-model', messages: [{ role: 'user', content: 'x' }], stream: true }),
  });
  assert.equal(res.status, 200);
  const text = await res.text();
  assert.match(text, /content":"He"/);
  assert.match(text, /\[DONE\]/);
});

test('messages 流式：应收到 content_block_delta 和 message_stop', async () => {
  const res = await fetch(`${baseUrl}/v1/messages`, {
    method: 'POST', headers: authHeaders(),
    body: JSON.stringify({ model: 'anth-model', messages: [{ role: 'user', content: 'x' }], stream: true, max_tokens: 16 }),
  });
  assert.equal(res.status, 200);
  const text = await res.text();
  assert.match(text, /content_block_delta/);
  assert.match(text, /message_stop/);
});

test('管理 API：providers 列表应对 api_key 做脱敏', async () => {
  const res = await fetch(`${baseUrl}/api/providers`, { headers: authHeaders() });
  const list = await res.json();
  for (const p of list) {
    assert.notEqual(p.api_key, 'k1');
    assert.notEqual(p.api_key, 'k2');
  }
});

test('管理 API：health 快照应记录刚才的失败与成功', async () => {
  const res = await fetch(`${baseUrl}/api/health`, { headers: authHeaders() });
  const list = await res.json();
  const primaryFail = list.find((e) => e.provider_id === 'primary' && e.model === 'failover-model');
  assert.ok(primaryFail, 'primary 应该有失败记录');
  assert.equal(primaryFail.last_error, 'auth_failed');
});

test('管理 API：logs 应包含刚才的调用', async () => {
  const res = await fetch(`${baseUrl}/api/logs?limit=50`, { headers: authHeaders() });
  const list = await res.json();
  assert.ok(list.length > 0);
  assert.ok(list.every((l) => !JSON.stringify(l).includes('k1')), '日志不应泄露 api_key');
});

test('chat -> openai-chat provider：reasoning_effort 应原样转发给上游', async () => {
  const res = await fetch(`${baseUrl}/v1/chat/completions`, {
    method: 'POST', headers: authHeaders(),
    body: JSON.stringify({ model: 'stream-model', messages: [{ role: 'user', content: 'think' }], reasoning_effort: 'high' }),
  });
  assert.equal(res.status, 200);
  assert.equal(lastReceivedRequests.chat.reasoning_effort, 'high');
});

test('messages -> anthropic-messages provider：thinking 应原样转发给上游', async () => {
  const res = await fetch(`${baseUrl}/v1/messages`, {
    method: 'POST', headers: authHeaders(),
    body: JSON.stringify({
      model: 'anth-model',
      messages: [{ role: 'user', content: 'think' }],
      max_tokens: 32,
      thinking: { type: 'enabled', budget_tokens: 2048 },
    }),
  });
  assert.equal(res.status, 200);
  assert.deepEqual(lastReceivedRequests.messages.thinking, { type: 'enabled', budget_tokens: 2048 });
});

test('管理 API：复制 provider 应带上真实 base_url/api_key（不经浏览器）并允许换 type', async () => {
  const res = await fetch(`${baseUrl}/api/providers/secondary/duplicate`, {
    method: 'POST', headers: authHeaders(),
    body: JSON.stringify({ id: 'secondary-anth', type: 'anthropic-messages' }),
  });
  assert.equal(res.status, 201);
  const created = await res.json();
  assert.equal(created.type, 'anthropic-messages');
  assert.notEqual(created.api_key, 'k2', 'API 响应里应该是脱敏后的 key，不是原始 k2');

  // 复制出来的 provider 在网关内存里必须持有真实 api_key，否则真实调用会失败
  const inMemory = app.cfg.providers.find((p) => p.id === 'secondary-anth');
  assert.equal(inMemory.api_key, 'k2');
  assert.equal(inMemory.base_url, `http://127.0.0.1:${FAKE_PORT}`);
});

test('管理 API：复制 provider 时新 id 已存在应 409', async () => {
  const res = await fetch(`${baseUrl}/api/providers/secondary/duplicate`, {
    method: 'POST', headers: authHeaders(),
    body: JSON.stringify({ id: 'primary' }),
  });
  assert.equal(res.status, 409);
});

test('管理 API：复制不存在的 provider 应 404', async () => {
  const res = await fetch(`${baseUrl}/api/providers/does-not-exist/duplicate`, {
    method: 'POST', headers: authHeaders(),
    body: JSON.stringify({ id: 'whatever' }),
  });
  assert.equal(res.status, 404);
});

// ---- 工具调用（tool_calls）回归：早期版本这里完全没解析，模型选择调用工具时
// 网关会把响应误判为“成功但内容为空”，见 docs/plans/architecture.md 记录的教训 ----

test('chat -> openai-chat provider：模型调用工具时 tool_calls 必须出现在响应里，不能被丢弃', async () => {
  const res = await fetch(`${baseUrl}/v1/chat/completions`, {
    method: 'POST', headers: authHeaders(),
    body: JSON.stringify({ model: 'chat-tool-model', messages: [{ role: 'user', content: 'what time is it' }] }),
  });
  assert.equal(res.status, 200);
  const json = await res.json();
  assert.equal(json.choices[0].finish_reason, 'tool_calls');
  assert.equal(json.choices[0].message.tool_calls[0].function.name, 'get_time');
  assert.equal(json.choices[0].message.tool_calls[0].function.arguments, '{"tz":"UTC"}');
});

test('responses -> openai-responses provider：function_call 必须出现在 output 里', async () => {
  const res = await fetch(`${baseUrl}/v1/responses`, {
    method: 'POST', headers: authHeaders(),
    body: JSON.stringify({ model: 'resp-tool-model', input: 'what time is it' }),
  });
  assert.equal(res.status, 200);
  const json = await res.json();
  const fc = json.output.find((o) => o.type === 'function_call');
  assert.ok(fc, 'output 里应该有 function_call 块');
  assert.equal(fc.name, 'get_time');
  assert.equal(fc.arguments, '{"tz":"UTC"}');
});

test('messages -> anthropic-messages provider：tool_use content block 必须出现', async () => {
  const res = await fetch(`${baseUrl}/v1/messages`, {
    method: 'POST', headers: authHeaders(),
    body: JSON.stringify({ model: 'anth-tool-model', messages: [{ role: 'user', content: 'what time is it' }], max_tokens: 32 }),
  });
  assert.equal(res.status, 200);
  const json = await res.json();
  assert.equal(json.stop_reason, 'tool_use');
  const toolUse = json.content.find((b) => b.type === 'tool_use');
  assert.ok(toolUse, 'content 里应该有 tool_use 块');
  assert.equal(toolUse.name, 'get_time');
  assert.deepEqual(toolUse.input, { tz: 'UTC' });
});

test('跨协议：chat 客户端请求一个 anthropic-messages provider，工具调用应转成 tool_calls 格式', async () => {
  const res = await fetch(`${baseUrl}/v1/chat/completions`, {
    method: 'POST', headers: authHeaders(),
    body: JSON.stringify({ model: 'anth-tool-model', messages: [{ role: 'user', content: 'what time is it' }] }),
  });
  assert.equal(res.status, 200);
  const json = await res.json();
  assert.equal(json.choices[0].finish_reason, 'tool_calls');
  assert.equal(json.choices[0].message.tool_calls[0].function.name, 'get_time');
  assert.deepEqual(JSON.parse(json.choices[0].message.tool_calls[0].function.arguments), { tz: 'UTC' });
});

test('跨协议：messages 客户端请求一个 openai-responses provider，function_call 应转成 tool_use block', async () => {
  const res = await fetch(`${baseUrl}/v1/messages`, {
    method: 'POST', headers: authHeaders(),
    body: JSON.stringify({ model: 'resp-tool-model', messages: [{ role: 'user', content: 'what time is it' }], max_tokens: 32 }),
  });
  assert.equal(res.status, 200);
  const json = await res.json();
  assert.equal(json.stop_reason, 'tool_use');
  const toolUse = json.content.find((b) => b.type === 'tool_use');
  assert.ok(toolUse, 'content 里应该有 tool_use 块');
  assert.equal(toolUse.name, 'get_time');
  assert.deepEqual(toolUse.input, { tz: 'UTC' });
});
