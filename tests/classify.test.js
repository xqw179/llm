import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyUpstream, classifyClientError } from '../server/src/core/classify.js';

test('429 rate_limit：可重试，非鉴权失败', () => {
  assert.deepEqual(classifyUpstream(429, 'application/json', '{"error":"too many requests"}'),
    { kind: 'rate_limit', retriable: true, authFailure: false });
});

test('408 timeout：可重试', () => {
  assert.deepEqual(classifyUpstream(408, 'application/json', 'Request Timeout'),
    { kind: 'timeout', retriable: true, authFailure: false });
});

test('5xx upstream_5xx：可重试，非鉴权失败', () => {
  for (const status of [500, 502, 503, 504, 599]) {
    assert.deepEqual(classifyUpstream(status, 'application/json', '{"error":"oops"}'),
      { kind: 'upstream_5xx', retriable: true, authFailure: false }, `status=${status}`);
  }
});

test('499（5xx 边界之外）不归入 upstream_5xx', () => {
  const info = classifyUpstream(499, 'application/json', '');
  assert.notEqual(info.kind, 'upstream_5xx');
  assert.equal(info.kind, 'upstream_error');
  assert.equal(info.retriable, false);
});

test('401/403 auth_failed：可重试且标记 authFailure，用于更长冷却', () => {
  for (const status of [401, 403]) {
    const info = classifyUpstream(status, 'application/json', '{"error":"invalid api key"}');
    assert.equal(info.kind, 'auth_failed', `status=${status}`);
    assert.equal(info.retriable, true, '鉴权失败值得换 provider 重试');
    assert.equal(info.authFailure, true);
    assert.equal(info.clientCaused, undefined, '鉴权失败不是客户端编码错误');
  }
});

test('404 not_found：可重试（换 provider 可能有该模型）', () => {
  const info = classifyUpstream(404, 'application/json', '{"error":"model not found"}');
  assert.equal(info.kind, 'not_found');
  assert.equal(info.retriable, true);
  assert.equal(info.authFailure, false);
});

test('400 bad_request：不可重试且标记 clientCaused，保护健康度不计入', () => {
  const info = classifyUpstream(400, 'application/json', '{"error":"invalid request body"}');
  assert.equal(info.kind, 'bad_request');
  assert.equal(info.retriable, false);
  assert.equal(info.authFailure, false);
  assert.equal(info.clientCaused, true);
});

test('400 含 max_tokens：probe_incompatible，可重试但仍是客户端引起', () => {
  for (const body of [
    '{"error":{"param":"max_tokens"}}',
    'The maximum output limit is 4096 tokens',
    'max_tokens must be less than 32000',
    // Atria 只报 max_output_tokens，而这个字符串并不包含子串 max_tokens
    '{"error":{"message":"field `max_output_tokens` must be at least 16"}}',
    '{"error":{"param":"max_completion_tokens"}}',
  ]) {
    const info = classifyUpstream(400, 'application/json', body);
    assert.equal(info.kind, 'probe_incompatible', `body=${body}`);
    assert.equal(info.retriable, true);
    assert.equal(info.authFailure, false);
    assert.equal(info.clientCaused, true);
  }
});

test('400 含 output limit：同 max_tokens 走 probe_incompatible', () => {
  const info = classifyUpstream(400, 'application/json', 'exceeded output limit');
  assert.equal(info.kind, 'probe_incompatible');
  assert.equal(info.retriable, true);
  assert.equal(info.clientCaused, true);
});

test('400 关键词在 401/403 上下文不生效：鉴权优先', () => {
  const info = classifyUpstream(401, 'application/json', 'max_tokens too large');
  assert.equal(info.kind, 'auth_failed', '状态码判断在 400 分支之前');
});

test('其他 4xx：upstream_error，不可重试', () => {
  for (const status of [402, 405, 409, 413, 422, 451]) {
    const info = classifyUpstream(status, 'application/json', '');
    assert.equal(info.kind, 'upstream_error', `status=${status}`);
    assert.equal(info.retriable, false);
    assert.equal(info.authFailure, false);
    assert.equal(info.clientCaused, undefined);
  }
});

test('2xx/3xx 等非错误状态：unknown 且不可重试', () => {
  for (const status of [200, 201, 204, 301, 302, 100]) {
    const info = classifyUpstream(status, 'application/json', '');
    assert.equal(info.kind, 'unknown', `status=${status}`);
    assert.equal(info.retriable, false);
    assert.equal(info.authFailure, false);
  }
});

test('Cloudflare 拦截页：cloudflare_block，可重试', () => {
  const cfBody = '<html><title>Just a moment...</title>Developed by Cloudflare Inc.</html>';
  const info = classifyUpstream(403, 'text/html', cfBody);
  assert.equal(info.kind, 'cloudflare_block');
  assert.equal(info.retriable, true);
  assert.equal(info.authFailure, false, 'CF 拦截不是上游鉴权失败');
});

test('Cloudflare "you have been blocked" 文案同样识别', () => {
  const body = '<html><body>Sorry, you have been blocked</body></html>';
  const info = classifyUpstream(403, 'text/html; charset=utf-8', body);
  assert.equal(info.kind, 'cloudflare_block');
  assert.equal(info.retriable, true);
});

test('Cloudflare 判定要求 contentType 是 text/html（JSON 里的关键词不算）', () => {
  const body = '{"error":"cloudflare","message":"blocked"}';
  const info = classifyUpstream(403, 'application/json', body);
  assert.equal(info.kind, 'auth_failed', 'JSON 响应里的 cloudflare 关键词不能升级为 CF 拦截');
});

