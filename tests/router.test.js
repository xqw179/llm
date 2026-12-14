import test from 'node:test';
import assert from 'node:assert/strict';
import { HealthStore } from '../server/src/core/health.js';
import { pickCandidates, previewRoute, routePreview, previewCandidates, upstreamRequestPath } from '../server/src/core/router.js';

const providers = [
  { id: 'alpha', name: 'Alpha', enabled: true, type: 'openai-chat' },
  { id: 'beta', name: 'Beta', enabled: true, type: 'openai-chat' },
  { id: 'gamma', name: 'Gamma', enabled: true, type: 'openai-chat' },
];
const routes = {
  m: [
    { provider_id: 'alpha', priority: 1 },
    { provider_id: 'beta', priority: 2 },
    { provider_id: 'gamma', priority: 3 },
  ],
};
const cfg = (extra = {}) => ({ gateway: { ...extra }, providers, routes });

test('priority 模式：严格按 priority 升序返回全部候选', () => {
  const h = new HealthStore({ now: () => 1000 });
  const got = pickCandidates(cfg(), h, 'm');
  assert.deepEqual(got.map((x) => x.provider.id), ['alpha', 'beta', 'gamma']);
  assert.equal(got.length, 3);
});

test('priority 模式：同优先级按 weight 加权抽样，分布大致符合权重比', () => {
  const h = new HealthStore({ now: () => 1000 });
  const weightedCfg = {
    gateway: { routing_strategy: 'priority' },
    providers,
    routes: { m: [
      { provider_id: 'alpha', priority: 1, weight: 9 },
      { provider_id: 'beta', priority: 1, weight: 1 },
    ] },
  };
  const counts = { alpha: 0, beta: 0 };
  for (let i = 0; i < 200; i++) {
    const got = pickCandidates(weightedCfg, h, 'm');
    counts[got[0].provider.id] += 1;
  }
  // 200 次抽样下 9:1 期望约 180/20，允许较宽统计波动
  assert.ok(counts.alpha > counts.beta, '权重大的应更常排在首位');
  assert.ok(counts.alpha > 120, `alpha 应占多数，实际 ${JSON.stringify(counts)}`);
  // 两个候选都在序列里，故障转移顺序完整
  assert.deepEqual(pickCandidates(weightedCfg, h, 'm').map((x) => x.provider.id).sort(), ['alpha', 'beta']);
});

test('priority 模式：weight 配 0 或负数时兜底成 1，候选仍全部可用', () => {
  const h = new HealthStore({ now: () => 1000 });
  const badWeightCfg = {
    gateway: { routing_strategy: 'priority' },
    providers,
    routes: { m: [
      { provider_id: 'alpha', priority: 1, weight: 0 },
      { provider_id: 'beta', priority: 1, weight: -3 },
    ] },
  };
  const ids = new Set();
  for (let i = 0; i < 50; i++) {
    for (const c of pickCandidates(badWeightCfg, h, 'm')) ids.add(c.provider.id);
  }
  assert.ok(ids.has('alpha') && ids.has('beta'), '权重非法时两个候选都应留在序列里');
});

test('adaptive 模式：priority 不参与加权求和，实测延迟差异主导排序', () => {
  const h = new HealthStore({ now: () => 1000 });
  // 三个候选都给样本，避免冷启动兜底（无样本的候选会被强制提前探索）
  h.recordSuccess('alpha', 'm', { duration_ms: 1000 });
  h.recordSuccess('beta', 'm', { duration_ms: 10 });
  h.recordSuccess('gamma', 'm', { duration_ms: 500 });
  const got = pickCandidates(cfg({ routing_strategy: 'adaptive' }), h, 'm');
  // alpha priority=1 但慢 100 倍，adaptive 下最快的 beta 应排首位
  assert.equal(got[0].provider.id, 'beta');
});

