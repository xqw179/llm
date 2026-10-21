import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  humanizeScanError, summarizeSites, keyShareHints, keyShareGroups, groupFailedSites,
  splitAddable, groupBySource, filterByKeyword, splitFailedByImpact,
} from '../ui/src/scanSummary.js';

const P = (id, extra = {}) => ({ id, enabled: true, api_key_fingerprint: id, ...extra });

test('humanizeScanError：类型 + HTTP 码换成中文，未知类型原样返回', () => {
  assert.equal(humanizeScanError('auth_failed (HTTP 401)'), '鉴权失败 401');
  assert.equal(humanizeScanError('cloudflare_block (HTTP 403)'), '被 Cloudflare 挡 403');
  assert.equal(humanizeScanError('network'), '网络不可达');
  assert.equal(humanizeScanError(''), '获取不到');
  assert.equal(humanizeScanError(undefined), '获取不到');
  // 未收录的类型不静默吞掉
  assert.equal(humanizeScanError('weird_thing (HTTP 500)'), 'weird_thing 500');
  assert.equal(humanizeScanError('供应商中文报错'), '供应商中文报错');
});

test('summarizeSites：失败置顶排序、可用按模型数降序、未启用只计数', () => {
  const providers = [P('a'), P('b'), P('c'), P('d'), P('off', { enabled: false })];
  const scanById = {
    a: { status: 'ok', models: ['m1'] },
    b: { status: 'ok', models: ['m1', 'm2', 'm3'] },
    c: { status: 'fail', error: 'auth_failed (HTTP 401)' },
    d: { status: 'loading' },
  };
  const s = summarizeSites(providers, scanById);
  assert.equal(s.total, 5);
  assert.equal(s.enabled, 4);
  assert.equal(s.failCount, 1);
  assert.equal(s.okCount, 2);
  assert.equal(s.pendingCount, 1);
  assert.equal(s.offCount, 1);
  // b 模型更多，排在 a 前面
  assert.deepEqual(s.ok.map((e) => e.provider.id), ['b', 'a']);
  assert.equal(s.failed[0].label, '鉴权失败 401');
  // 去重后的上游模型数，不是各站数量之和
  assert.equal(s.modelCount, 3);
});

test('summarizeSites：空 providers 不炸', () => {
  const s = summarizeSites([], {});
  assert.equal(s.total, 0);
  assert.equal(s.modelCount, 0);
  assert.deepEqual(s.ok, []);
});

test('keyShareHints：同 key 全失败判成 key 失效，部分成功判成端点问题', () => {
  const providers = [
    P('zc-1', { api_key_fingerprint: 'fpA' }),
    P('zc-2', { api_key_fingerprint: 'fpA' }),
    P('zc-3', { api_key_fingerprint: 'fpA' }),
    P('at-1', { api_key_fingerprint: 'fpB' }),
    P('at-2', { api_key_fingerprint: 'fpB' }),
    P('solo', { api_key_fingerprint: 'fpC' }),
  ];
  const scanById = {
    'zc-1': { status: 'fail', error: 'auth_failed (HTTP 401)' },
    'zc-2': { status: 'fail', error: 'auth_failed (HTTP 401)' },
    'zc-3': { status: 'fail', error: 'auth_failed (HTTP 401)' },
    'at-1': { status: 'fail', error: 'auth_failed (HTTP 401)' },
    'at-2': { status: 'ok', models: ['x'] },
    solo: { status: 'fail', error: 'network' },
  };
  const hints = keyShareHints(providers, scanById);
  assert.equal(hints.get('zc-1'), '同 key 的 3 个端点全失败，多半是 key 失效');
  assert.equal(hints.get('at-1'), '同 key 有 1 个端点正常，问题在本端点');
  // 独占一把 key 的站点不给结论
  assert.equal(hints.has('solo'), false);
  // 成功的站点不进表
  assert.equal(hints.has('at-2'), false);
});

test('keyShareHints：没有指纹的站点跳过（旧配置可能没有）', () => {
  const providers = [
    { id: 'x', enabled: true },
    { id: 'y', enabled: true },
  ];
  const scanById = { x: { status: 'fail', error: 'auth_failed' }, y: { status: 'fail', error: 'auth_failed' } };
  assert.equal(keyShareHints(providers, scanById).size, 0);
});

