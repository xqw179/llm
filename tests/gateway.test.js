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
      {
        id: 'anth-cache', name: 'Anthropic Cache Fake', type: 'anthropic-messages',
        base_url: `http://127.0.0.1:${FAKE_PORT}`, api_key: 'k9', enabled: true,
        timeout_ms: 5000, headers: { 'x-fake-behavior': 'cache-hit' },
      },
      {
        id: 'chat-cache', name: 'Chat Cache Fake', type: 'openai-chat',
        base_url: `http://127.0.0.1:${FAKE_PORT}`, api_key: 'k10', enabled: true,
        timeout_ms: 5000, headers: { 'x-fake-behavior': 'cache-hit' },
      },
      {
        id: 'html-200', name: 'HTML 200 Fake', type: 'openai-chat',
        base_url: `http://127.0.0.1:${FAKE_PORT}`, api_key: 'k11', enabled: true,
        timeout_ms: 5000, headers: { 'x-fake-behavior': 'html-200' },
      },
      {
        id: 'key-echo', name: 'Key Echo 401 Fake', type: 'openai-chat',
        base_url: `http://127.0.0.1:${FAKE_PORT}`, api_key: 'k12', enabled: true,
        timeout_ms: 5000, headers: { 'x-fake-behavior': 'key-echo-401' },
      },
      {
        id: 'cjk-stream', name: 'CJK Byte-split Stream Fake', type: 'openai-chat',
        base_url: `http://127.0.0.1:${FAKE_PORT}`, api_key: 'k13', enabled: true,
        timeout_ms: 5000, headers: { 'x-fake-behavior': 'stream-cjk' },
      },
      {
        id: 'usage-tail', name: 'Usage Tail Frame Fake', type: 'openai-chat',
        base_url: `http://127.0.0.1:${FAKE_PORT}`, api_key: 'k14', enabled: true,
        timeout_ms: 5000, headers: { 'x-fake-behavior': 'stream-usage-tail' },
      },
      {
        id: 'stream-err', name: 'Mid-stream Error Fake', type: 'openai-chat',
        base_url: `http://127.0.0.1:${FAKE_PORT}`, api_key: 'k15', enabled: true,
        timeout_ms: 5000, headers: { 'x-fake-behavior': 'stream-error' },
      },
      {
        id: 'ignore-stream', name: 'Ignores stream:true (returns JSON)', type: 'openai-chat',
        base_url: `http://127.0.0.1:${FAKE_PORT}`, api_key: 'k16', enabled: true,
        timeout_ms: 5000, headers: { 'x-fake-behavior': 'ignore-stream-json' },
      },
      {
        id: 'always-stream', name: 'Always streams (ignores stream:false)', type: 'openai-chat',
        base_url: `http://127.0.0.1:${FAKE_PORT}`, api_key: 'k17', enabled: true,
        timeout_ms: 5000, headers: { 'x-fake-behavior': 'always-stream' },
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
      'anth-cache-model': [{ provider_id: 'anth-cache', priority: 1, enabled: true }],
      'chat-cache-model': [{ provider_id: 'chat-cache', priority: 1, enabled: true }],
      'html-200-model': [{ provider_id: 'html-200', priority: 1, enabled: true }],
      'key-echo-model': [{ provider_id: 'key-echo', priority: 1, enabled: true }],
      'cjk-stream-model': [{ provider_id: 'cjk-stream', priority: 1, enabled: true }],
      'usage-tail-model': [{ provider_id: 'usage-tail', priority: 1, enabled: true }],
      'stream-err-model': [{ provider_id: 'stream-err', priority: 1, enabled: true }],
      'ignore-stream-model': [{ provider_id: 'ignore-stream', priority: 1, enabled: true }],
      'always-stream-model': [{ provider_id: 'always-stream', priority: 1, enabled: true }],
      // 同一个 provider 配了两条：以前 handler 用引用相等判断"最后一个候选"，
      // 会让第一个候选就被当成最后一个，故障转移静默失效
      'dup-provider-model': [
        { provider_id: 'primary', priority: 1, enabled: true },
        { provider_id: 'secondary', priority: 2, enabled: true },
        { provider_id: 'primary', priority: 3, enabled: true },
      ],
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

test('管理 API：provider key 仅按需接口返回完整值，列表仍保持脱敏', async () => {
  const unauthorized = await fetch(`${baseUrl}/api/providers/secondary/key`);
  assert.equal(unauthorized.status, 401);

  const listRes = await fetch(`${baseUrl}/api/providers`, { headers: authHeaders() });
  const listed = (await listRes.json()).find((p) => p.id === 'secondary');
  assert.equal(listed.api_key, '***');

  const keyRes = await fetch(`${baseUrl}/api/providers/secondary/key`, { headers: authHeaders() });
  assert.equal(keyRes.status, 200);
  assert.equal(keyRes.headers.get('cache-control'), 'no-store');
  assert.equal((await keyRes.json()).api_key, 'k2');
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

test('管理 API：logs?after_seq 增量拉取应只返回新条目且按时间正序', async () => {
  const all = await (await fetch(`${baseUrl}/api/logs?limit=50`, { headers: authHeaders() })).json();
  const maxSeq = Math.max(...all.map((l) => l.seq));
  const midSeq = all[Math.floor(all.length / 2)].seq;

  const none = await (await fetch(`${baseUrl}/api/logs?after_seq=${maxSeq}`, { headers: authHeaders() })).json();
  assert.equal(none.length, 0, 'after_seq=最大seq 时不应有新条目');

  const since = await (await fetch(`${baseUrl}/api/logs?after_seq=${midSeq}`, { headers: authHeaders() })).json();
  assert.ok(since.length > 0);
  assert.ok(since.every((l) => l.seq > midSeq));
  const seqs = since.map((l) => l.seq);
  assert.deepEqual(seqs, [...seqs].sort((a, b) => a - b), '增量结果应按时间正序返回');
});

test('管理 API：providers/:id/models 应拉取并解析上游模型列表', async () => {
  const res = await fetch(`${baseUrl}/api/providers/secondary/models`, { method: 'POST', headers: authHeaders() });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.deepEqual(body.models, ['model-alpha', 'model-mid', 'model-zeta'], '应排序输出去重前的 id 列表');
  assert.equal(body.count, 3);
  // 用的是 secondary 自己的 key（openai 系 → Bearer）
  assert.equal(lastReceivedRequests.models.authorization, 'Bearer k2');
});

test('管理 API：duplicate 支持 api_key 覆盖，旧有“留空沿用原 key”不回归', async () => {
  // 带 api_key 复制：新条目应当用新 key 发请求
  const dupRes = await fetch(`${baseUrl}/api/providers/secondary/duplicate`, {
    method: 'POST',
    headers: authHeaders(),
    body: JSON.stringify({ id: 'secondary-key2', api_key: 'k9-second-key' }),
  });
  assert.equal(dupRes.status, 201);
  assert.ok(!JSON.stringify(await dupRes.json()).includes('k9-second-key'), '管理 API 响应不得泄露完整新 key');

  await fetch(`${baseUrl}/api/providers/secondary-key2/models`, { method: 'POST', headers: authHeaders() });
  assert.equal(lastReceivedRequests.models.authorization, 'Bearer k9-second-key');

  // 不带 api_key 复制：沿用源 key
  const dup2 = await fetch(`${baseUrl}/api/providers/anth/duplicate`, {
    method: 'POST',
    headers: authHeaders(),
    body: JSON.stringify({ id: 'anth-copy-nokey' }),
  });
  assert.equal(dup2.status, 201);
  await fetch(`${baseUrl}/api/providers/anth-copy-nokey/models`, { method: 'POST', headers: authHeaders() });
  assert.equal(lastReceivedRequests.models.x_api_key, 'k3', '留空时 anthropic 复制品应沿用原 x-api-key');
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

test('管理 API：删除 provider 不应误删跟它无关的空占位模型路由（真实事故回归）', async () => {
  // 复现真实发生过的问题：曾经删除任意 provider 时，会把所有原本就是空
  // 数组的模型路由（比如用户提前占位、还没配 provider 的模型名）一并删掉，
  // 即使这些空路由跟被删的 provider 毫无关系。
  await fetch(`${baseUrl}/api/routes/empty-placeholder-model`, {
    method: 'PUT', headers: authHeaders(), body: JSON.stringify([]),
  });
  const tempProvider = await fetch(`${baseUrl}/api/providers`, {
    method: 'POST', headers: authHeaders(),
    body: JSON.stringify({ id: 'temp-to-delete', type: 'openai-chat', base_url: `http://127.0.0.1:${FAKE_PORT}`, api_key: 'temp' }),
  });
  assert.equal(tempProvider.status, 201);

  const del = await fetch(`${baseUrl}/api/providers/temp-to-delete`, { method: 'DELETE', headers: authHeaders() });
  assert.equal(del.status, 204);

  const routes = await (await fetch(`${baseUrl}/api/routes`, { headers: authHeaders() })).json();
  assert.ok('empty-placeholder-model' in routes, '删除一个无关 provider 不应该清掉本来就是空数组的模型路由');
  assert.deepEqual(routes['empty-placeholder-model'], []);

  await fetch(`${baseUrl}/api/routes/empty-placeholder-model`, { method: 'DELETE', headers: authHeaders() }); // 清理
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

// ---- 请求方向的工具转换回归（多轮工具循环）：上面这组只验证了"模型发起工具
// 调用"的单轮响应；agent（尤其 Claude Code）真正依赖的是第二轮——把上一轮的
// assistant 工具调用和执行结果放回请求再问一遍。这部分此前完全缺失：
// messagesRequestToCanonical 会把 tool_use/tool_result 块拍成空字符串，
// 工具定义格式（input_schema vs parameters）也不转换，跨协议下多轮工具对话必死 ----

test('messages -> openai-chat provider：tools 定义与工具历史应转成 function/tool_calls 格式', async () => {
  const res = await fetch(`${baseUrl}/v1/messages`, {
    method: 'POST', headers: authHeaders(),
    body: JSON.stringify({
      model: 'chat-tool-model',
      max_tokens: 128,
      system: 'You are helpful.',
      tools: [
        { name: 'get_time', description: '查询当前时间', input_schema: { type: 'object', properties: { tz: { type: 'string' } }, required: ['tz'] } },
      ],
      tool_choice: { type: 'auto' },
      messages: [
        { role: 'user', content: 'what time is it' },
        { role: 'assistant', content: [{ type: 'text', text: 'let me check.' }, { type: 'tool_use', id: 'toolu_1', name: 'get_time', input: { tz: 'UTC' } }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: [{ type: 'text', text: '12:00' }] }] },
        { role: 'user', content: 'thanks, now summarize' },
      ],
    }),
  });
  assert.equal(res.status, 200);
  const sent = lastReceivedRequests.chat;
  assert.deepEqual(sent.tools, [{
    type: 'function',
    function: {
      name: 'get_time',
      description: '查询当前时间',
      parameters: { type: 'object', properties: { tz: { type: 'string' } }, required: ['tz'] },
    },
  }]);
  assert.equal(sent.tool_choice, 'auto');

  const asst = sent.messages.find((m) => m.role === 'assistant');
  assert.ok(asst, 'assistant 工具调用历史不应被丢弃');
  assert.equal(asst.content, 'let me check.');
  assert.deepEqual(asst.tool_calls, [{ id: 'toolu_1', type: 'function', function: { name: 'get_time', arguments: '{"tz":"UTC"}' } }]);

  const toolResult = sent.messages.find((m) => m.role === 'tool');
  assert.ok(toolResult, 'tool_result 应还原成 role:"tool" 消息而不是空串');
  assert.equal(toolResult.tool_call_id, 'toolu_1');
  assert.equal(toolResult.content, '12:00');
});

test('chat -> anthropic-messages provider：tool_calls/role tool 应转成 tool_use/tool_result 块', async () => {
  const res = await fetch(`${baseUrl}/v1/chat/completions`, {
    method: 'POST', headers: authHeaders(),
    body: JSON.stringify({
      model: 'anth-tool-model',
      messages: [
        { role: 'user', content: 'what time is it' },
        { role: 'assistant', content: null, tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'get_time', arguments: '{"tz":"UTC"}' } }] },
        { role: 'tool', tool_call_id: 'call_1', content: '12:00 UTC' },
      ],
      tools: [{ type: 'function', function: { name: 'get_time', description: 'd', parameters: { type: 'object', properties: {} } } }],
      tool_choice: 'auto',
    }),
  });
  assert.equal(res.status, 200);
  const sent = lastReceivedRequests.messages;

  assert.deepEqual(sent.tools, [{ name: 'get_time', description: 'd', input_schema: { type: 'object', properties: {} } }]);
  assert.deepEqual(sent.tool_choice, { type: 'auto' });

  const asst = sent.messages.find((m) => m.role === 'assistant');
  const toolUse = asst?.content?.find((b) => b.type === 'tool_use');
  assert.ok(toolUse, 'assistant 的 tool_calls 应转成 tool_use 块');
  assert.equal(toolUse.id, 'call_1');
  assert.equal(toolUse.name, 'get_time');
  assert.deepEqual(toolUse.input, { tz: 'UTC' });

  const turn = sent.messages.find((m) => m.role === 'user' && Array.isArray(m.content) && m.content.some((b) => b.type === 'tool_result'));
  assert.ok(turn, 'role:"tool" 结果应转成 user 轮里的 tool_result 块');
  assert.equal(turn.content[0].tool_use_id, 'call_1');
  assert.equal(turn.content[0].content, '12:00 UTC');
});

test('chat -> openai-responses provider：tools 定义应扁平化，role tool 应转成 function_call_output', async () => {
  const res = await fetch(`${baseUrl}/v1/chat/completions`, {
    method: 'POST', headers: authHeaders(),
    body: JSON.stringify({
      model: 'resp-tool-model',
      messages: [
        { role: 'user', content: 'what time is it' },
        { role: 'assistant', content: null, tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'get_time', arguments: '{"tz":"UTC"}' } }] },
        { role: 'tool', tool_call_id: 'call_1', content: '12:00 UTC' },
      ],
      tools: [{ type: 'function', function: { name: 'get_time', description: 'd', parameters: { type: 'object', properties: {} } } }],
    }),
  });
  assert.equal(res.status, 200);
  const sent = lastReceivedRequests.responses;

  assert.deepEqual(sent.tools, [{ type: 'function', name: 'get_time', description: 'd', parameters: { type: 'object', properties: {} } }]);

  const fnCall = sent.input.find((i) => i.type === 'function_call');
  assert.ok(fnCall, 'assistant 的 tool_calls 应转成 function_call item');
  assert.equal(fnCall.call_id, 'call_1');
  assert.equal(fnCall.arguments, '{"tz":"UTC"}');

  const fnOut = sent.input.find((i) => i.type === 'function_call_output');
  assert.ok(fnOut, 'role:"tool" 应转成 function_call_output item');
  assert.equal(fnOut.call_id, 'call_1');
  assert.equal(fnOut.output, '12:00 UTC');
});

