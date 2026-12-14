// Python 出口的请求改道是这次泛化的核心：provider 标了 egress="python"，
// 网关就把这一跳打到本机 sidecar，并带上目标 origin 与每进程 token。
// 判错的代价是请求打到错地方、或凭据跟着目标头一起泄漏，所以单独测。
import assert from 'node:assert/strict';
import test from 'node:test';
import { buildEgressHeaders, egressRequest, usesPythonEgress } from '../server/src/core/python-egress.js';

const PROVIDER = {
  id: 'p1',
  type: 'openai-chat',
  base_url: 'https://api.example.com/v1',
  api_key: 'sk-test',
};

test('usesPythonEgress：只认显式 egress="python"', () => {
  assert.equal(usesPythonEgress({ ...PROVIDER, egress: 'python' }), true);
  assert.equal(usesPythonEgress({ ...PROVIDER, egress: 'node' }), false);
  assert.equal(usesPythonEgress(PROVIDER), false);
  assert.equal(usesPythonEgress(null), false);
});

test('egressRequest：未标 python 的 provider 原样返回', () => {
  const url = 'https://api.example.com/v1/chat/completions';
  const headers = { Authorization: 'Bearer sk-test' };
  const out = egressRequest(PROVIDER, url, headers);

  assert.equal(out.url, url);
  assert.deepEqual(out.headers, headers);
});

test('egressRequest：python 出口改写到本机，路径与 query 保持不变', () => {
  const out = egressRequest(
    { ...PROVIDER, egress: 'python' },
    'https://api.example.com/v1/chat/completions?trace=1',
    { Authorization: 'Bearer sk-test' },
  );

  assert.equal(out.url, 'http://127.0.0.1:8788/v1/chat/completions?trace=1');
  // 原有鉴权头必须保留：sidecar 只换出站那一跳，不改上游语义。
  assert.equal(out.headers.Authorization, 'Bearer sk-test');
});

test('egressRequest：目标 origin 取 provider.base_url，而不是请求 URL', () => {
  const out = egressRequest(
    { ...PROVIDER, egress: 'python' },
    'https://api.example.com/v1/messages',
    {},
  );
  // base_url 带 /v1，origin 只保留 scheme://host；路径由 URL 自己带。
  assert.equal(out.headers['X-Local-LLM-Gateway-Egress-Upstream'], 'https://api.example.com');
});

test('egressRequest：带端口的 base_url 保留端口', () => {
  const out = egressRequest(
    { ...PROVIDER, egress: 'python', base_url: 'http://upstream.internal:9000/v1' },
    'http://upstream.internal:9000/v1/models',
    {},
  );
  assert.equal(out.headers['X-Local-LLM-Gateway-Egress-Upstream'], 'http://upstream.internal:9000');
});

test('egressRequest：base_url 非法时退回原 URL，不把请求发给本机', () => {
  const url = 'https://api.example.com/v1/chat/completions';
  const out = egressRequest({ ...PROVIDER, egress: 'python', base_url: 'not a url' }, url, {});
  assert.equal(out.url, url);
});

test('buildEgressHeaders：token 只出现在鉴权头里', () => {
  const headers = buildEgressHeaders('https://api.example.com', 'secret-token');
  assert.equal(headers['X-Local-LLM-Gateway-Egress-Token'], 'secret-token');
  assert.equal(headers['X-Local-LLM-Gateway-Egress-Upstream'], 'https://api.example.com');
  assert.equal(JSON.stringify(headers).includes('sk-test'), false);
});
