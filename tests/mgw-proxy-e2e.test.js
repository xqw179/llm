// 分流链路端到端验证：拉起真实的 vendor/mgw_proxy.py sidecar，前面放一个
// 计数代理、后面放一个假上游，确认 urllib 真的按注入的环境变量走路。
//
// 三个场景：
//   1. 代理遍历 —— 上游在 NO_PROXY 之外时，流量必须经过代理
//   2. 回环豁免 —— 注入的 NO_PROXY 命中 127.0.0.1 时，必须绕过代理直连
//   3. 无代理 —— 未注入 *_PROXY 时直连上游
// 生产里上游是 https://api-gateway.merge.dev（远程），这里用 LOCAL_LLM_GATEWAY_MGW_UPSTREAM
// 指到本地假上游代替，其余链路与生产完全一致。
import assert from 'node:assert/strict';
import test from 'node:test';
import http from 'node:http';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import net from 'node:net';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MGW_SCRIPT = path.join(__dirname, '..', 'vendor', 'mgw_proxy.py');
const TOKEN = 'e2e-test-token';

// 挑一个空闲端口（bind 后立即释放，交给后续服务占用）
function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

// 假上游：记录收到的请求，按 x-fake-behavior 简单应答
function startOrigin() {
  const hits = [];
  const srv = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      hits.push({ method: req.method, path: req.url, body, via: req.headers.via ?? null });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, path: req.url }));
    });
  });
  return new Promise((resolve, reject) => {
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => resolve({ srv, hits, port: srv.address().port }));
  });
}

// 计数代理：处理 absolute-form 请求并原样转发，只为了数“有没有走代理”
function startCountingProxy() {
  let count = 0;
  const srv = http.createServer((clientReq, clientRes) => {
    count += 1;
    const upstream = http.request(clientReq.url, {
      method: clientReq.method,
      headers: { ...clientReq.headers, via: 'counting-proxy' },
    }, (upRes) => {
      clientRes.writeHead(upRes.statusCode, upRes.headers);
      upRes.pipe(clientRes);
    });
    upstream.on('error', (err) => {
      clientRes.writeHead(502);
      clientRes.end(String(err));
    });
    clientReq.pipe(upstream);
  });
  return new Promise((resolve, reject) => {
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => resolve({ srv, getCount: () => count, port: srv.address().port }));
  });
}

async function pingOk(port) {
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 1000);
    const res = await fetch(`http://127.0.0.1:${port}/__mgw_ping`, {
      signal: controller.signal,
      headers: { 'X-Local-LLM-Gateway-MGW-Token': TOKEN },
    });
    clearTimeout(timer);
    return res.ok;
  } catch {
    return false;
  }
}

// 拉起 sidecar 并等到身份哨兵通过；返回 { child, ready, cleanup }
async function startSidecar({ port, upstream, proxyPort, noProxy }) {
  const env = {
    ...process.env,
    LOCAL_LLM_GATEWAY_MGW_TOKEN: TOKEN,
    LOCAL_LLM_GATEWAY_MGW_UPSTREAM: upstream,
    NO_PROXY: noProxy,
    no_proxy: noProxy,
  };
  if (proxyPort) {
    env.HTTP_PROXY = `http://127.0.0.1:${proxyPort}`;
    env.HTTPS_PROXY = `http://127.0.0.1:${proxyPort}`;
    env.http_proxy = `http://127.0.0.1:${proxyPort}`;
    env.https_proxy = `http://127.0.0.1:${proxyPort}`;
  }
  const child = spawn('python3', [MGW_SCRIPT, String(port)], {
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  for (let i = 0; i < 40; i++) {
    if (await pingOk(port)) return { child, ok: true };
    await new Promise((r) => setTimeout(r, 250));
  }
  child.kill();
  return { child, ok: false };
}

async function postThrough(port, pathName) {
  const res = await fetch(`http://127.0.0.1:${port}${pathName}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'fake', messages: [] }),
  });
  assert.equal(res.status, 200);
  const json = await res.json();
  assert.equal(json.ok, true);
}

test('分流链路：上游不在 NO_PROXY 时流量经过代理', async () => {
  const origin = await startOrigin();
  const proxy = await startCountingProxy();
  const port = await freePort();
  const { child, ok } = await startSidecar({
    port,
    upstream: `http://127.0.0.1:${origin.port}`,
    proxyPort: proxy.port,
    // 故意把 127.0.0.1 从 NO_PROXY 拿掉，模拟远程上游
    noProxy: 'localhost,::1',
  });
  try {
    assert.ok(ok, 'sidecar 身份哨兵未通过');
    await postThrough(port, '/v1/chat/completions');
    assert.equal(origin.hits.length, 1, '假上游应当收到一次请求');
    assert.equal(origin.hits[0].path, '/v1/chat/completions');
    assert.equal(proxy.getCount(), 1, '流量必须经过代理');
    assert.equal(origin.hits[0].via, 'counting-proxy');
  } finally {
    child.kill();
    origin.srv.close();
    proxy.srv.close();
  }
});

test('分流链路：回环上游命中注入的 NO_PROXY 时绕过代理', async () => {
  const origin = await startOrigin();
  const proxy = await startCountingProxy();
  const port = await freePort();
  const { child, ok } = await startSidecar({
    port,
    upstream: `http://127.0.0.1:${origin.port}`,
    proxyPort: proxy.port,
    // 这正是 buildMgwChildEnv 注入的回环豁免清单
    noProxy: '127.0.0.1,localhost,::1',
  });
  try {
    assert.ok(ok, 'sidecar 身份哨兵未通过');
    await postThrough(port, '/v1/models');
    assert.equal(origin.hits.length, 1, '假上游应当收到一次请求');
    assert.equal(proxy.getCount(), 0, '回环上游必须绕过代理');
    assert.equal(origin.hits[0].via, null);
  } finally {
    child.kill();
    origin.srv.close();
    proxy.srv.close();
  }
});

test('分流链路：未配置代理时直连上游', async () => {
  const origin = await startOrigin();
  const port = await freePort();
  const { child, ok } = await startSidecar({
    port,
    upstream: `http://127.0.0.1:${origin.port}`,
    proxyPort: null,
    noProxy: '127.0.0.1,localhost,::1',
  });
  try {
    assert.ok(ok, 'sidecar 身份哨兵未通过');
    await postThrough(port, '/v1/chat/completions');
    assert.equal(origin.hits.length, 1, '假上游应当收到一次请求');
  } finally {
    child.kill();
    origin.srv.close();
  }
});