test('responses -> anthropic-messages provider：input 里的 function_call/output 应还原成工具块', async () => {
  const res = await fetch(`${baseUrl}/v1/responses`, {
    method: 'POST', headers: authHeaders(),
    body: JSON.stringify({
      model: 'anth-tool-model',
      input: [
        { role: 'user', content: 'what time is it' },
        { type: 'function_call', call_id: 'call_r1', name: 'get_time', arguments: '{"tz":"UTC"}' },
        { type: 'function_call_output', call_id: 'call_r1', output: '12:00' },
        { role: 'user', content: 'now summarize' },
      ],
      tools: [{ type: 'function', name: 'get_time', description: 'd', parameters: { type: 'object', properties: {} } }],
    }),
  });
  assert.equal(res.status, 200);
  const sent = lastReceivedRequests.messages;

  assert.deepEqual(sent.tools, [{ name: 'get_time', description: 'd', input_schema: { type: 'object', properties: {} } }]);

  const asst = sent.messages.find((m) => m.role === 'assistant');
  const toolUse = asst?.content?.find((b) => b.type === 'tool_use');
  assert.ok(toolUse, 'input 的 function_call 应还原成 assistant 的 tool_use 块');
  assert.equal(toolUse.id, 'call_r1');

  const resultTurn = sent.messages.find((m) => m.role === 'user' && Array.isArray(m.content) && m.content.some((b) => b.type === 'tool_result'));
  assert.ok(resultTurn, 'function_call_output 应还原成 user 轮里的 tool_result 块');
  assert.equal(resultTurn.content[0].tool_use_id, 'call_r1');
  assert.equal(resultTurn.content[0].content, '12:00');
});

