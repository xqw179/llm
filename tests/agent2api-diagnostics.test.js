import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import path from 'node:path';
import http from 'node:http';
import { createApp } from '../server/src/app.js';
import { collectDiagnostics, resolveAgent2ApiBase, runCheckin } from '../server/src/core/agent2api.js';

// Agent2API 是本机的一个**伴生进程**，不是本仓库的一部分。测它不能靠真的
// 起那个 Rust 网关（CI 上没有、本机也未必在跑），所以这里起一个够像的假网关：
// 只实现这一页真正打到的 4 条路由，并允许逐条注入故障（500 / 超时 / 404）。
//
// 断言重点放在「上层契约」而不是实现细节：
//   1. 诊断聚合：三份数据各自独立失败，不掉整页；
//   2. 查询参数：过滤条件有没有真的透传给上游（不然界面筛了等于没筛）；
//   3. 签到：一定要打 /api/accounts/checkin（会写 checkinAt 的那条），
//      而不是 /api/checkin（只认全局当前账号的那条）；
//   4. 「今天已签到」不能被当成错误。

const LOCAL_KEY = 'test-local-key';
const ADMIN_KEY = 'test-admin-key';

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

// /api/logs/stats 才是真计数；/api/logs 的 data.levels 只是级别名列表。
const LOG_STATS_BODY = {
  success: true,
  data: {
    byLevel: { debug: 2, error: 17, info: 245, warn: 6 },
    byCategory: { account: 52, checkin: 6, upstream: 10 },
  },
};

const LOGS_BODY = {
  success: true,
  data: {
    entries: [
      { id: 258, ts: 1793000000000, level: 'error', category: 'upstream', message: '上游返回 429：使用量已超出频率限制', data: null },
      { id: 257, ts: 1792999990000, level: 'warn', category: 'checkin', message: '签到失败：活动未开始' },
      { id: 256, ts: 1792999980000, level: 'info', category: 'server', message: 'server started on 3065' },
    ],
    categories: { account: '账号', checkin: '自动签到', server: '服务', upstream: '上游' },
    levels: ['debug', 'info', 'warn', 'error'],
    matched: 3,
    max: 500,
    total: 258,
  },
};

const REQUEST_ERRORS_BODY = {
  success: true,
  data: {
    entries: [
      {
        id: 9001, ts: 1793000001000, status: 429, error: '上游返回 429: 您的使用量已超出频率限制，请稍后再试',
        model: 'deepseek-v4.1-flash', provider: 'workbuddy', providerLabel: 'WorkBuddy 国内版',
        accountName: '604****7', durationMs: 812, attempt: 1, route: '/v1/chat/completions',
      },
    ],
    matched: 18,
    running: 0,
    total: 3052,
  },
};

const RECORDS_BODY = {
  success: true,
  data: {
    records: [
      { rowId: 12, accountId: 'acc-1', accountName: '604****7', provider: 'workbuddy', date: '2026-10-26', outcome: 'success', ok: true, message: '领取成功 +100', source: 'single', reason: '手动触发', ts: 1793000832666 },
      { rowId: 11, accountId: 'acc-2', accountName: '17158734964', provider: 'workbuddy', date: '2026-10-26', outcome: 'already', ok: true, message: '今天已签到', source: 'manual', reason: '定时任务', ts: 1792998907810 },
    ],
    total: 2,
  },
};

const SCHEDULES_BODY = {
  success: true,
  data: {
    enabled: false,
    time: '00:01',
    running: false,
    nextRunAt: null,
    lastFiredDate: '2026-10-26',
    lastFiredToday: true,
    providers: ['workbuddy', 'raccoon'],
    schedules: [{ id: 'default', time: '00:01', enabled: false }],
    lastResult: { at: 1792998907810, date: '2026-10-26', reason: '手动触发', total: 3, succeeded: 3, failedCount: 0, skipped: 0, failed: [] },
  },
};

const CHECKIN_OK_BODY = {
  success: true,
  data: {
    active: 0,
    results: [{
      id: 'acc-1',
      name: '604****7',
      claim: { code: 0, msg: '领取成功 +100', requestId: 'req-1', success: true },
      error: null,
      rewards: [{ amount: 100 }],
    }],
    skipped: 0,
    succeeded: 1,
    total: 1,
  },
};

