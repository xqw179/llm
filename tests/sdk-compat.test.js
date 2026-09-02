// 用真实的 openai 官方 SDK 对着网关跑流式解析:自建假上游只能验证"网关发出的事件
// 符合我们自己声明的形状",验证不了"真实客户端解析器是否接受这个序列"。
// 尤其是 Responses 协议——SDK 的 stream.finalResponse() 从 response.completed
// 事件里取最终 output 数组,网关曾因 completed 不带 output / 文本 item 缺少
// output_item.done 而对严格客户端不可用。这里把这类兼容性固定成回归测试。
import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import OpenAI from 'openai';
import { createApp } from '../server/src/app.js';
import { startFakeUpstream } from './fake-upstream.js';

const FAKE_PORT = 18802;
const GW_PORT = 18889;
// 与 gateway.test.js 相同的隔离原则:saveConfig 绝不能碰到真实 providers.json
const TEST_CONFIG_PATH = path.join(os.tmpdir(), `llgw-sdk-compat-config-${process.pid}-${Date.now()}.json`);
const TEST_LEDGER_PATH = path.join(os.tmpdir(), `llgw-sdk-compat-ledger-${process.pid}-${Date.now()}.json`);

let fakeServer;
let gwServer;
let client;

test.before(async () => {
  fakeServer = await startFakeUpstream(FAKE_PORT);
  const cfg = {
    gateway: { host: '127.0.0.1', port: GW_PORT, local_api_key: 'test-local-key', request_timeout_ms: 5000 },
    providers: [
      {
        id: 'chat-ok', name: 'Chat OK', type: 'openai-chat',
        base_url: `http://127.0.0.1:${FAKE_PORT}`, api_key: 'k1', enabled: true,
        timeout_ms: 5000, headers: { 'x-fake-behavior': 'ok' },
      },
      {
        id: 'resp-ok', name: 'Responses OK', type: 'openai-responses',
        base_url: `http://127.0.0.1:${FAKE_PORT}`, api_key: 'k2', enabled: true,
        timeout_ms: 5000, headers: { 'x-fake-behavior': 'ok' },
      },
      {
        id: 'resp-tool', name: 'Responses Tool Call', type: 'openai-responses',
        base_url: `http://127.0.0.1:${FAKE_PORT}`, api_key: 'k3', enabled: true,
        timeout_ms: 5000, headers: { 'x-fake-behavior': 'tool-call' },
      },
    ],
    routes: {
      'stream-model': [{ provider_id: 'chat-ok', priority: 1, enabled: true }],
      'resp-model': [{ provider_id: 'resp-ok', priority: 1, enabled: true }],
      'resp-tool-model': [{ provider_id: 'resp-tool', priority: 1, enabled: true }],
    },
  };
  const app = createApp(cfg, { configPath: TEST_CONFIG_PATH, ledgerPath: TEST_LEDGER_PATH });
  await new Promise((resolve) => { gwServer = app.listen(GW_PORT, '127.0.0.1', resolve); });
  client = new OpenAI({
    apiKey: 'test-local-key',
    baseURL: `http://127.0.0.1:${GW_PORT}/v1`,
    maxRetries: 0, // 网关的错误是确定性的,重试只会拖慢失败暴露
  });
});

test.after(async () => {
  await new Promise((r) => gwServer.close(r));
  await new Promise((r) => fakeServer.close(r));
  fs.rmSync(TEST_CONFIG_PATH, { force: true });
  fs.rmSync(TEST_CONFIG_PATH + '.tmp', { force: true });
});

test('openai SDK: chat.completions 流式应能完整解析并以 finish_reason 终止', async () => {
  const stream = await client.chat.completions.create({
    model: 'stream-model',
    messages: [{ role: 'user', content: 'hi' }],
    stream: true,
  });
  let text = '';
  let finish = null;
  for await (const chunk of stream) {
    text += chunk.choices?.[0]?.delta?.content ?? '';
    if (chunk.choices?.[0]?.finish_reason) finish = chunk.choices[0].finish_reason;
  }
  assert.equal(text, 'Hello!');
  assert.equal(finish, 'stop');
});

test('openai SDK: responses 流式的 finalResponse() 必须拿到完整 output(不含只有零散 delta 的旧形态)', async () => {
  // responses.stream() 是官方 SDK 的高级封装(带 finalResponse 助手),也是真实
  // 应用消费 Responses 流的主流方式
  const stream = client.responses.stream({
    model: 'resp-model',
    input: 'hi',
  });
  const eventTypes = [];
  for await (const event of stream) eventTypes.push(event.type);

  // completed 事件的 response.output 是严格客户端取最终结果的唯一来源
  const final = await stream.finalResponse();
  assert.ok(Array.isArray(final.output) && final.output.length > 0, 'response.completed 必须携带 output 数组');
  const message = final.output.find((o) => o.type === 'message');
  assert.ok(message, 'output 里应有 message item');
  // fake 上游的 responses 流式文本是逐段推的 'Hello!'(echo: 只出现在非流式响应里)
  assert.equal(message.content?.[0]?.text, 'Hello!', 'message item 的 content 应是完整文本');
  assert.equal(final.status, 'completed');

  // 序列合法性:created 开头,文本 item 有配对的 added/done
  assert.equal(eventTypes[0], 'response.created');
  assert.ok(eventTypes.includes('response.output_item.added'));
  assert.ok(eventTypes.includes('response.output_text.delta'));
  assert.ok(eventTypes.includes('response.output_text.done'));
  assert.ok(eventTypes.includes('response.output_item.done'));
  assert.equal(eventTypes[eventTypes.length - 1], 'response.completed');
});

test('openai SDK: responses 流式工具调用的 finalResponse 应携带参数完整的 function_call item', async () => {
  const stream = client.responses.stream({
    model: 'resp-tool-model',
    input: 'what time is it',
  });
  for await (const _ of stream) { /* 消费完事件 */ }
  const final = await stream.finalResponse();
  const call = final.output.find((o) => o.type === 'function_call');
  assert.ok(call, 'output 里应有 function_call item');
  assert.equal(call.name, 'get_time');
  assert.deepEqual(JSON.parse(call.arguments), { tz: 'UTC' }, 'item.done 重建的 arguments 必须是完整参数');
});
