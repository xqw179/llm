// 站点分组与 id 派生是前端改造的核心纯逻辑，ProvidersPage / RoutesPage 两页共用。
// 这里把行为固定成回归测试：纯函数、无 DOM 依赖，直接 node --test 可跑。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  PROVIDER_TYPES, idForType, stripTypeSuffix, plannedCreates,
  siteKeyOf, groupProviders, missingTypes,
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

test('siteKeyOf：同 base_url + 同 key 同站，换 key 或换地址不同站', () => {
  const p = (over) => ({ base_url: 'https://a.com/v1', api_key: 'sk-1', ...over });
  assert.equal(siteKeyOf(p()), siteKeyOf(p()));
  assert.notEqual(siteKeyOf(p({ api_key: 'sk-2' })), siteKeyOf(p()));
  assert.notEqual(siteKeyOf(p({ base_url: 'https://b.com/v1' })), siteKeyOf(p()));
});

test('groupProviders：按站点归组、组内按协议序、组名取第一条 name 空则回落 id', () => {
  const providers = [
    { id: 'b-anthropic', name: 'B站', type: 'anthropic-messages', base_url: 'https://b.com', api_key: 'k2' },
    { id: 'a', name: '', type: 'openai-chat', base_url: 'https://a.com', api_key: 'k1' },
    { id: 'a-anthropic', name: 'A站', type: 'anthropic-messages', base_url: 'https://a.com', api_key: 'k1' },
    { id: 'a-responses', name: 'A站', type: 'openai-responses', base_url: 'https://a.com', api_key: 'k1' },
  ];
  const groups = groupProviders(providers);
  assert.equal(groups.length, 2);
  // 组序即输入首现顺序（Map 保序）：b 站在输入里先出现，所以排第一
  const [gB, gA] = groups;
  assert.equal(gA.name, 'a'); // 组内第一条 name 为空，回落到 id
  assert.deepEqual(gA.members.map((m) => m.id), ['a', 'a-responses', 'a-anthropic']);
  assert.equal(gB.name, 'B站');
  assert.deepEqual(gB.members.map((m) => m.id), ['b-anthropic']);
});

test('missingTypes：组内已有类型的差集，按 PROVIDER_TYPES 顺序', () => {
  const g = groupProviders([
    { id: 'a', type: 'openai-chat', base_url: 'u', api_key: 'k' },
    { id: 'a-anthropic', type: 'anthropic-messages', base_url: 'u', api_key: 'k' },
  ])[0];
  assert.deepEqual(missingTypes(g), ['openai-responses']);
  const full = groupProviders(PROVIDER_TYPES.map((t, i) => ({
    id: `p${i}`, type: t, base_url: 'u', api_key: 'k',
  })))[0];
  assert.deepEqual(missingTypes(full), []);
});
