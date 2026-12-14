// 出口链路端到端验证：拉起真实的 vendor/python_egress.py sidecar，前面放一个
// 计数代理、后面放一个假上游，确认 http.client 真的按注入的环境变量走路。
//
// 五个场景：
//   1. 代理遍历 —— 上游在 NO_PROXY 之外时，流量必须经过代理
//   2. 回环豁免 —— 注入的 NO_PROXY 命中 127.0.0.1 时，必须绕过代理直连
//   3. 无代理 —— 未注入 *_PROXY 时直连上游
//   4. 目标校验 —— 没带 token / 没带目标头时一律拒绝
//   5. 回环拒绝 —— 未放行时回环目标不能借出口当内网转发器
//
// 上游不再是写死的单一地址：目标由每个请求的 X-Local-LLM-Gateway-Egress-Upstream
// 指定。这里用 LOCAL_LLM_GATEWAY_EGRESS_ALLOW_LOOPBACK=1 放行本机假上游，
// 生产环境不设这个变量，回环目标一律拒绝。
import assert from 'node:assert/strict';
import test from 'node:test';
import http from 'node:http';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import net from 'node:net';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EGRESS_SCRIPT = path.join(__dirname, '..', 'vendor', 'python_egress.py');
const TOKEN = 'e2e-test-token';
const TOKEN_HEADER = 'X-Local-LLM-Gateway-Egress-Token';
const TARGET_HEADER = 'X-Local-LLM-Gateway-Egress-Upstream';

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
    const res = await fetch(`http://127.0.0.1:${port}/__python_egress_ping`, {
      signal: controller.signal,
      headers: { [TOKEN_HEADER]: TOKEN },
    });
    clearTimeout(timer);
    return res.ok;
  } catch {
    return false;
  }
}

// 先清掉父进程可能继承来的代理，只保留本测试显式设置的那份。
function cleanProxyEnv(extra = {}) {
  const env = { ...process.env };
  for (const name of ['HTTP_PROXY', 'HTTPS_PROXY', 'http_proxy', 'https_proxy',
    'LOCAL_LLM_GATEWAY_EGRESS_PROXY', 'LOCAL_LLM_GATEWAY_EGRESS_ALLOW_LOOPBACK']) {
    delete env[name];
  }
  return Object.assign(env, extra);
}

// 拉起 sidecar 并等到身份哨兵通过；返回 { child, ok }
async function startSidecar({ port, proxyPort, noProxy }) {
  const env = cleanProxyEnv({
    LOCAL_LLM_GATEWAY_EGRESS_TOKEN: TOKEN,
    LOCAL_LLM_GATEWAY_EGRESS_ALLOW_LOOPBACK: '1',
    NO_PROXY: noProxy,
    no_proxy: noProxy,
  });
  if (proxyPort) {
    env.HTTP_PROXY = `http://127.0.0.1:${proxyPort}`;
    env.HTTPS_PROXY = `http://127.0.0.1:${proxyPort}`;
    env.http_proxy = `http://127.0.0.1:${proxyPort}`;
    env.https_proxy = `http://127.0.0.1:${proxyPort}`;
  }
  const child = spawn('python3', [EGRESS_SCRIPT, String(port)], {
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

async function postThrough(port, originPort, pathName) {
  const res = await fetch(`http://127.0.0.1:${port}${pathName}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      [TOKEN_HEADER]: TOKEN,
      [TARGET_HEADER]: `http://127.0.0.1:${originPort}`,
    },
    body: JSON.stringify({ model: 'fake', messages: [] }),
  });
  assert.equal(res.status, 200);
  const json = await res.json();
  assert.equal(json.ok, true);
}

test('出口链路：上游不在 NO_PROXY 时流量经过代理', async () => {
  const origin = await startOrigin();
  const proxy = await startCountingProxy();
  const port = await freePort();
  const { child, ok } = await startSidecar({
    port,
    proxyPort: proxy.port,
    // 故意把 127.0.0.1 从 NO_PROXY 拿掉，模拟远程上游
    noProxy: 'localhost,::1',
  });
  try {
    assert.ok(ok, 'sidecar 身份哨兵未通过');
    await postThrough(port, origin.port, '/v1/chat/completions');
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

test('出口链路：回环上游命中注入的 NO_PROXY 时绕过代理', async () => {
  const origin = await startOrigin();
  const proxy = await startCountingProxy();
  const port = await freePort();
  const { child, ok } = await startSidecar({
    port,
    proxyPort: proxy.port,
    // 这正是 buildEgressChildEnv 注入的回环豁免清单
    noProxy: '127.0.0.1,localhost,::1',
  });
  try {
    assert.ok(ok, 'sidecar 身份哨兵未通过');
    await postThrough(port, origin.port, '/v1/models');
    assert.equal(origin.hits.length, 1, '假上游应当收到一次请求');
    assert.equal(proxy.getCount(), 0, '回环上游必须绕过代理');
    assert.equal(origin.hits[0].via, null);
  } finally {
    child.kill();
    origin.srv.close();
    proxy.srv.close();
  }
});

test('出口链路：未配置代理时直连上游', async () => {
  const origin = await startOrigin();
  const port = await freePort();
  const { child, ok } = await startSidecar({
    port,
    proxyPort: null,
    noProxy: '127.0.0.1,localhost,::1',
  });
  try {
    assert.ok(ok, 'sidecar 身份哨兵未通过');
    await postThrough(port, origin.port, '/v1/chat/completions');
    assert.equal(origin.hits.length, 1, '假上游应当收到一次请求');
  } finally {
    child.kill();
    origin.srv.close();
  }
});

test('出口链路：缺 token 或目标头时拒绝，且不触达上游', async () => {
  const origin = await startOrigin();
  const port = await freePort();
  const { child, ok } = await startSidecar({
    port,
    proxyPort: null,
    noProxy: '127.0.0.1,localhost,::1',
  });
  try {
    assert.ok(ok, 'sidecar 身份哨兵未通过');

    const noToken = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', [TARGET_HEADER]: `http://127.0.0.1:${origin.port}` },
      body: '{}',
    });
    assert.equal(noToken.status, 403, '没有 token 的本地进程不能借用出口');

    const noTarget = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', [TOKEN_HEADER]: TOKEN },
      body: '{}',
    });
    assert.equal(noTarget.status, 400, '没有目标头的请求应当被拒绝');

    assert.equal(origin.hits.length, 0, '被拒绝的请求不能触达上游');
  } finally {
    child.kill();
    origin.srv.close();
  }
});

test('出口链路：未放行时回环目标一律拒绝', async () => {
  const origin = await startOrigin();
  const port = await freePort();
  const env = cleanProxyEnv({
    LOCAL_LLM_GATEWAY_EGRESS_TOKEN: TOKEN,
    NO_PROXY: '127.0.0.1',
    no_proxy: '127.0.0.1',
  });
  const child = spawn('python3', [EGRESS_SCRIPT, String(port)], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  try {
    for (let i = 0; i < 40 && !(await pingOk(port)); i++) {
      await new Promise((r) => setTimeout(r, 250));
    }
    const res = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        [TOKEN_HEADER]: TOKEN,
        [TARGET_HEADER]: `http://127.0.0.1:${origin.port}`,
      },
      body: '{}',
    });
    assert.equal(res.status, 400, '回环目标默认必须拒绝');
    assert.equal(origin.hits.length, 0);
  } finally {
    child.kill();
    origin.srv.close();
  }
});