test('groupFailedSites：同 key 的多个失败并成一行，独立站点各自成行', () => {
  const providers = [
    P('zc-1', { api_key_fingerprint: 'fpA', type: 'openai-chat' }),
    P('zc-2', { api_key_fingerprint: 'fpA', type: 'anthropic-messages' }),
    P('zc-3', { api_key_fingerprint: 'fpA', type: 'openai-responses' }),
    P('solo', { api_key_fingerprint: 'fpB', type: 'openai-chat' }),
  ];
  const scanById = {
    'zc-1': { status: 'fail', error: 'auth_failed (HTTP 401)' },
    'zc-2': { status: 'fail', error: 'auth_failed (HTTP 401)' },
    'zc-3': { status: 'fail', error: 'auth_failed (HTTP 401)' },
    solo: { status: 'fail', error: 'network' },
  };
  const sites = summarizeSites(providers, scanById);
  const groups = groupFailedSites(sites.failed, keyShareGroups(providers, scanById));
  assert.equal(groups.length, 2);
  const merged = groups.find((g) => g.ids.length === 3);
  assert.deepEqual(merged.ids, ['zc-1', 'zc-2', 'zc-3']);
  assert.deepEqual(merged.types, ['openai-chat', 'anthropic-messages', 'openai-responses']);
  assert.equal(merged.label, '鉴权失败 401');
  assert.match(merged.hint, /全失败/);
  const single = groups.find((g) => g.ids.length === 1);
  assert.deepEqual(single.ids, ['solo']);
  // 独立站点没有同 key 证据，不带结论
  assert.equal(single.hint, null);
});

test('groupFailedSites：不同 key 但提示文案相同也不能合并', () => {
  // 两组都是「3 个端点全失败」，hint 字符串一样，必须按指纹区分
  const mk = (prefix) => [1, 2, 3].map((i) => P(`${prefix}-${i}`, { api_key_fingerprint: `fp-${prefix}` }));
  const providers = [...mk('a'), ...mk('b')];
  const scanById = Object.fromEntries(providers.map((p) => [p.id, { status: 'fail', error: 'auth_failed' }]));
  const sites = summarizeSites(providers, scanById);
  const groups = groupFailedSites(sites.failed, keyShareGroups(providers, scanById));
  assert.equal(groups.length, 2);
  assert.deepEqual(groups.map((g) => g.ids.length), [3, 3]);
});

test('splitAddable：按支持站点数拆成多站/单站两档', () => {
  const supportMap = {
    'multi-3': ['a', 'b', 'c'],
    'multi-2': ['a', 'b'],
    'solo-1': ['a'],
    'solo-2': ['b'],
  };
  const { multi, single } = splitAddable(['multi-3', 'multi-2', 'solo-1', 'solo-2'], supportMap);
  assert.deepEqual(multi.map((e) => e.model), ['multi-3', 'multi-2']);
  assert.deepEqual(single.map((e) => e.model), ['solo-1', 'solo-2']);
  assert.deepEqual(multi[0].sites, ['a', 'b', 'c']);
});

test('groupBySource：按来源站点分组并按数量降序', () => {
  const single = [
    { model: 'n1', sites: ['nvidia'] },
    { model: 'x1', sites: ['xc'] },
    { model: 'n2', sites: ['nvidia'] },
    { model: 'n3', sites: ['nvidia'] },
  ];
  const groups = groupBySource(single);
  assert.deepEqual(groups.map((g) => g.site), ['nvidia', 'xc']);
  assert.equal(groups[0].models.length, 3);
});

test('filterByKeyword：空关键词原样返回，忽略大小写', () => {
  const list = [{ model: 'DeepSeek-V4' }, { model: 'claude-opus-5' }];
  assert.equal(filterByKeyword(list, '  ').length, 2);
  assert.deepEqual(filterByKeyword(list, 'deep').map((e) => e.model), ['DeepSeek-V4']);
  assert.equal(filterByKeyword(list, 'zzz').length, 0);
});

test('splitFailedByImpact：挂了路由的才算「影响请求」', () => {
  const failed = [
    { provider: P('codex-local'), label: '网络不可达', error: 'network' },
    { provider: P('go'), label: '被 Cloudflare 挡 403', error: 'cloudflare_block' },
    { provider: P('zerocode'), label: '鉴权失败 403', error: 'auth_failed' },
  ];
  // codex-local 挂 5 条路由，另两个没挂
  const { impacting, catalogOnly, impactedRoutes } = splitFailedByImpact(failed, { 'codex-local': 5 });
  assert.deepEqual(impacting.map((i) => i.provider.id), ['codex-local']);
  assert.deepEqual(catalogOnly.map((i) => i.provider.id), ['go', 'zerocode']);
  assert.equal(impactedRoutes, 5);
  assert.equal(impacting[0].routeCount, 5);
});

test('splitFailedByImpact：没有路由信息时全部归到「仅目录」', () => {
  const failed = [{ provider: P('a'), label: '超时', error: 'timeout' }];
  const { impacting, catalogOnly, impactedRoutes } = splitFailedByImpact(failed);
  assert.equal(impacting.length, 0);
  assert.equal(catalogOnly.length, 1);
  assert.equal(impactedRoutes, 0);
});

test('splitFailedByImpact：多条路由累加，且不修改入参', () => {
  const failed = [
    { provider: P('hao'), label: '鉴权失败 403', error: 'auth_failed' },
    { provider: P('pie'), label: '鉴权失败 403', error: 'auth_failed' },
  ];
  const { impacting, impactedRoutes } = splitFailedByImpact(failed, { hao: 5, pie: 4 });
  assert.equal(impactedRoutes, 9);
  assert.equal(impacting.length, 2);
  assert.equal(failed[0].routeCount, undefined);
});