test('responses 请求：空 function_call.name 应兜底后再转发', async () => {
  const res = await fetch(`${baseUrl}/v1/responses`, {
    method: 'POST', headers: authHeaders(),
    body: JSON.stringify({
      model: 'chat-tool-model',
      input: [
        { role: 'user', content: 'continue' },
        { type: 'function_call', call_id: 'call_empty', name: '', arguments: '{}' },
      ],
    }),
  });
  assert.equal(res.status, 200);
  const asst = lastReceivedRequests.chat.messages.find((m) => m.role === 'assistant');
  assert.equal(asst.tool_calls[0].function.name, 'unknown_tool');
});

// ---- 匿名上游支持：api_key 为空的 provider（如 OpenCode Zen 免登录免费模型、
// Ollama 等）不能向下游发残缺的 "Bearer " 头，否则被判定为无效凭证 ----

test('空 api_key 的 provider：发给上游的请求不应带 Authorization 头', async () => {
  const created = await fetch(`${baseUrl}/api/providers`, {
    method: 'POST', headers: authHeaders(),
    body: JSON.stringify({ id: 'anon-upstream', type: 'openai-chat', base_url: `http://127.0.0.1:${FAKE_PORT}`, api_key: '', enabled: true }),
  });
  assert.equal(created.status, 201);
  await fetch(`${baseUrl}/api/routes/anon-model`, {
    method: 'PUT', headers: authHeaders(),
    body: JSON.stringify([{ provider_id: 'anon-upstream', priority: 1 }]),
  });

  const res = await fetch(`${baseUrl}/v1/chat/completions`, {
    method: 'POST', headers: authHeaders(),
    body: JSON.stringify({ model: 'anon-model', messages: [{ role: 'user', content: 'hi' }] }),
  });
  assert.equal(res.status, 200);
  assert.equal(lastReceivedRequests.chatHeaders.authorization, null,
    'api_key 为空时不应发送 Authorization 头');

  await fetch(`${baseUrl}/api/providers/anon-upstream`, { method: 'DELETE', headers: authHeaders() });
  await fetch(`${baseUrl}/api/routes/anon-model`, { method: 'DELETE', headers: authHeaders() });
});

// ---- 免费档实时探测（如 OpenCode Zen 免登录模型的动态名单）----
// fake upstream 的 /v1/models 固定返回 model-zeta/model-alpha/model-mid，
// 且 chat completions 对匿名请求一律 200，所以三个模型都应落入 free 桶。

test('probe-free：空 key 匿名上游可拉模型列表并逐个探活', async () => {
  await fetch(`${baseUrl}/api/providers`, {
    method: 'POST', headers: authHeaders(),
    body: JSON.stringify({ id: 'probe-src', type: 'openai-chat', base_url: `http://127.0.0.1:${FAKE_PORT}`, api_key: '', enabled: true }),
  });

  // 放开后的空 key 拉取：不应再被 no_api_key 拦截，也不应携带鉴权头
  const modelsRes = await fetch(`${baseUrl}/api/providers/probe-src/models`, { method: 'POST', headers: authHeaders() });
  assert.equal(modelsRes.status, 200);
  assert.equal(lastReceivedRequests.models.authorization, null);

  const res = await fetch(`${baseUrl}/api/providers/probe-src/probe-free`, { method: 'POST', headers: authHeaders() });
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.provider_id, 'probe-src');
  assert.equal(data.scanned, 3);
  assert.deepEqual(data.free, ['model-alpha', 'model-mid', 'model-zeta']);
  assert.deepEqual(data.requires_key, []);
  assert.deepEqual(data.unavailable, []);

  await fetch(`${baseUrl}/api/providers/probe-src`, { method: 'DELETE', headers: authHeaders() });
});

// ---- 文本收尾的跨协议映射：OpenAI 'stop' <-> Anthropic 'end_turn' 等。
// 此前原样透传（'stop' 不是合法的 Anthropic stop_reason），严格客户端会误判 ----

test('messages 客户端请求 chat 上游：自然结束应映射为 stop_reason=end_turn', async () => {
  const res = await fetch(`${baseUrl}/v1/messages`, {
    method: 'POST', headers: authHeaders(),
    body: JSON.stringify({ model: 'stream-model', messages: [{ role: 'user', content: 'hi' }], max_tokens: 16 }),
  });
  assert.equal(res.status, 200);
  const json = await res.json();
  assert.equal(json.stop_reason, 'end_turn');
});

test('chat 客户端请求 anthropic-messages 上游：end_turn 应映射为 finish_reason=stop', async () => {
  const res = await fetch(`${baseUrl}/v1/chat/completions`, {
    method: 'POST', headers: authHeaders(),
    body: JSON.stringify({ model: 'anth-model', messages: [{ role: 'user', content: 'hi' }] }),
  });
  assert.equal(res.status, 200);
  const json = await res.json();
  assert.equal(json.choices[0].finish_reason, 'stop');
});

// ---- 流式工具调用回归：工具调用在流式场景下是跨多个 SSE chunk 累积的，
// 三个协议的分段事件形态完全不同（OpenAI Chat 按 arguments 字符串增量；
// Anthropic 按 content_block_start/delta/stop 三段式；OpenAI Responses 按
// output_item.added + function_call_arguments.delta + .done）----

// 从原始 SSE 文本里按 "data: " 前缀提取每一帧的 JSON（跳过 [DONE] 字面量）
function parseSSEEvents(rawText) {
  return rawText
    .split('\n\n')
    .map((block) => block.split('\n').find((line) => line.startsWith('data: ')))
    .filter(Boolean)
    .map((line) => line.slice('data: '.length))
    .filter((data) => data !== '[DONE]')
    .map((data) => JSON.parse(data));
}

// 连同 event: 名一起解析。Anthropic 协议的事件序列合法性（message_start 必须
// 第一个、content block 必须配对 start/stop）只能靠事件名校验，光看 data 里的
// type 字段会漏掉"网关根本没发这个事件"这类问题。
function parseSSEFrames(rawText) {
  return rawText
    .split('\n\n')
    .map((block) => {
      const lines = block.split('\n');
      const eventLine = lines.find((l) => l.startsWith('event: '));
      const dataLine = lines.find((l) => l.startsWith('data: '));
      if (!dataLine) return null;
      const data = dataLine.slice('data: '.length);
      return {
        event: eventLine ? eventLine.slice('event: '.length) : null,
        raw: data,
        data: data === '[DONE]' ? null : JSON.parse(data),
      };
    })
    .filter(Boolean);
}

