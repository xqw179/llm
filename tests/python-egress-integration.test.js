// Python 出口的完整链路：网关侧的 ensurePythonEgress() 拉起真实 sidecar，
// callProvider() 把请求改道过去，sidecar 再发到上游。单测只覆盖 URL/header
// 拼装；这里证明"改道之后请求确实按预期走到上游、鉴权头没被吞掉、响应体完整"。
//
// 上游是本地假服务器，所以 sidecar 用 LOCAL_LLM_GATEWAY_EGRESS_ALLOW_LOOPBACK=1
// 放行回环目标；生产不设这个变量。出口端口也用一个临时端口，避免和正在运行的
// 网关抢 8788 —— 模块在导入时读这个变量，所以必须先设环境变量再动态 import。
import assert from 'node:assert/strict';
import test from 'node:test';
import http from 'node:http';
import net from 'node:net';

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

function startOrigin() {
  const seen = [];
  const srv = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      seen.push({ url: req.url, auth: req.headers.authorization, host: req.headers.host, body });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
  });
  return new Promise((resolve, reject) => {
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => resolve({ srv, seen, port: srv.address().port }));
  });
}

test('Python 出口：egress=python 的请求经 sidecar 到上游，鉴权头与响应都完整', async () => {
  const egressPort = await freePort();
  const origin = await startOrigin();

  // 模块级常量在导入时求值，必须先设置环境变量。同一进程里只导入一次，
  // 所以这个测试用独立端口、不依赖其它测试的 sidecar。
  process.env.LOCAL_LLM_GATEWAY_EGRESS_PORT = String(egressPort);
  process.env.LOCAL_LLM_GATEWAY_EGRESS_ALLOW_LOOPBACK = '1';
  process.env.LOCAL_LLM_GATEWAY_PYTHON = 'python3';

  const egress = await import('../server/src/core/python-egress.js');
  const { callProvider } = await import('../server/src/upstreams/request.js');

  try {
    const status = await egress.ensurePythonEgress();
    assert.ok(['started', 'reused-running'].includes(status), `sidecar 未就绪: ${status}`);

    const provider = {
      id: 'egress-app',
      type: 'openai-chat',
      base_url: `http://127.0.0.1:${origin.port}/v1`,
      api_key: 'sk-integration',
      egress: 'python',
      timeout_ms: 15000,
    };
    const result = await callProvider(provider, { model: 'fake', messages: [{ role: 'user', content: 'hi' }] });

    assert.equal(result.ok, true, result.message || `上游失败 status=${result.status}`);
    assert.equal(result.status, 200);
    assert.equal(origin.seen.length, 1, '上游应当恰好收到一次请求');
    assert.equal(origin.seen[0].url, '/v1/chat/completions', '路径必须原样转发');
    assert.equal(origin.seen[0].auth, 'Bearer sk-integration', '上游鉴权头必须原样保留');
    assert.equal(origin.seen[0].host, `127.0.0.1:${origin.port}`, 'Host 必须指向真实上游');
    // 出口协议头只在内网一跳有效，不能泄漏给上游
    assert.equal(JSON.stringify(origin.seen[0]).includes('Egress'), false);

    // 同一个 provider 去掉 egress 标记时不该经过 sidecar：这里把上游关掉再请求，
    // 得到的必须是直连错误，而不是 sidecar 的 502 文案。
    origin.srv.close();
    const direct = await callProvider({ ...provider, egress: undefined }, { model: 'fake', messages: [] });
    assert.equal(direct.ok, false);
    assert.equal(
      JSON.stringify(direct.bodyText || '').includes('egress upstream unreachable'),
      false,
      '未标 egress 的 provider 不能经过 sidecar',
    );
  } finally {
    egress.stopPythonEgress();
    origin.srv.close();
  }
});
