import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { callProvider, countTokensUpstream, fetchProviderModels } from '../server/src/upstreams/request.js';

async function withServer(handler, fn) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  try {
    return await fn(port);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

test('callProvider：非 2xx body 停滞时按 provider timeout 失败并可重试', async () => {
  await withServer((req, res) => {
    res.writeHead(401, { 'content-type': 'text/plain' });
    res.write('partial error body');
    // 故意不结束响应：读取器必须主动 abort，而不是等待 fetch body 永久完成。
  }, async (port) => {
    const started = Date.now();
    const out = await callProvider(
      { type: 'openai-chat', base_url: `http://127.0.0.1:${port}`, timeout_ms: 80 },
      { model: 'm', messages: [] },
    );
    assert.equal(out.ok, false);
    assert.equal(out.status, 401);
    assert.equal(out.errorInfo.kind, 'body_timeout');
    assert.equal(out.errorInfo.retriable, true);
    // 断言的是「有界」而不是精确耗时：80ms 的 provider timeout 在全量测试
    // 并发跑时可能被其他文件的事件循环拖到几百毫秒，用 1000ms 会偶发失败。
    // 3000ms 依然远离 120s 的默认值，退化成一等到底的情况仍会被抓到。
    assert.ok(Date.now() - started < 3000, 'body timeout should be bounded');
  });
});

test('callProvider：非 2xx body 超过上限时主动中止并可重试', async () => {
  await withServer((req, res) => {
    res.writeHead(500, { 'content-type': 'text/plain' });
    res.end(Buffer.alloc(256 * 1024 + 1, 'x'));
  }, async (port) => {
    const out = await callProvider(
      { type: 'openai-chat', base_url: `http://127.0.0.1:${port}`, timeout_ms: 1000 },
      { model: 'm', messages: [] },
    );
    assert.equal(out.ok, false);
    assert.equal(out.status, 500);
    assert.equal(out.errorInfo.kind, 'body_too_large');
    assert.equal(out.errorInfo.retriable, true);
    assert.equal(out.bodyText, '');
  });
});

test('fetchProviderModels：响应 body 停滞时按 provider timeout 失败', async () => {
  await withServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.write('{"data":[');
  }, async (port) => {
    const out = await fetchProviderModels({
      type: 'openai-chat', base_url: `http://127.0.0.1:${port}`, timeout_ms: 80,
    });
    assert.equal(out.ok, false);
    assert.equal(out.status, 200);
    assert.equal(out.errorInfo.kind, 'body_timeout');
    assert.equal(out.errorInfo.retriable, true);
    assert.equal(out.message, '上游响应体读取超时');
  });
});

test('fetchProviderModels：响应 body 超过上限时失败，不解析超大内容', async () => {
  await withServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(Buffer.alloc(8 * 1024 * 1024 + 1, 'x'));
  }, async (port) => {
    const out = await fetchProviderModels({
      type: 'openai-chat', base_url: `http://127.0.0.1:${port}`, timeout_ms: 2000,
    });
    assert.equal(out.ok, false);
    assert.equal(out.status, 200);
    assert.equal(out.errorInfo.kind, 'body_too_large');
    assert.equal(out.errorInfo.retriable, true);
    assert.equal(out.message, '上游响应体超过大小限制');
  });
});

test('fetchProviderModels：跨 UTF-8 分块读取仍保持模型名完整', async () => {
  const body = JSON.stringify({ data: [{ id: '模型-😀' }] });
  await withServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    const bytes = Buffer.from(body, 'utf8');
    for (let i = 0; i < bytes.length; i += 1) res.write(bytes.subarray(i, i + 1));
    res.end();
  }, async (port) => {
    const out = await fetchProviderModels({
      type: 'openai-chat', base_url: `http://127.0.0.1:${port}`, timeout_ms: 1000,
    });
    assert.equal(out.ok, true);
    assert.deepEqual(out.models, ['模型-😀']);
  });
});

test('countTokensUpstream：成功状态的异常超大 body 也不能无界读取', async () => {
  await withServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(Buffer.alloc(256 * 1024 + 1, 'x'));
  }, async (port) => {
    const out = await countTokensUpstream({
      type: 'anthropic-messages', base_url: `http://127.0.0.1:${port}`, api_key: '',
    }, { model: 'm', messages: [] });
    assert.equal(out.ok, false);
  });
});