test('流式 chat -> openai-chat provider：跨 chunk 的 tool_calls.arguments 增量拼接后应是完整 JSON', async () => {
  const res = await fetch(`${baseUrl}/v1/chat/completions`, {
    method: 'POST', headers: authHeaders(),
    body: JSON.stringify({ model: 'chat-tool-model', messages: [{ role: 'user', content: 'what time is it' }], stream: true }),
  });
  assert.equal(res.status, 200);
  const events = parseSSEEvents(await res.text());
  const toolChunks = events.filter((e) => e.choices?.[0]?.delta?.tool_calls);
  assert.ok(toolChunks.length >= 2, '应该有多个带 tool_calls 增量的 chunk');
  assert.equal(toolChunks[0].choices[0].delta.tool_calls[0].function.name, 'get_time');
  const fullArgs = toolChunks.map((e) => e.choices[0].delta.tool_calls[0].function.arguments || '').join('');
  assert.deepEqual(JSON.parse(fullArgs), { tz: 'UTC' });
  const finishChunk = events.find((e) => e.choices?.[0]?.finish_reason);
  assert.equal(finishChunk.choices[0].finish_reason, 'tool_calls');
});

test('流式 messages -> anthropic-messages provider：content_block_start/delta/stop 三段式应完整出现', async () => {
  const res = await fetch(`${baseUrl}/v1/messages`, {
    method: 'POST', headers: authHeaders(),
    body: JSON.stringify({ model: 'anth-tool-model', messages: [{ role: 'user', content: 'what time is it' }], stream: true, max_tokens: 32 }),
  });
  assert.equal(res.status, 200);
  const events = parseSSEEvents(await res.text());
  const start = events.find((e) => e.type === 'content_block_start');
  assert.ok(start, '应该有 content_block_start');
  assert.equal(start.content_block.type, 'tool_use');
  assert.equal(start.content_block.name, 'get_time');
  const deltas = events.filter((e) => e.type === 'content_block_delta' && e.delta?.type === 'input_json_delta');
  assert.ok(deltas.length >= 2, '应该有多个 input_json_delta 增量');
  const fullArgs = deltas.map((e) => e.delta.partial_json).join('');
  assert.deepEqual(JSON.parse(fullArgs), { tz: 'UTC' });
  const stop = events.find((e) => e.type === 'content_block_stop');
  assert.ok(stop, '应该有 content_block_stop');
  assert.equal(stop.index, start.index, 'stop 的 index 应该和 start 一致');
  const msgDelta = events.find((e) => e.type === 'message_delta');
  assert.equal(msgDelta.delta.stop_reason, 'tool_use');
});

test('流式 responses -> openai-responses provider：output_item.added/delta/done 应完整出现', async () => {
  const res = await fetch(`${baseUrl}/v1/responses`, {
    method: 'POST', headers: authHeaders(),
    body: JSON.stringify({ model: 'resp-tool-model', input: 'what time is it', stream: true }),
  });
  assert.equal(res.status, 200);
  const events = parseSSEEvents(await res.text());
  const added = events.find((e) => e.type === 'response.output_item.added');
  assert.ok(added, '应该有 response.output_item.added');
  assert.equal(added.item.type, 'function_call');
  assert.equal(added.item.name, 'get_time');
  const deltas = events.filter((e) => e.type === 'response.function_call_arguments.delta');
  assert.ok(deltas.length >= 2, '应该有多个 function_call_arguments.delta');
  const fullArgs = deltas.map((e) => e.delta).join('');
  assert.deepEqual(JSON.parse(fullArgs), { tz: 'UTC' });
  const done = events.find((e) => e.type === 'response.function_call_arguments.done');
  assert.ok(done, '应该有 response.function_call_arguments.done');
});

test('跨协议流式：chat 客户端请求 anthropic-messages provider，工具调用增量应转成 tool_calls chunk', async () => {
  const res = await fetch(`${baseUrl}/v1/chat/completions`, {
    method: 'POST', headers: authHeaders(),
    body: JSON.stringify({ model: 'anth-tool-model', messages: [{ role: 'user', content: 'what time is it' }], stream: true }),
  });
  assert.equal(res.status, 200);
  const events = parseSSEEvents(await res.text());
  const toolChunks = events.filter((e) => e.choices?.[0]?.delta?.tool_calls);
  assert.ok(toolChunks.length >= 2, '应该有多个带 tool_calls 增量的 chunk');
  assert.equal(toolChunks[0].choices[0].delta.tool_calls[0].function.name, 'get_time');
  const fullArgs = toolChunks.map((e) => e.choices[0].delta.tool_calls[0].function.arguments || '').join('');
  assert.deepEqual(JSON.parse(fullArgs), { tz: 'UTC' });
  const finishChunk = events.find((e) => e.choices?.[0]?.finish_reason);
  assert.equal(finishChunk.choices[0].finish_reason, 'tool_calls');
});

test('跨协议流式：chat 客户端请求 openai-responses provider，流结束后必须补发 [DONE]（真实事故回归）', async () => {
  // 复现真实发生过的问题：openai-responses / anthropic-messages 协议本身没有
  // [DONE] 这个哨兵事件，流结束的信号是 finish 之后连接自然关闭。之前的
  // forwardStream 只在收到 canonical 'done' delta 时才写 [DONE]——但这种
  // 上游从来不会产生 'done' delta，导致 chat 客户端永远等不到终止标记，
  // 表现为“Stream ended without finish_reason”，即使 finish_reason 本身
  // 已经正确写出了。
  const res = await fetch(`${baseUrl}/v1/chat/completions`, {
    method: 'POST', headers: authHeaders(),
    body: JSON.stringify({ model: 'resp-model', messages: [{ role: 'user', content: 'ping' }], stream: true }),
  });
  assert.equal(res.status, 200);
  const rawText = await res.text();
  assert.match(rawText, /data: \[DONE\]/, '流结束后必须有 [DONE]，否则 chat 客户端会一直等终止标记');
  const events = parseSSEEvents(rawText);
  const finishChunk = events.find((e) => e.choices?.[0]?.finish_reason);
  assert.ok(finishChunk, '应该有一个带 finish_reason 的 chunk');
});

// ---- 提示缓存（cache_control / cache usage）----

test('messages -> anthropic provider：system 的 cache_control 断点必须原样送到上游', async () => {
  const res = await fetch(`${baseUrl}/v1/messages`, {
    method: 'POST', headers: authHeaders(),
    body: JSON.stringify({
      model: 'anth-model',
      max_tokens: 64,
      system: [{ type: 'text', text: '你是助手', cache_control: { type: 'ephemeral' } }],
      messages: [{ role: 'user', content: 'ping' }],
    }),
  });
  assert.equal(res.status, 200);
  const sent = lastReceivedRequests.messages;
  // 带断点的 system 必须保持块数组形态，字符串挂不住 cache_control
  assert.ok(Array.isArray(sent.system), 'system 应该是块数组而不是被压成字符串');
  assert.equal(sent.system[0].text, '你是助手');
  assert.deepEqual(sent.system[0].cache_control, { type: 'ephemeral' });
});

test('messages -> anthropic provider：消息级 cache_control 断点必须落在最后一个块上', async () => {
  const res = await fetch(`${baseUrl}/v1/messages`, {
    method: 'POST', headers: authHeaders(),
    body: JSON.stringify({
      model: 'anth-model',
      max_tokens: 64,
      messages: [
        { role: 'user', content: [{ type: 'text', text: '很长的上下文', cache_control: { type: 'ephemeral' } }] },
        { role: 'user', content: 'ping' },
      ],
    }),
  });
  assert.equal(res.status, 200);
  const sent = lastReceivedRequests.messages;
  const cached = sent.messages.find((m) => Array.isArray(m.content) && m.content.some((b) => b.cache_control));
  assert.ok(cached, '带断点的消息必须还原成块数组形态并保留 cache_control');
  assert.equal(cached.content[cached.content.length - 1].text, '很长的上下文');
  assert.deepEqual(cached.content[cached.content.length - 1].cache_control, { type: 'ephemeral' });
  // 没有断点的消息不该被无谓地升级成块数组
  const plain = sent.messages.find((m) => m.content === 'ping');
  assert.ok(plain, '无断点的消息应保持字符串 content');
});