test('Cloudflare 判定关键词不区分大小写', () => {
  const body = '<html>CLOUDFLARE ray id</html>';
  assert.equal(classifyUpstream(502, 'text/html', body).kind, 'cloudflare_block');
});

test('Cloudflare 判定优先于状态码分支', () => {
  // 同样是 4xx/5xx，CF 页面优先识别为拦截
  assert.equal(classifyUpstream(500, 'text/html', '<html>cloudflare</html>').kind, 'cloudflare_block');
  assert.equal(classifyUpstream(429, 'text/html', '<html>cloudflare</html>').kind, 'cloudflare_block');
});

test('contentType/body 为空时走状态码分支', () => {
  assert.equal(classifyUpstream(429, '', '').kind, 'rate_limit');
  assert.equal(classifyUpstream(429, null, null).kind, 'rate_limit');
  assert.equal(classifyUpstream(429, undefined, undefined).kind, 'rate_limit');
});

test('body 超长时只取前 4096 字符（关键词在截断区外不生效）', () => {
  const head = 'x'.repeat(4096);
  assert.equal(classifyUpstream(400, 'application/json', head + 'max_tokens').kind, 'bad_request',
    '关键词在 4096 之外被截断，退化为 bad_request');
  assert.equal(classifyUpstream(400, 'application/json', head.slice(0, 4000) + 'max_tokens').kind,
    'probe_incompatible', '关键词在 4096 之内仍生效');
});

test('body 恰好 4096 字符边界：关键词在末位生效', () => {
  const body = 'x'.repeat(4096 - 10) + 'max_tokens';
  assert.equal(body.length, 4096);
  assert.equal(classifyUpstream(400, 'application/json', body).kind, 'probe_incompatible');
});

test('关键词大小写不敏感（lower 转换后匹配）', () => {
  assert.equal(classifyUpstream(400, 'application/json', 'MAX_TOKENS invalid').kind, 'probe_incompatible');
  assert.equal(classifyUpstream(400, 'application/json', 'Exceeded Output Limit').kind, 'probe_incompatible');
});

test('classifyClientError：AbortError 归类为 timeout', () => {
  const err = new Error('The operation was aborted');
  err.name = 'AbortError';
  assert.deepEqual(classifyClientError(err), { kind: 'timeout', retriable: true, authFailure: false });
});

test('classifyClientError：其他错误归类为 network', () => {
  assert.deepEqual(classifyClientError(new Error('fetch failed')),
    { kind: 'network', retriable: true, authFailure: false });
  assert.deepEqual(classifyClientError(new TypeError('fetch failed')),
    { kind: 'network', retriable: true, authFailure: false });
});

test('classifyClientError：err 为 null/undefined 时按 network 处理（健壮性）', () => {
  assert.deepEqual(classifyClientError(null), { kind: 'network', retriable: true, authFailure: false });
  assert.deepEqual(classifyClientError(undefined), { kind: 'network', retriable: true, authFailure: false });
});

test('classifyClientError：name 为 AbortError 的普通对象同样识别', () => {
  assert.deepEqual(classifyClientError({ name: 'AbortError' }),
    { kind: 'timeout', retriable: true, authFailure: false });
});

test('返回值是不可变的数据对象（无副作用）', () => {
  const a = classifyUpstream(500, 'application/json', '');
  const b = classifyUpstream(500, 'application/json', '');
  assert.deepEqual(a, b);
  assert.notEqual(a, b, '每次返回新对象，调用方修改不影响后续分类');
});

test('分类覆盖 handler 依赖的 clientCaused 语义', () => {
  // handler.js:183 用 errorInfo?.clientCaused 决定是否跳过健康度记录
  const cases = [
    [400, '{"error":"bad body"}'],
    [400, '{"error":{"param":"max_tokens"}}'],
    [401, '{"error":"bad key"}'],
    [500, '{"error":"oops"}'],
    [429, ''],
  ];
  for (const [status, body] of cases) {
    const info = classifyUpstream(status, 'application/json', body);
    assert.equal(typeof info.clientCaused === 'boolean' || info.clientCaused === undefined, true);
  }
  // 只有 400 家族带 clientCaused
  assert.equal(classifyUpstream(400, 'application/json', 'x').clientCaused, true);
  assert.equal(classifyUpstream(500, 'application/json', 'x').clientCaused, undefined);
});

test('contentType 含 charset 等后缀时仍正确识别 html', () => {
  assert.equal(classifyUpstream(403, 'text/html; charset=utf-8', '<html>cloudflare</html>').kind,
    'cloudflare_block');
  assert.equal(classifyUpstream(403, 'TEXT/HTML', '<html>cloudflare</html>').kind, 'auth_failed',
    'contentType 大小写敏感，TEXT/HTML 不被当作 html');
});

test('body 为非字符串类型时抛 TypeError（健壮性边界，调用方须先转字符串）', () => {
  // classifyUpstream 内部直接 (bodyText || '').slice，非字符串没有 slice 方法
  assert.throws(() => classifyUpstream(400, 'application/json', 42), TypeError);
  assert.throws(() => classifyUpstream(400, 'application/json', { a: 1 }), TypeError);
  assert.throws(() => classifyUpstream(400, 'application/json', ['max_tokens']), TypeError);
  // 空字符串/null/undefined 是安全的
  for (const body of ['', null, undefined]) {
    assert.equal(classifyUpstream(400, 'application/json', body).kind, 'bad_request');
  }
});