test('priority 模式：返回值携带 provider、route、upstreamModel', () => {
  const h = new HealthStore({ now: () => 1000 });
  const got = pickCandidates(cfg(), h, 'm');
  assert.equal(got[0].provider.id, 'alpha');
  assert.equal(got[0].route.priority, 1);
  assert.equal(got[0].upstreamModel, 'm');
  assert.equal(got[0].route.provider_id, 'alpha');
});

test('priority 相同时按 provider id 字母序兜底（确定性）', () => {
  const shuffled = {
    gateway: {},
    providers: [
      { id: 'zeta', enabled: true, type: 'openai-chat' },
      { id: 'ada', enabled: true, type: 'openai-chat' },
      { id: 'mid', enabled: true, type: 'openai-chat' },
    ],
    routes: { m: [
      { provider_id: 'zeta', priority: 1 },
      { provider_id: 'ada', priority: 1 },
      { provider_id: 'mid', priority: 1 },
    ] },
  };
  const h = new HealthStore({ now: () => 1000 });
  assert.deepEqual(pickCandidates(shuffled, h, 'm').map((x) => x.provider.id), ['ada', 'mid', 'zeta']);
});

test('priority 缺失时默认为 999（排在有 priority 的条目之后）', () => {
  const c = {
    gateway: {},
    providers: [
      { id: 'p1', enabled: true, type: 'openai-chat' },
      { id: 'p2', enabled: true, type: 'openai-chat' },
    ],
    routes: { m: [{ provider_id: 'p2' }, { provider_id: 'p1', priority: 5 }] },
  };
  const h = new HealthStore({ now: () => 1000 });
  assert.deepEqual(pickCandidates(c, h, 'm').map((x) => x.provider.id), ['p1', 'p2']);
});

test('禁用条目被跳过：route.enabled === false', () => {
  const c = {
    gateway: {},
    providers,
    routes: { m: [
      { provider_id: 'alpha', priority: 1, enabled: false },
      { provider_id: 'beta', priority: 2 },
    ] },
  };
  const h = new HealthStore({ now: () => 1000 });
  assert.deepEqual(pickCandidates(c, h, 'm').map((x) => x.provider.id), ['beta']);
});

test('禁用条目被跳过：provider.enabled === false', () => {
  const c = {
    gateway: {},
    providers: [
      { id: 'alpha', enabled: false, type: 'openai-chat' },
      { id: 'beta', enabled: true, type: 'openai-chat' },
    ],
    routes: { m: [
      { provider_id: 'alpha', priority: 1 },
      { provider_id: 'beta', priority: 2 },
    ] },
  };
  const h = new HealthStore({ now: () => 1000 });
  assert.deepEqual(pickCandidates(c, h, 'm').map((x) => x.provider.id), ['beta']);
});

test('route 引用的 provider 不存在时被跳过', () => {
  const c = {
    gateway: {},
    providers: [{ id: 'beta', enabled: true, type: 'openai-chat' }],
    routes: { m: [
      { provider_id: 'ghost', priority: 1 },
      { provider_id: 'beta', priority: 2 },
    ] },
  };
  const h = new HealthStore({ now: () => 1000 });
  assert.deepEqual(pickCandidates(c, h, 'm').map((x) => x.provider.id), ['beta']);
});

test('provider 不存在且没有其他候选时返回空数组', () => {
  const c = { gateway: {}, providers: [], routes: { m: [{ provider_id: 'ghost', priority: 1 }] } };
  const h = new HealthStore({ now: () => 1000 });
  assert.deepEqual(pickCandidates(c, h, 'm'), []);
});

test('模型没有配置任何 route 时返回空数组', () => {
  const h = new HealthStore({ now: () => 1000 });
  assert.deepEqual(pickCandidates(cfg(), h, 'nope'), []);
});

