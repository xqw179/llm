// 上游流式帧的 tool name 被"空串兜底"污染（2026-11-02 xqapi 实测回归）
//
// 现场：xqapi 的流式响应只在**首帧**给 function.name，后续每一帧都带
// function.name: ""（字段存在但为空）。旧实现把空串当"非法值"兜底成
// unknown_tool，并在后续每帧重复下发；客户端 SDK 聚合增量时用后到的值覆盖
// 先到的值，最终拿到 unknown_tool，于是工具永远调不起来：
//   - Codex 认不出工具，整条请求失败
//   - AtomCode 陷入 "repeated the same tool-call pattern for 6 consecutive rounds"
//
// 这组用例锁三件事：
//   1. 首帧真名不能被后续空串覆盖（chat / responses / messages 三个出口）
//   2. 空串不能让任何一帧多出 name 字段（客户端聚合靠"后到覆盖先到"）
//   3. 上游**全程**不给 name 时仍要保留这条工具调用（兜底成 unknown_tool，
//      而不是被 handler 的 name 过滤静默丢弃）

import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../server/src/app.js';

const AUTH = { Authorization: 'Bearer test-key', 'Content-Type': 'application/json' };

function listen(server) {
  return new Promise((resolve) => {
    const listener = server.listen(0, '127.0.0.1', () => resolve(listener));
  });
}

function close(server) {
  return new Promise((resolve) => server.close(() => resolve()));
}

// mode 可覆盖首帧缺名后补名、非字符串 name，以及全程无名等上游异常形状。
function writeChatToolFrames(res, mode) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
  const frame = (delta) => res.write(`data: ${JSON.stringify({ id: 'up-1', model: 'dirty', choices: [{ index: 0, delta }] })}\n\n`);
  if (mode === 'no-name-at-all') {
    frame({ tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { arguments: '{"path":"a.txt"}' } }] });
  } else if (mode === 'late-name') {
    frame({ tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { arguments: '{"path":' } }] });
    frame({ tool_calls: [{ index: 0, function: { name: 'read_file', arguments: '"a.txt"}' } }] });
  } else if (mode === 'numeric-name') {
    frame({ tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 123, arguments: '{"path":"a.txt"}' } }] });
  } else if (mode === 'late-name-with-args') {
    frame({ tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { arguments: '{"path":' } }] });
    frame({ tool_calls: [{ index: 0, function: { name: 'read_file', arguments: '"a.txt"}' } }] });
  } else if (mode === 'text-before-late-name') {
    frame({ tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { arguments: '{"path":' } }] });
    frame({ content: 'let me look' });
    frame({ tool_calls: [{ index: 0, function: { name: 'read_file', arguments: '"a.txt"}' } }] });
  } else if (mode === 'late-name-stop') {
    frame({ tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { arguments: '' } }] });
    frame({ tool_calls: [{ index: 0, function: { name: 'read_file' } }] });
  } else {
    frame({ tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'read_file', arguments: '' } }] });
    frame({ tool_calls: [{ index: 0, function: { name: '', arguments: '{"path":' } }] });
    frame({ tool_calls: [{ index: 0, function: { name: '', arguments: '"a.txt"}' } }] });
  }
  res.write(`data: ${JSON.stringify({ id: 'up-1', model: 'dirty', choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] })}\n\n`);
  res.write('data: [DONE]\n\n');
  res.end();
}

