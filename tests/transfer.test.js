import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildTransferExport, validateTransferImport } from '../server/src/routes/transfer.js';

function sampleConfig() {
  return {
    gateway: { host: '127.0.0.1', port: 17888 },
    providers: [
      { id: 'alpha', name: 'Alpha', type: 'openai-chat', base_url: 'https://a.example/v1', api_key: 'sk-aaa', enabled: true },
      { id: 'beta', name: 'Beta', type: 'anthropic-messages', base_url: 'https://b.example/v1', api_key: '${BETA_KEY}', enabled: true },
      { id: 'gamma', name: 'Gamma', type: 'openai-chat', base_url: 'https://c.example/v1', api_key: 'sk-ggg', enabled: false },
    ],
    routes: {
      'gpt-4o': [
        { provider_id: 'alpha', priority: 1, enabled: true },
        { provider_id: 'beta', priority: 2, enabled: true },
      ],
      'claude': [{ provider_id: 'beta', priority: 1, enabled: true }],
      'orphan-model': [{ provider_id: 'delta', priority: 1, enabled: true }],
    },
    model_defaults: {
      'gpt-4o': { reasoning_effort: 'high' },
      claude: { reasoning_effort: 'medium' },
      'orphan-model': { reasoning_effort: 'low' },
    },
  };
}

test('导出：默认脱敏，密钥不出现', () => {
  const out = buildTransferExport(sampleConfig(), {});
  assert.equal(out.format, 'llm-local-transfer-v1');
  assert.equal(out.include_secrets, false);
  const alpha = out.providers.find((p) => p.id === 'alpha');
  assert.equal(alpha.api_key, null);
  assert.deepEqual(out.routes['gpt-4o'], [
    { provider_id: 'alpha', priority: 1, enabled: true },
    { provider_id: 'beta', priority: 2, enabled: true },
  ]);
  assert.deepEqual(out.model_defaults, { 'gpt-4o': { reasoning_effort: 'high' }, claude: { reasoning_effort: 'medium' } });
});

test('导出：${ENV} 引用在脱敏模式下给出变量名提示', () => {
  const out = buildTransferExport(sampleConfig(), {});
  const beta = out.providers.find((p) => p.id === 'beta');
  assert.equal(beta.api_key, null);
  assert.equal(beta.api_key_variable, 'BETA_KEY');
});

test('导出：include_secrets=true 写出明文', () => {
  const out = buildTransferExport(sampleConfig(), { includeSecrets: true });
  assert.equal(out.include_secrets, true);
  assert.equal(out.providers.find((p) => p.id === 'alpha').api_key, 'sk-aaa');
  assert.equal(out.providers.find((p) => p.id === 'beta').api_key, '${BETA_KEY}');
});

test('导出：ids 过滤只导出指定 provider，路由只保留涉及的模型', () => {
  const out = buildTransferExport(sampleConfig(), { providerIds: ['alpha'] });
  assert.equal(out.providers.length, 1);
  assert.equal(out.providers[0].id, 'alpha');
  // gpt-4o 挂了 alpha+beta，过滤后只留 alpha 一条
  assert.deepEqual(out.routes['gpt-4o'], [{ provider_id: 'alpha', priority: 1, enabled: true }]);
  assert.deepEqual(out.model_defaults, { 'gpt-4o': { reasoning_effort: 'high' } }, '只导出本次导出的模型默认值');
  // claude 只挂 beta，beta 不在导出范围 -> 不导出
  assert.ok(!('claude' in out.routes));
});

test('导出：多 provider 的模型只保留范围内的条目', () => {
  const out = buildTransferExport(sampleConfig(), { providerIds: ['beta', 'gamma'] });
  assert.deepEqual(out.routes['gpt-4o'], [{ provider_id: 'beta', priority: 2, enabled: true }]);
});

test('导出：引用不存在 provider 的路由被丢弃', () => {
  const out = buildTransferExport(sampleConfig(), {});
  assert.ok(!('orphan-model' in out.routes));
});