test('route 条目去重：同一 provider 出现多次只保留第一个', () => {
  const c = {
    gateway: {},
    providers: [
      { id: 'a', enabled: true, type: 'openai-chat' },
      { id: 'b', enabled: true, type: 'openai-chat' },
    ],
    routes: { m: [
      { provider_id: 'a', priority: 1 },
      { provider_id: 'a', priority: 2 },
      { provider_id: 'b', priority: 3 },
    ] },
  };
  const h = new HealthStore({ now: () => 1000 });
  assert.deepEqual(pickCandidates(c, h, 'm').map((x) => x.provider.id), ['a', 'b']);
});

test('route 非 route 非数组、null、空对象都返回空数组', () => {
  const h = new HealthStore({ now: () => 1000 });
  assert.deepEqual(pickCandidates({ gateway: {}, providers: [], routes: { m: null } }, h, 'm'), []);
  assert.deepEqual(pickCandidates({ gateway: {}, providers: [], routes: { m: {} } }, h, 'm'), []);
  assert.deepEqual(pickCandidates({ gateway: {}, providers: [], routes: {} }, h, 'm'), []);
  assert.deepEqual(pickCandidates({ gateway: {}, providers: [], routes: null }, h, 'm'), []);
});

test('route 条目去重：只去掉同 provider + 同 upstream_model 的完全重复条目', () => {
  const c = {
    gateway: {},
    providers: [{ id: 'a', enabled: true, type: 'openai-chat' }],
    routes: { m: [
      { provider_id: 'a', priority: 1, upstream_model: 'model-a' },
      { provider_id: 'a', priority: 2, upstream_model: 'model-b' },
      { provider_id: 'a', priority: 3, upstream_model: 'model-a' },
    ] },
  };
  const h = new HealthStore({ now: () => 1000 });
  const candidates = pickCandidates(c, h, 'm');
  assert.equal(candidates.length, 2);
  assert.deepEqual(candidates.map((x) => x.upstreamModel), ['model-a', 'model-b']);
  const preview = previewRoute(c, h, 'm', 1000).candidates;
  assert.equal(preview.length, 2);
  assert.equal(preview.filter((x) => x.selected).length, 1);
  assert.deepEqual(preview.map((x) => x.rank), [1, 2]);
});

test('previewRoute：同 provider 不同 upstream 的 available / stats / selected 独立', () => {
  const c = {
    gateway: { routing_strategy: 'priority' },
    providers: [{ id: 'p', enabled: true, type: 'openai-chat' }],
    routes: { m: [
      { provider_id: 'p', priority: 1, upstream_model: 'model-a' },
      { provider_id: 'p', priority: 2, upstream_model: 'model-b' },
    ] },
  };
  const h = new HealthStore({ failureThreshold: 1, cooldownErrorMs: 10000, now: () => 1000 });
  h.recordFailure('p', 'm', 'network', {}, false, 'model-a');
  h.recordSuccess('p', 'm', { duration_ms: 20 }, 'model-b');
  const rows = previewRoute(c, h, 'm', 1000).candidates;
  assert.deepEqual(rows.map((x) => x.available), [false, true]);
  assert.deepEqual(rows.map((x) => x.failures), [1, 0]);
  assert.deepEqual(rows.map((x) => x.successes), [0, 1]);
  assert.deepEqual(rows.map((x) => x.selected), [false, true]);
});

test('route 条目为 null/undefined 时被过滤', () => {
  const c = {
    gateway: {},
    providers: [{ id: 'a', enabled: true, type: 'openai-chat' }],
    routes: { m: [null, undefined, { provider_id: 'a', priority: 5 }] },
  };
  const h = new HealthStore({ now: () => 1000 });
  assert.deepEqual(pickCandidates(c, h, 'm').map((x) => x.provider.id), ['a']);
});