test('messages -> anthropic provider：tools 的 cache_control 必须透传', async () => {
  const res = await fetch(`${baseUrl}/v1/messages`, {
    method: 'POST', headers: authHeaders(),
    body: JSON.stringify({
      model: 'anth-model',
      max_tokens: 64,
      tools: [{ name: 'get_time', description: '取时间', input_schema: { type: 'object' }, cache_control: { type: 'ephemeral' } }],
      messages: [{ role: 'user', content: 'ping' }],
    }),
  });
  assert.equal(res.status, 200);
  const sent = lastReceivedRequests.messages;
  assert.equal(sent.tools[0].name, 'get_time');
  assert.deepEqual(sent.tools[0].input_schema, { type: 'object' });
  assert.deepEqual(sent.tools[0].cache_control, { type: 'ephemeral' });
});

test('messages -> openai-chat provider：cache_control 必须被剥离（OpenAI 无此字段，严格上游会 400）', async () => {
  const res = await fetch(`${baseUrl}/v1/messages`, {
    method: 'POST', headers: authHeaders(),
    body: JSON.stringify({
      model: 'stream-model', // 指向 openai-chat 的 secondary
      max_tokens: 64,
      system: [{ type: 'text', text: '你是助手', cache_control: { type: 'ephemeral' } }],
      tools: [{ name: 'get_time', input_schema: { type: 'object' }, cache_control: { type: 'ephemeral' } }],
      messages: [{ role: 'user', content: [{ type: 'text', text: 'ping', cache_control: { type: 'ephemeral' } }] }],
    }),
  });
  assert.equal(res.status, 200);
  const raw = JSON.stringify(lastReceivedRequests.chat);
  assert.ok(!raw.includes('cache_control'), `发给 openai-chat 上游的请求体不应含 cache_control：${raw}`);
});

test('messages 客户端 + anthropic 上游：缓存命中量必须原样回传（不因 canonical 换算而失真）', async () => {
  const res = await fetch(`${baseUrl}/v1/messages`, {
    method: 'POST', headers: authHeaders(),
    body: JSON.stringify({ model: 'anth-cache-model', max_tokens: 64, messages: [{ role: 'user', content: 'ping' }] }),
  });
  assert.equal(res.status, 200);
  const json = await res.json();
  // 上游报的是 input_tokens:6 + cache_read:100 + cache_write:20，
  // 同协议往返必须一字不差地还原回去
  assert.equal(json.usage.input_tokens, 6);
  assert.equal(json.usage.cache_read_input_tokens, 100);
  assert.equal(json.usage.cache_creation_input_tokens, 20);
  assert.equal(json.usage.output_tokens, 2);
});

test('chat 客户端 + anthropic 上游：Anthropic 的分离口径要换算成 OpenAI 的含缓存口径', async () => {
  const res = await fetch(`${baseUrl}/v1/chat/completions`, {
    method: 'POST', headers: authHeaders(),
    body: JSON.stringify({ model: 'anth-cache-model', messages: [{ role: 'user', content: 'ping' }] }),
  });
  assert.equal(res.status, 200);
  const json = await res.json();
  // OpenAI 的 prompt_tokens 含缓存命中部分：6 + 100 + 20 = 126
  assert.equal(json.usage.prompt_tokens, 126);
  assert.equal(json.usage.prompt_tokens_details.cached_tokens, 100);
  assert.equal(json.usage.completion_tokens, 2);
});

test('messages 客户端 + openai-chat 上游：OpenAI 的含缓存口径要换算回 Anthropic 的分离口径', async () => {
  const res = await fetch(`${baseUrl}/v1/messages`, {
    method: 'POST', headers: authHeaders(),
    body: JSON.stringify({ model: 'chat-cache-model', max_tokens: 64, messages: [{ role: 'user', content: 'ping' }] }),
  });
  assert.equal(res.status, 200);
  const json = await res.json();
  // 上游 prompt_tokens:126 含 cached:100，Anthropic 的 input_tokens 要减掉缓存部分
  assert.equal(json.usage.input_tokens, 26);
  assert.equal(json.usage.cache_read_input_tokens, 100);
  assert.equal(json.usage.output_tokens, 4);
});

test('请求日志：应记录缓存命中与写入 token，便于判断缓存是否真的生效', async () => {
  await fetch(`${baseUrl}/v1/messages`, {
    method: 'POST', headers: authHeaders(),
    body: JSON.stringify({ model: 'anth-cache-model', max_tokens: 64, messages: [{ role: 'user', content: 'log-cache' }] }),
  });
  const res = await fetch(`${baseUrl}/api/logs?limit=50`, { headers: authHeaders() });
  const list = await res.json();
  const entry = list.find((x) => x.model === 'anth-cache-model' && x.final_status === 200 && !x.stream);
  assert.ok(entry, '应该有一条 anth-cache-model 的成功日志');
  assert.equal(entry.cache_read_tokens, 100);
  assert.equal(entry.cache_write_tokens, 20);
  assert.equal(entry.input_tokens, 126, '日志里的 input_tokens 统一按含缓存的口径记');
});

test('anthropic 流式：message_start 的缓存命中量不能丢（只在第一个事件出现）', async () => {
  const res = await fetch(`${baseUrl}/v1/messages`, {
    method: 'POST', headers: authHeaders(),
    body: JSON.stringify({ model: 'anth-cache-model', max_tokens: 64, messages: [{ role: 'user', content: 'ping' }], stream: true }),
  });
  assert.equal(res.status, 200);
  const rawText = await res.text();
  const events = parseSSEEvents(rawText);
  const messageDelta = events.find((e) => e.type === 'message_delta');
  assert.ok(messageDelta, '应该有 message_delta 收尾事件');
  // 输入侧只在 message_start 报过，收尾事件里必须能看到合并后的缓存明细
  assert.equal(messageDelta.usage.cache_read_input_tokens, 100);
  assert.equal(messageDelta.usage.cache_creation_input_tokens, 20);
  assert.equal(messageDelta.usage.output_tokens, 3);
});

test('跨协议流式 usage：anthropic 上游 -> chat 客户端，缓存命中要落到 prompt_tokens_details', async () => {
  const res = await fetch(`${baseUrl}/v1/chat/completions`, {
    method: 'POST', headers: authHeaders(),
    body: JSON.stringify({ model: 'anth-cache-model', messages: [{ role: 'user', content: 'ping' }], stream: true }),
  });
  assert.equal(res.status, 200);
  const rawText = await res.text();
  const events = parseSSEEvents(rawText);
  const withUsage = events.find((e) => e.usage);
  assert.ok(withUsage, '收尾 chunk 应带 usage');
  // 6(未命中) + 100(读缓存) + 20(写缓存) = 126
  assert.equal(withUsage.usage.prompt_tokens, 126);
  assert.equal(withUsage.usage.prompt_tokens_details.cached_tokens, 100);
});

// ---- 未识别字段透传（extra 黑名单策略）----