test('导入：校验通过', () => {
  const payload = buildTransferExport(sampleConfig(), { includeSecrets: true });
  const result = validateTransferImport(payload, { existingIds: [] });
  assert.equal(result.ok, true);
  assert.equal(result.providers.length, 3);
  assert.deepEqual(Object.keys(result.routes), ['gpt-4o', 'claude']);
  assert.deepEqual(result.model_defaults, {
    'gpt-4o': { reasoning_effort: 'high' },
    claude: { reasoning_effort: 'medium' },
  });
  assert.equal(result.errors.length, 0);
});

test('导入：格式标识不符整体拒绝', () => {
  const result = validateTransferImport({ format: 'something-else', providers: [] }, {});
  assert.equal(result.ok, false);
  assert.match(result.errors[0], /格式标识不符/);
});

test('导入：已存在的 provider 默认跳过', () => {
  const payload = buildTransferExport(sampleConfig(), { includeSecrets: true });
  const result = validateTransferImport(payload, { existingIds: ['alpha', 'beta'] });
  assert.equal(result.providers.length, 1);
  assert.equal(result.providers[0].id, 'gamma');
  assert.deepEqual(result.skipped, ['alpha', 'beta']);
  // 已存在的 provider 仍算「允许引用」，所以 gpt-4o 的路由保留
  assert.ok('gpt-4o' in result.routes);
});

test('导入：非法 provider 被拒绝并报错', () => {
  const payload = { format: 'llm-local-transfer-v1', providers: [
    { id: 'bad', type: 'unknown-type', base_url: 'https://x.example/v1' },
  ], routes: {} };
  const result = validateTransferImport(payload, { existingIds: [] });
  assert.equal(result.ok, false);
  assert.match(result.errors[0], /校验失败/);
  assert.equal(result.providers.length, 0);
});

test('导入：文件内 provider id 重复报错', () => {
  const payload = { format: 'llm-local-transfer-v1', providers: [
    { id: 'dup', type: 'openai-chat', base_url: 'https://x.example/v1', api_key: 'k1' },
    { id: 'dup', type: 'openai-chat', base_url: 'https://y.example/v1', api_key: 'k2' },
  ], routes: {} };
  const result = validateTransferImport(payload, { existingIds: [] });
  assert.equal(result.ok, false);
  assert.equal(result.providers.length, 1);
  assert.match(result.errors[0], /provider id 重复/);
});

test('导入：同 provider 的不同 upstream 保留，完全相同的 provider+upstream 合并时仅追加一次', () => {
  const payload = buildTransferExport(sampleConfig(), { includeSecrets: true });
  payload.routes['gpt-4o'] = [
    { provider_id: 'alpha', priority: 1, enabled: true, upstream_model: 'up-a' },
    { provider_id: 'alpha', priority: 2, enabled: true, upstream_model: 'up-b' },
    { provider_id: 'alpha', priority: 3, enabled: true, upstream_model: 'up-a' },
  ];
  const result = validateTransferImport(payload, { existingIds: [] });
  assert.equal(result.ok, true);
  assert.deepEqual(result.routes['gpt-4o'].map((r) => r.upstream_model), ['up-a', 'up-b']);
});

test('导入：无路由模型的 defaults 不导入', () => {
  const payload = buildTransferExport(sampleConfig(), { includeSecrets: true });
  payload.model_defaults.ghost = { reasoning_effort: 'high' };
  delete payload.routes.ghost;
  const result = validateTransferImport(payload, { existingIds: [] });
  assert.equal(result.ok, true);
  assert.equal(Object.hasOwn(result.model_defaults, 'ghost'), false);
});

test('导入：路由全部引用未知 provider 时跳过并报错', () => {
  const payload = { format: 'llm-local-transfer-v1', providers: [], routes: {
    'lonely': [{ provider_id: 'nowhere', priority: 1, enabled: true }],
  } };
  const result = validateTransferImport(payload, { existingIds: [] });
  assert.equal(result.providers.length, 0);
  assert.ok(!('lonely' in result.routes));
  assert.match(result.errors[0], /未知 provider/);
});
