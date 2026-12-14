import assert from 'node:assert/strict';
import test from 'node:test';
import { buildEgressChildEnv } from '../server/src/core/python-egress.js';

test('Python 出口默认继承父进程代理环境', () => {
  const env = buildEgressChildEnv({
    HTTP_PROXY: 'http://127.0.0.1:10080',
    HTTPS_PROXY: 'http://127.0.0.1:10080',
    NO_PROXY: 'example.com',
  }, 'test-token');

  assert.equal(env.HTTP_PROXY, 'http://127.0.0.1:10080');
  assert.equal(env.HTTPS_PROXY, 'http://127.0.0.1:10080');
  assert.equal(env.NO_PROXY, 'example.com');
  assert.equal(env.LOCAL_LLM_GATEWAY_EGRESS_TOKEN, 'test-token');
});

test('Python 出口专用代理覆盖父环境并收口 NO_PROXY', () => {
  const env = buildEgressChildEnv({
    LOCAL_LLM_GATEWAY_EGRESS_PROXY: '  http://127.0.0.1:10808  ',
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
  assert.equal(env.LOCAL_LLM_GATEWAY_EGRESS_TOKEN, 'test-token');
});

test('配置文件的出口代理在环境变量缺位时生效', () => {
  const env = buildEgressChildEnv({}, 'test-token', ' http://127.0.0.1:10809 ');
  assert.equal(env.HTTP_PROXY, 'http://127.0.0.1:10809');
  assert.equal(env.NO_PROXY, '127.0.0.1,localhost,::1');
});

test('环境变量优先于配置文件的出口代理', () => {
  const env = buildEgressChildEnv(
    { LOCAL_LLM_GATEWAY_EGRESS_PROXY: 'http://env-proxy:1' },
    'test-token',
    'http://cfg-proxy:2',
  );
  assert.equal(env.HTTP_PROXY, 'http://env-proxy:1');
});

test('环境变量与配置代理都为空时保持父环境原样', () => {
  const env = buildEgressChildEnv({ HTTP_PROXY: 'http://parent:9' }, 'test-token', '  ');
  assert.equal(env.HTTP_PROXY, 'http://parent:9');
  assert.equal(env.no_proxy, undefined);
});