test('priority 模式：冷却中的 provider 被排除，其余保持原顺序', () => {
  let now = 1000;
  const h = new HealthStore({ cooldownErrorMs: 100, failureThreshold: 1, now: () => now });
  h.recordFailure('alpha', 'm', 'network');
  assert.deepEqual(pickCandidates(cfg(), h, 'm').map((x) => x.provider.id), ['beta', 'gamma']);
  now = 2000;
  assert.deepEqual(pickCandidates(cfg(), h, 'm').map((x) => x.provider.id), ['alpha', 'beta', 'gamma'],
    '冷却到期后候选资格恢复');
});

test('豁免条目即使失败累积也留在候选里', () => {
  const h = new HealthStore({ cooldownErrorMs: 100, failureThreshold: 1, now: () => 1000 });
  h.recordFailure('alpha', 'm', 'network', {}, true);
  assert.equal(h.isAvailable('alpha', 'm'), true);
  assert.deepEqual(pickCandidates(cfg(), h, 'm').map((x) => x.provider.id), ['alpha', 'beta', 'gamma']);
});

test('全部候选都在冷却中：返回最早恢复的那一个，且标记 available:false', () => {
  let now = 1000;
  const h = new HealthStore({ cooldownErrorMs: 1000, failureThreshold: 1, now: () => now });
  h.recordFailure('alpha', 'm', 'network');
  now = 1500;
  h.recordFailure('beta', 'm', 'network');
  now = 2000;
  h.recordFailure('gamma', 'm', 'network');
  // 查询时刻必须早于最早的冷却截止（alpha=2000），三者才都在冷却中
  const got = pickCandidates(cfg(), h, 'm', 1800);
  assert.equal(got.length, 1);
  assert.equal(got[0].provider.id, 'alpha', 'alpha 冷却截止最早，是唯一候选');
  assert.equal(got[0].available, false);
  assert.equal(got[0].safety_score, 0);
  assert.match(got[0].selection_reason, /冷却/);
});

test('全部冷却时若 cooldown_until 相同，按 priority 再按 id 兜底', () => {
  const h = new HealthStore({ cooldownErrorMs: 1000, failureThreshold: 1, now: () => 1000 });
  h.recordFailure('alpha', 'm', 'network');
  h.recordFailure('beta', 'm', 'network');
  h.recordFailure('gamma', 'm', 'network');
  const got = pickCandidates(cfg(), h, 'm', 1500);
  assert.equal(got.length, 1);
  assert.equal(got[0].provider.id, 'alpha', '同时冷却时 priority 最小者优先');
});

test('health 参数为 null/undefined 时不抛错（健壮性）', () => {
  const c = { gateway: {}, providers, routes };
  assert.deepEqual(pickCandidates(c, null, 'm').map((x) => x.provider.id), ['alpha', 'beta', 'gamma']);
  assert.deepEqual(pickCandidates(c, undefined, 'm').map((x) => x.provider.id), ['alpha', 'beta', 'gamma']);
});

test('cfg 为空对象时返回空数组（健壮性）', () => {
  assert.deepEqual(pickCandidates({}, new HealthStore(), 'm'), []);
});

test('upstreamModel：route 的 upstream_model 覆盖请求模型名', () => {
  const c = {
    gateway: {},
    providers: [{ id: 'a', enabled: true, type: 'openai-chat' }],
    routes: { m: [{ provider_id: 'a', priority: 1, upstream_model: 'gpt-4o-mini-2024-07-18' }] },
  };
  const h = new HealthStore({ now: () => 1000 });
  const got = pickCandidates(c, h, 'm');
  assert.equal(got[0].upstreamModel, 'gpt-4o-mini-2024-07-18');
});

test('adaptive 模式：可用候选为空时也走冷却兜底逻辑', () => {
  let now = 1000;
  const h = new HealthStore({ cooldownErrorMs: 1000, failureThreshold: 1, now: () => now });
  h.recordFailure('alpha', 'm', 'network');
  now = 1200;
  h.recordFailure('beta', 'm', 'network');
  now = 1400;
  h.recordFailure('gamma', 'm', 'network');
  const got = pickCandidates(cfg({ routing_strategy: 'adaptive' }), h, 'm', now);
  assert.equal(got.length, 1);
  assert.equal(got[0].provider.id, 'alpha');
  assert.equal(got[0].available, false);
});