async function startGateway(mode, upstreamType = 'openai-chat') {
  const upstream = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => writeChatToolFrames(res, mode));
  });
  await listen(upstream);
  const configPath = path.join(os.tmpdir(), `llgw-toolname-${process.pid}-${Date.now()}-${Math.random()}.json`);
  const app = createApp({
    gateway: { host: '127.0.0.1', port: 0, local_api_key: 'test-key', body_idle_ms: 300 },
    providers: [{
      id: 'dirty-up', name: 'dirty', type: upstreamType,
      base_url: `http://127.0.0.1:${upstream.address().port}`,
      api_key: 'k', enabled: true, timeout_ms: 5000,
    }],
    routes: { dirty: [{ provider_id: 'dirty-up', priority: 1, enabled: true }] },
  }, { configPath, ledgerPath: `${configPath}.ledger` });
  const gateway = await listen(app);
  return {
    url: `http://127.0.0.1:${gateway.address().port}`,
    async stop() {
      await close(gateway);
      await close(upstream);
      for (const file of [configPath, `${configPath}.tmp`, `${configPath}.ledger`, `${configPath}.ledger.tmp`]) {
        try { fs.unlinkSync(file); } catch {}
      }
    },
  };
}

function parseSse(text) {
  return text.split('\n\n')
    .map((block) => block.split('\n').find((line) => line.startsWith('data: ')))
    .filter(Boolean)
    .map((line) => line.slice('data: '.length))
    .filter((data) => data !== '[DONE]')
    .map((data) => JSON.parse(data));
}

async function post(url, pathname, body) {
  const res = await fetch(`${url}${pathname}`, { method: 'POST', headers: AUTH, body: JSON.stringify(body) });
  return { status: res.status, text: await res.text() };
}

test('chat 出口：首帧真名不被后续空 name 覆盖，且后续帧不带任何 name', async (t) => {
  const gw = await startGateway('dirty-name');
  t.after(() => gw.stop());

  const { status, text } = await post(gw.url, '/v1/chat/completions', {
    model: 'dirty', stream: true, messages: [{ role: 'user', content: 'hi' }],
  });
  assert.equal(status, 200);

  const toolDeltas = parseSse(text)
    .flatMap((e) => e.choices?.[0]?.delta?.tool_calls || [])
    .map((tc) => tc.function || {});
  const names = toolDeltas.map((f) => f.name).filter((n) => n !== undefined);

  assert.deepEqual(names, ['read_file'], 'name 只应在首帧出现一次，且必须是上游给的真名');
  assert.ok(!names.includes('unknown_tool'), '脏上游的空串不应再产生 unknown_tool');
  assert.equal(toolDeltas.map((f) => f.arguments || '').join(''), '{"path":"a.txt"}', '参数增量不能被名字修复影响');
});

test('responses 出口：output_item.added/done 与 completed 的 name 都必须是真名', async (t) => {
  const gw = await startGateway('dirty-name');
  t.after(() => gw.stop());

  const { status, text } = await post(gw.url, '/v1/responses', {
    model: 'dirty', stream: true, input: 'hi',
  });
  assert.equal(status, 200);

  const events = parseSse(text);
  const added = events.find((e) => e.type === 'response.output_item.added');
  const itemDone = events.find((e) => e.type === 'response.output_item.done');
  const completed = events.find((e) => e.type === 'response.completed');

  assert.equal(added?.item?.name, 'read_file', 'output_item.added 应带上游首帧真名');
  assert.equal(itemDone?.item?.name, 'read_file', 'output_item.done 不能被后续空串覆盖成 unknown_tool');
  assert.equal(completed?.response?.output?.[0]?.name, 'read_file', 'completed 的 output 是客户端最终取用值');
  assert.equal(itemDone?.item?.arguments, '{"path":"a.txt"}');
});

test('messages 出口：content_block_start 的 tool_use.name 必须是真名（必须是字符串）', async (t) => {
  const gw = await startGateway('dirty-name');
  t.after(() => gw.stop());

  const { status, text } = await post(gw.url, '/v1/messages', {
    model: 'dirty', stream: true, max_tokens: 64, messages: [{ role: 'user', content: 'hi' }],
  });
  assert.equal(status, 200);

  const start = parseSse(text).find((e) => e.type === 'content_block_start' && e.content_block?.type === 'tool_use');
  assert.equal(start?.content_block?.name, 'read_file');
});