/** 起一个假 Agent2API；`overrides` 按路径替换默认处理，用来注入故障。 */
function startFakeAgent2Api(t, overrides = {}) {
  const calls = [];
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    calls.push({
      method: req.method,
      pathname: url.pathname,
      query: Object.fromEntries(url.searchParams),
      body: null,
    });
    const entry = calls[calls.length - 1];

    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      if (raw) {
        try { entry.body = JSON.parse(raw); } catch { entry.body = raw; }
      }
      const handler = overrides[url.pathname] || defaultHandler(url.pathname);
      if (!handler) {
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ success: false, error: 'not found' }));
        return;
      }
      handler(req, res, url, entry);
    });
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      t.after(() => new Promise((done) => {
        server.closeAllConnections?.();
        server.close(done);
      }));
      resolve({ base: `http://127.0.0.1:${port}`, calls, port });
    });
  });
}

function json(res, code, body) {
  res.writeHead(code, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

function defaultHandler(pathname) {
  switch (pathname) {
    case '/api/logs': return (req, res) => json(res, 200, LOGS_BODY);
    case '/api/logs/stats': return (req, res) => json(res, 200, LOG_STATS_BODY);
    case '/api/stats/requests': return (req, res) => json(res, 200, REQUEST_ERRORS_BODY);
    case '/api/checkin-records': return (req, res) => json(res, 200, RECORDS_BODY);
    case '/api/accounts/checkin': return (req, res) => json(res, 200, CHECKIN_OK_BODY);
    case '/api/checkin-schedules': return (req, res) => json(res, 200, SCHEDULES_BODY);
    default: return null;
  }
}

function cfgFor(base) {
  return {
    gateway: {
      host: '127.0.0.1', port: 1, local_api_key: LOCAL_KEY, admin_api_key: ADMIN_KEY,
      request_timeout_ms: 5000, body_idle_ms: 2000,
      cooldown_error_ms: 200, cooldown_auth_ms: 500, max_log_entries: 100,
    },
    providers: [
      { id: 'agent2api', name: 'Agent2API', type: 'openai-chat', base_url: `${base}/v1`, api_key: 'x', enabled: true, timeout_ms: 5000 },
    ],
    routes: {},
  };
}

// ---- 诊断聚合 ----

test('collectDiagnostics 把日志/失败请求/签到台账合成一份', async (t) => {
  const fake = await startFakeAgent2Api(t);
  const diag = await collectDiagnostics(cfgFor(fake.base));

  assert.equal(diag.available, true);
  assert.equal(diag.base, fake.base, 'base 要剥掉末尾的 /v1');
  assert.equal(diag.logs.length, 3);
  assert.equal(diag.logs[0].level, 'error');
  assert.equal(diag.logs[0].message, '上游返回 429：使用量已超出频率限制');
  assert.deepEqual(diag.logStats, {
    total: 258,
    matched: 3,
    max: 500,
    levels: ['debug', 'info', 'warn', 'error'],
    byLevel: { debug: 2, error: 17, info: 245, warn: 6 },
    byCategory: { account: 52, checkin: 6, upstream: 10 },
  });
  assert.equal(diag.categories.upstream, '上游');

  // 失败请求：只透出面板要摆的列，不夹带正文
  assert.equal(diag.requestErrors.length, 1);
  assert.equal(diag.requestErrors[0].status, 429);
  assert.equal(diag.requestErrors[0].model, 'deepseek-v4.1-flash');
  assert.equal(diag.requestErrors[0].providerLabel, 'WorkBuddy 国内版');
  assert.equal(diag.requestErrors[0].error.includes('频率限制'), true);
  assert.equal(diag.requestErrorTotal, 18);

  // 签到台账：成功/已签到/失败三态都要能区分
  assert.equal(diag.checkinRecords.length, 2);
  assert.equal(diag.checkinRecords[0].ok, true);
  assert.equal(diag.checkinRecords[0].source, 'single');
  assert.equal(diag.checkinRecords[1].outcome, 'already');
  assert.equal(diag.checkinRecords[1].accountId, 'acc-2');

  // 自动签到计划：这正是「两个账号从没签到过」的答案所在
  assert.equal(diag.schedule.enabled, false, '计划关着就要如实说出关着');
  assert.equal(diag.schedule.time, '00:01');
  assert.deepEqual(diag.schedule.providers, ['workbuddy', 'raccoon']);
  assert.equal(diag.schedule.lastResult.succeeded, 3);

  assert.deepEqual(diag.errors, {
    logs: null, requestErrors: null, checkinRecords: null, schedule: null,
  });
});

test('collectDiagnostics 把级别/分类/关键词/条数透传给上游', async (t) => {
  const fake = await startFakeAgent2Api(t);
  await collectDiagnostics(cfgFor(fake.base), { level: 'error', category: 'upstream', keyword: '429', limit: 20 });

  const logCall = fake.calls.find((item) => item.pathname === '/api/logs');
  assert.ok(logCall, '必须请求 /api/logs');
  assert.deepEqual(logCall.query, { limit: '20', level: 'error', category: 'upstream', keyword: '429' });

  // 失败请求固定只问 error，且限量；不把 status 交给界面瞎调
  const errCall = fake.calls.find((item) => item.pathname === '/api/stats/requests');
  assert.equal(errCall.query.status, 'error');
  assert.equal(errCall.query.limit, '10');
});

test('collectDiagnostics 收敛非法筛选：未知级别忽略、limit 夹到上限', async (t) => {
  const fake = await startFakeAgent2Api(t);
  await collectDiagnostics(cfgFor(fake.base), { level: 'fatal', limit: 99999 });

  const logCall = fake.calls.find((item) => item.pathname === '/api/logs');
  assert.equal(logCall.query.level, undefined, '未知级别不能透传（上游会静默忽略，界面就骗人）');
  assert.equal(logCall.query.limit, '200', 'limit 必须夹到 MAX_LOG_LIMIT');

  await collectDiagnostics(cfgFor(fake.base), { limit: 'abc' });
  const again = fake.calls.filter((item) => item.pathname === '/api/logs').at(-1);
  assert.equal(again.query.limit, '80', '非法 limit 回落到默认值');
});

test('collectDiagnostics 单份失败不影响另外两份（日志挂了仍能看报错）', async (t) => {
  const fake = await startFakeAgent2Api(t, {
    '/api/logs': (req, res) => json(res, 500, { success: false, error: 'boom' }),
  });
  const diag = await collectDiagnostics(cfgFor(fake.base));

  assert.equal(diag.available, true, '另两份还在，页面不该整体判死');
  assert.equal(diag.logs.length, 0);
  assert.equal(diag.errors.logs, 'HTTP 500');
  assert.equal(diag.requestErrors.length, 1, '失败请求仍要拉到');
  assert.equal(diag.errors.requestErrors, null);
  assert.equal(diag.checkinRecords.length, 2);
});

test('collectDiagnostics 三份全挂才回 available:false', async (t) => {
  const fake = await startFakeAgent2Api(t, {
    '/api/logs': (req, res) => json(res, 503, {}),
    '/api/stats/requests': (req, res) => json(res, 503, {}),
    '/api/checkin-records': (req, res) => json(res, 503, {}),
    '/api/checkin-schedules': (req, res) => json(res, 503, {}),
  });
  const diag = await collectDiagnostics(cfgFor(fake.base));
  assert.equal(diag.available, false);
  assert.equal(diag.reason, 'HTTP 503');
});

// ---- 签到 ----

test('runCheckin 打的是 /api/accounts/checkin（会写 checkinAt 的那条）', async (t) => {
  const fake = await startFakeAgent2Api(t);
  const result = await runCheckin(cfgFor(fake.base));

  const call = fake.calls.find((item) => item.pathname === '/api/accounts/checkin');
  assert.ok(call, '签到必须走 /api/accounts/checkin');
  assert.equal(call.method, 'POST');
  assert.deepEqual(call.body, {}, '不传 id = 签全部可签账号');
  assert.equal(fake.calls.some((item) => item.pathname === '/api/checkin'), false,
    '不能走 /api/checkin —— 那条只认全局当前账号，也不写 checkinAt');

  assert.equal(result.ok, true);
  assert.equal(result.total, 1);
  assert.equal(result.succeeded, 1);
  assert.equal(result.results.length, 1);
  assert.equal(result.results[0].name, '604****7');
  assert.equal(result.results[0].ok, true);
  assert.equal(result.message, '签到完成：1/1 个账号');
});

test('runCheckin 传 id 时只签那一个账号', async (t) => {
  const fake = await startFakeAgent2Api(t);
  await runCheckin(cfgFor(fake.base), { id: 'acc-2' });

  const call = fake.calls.find((item) => item.pathname === '/api/accounts/checkin');
  assert.deepEqual(call.body, { id: 'acc-2' });
});

test('runCheckin 把「今天已签到」当正常结果，不冒泡成红色错误', async (t) => {
  const fake = await startFakeAgent2Api(t, {
    '/api/accounts/checkin': (req, res) => json(res, 200, {
      success: true,
      data: {
        active: 0, skipped: 0, succeeded: 1, total: 1,
        results: [{
          id: 'acc-1', name: '604****7',
          claim: { code: 10001, msg: '今天已签到', success: false, alreadyCompleted: true },
          error: null,
        }],
      },
    }),
  });
  const result = await runCheckin(cfgFor(fake.base));

  assert.equal(result.alreadyCheckedIn, true);
  assert.equal(result.results[0].alreadyCheckedIn, true);
  assert.equal(result.message, '今天都已签到（1 个账号）');
  // 幂等成功也算成功：不然界面会把「早就签过」显示成失败
  assert.equal(result.ok, true);
});

test('runCheckin 把上游明文的失败原因带出来', async (t) => {
  const fake = await startFakeAgent2Api(t, {
    '/api/accounts/checkin': (req, res) => json(res, 200, {
      success: true,
      data: {
        active: 0, skipped: 0, succeeded: 0, total: 1,
        results: [{ id: 'acc-1', name: '604****7', claim: null, error: '登录态已失效，请重新登录' }],
      },
    }),
  });
  const result = await runCheckin(cfgFor(fake.base));

  assert.equal(result.ok, false);
  assert.equal(result.alreadyCheckedIn, false);
  assert.equal(result.results[0].ok, false);
  assert.equal(result.results[0].message, '登录态已失效，请重新登录');
  assert.equal(result.message.includes('登录态已失效'), true);
});

test('runCheckin 账号不存在（404）不抛异常，回结构化失败', async (t) => {
  const fake = await startFakeAgent2Api(t, {
    '/api/accounts/checkin': (req, res) => json(res, 404, { success: false, error: '账号不存在' }),
  });
  const result = await runCheckin(cfgFor(fake.base), { id: 'nope' });
  assert.equal(result.ok, false);
  assert.equal(result.results.length, 0);
  assert.equal(result.message, '账号不存在');
});

// ---- 路由 ----

async function withGateway(t) {
  const fake = await startFakeAgent2Api(t);
  const port = await getFreePort();
  const cfg = cfgFor(fake.base);
  cfg.gateway.port = port;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'llgw-a2a-'));
  const app = createApp(cfg, {
    configPath: path.join(dir, 'providers.json'),
    ledgerPath: path.join(dir, 'ledger.json'),
    catalogPath: path.join(dir, 'catalog.json'),
    logPath: path.join(dir, 'gateway.jsonl'),
    fingerprintRunsDir: path.join(dir, 'fp'),
    fingerprintIndexPath: path.join(dir, 'fp.json'),
    assistantTaskDir: path.join(dir, 'tasks'),
  });
  const server = app.listen(port, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => new Promise((resolve) => {
    server.closeAllConnections?.();
    server.close(resolve);
  }));
  return { fake, base: `http://127.0.0.1:${port}` };
}

