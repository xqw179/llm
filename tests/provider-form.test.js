// Providers 编辑表单的两条纯逻辑：字段投影与脏检查。
// 都是「判错了会静默丢数据」的地方，单独成模块才能脱离浏览器回归。
import test from 'node:test';
import assert from 'node:assert/strict';
import { EMPTY_FORM, formSnapshot, formFromProvider } from '../ui/src/providerForm.js';

const PROVIDER = {
  id: 'p1', name: '站点一', type: 'openai-chat', base_url: 'https://api.example.com/v1',
  api_key: 'sk-abc123def456', api_key_fingerprint: 'deadbeef', api_key_source: 'inline',
  enabled: true, max_concurrency: 8, cost_usd: 0.002, network: 'inherit', group: 'vip',
  // 列表接口附带的运行时派生值与视图标记：
  auth_blocked: true, auth_failures: 3, quarantine_until: 1770000000000, remaining_ms: 120000,
  __missing: ['openai-responses'],
};

test('formFromProvider 只取表单字段，派生值与视图标记不进表单', () => {
  const form = formFromProvider(PROVIDER);
  for (const key of ['auth_blocked', 'auth_failures', 'quarantine_until', 'remaining_ms',
    'api_key_fingerprint', 'api_key_source', '__missing']) {
    assert.equal(Object.hasOwn(form, key), false, `${key} 不该出现在编辑表单里`);
  }
  assert.equal(form.id, 'p1');
  assert.equal(form.base_url, 'https://api.example.com/v1');
  assert.equal(form.max_concurrency, 8);
});

test('formFromProvider 清空 api_key：留空即「不修改」，掩码不能回传', () => {
  const form = formFromProvider(PROVIDER);
  assert.equal(form.api_key, '', '预填掩码会在保存时把掩码写进磁盘');
});

test('formFromProvider 对缺字段的旧配置给出可编辑的空值', () => {
  const form = formFromProvider({ id: 'old', type: 'openai-chat' });
  assert.equal(form.name, '');
  assert.equal(form.base_url, '');
  assert.equal(form.max_concurrency, '', '未配置并发要能显示为空，而不是 undefined');
  assert.equal(form.cost_usd, '');
  assert.equal(form.network, 'inherit');
  assert.equal(form.enabled, true, 'enabled 缺省视为启用，与后端一致');
});

test('脏检查：刚打开没动过 = 不脏', () => {
  const form = formFromProvider(PROVIDER);
  assert.equal(formSnapshot(form), formSnapshot(formFromProvider(PROVIDER)));
});

test('脏检查：改了 key / 名称 / 并发都算脏', () => {
  const base = formSnapshot(formFromProvider(PROVIDER));
  assert.notEqual(formSnapshot({ ...formFromProvider(PROVIDER), api_key: 'sk-new' }), base);
  assert.notEqual(formSnapshot({ ...formFromProvider(PROVIDER), name: '改名' }), base);
  assert.notEqual(formSnapshot({ ...formFromProvider(PROVIDER), max_concurrency: '4' }), base);
  assert.notEqual(formSnapshot({ ...formFromProvider(PROVIDER), enabled: false }), base);
});

test('脏检查：0 与空串、undefined 与空串视为等价，不误报', () => {
  const a = formSnapshot({ ...EMPTY_FORM, cost_usd: 0, max_concurrency: '' });
  const b = formSnapshot({ ...EMPTY_FORM, cost_usd: '0', max_concurrency: undefined });
  assert.equal(a, b, '数字 0 和字符串 "0" 是同一个输入，不该判成两处修改');
});

test('脏检查：type 不参与比较（编辑模式不允许换协议）', () => {
  const a = formSnapshot({ ...EMPTY_FORM, type: 'openai-chat' });
  const b = formSnapshot({ ...EMPTY_FORM, type: 'anthropic-messages' });
  assert.equal(a, b);
});