test('messages 出口：工具名迟到时先缓冲参数，content_block_start 使用真实名称', async (t) => {
  const gw = await startGateway('late-name-with-args');
  t.after(() => gw.stop());

  const { status, text } = await post(gw.url, '/v1/messages', {
    model: 'dirty', stream: true, max_tokens: 64, messages: [{ role: 'user', content: 'hi' }],
  });
  assert.equal(status, 200);
  const events = parseSse(text);
  const start = events.find((e) => e.type === 'content_block_start' && e.content_block?.type === 'tool_use');
  const blockIndex = start.index;
  const args = events
    .filter((e) => e.type === 'content_block_delta' && e.index === blockIndex && e.delta?.type === 'input_json_delta')
    .map((e) => e.delta.partial_json)
    .join('');
  assert.equal(start.content_block.name, 'read_file');
  assert.equal(args, '{"path":"a.txt"}');
  assert.ok(events.findIndex((e) => e.type === 'content_block_start' && e.index === blockIndex)
    < events.findIndex((e) => e.type === 'content_block_delta' && e.index === blockIndex));
});

test('messages 出口：文本抢在真名前推进时，工具块仍以有效占位名开块并保持 start/stop 配对', async (t) => {
  const gw = await startGateway('text-before-late-name');
  t.after(() => gw.stop());

  const { status, text } = await post(gw.url, '/v1/messages', {
    model: 'dirty', stream: true, max_tokens: 64, messages: [{ role: 'user', content: 'hi' }],
  });
  assert.equal(status, 200);
  const events = parseSse(text);
  const toolStart = events.find((e) => e.type === 'content_block_start' && e.content_block?.type === 'tool_use');
  assert.equal(toolStart?.content_block?.name, 'unknown_tool', '文本已先推进，名字不可再改，只能占位');
  assert.ok(toolStart?.content_block?.id, '占位名也必须带有效 id');
  // 每个 content_block_start 都要有同 index 的 stop，且 stop 在 start 之后
  for (const start of events.filter((e) => e.type === 'content_block_start')) {
    const startAt = events.indexOf(start);
    const stopAt = events.findIndex((e, i) => i > startAt && e.type === 'content_block_stop' && e.index === start.index);
    assert.ok(stopAt > startAt, `block ${start.index} 缺少配对的 content_block_stop`);
  }
  const args = events
    .filter((e) => e.type === 'content_block_delta' && e.index === toolStart.index && e.delta?.type === 'input_json_delta')
    .map((e) => e.delta.partial_json)
    .join('');
  assert.deepEqual(JSON.parse(args), { path: 'a.txt' }, '迟到名不能影响已缓冲参数的完整性');
});

test('messages 出口：无名工具在收尾时才兜底，块事件仍完整配对', async (t) => {
  const gw = await startGateway('no-name-at-all');
  t.after(() => gw.stop());

  const { status, text } = await post(gw.url, '/v1/messages', {
    model: 'dirty', stream: true, max_tokens: 64, messages: [{ role: 'user', content: 'hi' }],
  });
  assert.equal(status, 200);
  const events = parseSse(text);
  const start = events.find((e) => e.type === 'content_block_start' && e.content_block?.type === 'tool_use');
  assert.equal(start?.content_block?.name, 'unknown_tool');
  assert.ok(start?.content_block?.id, '缺失的 call id 要有可用替代值');
  assert.ok(events.some((e) => e.type === 'content_block_stop' && e.index === start.index));
  const args = events
    .filter((e) => e.type === 'content_block_delta' && e.index === start.index && e.delta?.type === 'input_json_delta')
    .map((e) => e.delta.partial_json)
    .join('');
  assert.equal(args, '{"path":"a.txt"}');
});