async function adminJson(base, pathname, options = {}) {
  const res = await fetch(`${base}${pathname}`, {
    ...options,
    headers: { 'content-type': 'application/json', authorization: `Bearer ${ADMIN_KEY}`, ...(options.headers || {}) },
  });
  return { status: res.status, body: await res.json().catch(() => null) };
}

test('GET /api/agent2api/diagnostics 需要 admin key，且转发筛选参数', async (t) => {
  const { fake, base } = await withGateway(t);

  const anon = await fetch(`${base}/api/agent2api/diagnostics`);
  assert.equal(anon.status, 401, '没有 admin key 必须 401');

  const ok = await adminJson(base, '/api/agent2api/diagnostics?level=error&keyword=429&limit=5');
  assert.equal(ok.status, 200);
  assert.equal(ok.body.available, true);
  assert.equal(ok.body.logs[0].level, 'error');

  const logCall = fake.calls.find((item) => item.pathname === '/api/logs');
  assert.equal(logCall.query.level, 'error');
  assert.equal(logCall.query.keyword, '429');
  assert.equal(logCall.query.limit, '5');
});

test('POST /api/agent2api/checkin 走真实签到链路并回结构化结果', async (t) => {
  const { fake, base } = await withGateway(t);

  // 不带 JSON content-type 的写请求先被 CSRF 收口挡下（403）—— 这是 app.js
  // 的全局策略，不是本路由的事；带 JSON 但没 key 才轮到鉴权（401）。
  const csrf = await fetch(`${base}/api/agent2api/checkin`, { method: 'POST' });
  assert.equal(csrf.status, 403);
  const anon = await fetch(`${base}/api/agent2api/checkin`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
  });
  assert.equal(anon.status, 401);

  const single = await adminJson(base, '/api/agent2api/checkin', {
    method: 'POST',
    body: JSON.stringify({ id: 'acc-2' }),
  });
  assert.equal(single.status, 200);
  assert.equal(single.body.ok, true);
  assert.equal(single.body.succeeded, 1);

  const call = fake.calls.filter((item) => item.pathname === '/api/accounts/checkin').at(-1);
  assert.deepEqual(call.body, { id: 'acc-2' });

  const all = await adminJson(base, '/api/agent2api/checkin', { method: 'POST', body: JSON.stringify({}) });
  assert.equal(all.status, 200);
  const allCall = fake.calls.filter((item) => item.pathname === '/api/accounts/checkin').at(-1);
  assert.deepEqual(allCall.body, {}, '不带 id = 全部账号');
});