test('adaptive 模式：priority 仍是冷启动期的排序依据', () => {
  const h = new HealthStore({ now: () => 1000 });
  const got = pickCandidates(cfg({ routing_strategy: 'adaptive' }), h, 'm');
  assert.equal(got[0].provider.id, 'alpha');
  assert.match(got[0].selection_reason, /冷启动/);
  for (const c of got) assert.equal(typeof c.score, 'number');
});

test('previewRoute：候选顺序、selected 标记与 pickCandidates 一致', () => {
  const h = new HealthStore({ now: () => 1000 });
  const preview = previewRoute(cfg(), h, 'm');
  assert.equal(preview.model, 'm');
  assert.equal(preview.strategy, 'priority');
  assert.equal(preview.candidates.length, 3);
  assert.deepEqual(preview.candidates.map((x) => x.provider_id), ['alpha', 'beta', 'gamma']);
  assert.equal(preview.candidates[0].selected, true);
  assert.equal(preview.candidates[0].rank, 1);
  assert.equal(preview.candidates[1].selected, false);
  assert.equal(preview.candidates[1].rank, 2);
  const picked = pickCandidates(cfg(), h, 'm');
  assert.equal(preview.candidates.find((x) => x.selected).provider_id, picked[0].provider.id);
});

test('previewRoute：rank 为 null 表示不在可用候选中', () => {
  const h = new HealthStore({ cooldownErrorMs: 100, failureThreshold: 1, now: () => 1000 });
  h.recordFailure('alpha', 'm', 'network');
  const preview = previewRoute(cfg(), h, 'm', 1000);
  const alpha = preview.candidates.find((x) => x.provider_id === 'alpha');
  assert.equal(alpha.available, false);
  assert.equal(alpha.rank, null);
  assert.equal(alpha.selected, false);
  assert.equal(preview.candidates.find((x) => x.selected).provider_id, 'beta');
});

test('previewRoute：全冷却时 selected 落在最早恢复者', () => {
  let now = 1000;
  const h = new HealthStore({ cooldownErrorMs: 1000, failureThreshold: 1, now: () => now });
  h.recordFailure('alpha', 'm', 'network');
  now = 1300;
  h.recordFailure('beta', 'm', 'network');
  now = 1600;
  h.recordFailure('gamma', 'm', 'network');
  const preview = previewRoute(cfg(), h, 'm', now);
  const selected = preview.candidates.filter((x) => x.selected);
  assert.equal(selected.length, 1);
  assert.equal(selected[0].provider_id, 'alpha');
  assert.equal(selected[0].available, false);
});

test('previewRoute：adaptive 模式下 selected 的 rank 为 1', () => {
  const h = new HealthStore({ now: () => 1000 });
  const preview = previewRoute(cfg({ routing_strategy: 'adaptive' }), h, 'm');
  const selected = preview.candidates.find((x) => x.selected);
  assert.equal(selected.rank, 1);
  assert.deepEqual(preview.candidates.map((x) => x.provider_id), ['alpha', 'beta', 'gamma']);
});

test('previewRoute：routePreview / previewCandidates 是同一函数的别名', () => {
  assert.equal(routePreview, previewRoute);
  assert.equal(previewCandidates, previewRoute);
});

test('previewRoute：模型不存在时返回空候选且不抛错', () => {
  const h = new HealthStore({ now: () => 1000 });
  const preview = previewRoute(cfg(), h, 'nope');
  assert.deepEqual(preview.candidates, []);
  assert.equal(preview.model, 'nope');
});

