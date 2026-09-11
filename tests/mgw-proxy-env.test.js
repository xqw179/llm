import assert from 'node:assert/strict';
import test from 'node:test';
import { buildMgwChildEnv } from '../server/src/core/mgw-proxy.js';

test('Merge sidecar 默认继承父进程代理环境', () => {
  const env = buildMgwChildEnv({
    HTTP_PROXY: 'http://127.0.0.1:10080',
    HTTPS_PROXY: 'http://127.0.0.1:10080',
    NO_PROXY: 'example.com',
  }, 'test-token');

  assert.equal(env.HTTP_PROXY, 'http://127.0.0.1:10080');
  assert.equal(env.HTTPS_PROXY, 'http://127.0.0.1:10080');
  assert.equal(env.NO_PROXY, 'example.com');
  assert.equal(env.LOCAL_LLM_GATEWAY_MGW_TOKEN, 'test-token');
});

test('Merge sidecar 专用代理覆盖父环境并收口 NO_PROXY', () => {
  const env = buildMgwChildEnv({
    LOCAL_LLM_GATEWAY_MGW_PROXY: '  http://127.0.0.1:10808  ',
    HTTP_PROXY: 'http://old-proxy:8080',
    HTTPS_PROXY: 'http://old-proxy:8080',
    NO_PROXY: 'api-gateway.merge.dev',
  }, 'test-token');

  assert.equal(env.HTTP_PROXY, 'http://127.0.0.1:10808');
  assert.equal(env.HTTPS_PROXY, 'http://127.0.0.1:10808');
  assert.equal(env.NO_PROXY, '127.0.0.1,localhost,::1');
  assert.equal(env.http_proxy, 'http://127.0.0.1:10808');
  assert.equal(env.https_proxy, 'http://127.0.0.1:10808');
  assert.equal(env.no_proxy, '127.0.0.1,localhost,::1');
  assert.equal(env.LOCAL_LLM_GATEWAY_MGW_TOKEN, 'test-token');
});
