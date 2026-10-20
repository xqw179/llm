import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { createApp } from '../server/src/app.js';

// 成本护栏端到端：用自建的最小上游做计数，断言「超预算时上游一次都没被调用」。
// 不复用 tests/fake-upstream.js —— 它把最近一次请求挂在模块级变量上，
// 和 gateway.test.js 并行跑会互相覆盖，断言「没打上游」会变成 flaky。

const CONFIG_PATH = path.join(os.tmpdir(), `llgw-budget-cfg-${process.pid}-${Date.now()}.json`);
const LEDGER_PATH = path.join(os.tmpdir(), `llgw-budget-ledger-${process.pid}-${Date.now()}.json`);
const LOCAL_KEY = 'budget-test-local';
const ADMIN_KEY = 'budget-test-admin';

let hits = 0;
let upstream;
let app;
let server;
let baseUrl;
let upstreamPort;

const todayUtc = () => new Date().toISOString().slice(0, 10);

function makeCfg(budget) {
  return {
    gateway: {
      host: '127.0.0.1',
      port: 0,
      local_api_key: LOCAL_KEY,
      admin_api_key: ADMIN_KEY,
      request_timeout_ms: 5000,
      body_idle_ms: 5000,
      cooldown_error_ms: 200,
      cooldown_auth_ms: 500,
      budget,
    },
    providers: [{
      id: 'up', name: 'Up', type: 'openai-chat',
      base_url: `http://127.0.0.1:${upstreamPort}`, api_key: 'k', enabled: true,
      timeout_ms: 5000,
    }],
    routes: { 'm-budget': [{ provider_id: 'up', priority: 1, enabled: true }] },
  };
}

async function startGateway(budget) {
  if (server) await new Promise((r) => server.close(r));
  app = createApp(makeCfg(budget), { configPath: CONFIG_PATH, ledgerPath: LEDGER_PATH });
  server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
}

// 直接往总账日桶塞花费：比真跑一堆请求快，也不受上游 usage 影响
function spendToday(usd) {
  app.ledger.days.set(todayUtc(), {
    date: todayUtc(), calls: 1, input_tokens: 1000, output_tokens: 100,
    cache_read_tokens: 0, cache_write_tokens: 0, cost_usd: usd,
  });
}

async function chat() {
  const res = await fetch(`${baseUrl}/v1/chat/completions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${LOCAL_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'm-budget', messages: [{ role: 'user', content: 'hi' }] }),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* 非 JSON 响应留给断言去看 text */ }
  return { status: res.status, json, text };
}

test.before(async () => {
  upstream = http.createServer((req, res) => {
    hits += 1;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      id: 'chatcmpl-1', object: 'chat.completion', model: 'm-budget',
      choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 },
    }));
  });
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
  upstreamPort = upstream.address().port;
});

test.after(async () => {
  if (server) await new Promise((r) => server.close(r));
  if (upstream) await new Promise((r) => upstream.close(r));
});

test('未配置预算时请求照常转发', async () => {
  await startGateway({ daily_usd: 0, monthly_usd: 0, enforce: true });
  const before = hits;
  const res = await chat();
  assert.equal(res.status, 200);
  assert.equal(hits, before + 1, '没有预算限制时必须真的打到上游');
});

test('日预算超限 + enforce：返回 402 且上游一次都没被调用', async () => {
  await startGateway({ daily_usd: 1, monthly_usd: 0, enforce: true });
  spendToday(1.5);
  const before = hits;
  const res = await chat();
  assert.equal(res.status, 402);
  assert.equal(res.json.error.type, 'budget_exceeded');
  assert.equal(res.json.error.scope, 'daily');
  assert.equal(res.json.error.limit_usd, 1);
  assert.match(res.json.error.message, /今日成本/);
  assert.equal(hits, before, '被预算拦下的请求绝不能打到上游（否则钱已经花了）');
});

test('预算超限但 enforce=false：只告警不拦截', async () => {
  await startGateway({ daily_usd: 1, monthly_usd: 0, enforce: false });
  spendToday(99);
  const before = hits;
  const res = await chat();
  assert.equal(res.status, 200, '默认只告警，硬拦必须由用户显式开启');
  assert.equal(hits, before + 1);
});

test('月预算超限同样拦截，错误体口径为 monthly', async () => {
  await startGateway({ daily_usd: 0, monthly_usd: 2, enforce: true });
  // 塞一笔本月早些时候的花费（避开今天，确保是月预算而不是日预算命中）
  const month = todayUtc().slice(0, 7);
  app.ledger.days.set(`${month}-01`, {
    date: `${month}-01`, calls: 1, input_tokens: 0, output_tokens: 0,
    cache_read_tokens: 0, cache_write_tokens: 0, cost_usd: 5,
  });
  if (`${month}-01` === todayUtc()) {
    // 今天是月初 1 号时这条会同时命中日桶，改测月预算就失去意义，跳过该断言组合
    return;
  }
  const res = await chat();
  assert.equal(res.status, 402);
  assert.equal(res.json.error.scope, 'monthly');
  assert.match(res.json.error.message, /本月成本/);
});

test('定向测试（providerId）在超预算时仍放行：预算打满后还要能自证配置', async () => {
  await startGateway({ daily_usd: 1, monthly_usd: 0, enforce: true });
  spendToday(50);
  const before = hits;
  const res = await fetch(`${baseUrl}/api/test`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${ADMIN_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'm-budget', provider_id: 'up', messages: [{ role: 'user', content: 'hi' }] }),
  });
  assert.equal(res.status !== 402, true, '管理面板的定向测试不该被预算挡住');
  assert.equal(hits, before + 1);
});

test('GET /api/budget 返回当前花费与限额，供面板画进度条', async () => {
  await startGateway({ daily_usd: 10, monthly_usd: 100, enforce: true });
  spendToday(2.5);
  const res = await fetch(`${baseUrl}/api/budget`, { headers: { Authorization: `Bearer ${ADMIN_KEY}` } });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.daily.limit_usd, 10);
  assert.equal(body.daily.spent_usd, 2.5);
  assert.equal(body.daily.exceeded, false);
  assert.equal(body.enforce, true);
  assert.equal(typeof body.estimated, 'boolean');
});

test('PUT 设置只传部分预算字段时，未传的字段沿用当前值', async () => {
  await startGateway({ daily_usd: 10, monthly_usd: 100, enforce: true });
  const res = await fetch(`${baseUrl}/api/config/gateway`, {
    method: 'PUT',
    headers: { Authorization: `Bearer ${ADMIN_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ budget: { daily_usd: 3 } }),
  });
  assert.equal(res.status, 200);
  assert.deepEqual(app.cfg.gateway.budget, { daily_usd: 3, monthly_usd: 100, enforce: true });
});

test('PUT 设置拒绝非法预算值', async () => {
  await startGateway({ daily_usd: 10, monthly_usd: 0, enforce: false });
  for (const bad of [{ daily_usd: -1 }, { daily_usd: 'abc' }, { enforce: 'yes' }, { weird: 1 }]) {
    const res = await fetch(`${baseUrl}/api/config/gateway`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${ADMIN_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ budget: bad }),
    });
    assert.equal(res.status, 400, `${JSON.stringify(bad)} 应被拒绝`);
  }
});
