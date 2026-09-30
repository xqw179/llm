// 站点分组与 id 派生是前端改造的核心纯逻辑，ProvidersPage / RoutesPage 两页共用。
// 这里把行为固定成回归测试：纯函数、无 DOM 依赖，直接 node --test 可跑。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  PROVIDER_TYPES, idForType, stripTypeSuffix, plannedCreates,
  normalizeBaseUrl, siteKeyOf, credentialKeyOf, credentialLabelOf,
  groupProviders, missingTypes,
} from '../ui/src/providerGroups.js';

test('idForType：openai-chat 用裸 id，其余带固定后缀', () => {
  assert.equal(idForType('merge', 'openai-chat'), 'merge');
  assert.equal(idForType('merge', 'openai-responses'), 'merge-responses');
  assert.equal(idForType('merge', 'anthropic-messages'), 'merge-anthropic');
});

test('stripTypeSuffix：剥掉已知类型后缀得到基 id，无后缀原样返回', () => {
  assert.equal(stripTypeSuffix('merge-anthropic'), 'merge');
  assert.equal(stripTypeSuffix('merge-responses'), 'merge');
  assert.equal(stripTypeSuffix('merge'), 'merge');
  // 用户自起的 id 恰好以类型后缀结尾也会被剥——预填启发式的既定取舍，输入框可改
  assert.equal(stripTypeSuffix('foo-anthropic'), 'foo');
});

test('plannedCreates：按 PROVIDER_TYPES 顺序、trim 基 id、只含勾选类型', () => {
  const plan = plannedCreates(' merge ', ['anthropic-messages', 'openai-chat']);
  assert.deepEqual(plan, [
    { type: 'openai-chat', id: 'merge' },
    { type: 'anthropic-messages', id: 'merge-anthropic' },
  ]);
  assert.deepEqual(plannedCreates('merge', []), []);
});

test('normalizeBaseUrl/siteKeyOf：等价 URL 归为同一站点，不同路径仍分开', () => {
  assert.equal(normalizeBaseUrl('HTTPS://A.COM:443/v1/'), 'https://a.com/v1');
  assert.equal(siteKeyOf({ base_url: 'https://a.com/v1' }), siteKeyOf({ base_url: 'HTTPS://A.COM:443/v1/' }));
  assert.notEqual(siteKeyOf({ base_url: 'https://a.com/v1' }), siteKeyOf({ base_url: 'https://a.com/v2' }));
  assert.equal(normalizeBaseUrl(''), '');
});

test('credentialKeyOf/credentialLabelOf：优先指纹，匿名与旧响应可读', () => {
  assert.equal(credentialKeyOf({ api_key: '***', api_key_fingerprint: 'abc123' }), 'abc123');
  assert.notEqual(credentialKeyOf({ api_key: '***', api_key_fingerprint: 'short-a' }), credentialKeyOf({ api_key: '***', api_key_fingerprint: 'short-b' }));
  assert.equal(credentialKeyOf({ api_key: '' }), 'anonymous');
  assert.equal(credentialLabelOf({ api_key: '', api_key_fingerprint: 'anonymous' }), '匿名 Key');
  assert.match(credentialLabelOf({ api_key: '***', api_key_fingerprint: 'abc123' }), /#abc123/);
});

test('groupProviders：同站点下按凭据嵌套，成员按协议序，保留扁平成员', () => {
  const providers = [
    { id: 'a2-anthropic', name: 'A站', type: 'anthropic-messages', base_url: 'https://a.com/v1/', api_key: '***', api_key_fingerprint: 'key-2' },
    { id: 'a1', name: 'A站', type: 'openai-chat', base_url: 'HTTPS://A.COM:443/v1', api_key: '***', api_key_fingerprint: 'key-1' },
    { id: 'a1-anthropic', name: 'A站', type: 'anthropic-messages', base_url: 'https://a.com/v1', api_key: '***', api_key_fingerprint: 'key-1' },
    { id: 'a1-responses', name: 'A站', type: 'openai-responses', base_url: 'https://a.com/v1', api_key: '***', api_key_fingerprint: 'key-1' },
  ];
  const [group] = groupProviders(providers);
  assert.equal(group.baseUrl, 'https://a.com/v1');
  assert.deepEqual(group.members.map((m) => m.id), ['a1', 'a1-responses', 'a1-anthropic', 'a2-anthropic']);
  assert.deepEqual(group.credentials.map((c) => c.key), ['key-1', 'key-2']);
  assert.deepEqual(group.credentials[0].members.map((m) => m.id), ['a1', 'a1-responses', 'a1-anthropic']);
});

test('missingTypes：按凭据子组计算，不能跨 key 借用协议', () => {
  const [group] = groupProviders([
    { id: 'a', type: 'openai-chat', base_url: 'u', api_key: '***', api_key_fingerprint: 'key-a' },
    { id: 'b', type: 'anthropic-messages', base_url: 'u', api_key: '***', api_key_fingerprint: 'key-b' },
  ]);
  assert.deepEqual(missingTypes(group.credentials[0]), ['openai-responses', 'anthropic-messages']);
  assert.deepEqual(missingTypes(group.credentials[1]), ['openai-chat', 'openai-responses']);
});

test('groupProviders 分组名：成员 name 完全一致时用 name', () => {
  const [group] = groupProviders([
    { id: 'a1', name: '稳定站 C', type: 'openai-chat', base_url: 'https://c.com/v1', api_key: 'k1' },
    { id: 'a2', name: '稳定站 C', type: 'openai-responses', base_url: 'https://c.com/v1', api_key: 'k1' },
  ]);
  assert.equal(group.name, '稳定站 C');
});

test('groupProviders 分组名：成员 name 不一致时退回 host，不取第一个成员的名字', () => {
  const [group] = groupProviders([
    { id: 'a1', name: '主入口', type: 'openai-chat', base_url: 'https://pie.com/v1', api_key: 'k1' },
    { id: 'a2', name: '低价入口', type: 'openai-chat', base_url: 'https://pie.com/v1', api_key: 'k1' },
  ]);
  assert.equal(group.name, 'pie.com');
});

test('groupProviders 分组名：多组凭据（同站不同 key）时退回 host', () => {
  const [group] = groupProviders([
    { id: 'a1', name: '便宜站 A', type: 'openai-chat', base_url: 'https://a.com/v1', api_key: '***', api_key_fingerprint: 'key-1' },
    { id: 'a2', name: '另一个 A', type: 'openai-responses', base_url: 'https://a.com/v1', api_key: '***', api_key_fingerprint: 'key-2' },
  ]);
  assert.equal(group.name, 'a.com');
  // 凭据层各自保留自己的 name
  assert.equal(group.credentials[0].name, '便宜站 A');
  assert.equal(group.credentials[1].name, '另一个 A');
});