test('chat -> openai-chat provider：同协议时未识别字段必须全量透传，不能静默丢弃', async () => {
  const res = await fetch(`${baseUrl}/v1/chat/completions`, {
    method: 'POST', headers: authHeaders(),
    body: JSON.stringify({
      model: 'stream-model',
      messages: [{ role: 'user', content: 'ping' }],
      // 这两个字段以前被白名单吞掉，各有实际后果：
      // prompt_cache_key 决定缓存分区；缺 stream_options 时 OpenAI 流式不返回 usage
      prompt_cache_key: 'session-abc',
      stream_options: { include_usage: true },
      parallel_tool_calls: false,
      presence_penalty: 0.5,
      logprobs: false,
      user: 'u-1',
    }),
  });
  assert.equal(res.status, 200);
  const sent = lastReceivedRequests.chat;
  assert.equal(sent.prompt_cache_key, 'session-abc');
  assert.deepEqual(sent.stream_options, { include_usage: true });
  assert.equal(sent.parallel_tool_calls, false);
  assert.equal(sent.presence_penalty, 0.5);
  assert.equal(sent.logprobs, false);
  assert.equal(sent.user, 'u-1');
});

test('chat -> anthropic provider：跨协议时 OpenAI 专有字段必须挡掉（严格上游会 400）', async () => {
  const res = await fetch(`${baseUrl}/v1/chat/completions`, {
    method: 'POST', headers: authHeaders(),
    body: JSON.stringify({
      model: 'anth-model',
      messages: [{ role: 'user', content: 'ping' }],
      stream_options: { include_usage: true },
      logprobs: true,
      presence_penalty: 0.5,
      parallel_tool_calls: false,
      prompt_cache_key: 'session-abc',
    }),
  });
  assert.equal(res.status, 200);
  const sent = lastReceivedRequests.messages;
  for (const k of ['stream_options', 'logprobs', 'presence_penalty', 'parallel_tool_calls', 'prompt_cache_key']) {
    assert.ok(!(k in sent), `${k} 不该出现在发给 anthropic 上游的请求体里`);
  }
});

test('chat -> anthropic provider：stop 应改名成 stop_sequences 而不是被丢弃', async () => {
  const res = await fetch(`${baseUrl}/v1/chat/completions`, {
    method: 'POST', headers: authHeaders(),
    body: JSON.stringify({ model: 'anth-model', messages: [{ role: 'user', content: 'ping' }], stop: 'END' }),
  });
  assert.equal(res.status, 200);
  // Anthropic 的 stop_sequences 只接受数组，字符串形态要顺带纠正
  assert.deepEqual(lastReceivedRequests.messages.stop_sequences, ['END']);
  assert.ok(!('stop' in lastReceivedRequests.messages), 'stop 是 OpenAI 的名字，不该原样发给 anthropic');
});

test('messages -> openai-chat provider：stop_sequences 应改名成 stop', async () => {
  const res = await fetch(`${baseUrl}/v1/messages`, {
    method: 'POST', headers: authHeaders(),
    body: JSON.stringify({
      model: 'stream-model', max_tokens: 32,
      messages: [{ role: 'user', content: 'ping' }],
      stop_sequences: ['END'],
    }),
  });
  assert.equal(res.status, 200);
  assert.deepEqual(lastReceivedRequests.chat.stop, ['END']);
  assert.ok(!('stop_sequences' in lastReceivedRequests.chat));
});

// ---- 多模态：图片块不能在跨协议时被压平丢弃 ----

test('chat -> openai-responses provider：图片块必须转成 input_image 而不是被压平丢掉', async () => {
  const res = await fetch(`${baseUrl}/v1/responses`, {
    method: 'POST', headers: authHeaders(),
    body: JSON.stringify({
      model: 'resp-model',
      input: [{ role: 'user', content: [
        { type: 'input_text', text: '这是什么' },
        { type: 'input_image', image_url: 'https://example.com/a.png' },
      ] }],
    }),
  });
  assert.equal(res.status, 200);
  const blocks = lastReceivedRequests.responses.input[0].content;
  assert.ok(Array.isArray(blocks), 'content 应保持块数组而不是被压成字符串');
  const img = blocks.find((b) => b.type === 'input_image');
  assert.ok(img, '图片块必须还在');
  assert.equal(img.image_url, 'https://example.com/a.png');
});

test('chat 客户端带图片 -> anthropic provider：image_url 应转成 anthropic 的 source 形态', async () => {
  const res = await fetch(`${baseUrl}/v1/chat/completions`, {
    method: 'POST', headers: authHeaders(),
    body: JSON.stringify({
      model: 'anth-model',
      messages: [{ role: 'user', content: [
        { type: 'text', text: '看图' },
        { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,AAAA' } },
      ] }],
    }),
  });
  assert.equal(res.status, 200);
  const blocks = lastReceivedRequests.messages.messages[0].content;
  const img = blocks.find((b) => b.type === 'image');
  assert.ok(img, '图片块必须还在');
  // data: URL 要拆成 base64 source，Anthropic 不接受 data URL 形态
  assert.deepEqual(img.source, { type: 'base64', media_type: 'image/jpeg', data: 'AAAA' });
});

test('messages 客户端带图片 -> openai-chat provider：base64 source 应还原成 data URL', async () => {
  const res = await fetch(`${baseUrl}/v1/messages`, {
    method: 'POST', headers: authHeaders(),
    body: JSON.stringify({
      model: 'stream-model', max_tokens: 32,
      messages: [{ role: 'user', content: [
        { type: 'text', text: '看图' },
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'BBBB' } },
      ] }],
    }),
  });
  assert.equal(res.status, 200);
  const blocks = lastReceivedRequests.chat.messages.find((m) => m.role === 'user').content;
  assert.ok(Array.isArray(blocks), 'content 应保持块数组');
  const img = blocks.find((b) => b.type === 'image_url');
  assert.ok(img, '图片块必须还在（旧实现会把它整块丢掉）');
  assert.equal(img.image_url.url, 'data:image/png;base64,BBBB');
});

test('纯文本 content 数组仍折叠成字符串：不给同协议路径引入多余的形状变化', async () => {
  const res = await fetch(`${baseUrl}/v1/chat/completions`, {
    method: 'POST', headers: authHeaders(),
    body: JSON.stringify({
      model: 'stream-model',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'a' }, { type: 'text', text: 'b' }] }],
    }),
  });
  assert.equal(res.status, 200);
  assert.equal(lastReceivedRequests.chat.messages[0].content, 'ab');
});

// ---- 健壮性：异常路径必须走通（每条都对应一个实测复现过的缺陷）----

test('并发流式 + 多字节字符：SSE 解码器状态必须每流独立，不能串话成乱码', async () => {
  // 模块级共享 TextDecoder 时，decode(chunk,{stream:true}) 的残留字节会被
  // 两路并发请求互相抢走，中文变成 U+FFFD。而且损坏在 JSON.parse 之前发生，
  // 会被 parse 层的 catch 静默吞掉，日志里毫无痕迹。
  const ask = async (text) => {
    const res = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: 'POST', headers: authHeaders(),
      // 假上游会把最后一条 user 消息按单字节切开回推
      body: JSON.stringify({ model: 'cjk-stream-model', messages: [{ role: 'user', content: text }], stream: true }),
    });
    const raw = await res.text();
    return parseSSEEvents(raw)
      .map((e) => e.choices?.[0]?.delta?.content || '')
      .join('');
  };
  const [a, b] = await Promise.all([ask('中国北京上海'), ask('日本東京大阪')]);
  assert.equal(a, '中国北京上海', `并发流 A 内容被污染: ${JSON.stringify(a)}`);
  assert.equal(b, '日本東京大阪', `并发流 B 内容被污染: ${JSON.stringify(b)}`);
});