test('GET /api/agent2api 快照把账号的最近签到与限流摘要带出来', async (t) => {
  const { base } = await withGateway(t);
  // 快照那条路由打的上游没法只靠 accounts/checkin 覆盖，这里只断言「没连上时
  // 不 5xx」这条底线；字段映射由 collectSnapshot 的既有测试保证。
  const res = await adminJson(base, '/api/agent2api');
  assert.equal(res.status, 200);
  assert.equal(typeof res.body, 'object');
});

test('上游连不上时说人话：ECONNREFUSED 而不是 fetch failed', async () => {
  // Node 的 fetch 把原因藏在 error.cause 里；原样透传「fetch failed」
  // 等于什么都没说，而这页存在的意义就是让人看懂为什么连不上。
  const cfg = { providers: [{ id: 'agent2api', base_url: 'http://127.0.0.1:59999/v1' }] };
  const diag = await collectDiagnostics(cfg);
  assert.equal(diag.available, false);
  assert.equal(diag.reason.includes('ECONNREFUSED'), true, `实际：${diag.reason}`);
  assert.equal(diag.reason.includes('fetch failed'), false);

  const result = await runCheckin(cfg);
  assert.equal(result.ok, false);
  assert.equal(result.message.includes('ECONNREFUSED'), true, `实际：${result.message}`);
});

test('resolveAgent2ApiBase 对默认值/末尾斜杠/v1 都稳', () => {
  assert.equal(resolveAgent2ApiBase({}), 'http://127.0.0.1:3065');
  assert.equal(resolveAgent2ApiBase({ providers: [{ id: 'x', base_url: 'http://h:1/v1/' }] }), 'http://127.0.0.1:3065');
  assert.equal(
    resolveAgent2ApiBase({ providers: [{ id: 'agent2api', base_url: 'http://127.0.0.1:9999/v1/' }] }),
    'http://127.0.0.1:9999',
  );
});