test('upstreamRequestPath：各 provider 类型拼接对应路径', () => {
  assert.equal(upstreamRequestPath({ type: 'openai-chat', base_url: 'https://a.com/v1' }),
    'https://a.com/v1/chat/completions');
  assert.equal(upstreamRequestPath({ type: 'openai-responses', base_url: 'https://a.com/v1' }),
    'https://a.com/v1/responses');
  assert.equal(upstreamRequestPath({ type: 'anthropic-messages', base_url: 'https://a.com/v1' }),
    'https://a.com/v1/messages');
  assert.equal(upstreamRequestPath({ type: 'anthropic-messages', base_url: 'https://a.com' }),
    'https://a.com/v1/messages');
});

test('upstreamRequestPath：base_url 尾部斜杠被清理', () => {
  assert.equal(upstreamRequestPath({ type: 'openai-chat', base_url: 'https://a.com/v1///' }),
    'https://a.com/v1/chat/completions');
  assert.equal(upstreamRequestPath({ type: 'openai-chat', base_url: 'https://a.com/v1/' }),
    'https://a.com/v1/chat/completions');
});

test('upstreamRequestPath：自定义 paths 覆盖默认路径', () => {
  assert.equal(upstreamRequestPath({
    type: 'openai-chat', base_url: 'https://a.com', paths: { chat: '/v2/chat' },
  }), 'https://a.com/v2/chat');
  assert.equal(upstreamRequestPath({
    type: 'openai-responses', base_url: 'https://a.com', paths: { responses: '/v2/responses' },
  }), 'https://a.com/v2/responses');
  assert.equal(upstreamRequestPath({
    type: 'anthropic-messages', base_url: 'https://a.com', paths: { messages: '/v2/messages' },
  }), 'https://a.com/v2/messages');
});

test('upstreamRequestPath：未知 provider type 抛错', () => {
  assert.throws(() => upstreamRequestPath({ type: 'mystery', base_url: 'https://a.com' }),
    /未知 provider type: mystery/);
  assert.throws(() => upstreamRequestPath({}), /未知 provider type: undefined/);
});

test('upstreamRequestPath：base_url 为空时只返回路径', () => {
  assert.equal(upstreamRequestPath({ type: 'openai-chat', base_url: '' }), '/chat/completions');
});

test('routing_strategy 默认为 priority，未知策略也按 priority 处理', () => {
  const h = new HealthStore({ now: () => 1000 });
  for (const strategy of [undefined, 'priority', 'random', 'round-robin', '']) {
    const got = pickCandidates(cfg({ routing_strategy: strategy }), h, 'm');
    assert.deepEqual(got.map((x) => x.provider.id), ['alpha', 'beta', 'gamma'],
      `strategy=${JSON.stringify(strategy)} 应按 priority 排序`);
  }
});

test('routing profile 只接受白名单值，其余回退 balanced', () => {
  const h = new HealthStore({ now: () => 1000 });
  for (const profile of ['balanced', 'reliability', 'latency', 'cost']) {
    const preview = previewRoute(cfg({ routing_strategy: 'adaptive', routing_profile: profile }), h, 'm');
    assert.equal(preview.profile, profile);
  }
  for (const profile of ['fast', 'cheap', 'RANDOM', '', undefined]) {
    const preview = previewRoute(cfg({ routing_strategy: 'adaptive', routing_profile: profile }), h, 'm');
    assert.equal(preview.profile, 'balanced', `非法 profile ${JSON.stringify(profile)} 必须回退 balanced`);
  }
});

test('explorationInterval 只接受整数，其余回退 20', () => {
  const h = new HealthStore({ now: () => 1000 });
  for (const interval of [2, 5, 100]) {
    const got = pickCandidates(cfg({
      routing_strategy: 'adaptive', routing_exploration_interval: interval,
    }), h, 'm');
    assert.ok(got.length === 3);
  }
  for (const interval of [1.5, 'abc', null, undefined]) {
    const got = pickCandidates(cfg({
      routing_strategy: 'adaptive', routing_exploration_interval: interval,
    }), h, 'm');
    assert.deepEqual(got.map((x) => x.provider.id), ['alpha', 'beta', 'gamma']);
  }
});

