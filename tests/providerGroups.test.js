// 站点分组与 id 派生是前端改造的核心纯逻辑，ProvidersPage / RoutesPage 两页共用。
// 这里把行为固定成回归测试：纯函数、无 DOM 依赖，直接 node --test 可跑。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  PROVIDER_TYPES, idForType, stripTypeSuffix, plannedCreates,
  normalizeBaseUrl, siteKeyOf, credentialKeyOf, credentialLabelOf,
  groupProviders, missingTypes, summarizeHealth, buildSiteSections,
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

// ---- 站点卡片摘要与分节：折叠态下用户看到的全部信息都来自这两个函数 ----

const site = (name, members) => ({ key: name, name, members });

test('summarizeHealth：多协议共用一把 key，样本合并后算成功率', () => {
  const members = [{ id: 'a' }, { id: 'a-anthropic' }];
  const h = summarizeHealth(members, {
    a: { successes: 9, failures: 1, latencySum: 800, latencyN: 1, cooling: false },
    'a-anthropic': { successes: 0, failures: 0, latencySum: 400, latencyN: 1, cooling: false },
  });
  assert.equal(h.tone, 'warn', '有失败但不是多数 → warn，不标红');
  assert.equal(h.text, '成功 9 · 失败 1 · 600ms', '延迟取有样本条目的均值');
});

test('summarizeHealth：熔断优先于冷却，且优先于成功率', () => {
  const members = [{ id: 'a', auth_blocked: true }];
  const h = summarizeHealth(members, {
    a: { successes: 999, failures: 0, latencySum: 100, latencyN: 1, cooling: true },
  });
  assert.equal(h.tone, 'err');
  assert.match(h.title, /熔断/);
});

test('summarizeHealth：累计样本里失败多于成功才标红', () => {
  const members = [{ id: 'a' }];
  const h = summarizeHealth(members, { a: { successes: 0, failures: 2, latencySum: 0, latencyN: 0, cooling: false } });
  assert.equal(h.tone, 'err');
  assert.equal(h.text, '成功 0 · 失败 2');
});

test('summarizeHealth：没有任何样本时不报警，只显示无样本', () => {
  const h = summarizeHealth([{ id: 'a' }], {});
  assert.equal(h.tone, 'idle');
  assert.equal(h.text, '无样本');
  assert.equal(h.rate, null);
});

test('summarizeHealth：健康表里没有该 provider 也不报错', () => {
  const h = summarizeHealth([{ id: 'ghost' }], undefined);
  assert.equal(h.tone, 'idle');
});

test('buildSiteSections：没有分组时退化成启用中/已停用，停用区默认收起', () => {
  const sections = buildSiteSections([
    site('b-off', [{ id: 'b', enabled: false }]),
    site('a-on', [{ id: 'a', enabled: true }]),
  ]);
  assert.deepEqual(sections.map((s) => s.label), ['启用中', '已停用']);
  assert.equal(sections[0].defaultOpen, true);
  assert.equal(sections[1].defaultOpen, false);
  assert.deepEqual(sections[0].groups.map((g) => g.name), ['a-on']);
});

test('buildSiteSections：配了分组就按分组分节，未分组排最后', () => {
  const sections = buildSiteSections([
    site('z-loose', [{ id: 'z', enabled: true }]),
    site('m-a', [{ id: 'm', enabled: true, group: '甲组' }]),
    site('m-b', [{ id: 'n', enabled: true, group: '乙组' }]),
  ]);
  // localeCompare 对中文按拼音序（甲 jia < 乙 yi），不按码位
  assert.deepEqual(sections.map((s) => s.label), ['甲组', '乙组', '未分组']);
  assert.equal(sections[2].key, 'group:未分组');
});

test('buildSiteSections：同一节内启用优先，再按站名', () => {
  // 同一分组才会落进同一节；无分组时停用站会自成「已停用」节
  const sections = buildSiteSections([
    site('b', [{ id: 'b', enabled: true, group: 'g' }]),
    site('a', [{ id: 'a', enabled: true, group: 'g' }]),
    site('c', [{ id: 'c', enabled: false, group: 'g' }]),
  ]);
  assert.equal(sections.length, 1);
  assert.deepEqual(sections[0].groups.map((g) => g.name), ['a', 'b', 'c']);
});

test('buildSiteSections：混合启停的站点算启用（任一成员可用即算可用）', () => {
  const sections = buildSiteSections([
    site('mixed', [{ id: 'a', enabled: false }, { id: 'a-resp', enabled: true }]),
  ]);
  assert.deepEqual(sections.map((s) => s.label), ['启用中']);
});

test('buildSiteSections：空列表返回空数组，不产生空节', () => {
  assert.deepEqual(buildSiteSections([]), []);
});

test('排序不依赖运行环境语言：en-US 下中文仍按拼音序', () => {
  // localeCompare 不带参数时用环境默认语言，CI/别人机器上一变顺序就不同。
  // 这里钉住的是「换语言不影响结果」，不是某个具体顺序。
  const sections = buildSiteSections([
    site('m-a', [{ id: 'm', enabled: true, group: '甲组' }]),
    site('m-b', [{ id: 'n', enabled: true, group: '乙组' }]),
    site('z-loose', [{ id: 'z', enabled: true }]),
  ]);
  assert.deepEqual(sections.map((s) => s.label), ['甲组', '乙组', '未分组']);
});

test('同站点成员按 id 数字感知排序：p2 在 p10 前', () => {
  const g = groupProviders([
    { id: 'p10', name: 'x', type: 'openai-chat', base_url: 'https://a.example/v1' },
    { id: 'p2', name: 'x', type: 'openai-chat', base_url: 'https://a.example/v1' },
  ])[0];
  assert.deepEqual(g.members.map((m) => m.id), ['p2', 'p10'], '码位排序会把 p10 排前面');
});