test('非字符串工具名视为缺失，不得让 Chat/Responses/Messages 流中断', async (t) => {
  const gw = await startGateway('numeric-name');
  t.after(() => gw.stop());

  const chat = await post(gw.url, '/v1/chat/completions', {
    model: 'dirty', stream: true, messages: [{ role: 'user', content: 'hi' }],
  });
  assert.equal(chat.status, 200);
  const chatChunks = parseSse(chat.text);
  assert.equal(chatChunks.flatMap((e) => e.choices?.[0]?.delta?.tool_calls || [])[0]?.function?.name, 'unknown_tool');

  const messages = await post(gw.url, '/v1/messages', {
    model: 'dirty', stream: true, max_tokens: 64, messages: [{ role: 'user', content: 'hi' }],
  });
  assert.equal(messages.status, 200);
  const events = parseSse(messages.text);
  assert.equal(events.find((e) => e.type === 'content_block_start' && e.content_block?.type === 'tool_use')?.content_block?.name, 'unknown_tool');
  assert.ok(events.some((e) => e.type === 'message_stop'));

  const responses = await post(gw.url, '/v1/responses', {
    model: 'dirty', stream: true, input: 'hi',
  });
  assert.equal(responses.status, 200);
  const responseEvents = parseSse(responses.text);
  const added = responseEvents.find((e) => e.type === 'response.output_item.added' && e.item?.type === 'function_call');
  const completed = responseEvents.find((e) => e.type === 'response.completed');
  assert.equal(added?.item?.name, 'unknown_tool');
  assert.equal(completed?.response?.output?.[0]?.name, 'unknown_tool');
});

test('Anthropic 流：纯收尾帧迟到真名可在兜底前使用', async (t) => {
  const gw = await startGateway('late-name-stop');
  t.after(() => gw.stop());

  const { status, text } = await post(gw.url, '/v1/messages', {
    model: 'dirty', stream: true, max_tokens: 64, messages: [{ role: 'user', content: 'hi' }],
  });
  assert.equal(status, 200);
  const events = parseSse(text);
  const start = events.find((e) => e.type === 'content_block_start' && e.content_block?.type === 'tool_use');
  assert.equal(start?.content_block?.name, 'read_file');
  assert.ok(events.some((e) => e.type === 'content_block_stop' && e.index === start.index));
});

test('非流式聚合路径：同名脏数据下的 tool_calls.name 也必须是真名', async (t) => {
  const gw = await startGateway('dirty-name');
  t.after(() => gw.stop());

  const { status, text } = await post(gw.url, '/v1/chat/completions', {
    model: 'dirty', stream: false, messages: [{ role: 'user', content: 'hi' }],
  });
  assert.equal(status, 200);
  const json = JSON.parse(text);
  assert.equal(json.choices[0].message.tool_calls?.[0]?.function?.name, 'read_file');
  assert.equal(json.choices[0].finish_reason, 'tool_calls');
});

test('上游全程不给 name：工具调用不能被静默丢弃（兜底成 unknown_tool 并保留调用）', async (t) => {
  const gw = await startGateway('no-name-at-all');
  t.after(() => gw.stop());

  const streamed = await post(gw.url, '/v1/chat/completions', {
    model: 'dirty', stream: true, messages: [{ role: 'user', content: 'hi' }],
  });
  const toolDeltas = parseSse(streamed.text)
    .flatMap((e) => e.choices?.[0]?.delta?.tool_calls || [])
    .map((tc) => tc.function || {});
  assert.equal(toolDeltas[0]?.name, 'unknown_tool', '首帧就没有名字时才允许兜底');

  const aggregated = await post(gw.url, '/v1/chat/completions', {
    model: 'dirty', stream: false, messages: [{ role: 'user', content: 'hi' }],
  });
  const json = JSON.parse(aggregated.text);
  assert.equal(json.choices[0].message.tool_calls?.length, 1, '畸形上游也要保留这条工具调用');
  assert.equal(json.choices[0].message.tool_calls[0].function.name, 'unknown_tool');
  assert.equal(json.choices[0].message.tool_calls[0].function.arguments, '{"path":"a.txt"}');
});