test('now 参数显式传入时覆盖 health 注入时钟', () => {
  let now = 1000;
  const h = new HealthStore({ cooldownErrorMs: 100, failureThreshold: 1, now: () => now });
  h.recordFailure('alpha', 'm', 'network');
  now = 5000;
  // health 内部时钟已过期，但显式传入旧时间仍按旧时间判定可用性
  assert.deepEqual(pickCandidates(cfg(), h, 'm', 1050).map((x) => x.provider.id), ['beta', 'gamma']);
  assert.deepEqual(pickCandidates(cfg(), h, 'm', 2000).map((x) => x.provider.id), ['alpha', 'beta', 'gamma']);
});

test('now 参数非有限数时回退到 health 注入时钟', () => {
  const h = new HealthStore({ cooldownErrorMs: 100, failureThreshold: 1, now: () => 1050 });
  h.recordFailure('alpha', 'm', 'network', {}, false);
  assert.deepEqual(pickCandidates(cfg(), h, 'm', NaN).map((x) => x.provider.id), ['beta', 'gamma']);
  assert.deepEqual(pickCandidates(cfg(), h, 'm', undefined).map((x) => x.provider.id), ['beta', 'gamma']);
});

test('同一模型下不同 provider 的健康状态互不影响', () => {
  const h = new HealthStore({ cooldownErrorMs: 100, failureThreshold: 1, now: () => 1000 });
  h.recordFailure('beta', 'm', 'network');
  const got = pickCandidates(cfg(), h, 'm');
  assert.deepEqual(got.map((x) => x.provider.id), ['alpha', 'gamma']);
  // alpha 也在别的模型上失败过，不影响 m 的候选资格
  h.recordFailure('alpha', 'other-model', 'network');
  assert.deepEqual(pickCandidates(cfg(), h, 'm').map((x) => x.provider.id), ['alpha', 'gamma']);
});

test('provider 级禁用对整个模型生效', () => {
  const c = {
    gateway: {},
    providers: [
      { id: 'alpha', enabled: false, type: 'openai-chat' },
      { id: 'beta', enabled: true, type: 'openai-chat' },
      { id: 'gamma', enabled: true, type: 'openai-chat' },
    ],
    routes: {
      m: [
        { provider_id: 'alpha', priority: 1 },
        { provider_id: 'beta', priority: 2 },
      ],
      n: [
        { provider_id: 'alpha', priority: 1 },
        { provider_id: 'gamma', priority: 2 },
      ],
    },
  };
  const h = new HealthStore({ now: () => 1000 });
  assert.deepEqual(pickCandidates(c, h, 'm').map((x) => x.provider.id), ['beta']);
  assert.deepEqual(pickCandidates(c, h, 'n').map((x) => x.provider.id), ['gamma']);
});

test('previewRoute 的 candidates 覆盖全部候选（含不可用项）', () => {
  const h = new HealthStore({ cooldownErrorMs: 100, failureThreshold: 1, now: () => 1000 });
  h.recordFailure('beta', 'm', 'network');
  const preview = previewRoute(cfg(), h, 'm', 1000);
  assert.deepEqual(preview.candidates.map((x) => x.provider_id), ['alpha', 'beta', 'gamma']);
  assert.deepEqual(preview.candidates.map((x) => x.available), [true, false, true]);
});

test('previewRoute 不携带凭据类字段', () => {
  const c = {
    gateway: {},
    providers: [
      { id: 'alpha', enabled: true, type: 'openai-chat', api_key: 'sk-secret', base_url: 'https://secret.example' },
    ],
    routes: { m: [{ provider_id: 'alpha', priority: 1 }] },
  };
  const h = new HealthStore({ now: () => 1000 });
  const text = JSON.stringify(previewRoute(c, h, 'm'));
  assert.equal(text.includes('sk-secret'), false);
  assert.equal(text.includes('secret.example'), false);
});