test('最后一个 provider 返回非 JSON：必须回 502 而不是让请求永久挂起', async () => {
  // 上游返回 200 + application/json 但 body 是 HTML（中转站的站点防护页）。
  // 早期实现在 for 循环里 continue 掉最后一个候选后直接 return，res 从未写入，
  // 连接一直吊到客户端自己超时，且请求日志里一条记录都没有。
  const res = await fetch(`${baseUrl}/v1/chat/completions`, {
    method: 'POST', headers: authHeaders(),
    body: JSON.stringify({ model: 'html-200-model', messages: [{ role: 'user', content: 'ping' }] }),
  });
  assert.equal(res.status, 502);
  const json = await res.json();
  assert.equal(json.error.type, 'all_candidates_exhausted');

  const logs = await (await fetch(`${baseUrl}/api/logs?limit=50`, { headers: authHeaders() })).json();
  const entry = logs.find((x) => x.model === 'html-200-model');
  assert.ok(entry, '这次失败必须留下日志，否则面板上完全看不到');
  assert.equal(entry.final_status, 502);
});

test('模型名命中 Object.prototype 属性：必须 404 而不是抛错挂起', async () => {
  // cfg.routes['constructor'] 会拿到 Object.prototype.constructor（一个函数），
  // 后续 .filter 同步抛错。Express 4 不处理 async handler 的 reject，
  // 结果是 unhandledRejection + 连接永久悬挂 —— 无鉴权即可触发。
  for (const evil of ['constructor', '__proto__', 'toString', 'hasOwnProperty']) {
    const res = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: 'POST', headers: authHeaders(),
      body: JSON.stringify({ model: evil, messages: [{ role: 'user', content: 'ping' }] }),
    });
    assert.equal(res.status, 404, `model=${evil} 应该是 404 no_provider`);
    const json = await res.json();
    assert.equal(json.error.type, 'no_provider');
  }
});

test('routes 里同一个 provider 配了多条：故障转移仍要能走到下一个', async () => {
  // primary 会 403，secondary 会成功。以前 isLast 用引用相等判断，
  // primary 同时是第一个和最后一个候选，第一次失败就直接返回错误。
  const res = await fetch(`${baseUrl}/v1/chat/completions`, {
    method: 'POST', headers: authHeaders(),
    body: JSON.stringify({ model: 'dup-provider-model', messages: [{ role: 'user', content: 'ping' }] }),
  });
  assert.equal(res.status, 200);
  const json = await res.json();
  assert.match(json.choices[0].message.content, /^echo:/);
});

test('OpenAI 流式 usage 尾帧：finish 之后单独发的 usage 帧不能被当噪音丢掉', async () => {
  // include_usage 开启时 OpenAI 会在 finish 帧之后补一帧 { choices: [], usage }。
  // 它没有 choices[0]，早期实现判成 noop 直接 continue，于是流式路径的
  // token 统计和缓存命中量全部丢失 —— 而这正是透传 stream_options 想拿的东西。
  const res = await fetch(`${baseUrl}/v1/chat/completions`, {
    method: 'POST', headers: authHeaders(),
    body: JSON.stringify({
      model: 'usage-tail-model',
      messages: [{ role: 'user', content: 'ping' }],
      stream: true,
      stream_options: { include_usage: true },
    }),
  });
  assert.equal(res.status, 200);
  await res.text();

  const logs = await (await fetch(`${baseUrl}/api/logs?limit=50`, { headers: authHeaders() })).json();
  const entry = logs.find((x) => x.model === 'usage-tail-model');
  assert.ok(entry, '应该有日志');
  assert.equal(entry.input_tokens, 1000, '尾帧里的 prompt_tokens 必须进日志');
  assert.equal(entry.output_tokens, 500);
  assert.equal(entry.cache_read_tokens, 800, '尾帧里的缓存命中量必须进日志');
});

test('流中途上游明确报错：不能按成功收尾，且要给客户端合法的流终止标记', async () => {
  // 上游发一帧内容后推一个 {"error":{...}} 帧。早期实现把它归到 noop 跳过，
  // 然后补发 [DONE] + recordSuccess + 记 200，客户端拿到一个语法完整但内容
  // 被截断的成功流，失败 provider 的健康度还被刷成成功。
  const res = await fetch(`${baseUrl}/v1/chat/completions`, {
    method: 'POST', headers: authHeaders(),
    body: JSON.stringify({ model: 'stream-err-model', messages: [{ role: 'user', content: 'ping' }], stream: true }),
  });
  assert.equal(res.status, 200); // 头已发出，改不了状态码
  const raw = await res.text();
  // 但必须给出合法收尾，否则 OpenAI SDK 报 "Stream ended without finish_reason"
  assert.match(raw, /data: \[DONE\]/, '异常中断也必须补 [DONE]');
  const events = parseSSEEvents(raw);
  assert.ok(events.some((e) => e.choices?.[0]?.finish_reason), '异常中断要补一个带 finish_reason 的 chunk');

  const logs = await (await fetch(`${baseUrl}/api/logs?limit=50`, { headers: authHeaders() })).json();
  const entry = logs.find((x) => x.model === 'stream-err-model');
  assert.ok(entry, '应该有日志');
  assert.notEqual(entry.final_status, 200, '上游明确报错不能记成 200 成功');
  assert.ok(entry.error, '错误类型必须记下来');

  const health = await (await fetch(`${baseUrl}/api/health`, { headers: authHeaders() })).json();
  const h = health.find((x) => x.provider_id === 'stream-err' && x.model === 'stream-err-model');
  assert.ok(h, '应该有健康记录');
  assert.ok(h.consecutive_failures > 0, '上游流内报错必须记为失败，否则破坏故障转移判据');
});

test('日志脱敏：上游错误里回显的凭证不能原样进日志环', async () => {
  // 不少中转站的 401 消息会把收到的 key 回显出来（invalid api key: sk-xxx）。
  // summarizeBody 对字符串以前只截断不脱敏，这段文本会经 /api/logs 展示在面板上。
  const res = await fetch(`${baseUrl}/v1/chat/completions`, {
    method: 'POST', headers: authHeaders(),
    body: JSON.stringify({ model: 'key-echo-model', messages: [{ role: 'user', content: 'ping' }] }),
  });
  assert.equal(res.status, 502); // auth 失败折成 502

  const logs = await (await fetch(`${baseUrl}/api/logs?limit=50`, { headers: authHeaders() })).json();
  const entry = logs.find((x) => x.model === 'key-echo-model');
  assert.ok(entry, '应该有日志');
  assert.ok(entry.body_summary, '应该记了上游错误摘要');
  assert.ok(!entry.body_summary.includes('sk-abcdef1234567890abcdef'), `日志泄漏了凭证: ${entry.body_summary}`);
  assert.match(entry.body_summary, /\[redacted\]/);
});

test('管理 API：PUT provider 非法 type 必须拒绝（否则会写出开不起来的配置）', async () => {
  const bad = await fetch(`${baseUrl}/api/providers/secondary`, {
    method: 'PUT', headers: authHeaders(),
    body: JSON.stringify({ type: 'not-a-real-type' }),
  });
  assert.equal(bad.status, 400);

  const badUrl = await fetch(`${baseUrl}/api/providers/secondary`, {
    method: 'PUT', headers: authHeaders(),
    body: JSON.stringify({ base_url: 'file:///etc/passwd' }),
  });
  assert.equal(badUrl.status, 400);

  const emptyUrl = await fetch(`${baseUrl}/api/providers/secondary`, {
    method: 'PUT', headers: authHeaders(),
    body: JSON.stringify({ base_url: '' }),
  });
  assert.equal(emptyUrl.status, 400);

  // 合法修改仍要能通过
  const ok = await fetch(`${baseUrl}/api/providers/secondary`, {
    method: 'PUT', headers: authHeaders(),
    body: JSON.stringify({ name: '改个名字' }),
  });
  assert.equal(ok.status, 200);
  assert.equal((await ok.json()).name, '改个名字');

  // type 没被写坏
  const listed = await (await fetch(`${baseUrl}/api/providers`, { headers: authHeaders() })).json();
  assert.equal(listed.find((p) => p.id === 'secondary').type, 'openai-chat');
});

