import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../server/src/app.js';
import { parseChatChunk } from '../server/src/adapters/stream.js';
import { canonicalToMessagesRequest } from '../server/src/adapters/normalize.js';

function listen(server) {
  return new Promise((resolve) => {
    const listener = server.listen(0, '127.0.0.1', () => resolve(listener));
  });
}

function close(server) {
  return new Promise((resolve) => server.close(() => resolve()));
}

async function startGateway(upstreamHandler, routes) {
  const upstream = http.createServer(upstreamHandler);
  await listen(upstream);
  const upstreamPort = upstream.address().port;
  const providerIds = [...new Set(Object.values(routes).flat().map((route) => route.provider_id))];
  const providers = providerIds.map((id) => ({
    id,
    name: id,
    type: 'openai-responses',
    base_url: `http://127.0.0.1:${upstreamPort}`,
    api_key: id,
    enabled: true,
    timeout_ms: 2000,
    headers: { 'x-test-provider': id },
  }));
  const configPath = path.join(os.tmpdir(), `llgw-protocol-${process.pid}-${Date.now()}-${Math.random()}.json`);
  const app = createApp({
    gateway: { host: '127.0.0.1', port: 0, local_api_key: 'test-key', body_idle_ms: 300 },
    providers,
    routes,
  }, { configPath, ledgerPath: `${configPath}.ledger` });
  const gateway = await listen(app);
  return {
    upstream,
    gateway,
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

function responseHeaders() {
  return { Authorization: 'Bearer test-key', 'Content-Type': 'application/json' };
}

function writeSse(res, value) {
  res.write(`data: ${JSON.stringify(value)}\n\n`);
}

async function requestChat(url, model) {
  const res = await fetch(`${url}/v1/chat/completions`, {
    method: 'POST',
    headers: responseHeaders(),
    body: JSON.stringify({ model, messages: [{ role: 'user', content: 'hello' }] }),
  });
  return { res, json: await res.json() };
}

test('聚合 SSE 收到显式 response.failed 时应故障转移，不能记健康成功', async (t) => {
  const gateway = await startGateway((req, res) => {
    if (req.url !== '/responses') return res.writeHead(404).end();
    const provider = req.headers['x-test-provider'];
    if (provider === 'primary') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      writeSse(res, { type: 'response.output_text.delta', delta: 'partial' });
      writeSse(res, { type: 'response.failed', response: { error: { code: 'upstream_failed' } } });
      return res.end();
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ id: 'ok', model: 'mapped', status: 'completed', output_text: 'fallback', output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'fallback' }] }] }));
  }, {
    'aggregate-error-model': [
      { provider_id: 'primary', priority: 1 },
      { provider_id: 'secondary', priority: 2 },
    ],
  });
  t.after(() => gateway.stop());

  const { res, json } = await requestChat(gateway.url, 'aggregate-error-model');
  assert.equal(res.status, 200, JSON.stringify(json));
  assert.equal(json.choices[0].message.content, 'fallback');
  const health = await (await fetch(`${gateway.url}/api/health`, { headers: responseHeaders() })).json();
  const primary = health.find((x) => x.provider_id === 'primary' && x.model === 'aggregate-error-model');
  assert.equal(primary?.last_error, 'upstream_response_failed');
  const secondary = health.find((x) => x.provider_id === 'secondary' && x.model === 'aggregate-error-model');
  assert.equal(secondary?.last_error, null);
});

test('聚合 SSE 遇到畸形事件或未正常结束时应故障转移', async (t) => {
  let mode = 'malformed';
  const gateway = await startGateway((req, res) => {
    if (req.url !== '/responses') return res.writeHead(404).end();
    const provider = req.headers['x-test-provider'];
    if (provider === 'primary') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      if (mode === 'malformed') res.write('data: {not-json}\n\n');
      else writeSse(res, { type: 'response.output_text.delta', delta: 'partial' });
      return res.end();
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ id: 'ok', model: 'm', status: 'completed', output_text: 'fallback', output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'fallback' }] }] }));
  }, {
    'aggregate-malformed-model': [
      { provider_id: 'primary', priority: 1 },
      { provider_id: 'secondary', priority: 2 },
    ],
    'aggregate-incomplete-model': [
      { provider_id: 'primary', priority: 1 },
      { provider_id: 'secondary', priority: 2 },
    ],
  });
  t.after(() => gateway.stop());

  const malformed = await requestChat(gateway.url, 'aggregate-malformed-model');
  assert.equal(malformed.res.status, 200, JSON.stringify(malformed.json));
  assert.equal(malformed.json.choices[0].message.content, 'fallback');

  mode = 'incomplete';
  const incomplete = await requestChat(gateway.url, 'aggregate-incomplete-model');
  assert.equal(incomplete.res.status, 200, JSON.stringify(incomplete.json));
  assert.equal(incomplete.json.choices[0].message.content, 'fallback');

  const health = await (await fetch(`${gateway.url}/api/health`, { headers: responseHeaders() })).json();
  assert.equal(health.find((x) => x.provider_id === 'primary' && x.model === 'aggregate-malformed-model')?.last_error, 'stream_malformed_event');
  assert.equal(health.find((x) => x.provider_id === 'primary' && x.model === 'aggregate-incomplete-model')?.last_error, 'stream_incomplete');
});

test('Chat 流解析保留同一 chunk 的多个 tool_calls 与 reasoning', () => {
  const parsed = parseChatChunk(JSON.stringify({
    id: 'chunk', model: 'm',
    choices: [{ delta: {
      reasoning_content: '思考',
      tool_calls: [
        { index: 0, id: 'call-0', function: { name: 'first', arguments: '{"a"' } },
        { index: 1, id: 'call-1', function: { name: 'second', arguments: '{"b"' } },
      ],
    }, finish_reason: null }],
  }));
  assert.ok(Array.isArray(parsed));
  assert.deepEqual(parsed.map((x) => x.type), ['thinking', 'tool_call_delta', 'tool_call_delta']);
  assert.deepEqual(parsed.slice(1).map((x) => x.index), [0, 1]);
});

test("tool_choice='none' 转 Anthropic 时不发送 tools", () => {
  const out = canonicalToMessagesRequest({
    model: 'm', stream: false, messages: [], tool_choice: 'none',
    tools: [{ type: 'function', function: { name: 'should_not_be_sent', parameters: {} } }],
  });
  assert.equal(Object.hasOwn(out, 'tools'), false);
  assert.equal(Object.hasOwn(out, 'tool_choice'), false);
});