test('畸形 JSON 请求体应回 400 而不是 500', async () => {
  const res = await fetch(`${baseUrl}/v1/chat/completions`, {
    method: 'POST',
    headers: { ...authHeaders(), 'Content-Type': 'application/json' },
    body: '{"model": "x", broken',
  });
  assert.equal(res.status, 400);
});

// ---- Anthropic 流式事件序列合法性 ----
// 官方 SDK 要求 message_start 是第一个事件、每个 content block 配对
// start/stop。缺 start 时 SDK 直接抛 "Expected content block to be present"。

test('messages 客户端 + chat 上游：纯文本流必须是合法的 Anthropic 事件序列', async () => {
  const res = await fetch(`${baseUrl}/v1/messages`, {
    method: 'POST', headers: authHeaders(),
    body: JSON.stringify({ model: 'stream-model', max_tokens: 64, messages: [{ role: 'user', content: 'ping' }], stream: true }),
  });
  assert.equal(res.status, 200);
  const frames = parseSSEFrames(await res.text());
  const names = frames.map((f) => f.event);

  assert.equal(names[0], 'message_start', `第一个事件必须是 message_start，实际序列: ${names.join(',')}`);
  assert.ok(names.includes('content_block_start'), '文本块必须有 content_block_start');
  assert.ok(names.includes('content_block_delta'), '应该有文本增量');
  assert.ok(names.includes('content_block_stop'), '文本块必须有配对的 content_block_stop');
  assert.ok(names.includes('message_delta'), '应该有 message_delta 带 stop_reason');
  assert.equal(names[names.length - 1], 'message_stop', '最后一个事件必须是 message_stop');

  // start 必须在第一个 delta 之前，stop 必须在 message_delta 之前
  assert.ok(names.indexOf('content_block_start') < names.indexOf('content_block_delta'), 'start 要在 delta 之前');
  assert.ok(names.indexOf('content_block_stop') < names.indexOf('message_delta'), 'block stop 要在 message_delta 之前');

  // message_start 的 payload 要带上 id/role/model，SDK 靠它建 message 对象
  const start = frames[0].data.message;
  assert.equal(start.type, 'message');
  assert.equal(start.role, 'assistant');
  assert.ok(start.id, 'message_start 必须带 id');
  assert.equal(start.model, 'stream-model');

  // 文本拼回来要完整
  const text = frames
    .filter((f) => f.event === 'content_block_delta' && f.data.delta?.type === 'text_delta')
    .map((f) => f.data.delta.text)
    .join('');
  assert.equal(text, 'Hello!');
});

test('messages 客户端 + anthropic 上游：同协议直通也不能吞掉 message_start', async () => {
  // parse 侧把上游的 message_start 转成 usage 事件、content_block_start 转成 noop，
  // 编码侧必须重建它们，否则同协议直通反而比跨协议更不合法。
  const res = await fetch(`${baseUrl}/v1/messages`, {
    method: 'POST', headers: authHeaders(),
    body: JSON.stringify({ model: 'anth-model', max_tokens: 64, messages: [{ role: 'user', content: 'ping' }], stream: true }),
  });
  assert.equal(res.status, 200);
  const names = parseSSEFrames(await res.text()).map((f) => f.event);
  assert.equal(names[0], 'message_start');
  assert.ok(names.includes('content_block_start'));
  assert.ok(names.includes('content_block_stop'));
  assert.equal(names[names.length - 1], 'message_stop');
});

test('messages 客户端流式工具调用：tool_use 块要配对 start/stop 且不与文本块交错', async () => {
  const res = await fetch(`${baseUrl}/v1/messages`, {
    method: 'POST', headers: authHeaders(),
    body: JSON.stringify({ model: 'chat-tool-model', max_tokens: 64, messages: [{ role: 'user', content: '几点' }], stream: true }),
  });
  assert.equal(res.status, 200);
  const frames = parseSSEFrames(await res.text());
  const names = frames.map((f) => f.event);
  assert.equal(names[0], 'message_start');

  const toolStart = frames.find((f) => f.event === 'content_block_start' && f.data.content_block?.type === 'tool_use');
  assert.ok(toolStart, 'tool_use 块必须有 content_block_start');
  assert.equal(toolStart.data.content_block.name, 'get_time');

  const toolIndex = toolStart.data.index;
  const toolStop = frames.find((f) => f.event === 'content_block_stop' && f.data.index === toolIndex);
  assert.ok(toolStop, 'tool_use 块必须有配对的 content_block_stop');

  // 参数增量拼回来要是完整 JSON
  const args = frames
    .filter((f) => f.event === 'content_block_delta' && f.data.index === toolIndex && f.data.delta?.type === 'input_json_delta')
    .map((f) => f.data.delta.partial_json)
    .join('');
  assert.deepEqual(JSON.parse(args), { tz: 'UTC' });
  assert.equal(names[names.length - 1], 'message_stop');
});

// ---- stream 参数错配：上游不遵守 stream 时网关必须转换 ----

test('客户端要流式但上游回完整 JSON：网关必须转成合法的流式响应', async () => {
  const res = await fetch(`${baseUrl}/v1/chat/completions`, {
    method: 'POST', headers: authHeaders(),
    body: JSON.stringify({ model: 'ignore-stream-model', messages: [{ role: 'user', content: 'ping' }], stream: true }),
  });
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type') || '', /text\/event-stream/, '客户端要流式就必须回 SSE');
  const raw = await res.text();
  assert.match(raw, /data: \[DONE\]/, '合成的流也必须有 [DONE]');
  const events = parseSSEEvents(raw);
  const text = events.map((e) => e.choices?.[0]?.delta?.content || '').join('');
  assert.equal(text, 'JSON 而非流', '内容不能丢');
  assert.ok(events.some((e) => e.choices?.[0]?.finish_reason), '必须有 finish_reason');

  const logs = await (await fetch(`${baseUrl}/api/logs?limit=50`, { headers: authHeaders() })).json();
  const entry = logs.find((x) => x.model === 'ignore-stream-model');
  assert.equal(entry.stream_mismatch, 'upstream_json_client_stream', '错配要记进日志便于排查上游');
});

test('客户端要非流式但上游回 SSE：网关必须聚合成完整 JSON', async () => {
  const res = await fetch(`${baseUrl}/v1/chat/completions`, {
    method: 'POST', headers: authHeaders(),
    body: JSON.stringify({ model: 'always-stream-model', messages: [{ role: 'user', content: 'ping' }] }),
  });
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type') || '', /application\/json/, '客户端要非流式就必须回 JSON');
  const json = await res.json();
  assert.equal(json.object, 'chat.completion');
  assert.equal(json.choices[0].message.content, 'Hello!', '流式内容要被完整聚合');
  assert.equal(json.choices[0].finish_reason, 'stop');
  assert.equal(json.usage.prompt_tokens, 5, '聚合时 usage 也要带上');

  const logs = await (await fetch(`${baseUrl}/api/logs?limit=50`, { headers: authHeaders() })).json();
  const entry = logs.find((x) => x.model === 'always-stream-model');
  assert.equal(entry.stream_mismatch, 'upstream_stream_client_json');
});

test('错配转换 + 跨协议：messages 客户端要流式、chat 上游回 JSON', async () => {
  const res = await fetch(`${baseUrl}/v1/messages`, {
    method: 'POST', headers: authHeaders(),
    body: JSON.stringify({ model: 'ignore-stream-model', max_tokens: 64, messages: [{ role: 'user', content: 'ping' }], stream: true }),
  });
  assert.equal(res.status, 200);
  const names = parseSSEFrames(await res.text()).map((f) => f.event);
  // 合成的流同样要满足 Anthropic 的事件序列要求
  assert.equal(names[0], 'message_start');
  assert.ok(names.includes('content_block_start'));
  assert.ok(names.includes('content_block_stop'));
  assert.equal(names[names.length - 1], 'message_stop');
});
