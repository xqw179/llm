import test from 'node:test';
import assert from 'node:assert/strict';
import { HealthStore } from '../server/src/core/health.js';
import { pickCandidates, previewRoute } from '../server/src/core/router.js';

const providers = [
  { id: 'cheap', name: 'Cheap', enabled: true, type: 'openai-chat', api_key: 'do-not-preview' },
  { id: 'fast', name: 'Fast', enabled: true, type: 'openai-chat', headers: { Authorization: 'secret' } },
];
const routes = { m: [
  { provider_id: 'cheap', priority: 1, cost_usd: 0.01 },
  { provider_id: 'fast', priority: 2, cost_usd: 0.2 },
] };

function cfg(profile, extra = {}) {
  return { gateway: { routing_strategy: 'adaptive', routing_profile: profile, ...extra }, providers, routes };
}

test('adaptive profiles：reliability/latency/cost 按各自观测目标排序', () => {
  const h = new HealthStore({ now: () => 1000, ewmaAlpha: 1 });
  for (let i = 0; i < 4; i += 1) h.recordSuccess('cheap', 'm', { duration_ms: 400, cost: 0.01 });
  h.recordFailure('fast', 'm', 'network', { duration_ms: 5 });
  // reliability profile：降级惩罚 + 低可靠让 cheap 首选
  assert.equal(pickCandidates(cfg('reliability'), h, 'm')[0].provider.id, 'cheap');
  // latency profile：fast 只失败 1 次（未达阈值 3），仍在 grace 期，低延迟优势保留
  assert.equal(pickCandidates(cfg('latency'), h, 'm')[0].provider.id, 'fast', 'grace 期内不剥夺候选资格');
  // 达阈值后进入冷却，latency profile 也只能选未冷却的 cheap
  h.recordFailure('fast', 'm', 'network', { duration_ms: 5 });
  h.recordFailure('fast', 'm', 'network', { duration_ms: 5 });
  assert.equal(pickCandidates(cfg('latency'), h, 'm')[0].provider.id, 'cheap', '冷却中的 provider 不能抢首选');

  const costHealth = new HealthStore({ now: () => 1000, ewmaAlpha: 1 });
  costHealth.recordSuccess('cheap', 'm', { duration_ms: 400, cost: 0.1 });
  costHealth.recordSuccess('fast', 'm', { duration_ms: 5, cost: 0.01 });
  assert.equal(pickCandidates(cfg('cost'), costHealth, 'm')[0].provider.id, 'fast');
});

test('adaptive 冷启动和探索是确定性的，并提供中文原因与安全评分', () => {
  // 这批候选没有配置 cost_usd，也没有历史样本 -> 冷启动按 priority 兜底
  const providersNoCost = [
    { id: 'cheap', name: 'Cheap', enabled: true, type: 'openai-chat', api_key: 'do-not-preview' },
    { id: 'fast', name: 'Fast', enabled: true, type: 'openai-chat', headers: { Authorization: 'secret' } },
  ];
  const routesNoCost = { m: [
    { provider_id: 'cheap', priority: 1 },
    { provider_id: 'fast', priority: 2 },
  ] };
  const cfgNoCost = (profile, extra = {}) => ({
    gateway: { routing_strategy: 'adaptive', routing_profile: profile, ...extra },
    providers: providersNoCost, routes: routesNoCost,
  });
  const h = new HealthStore({ now: () => 1000 });
  const first = pickCandidates(cfgNoCost('balanced', { routing_exploration_interval: 2 }), h, 'm');
  assert.equal(first[0].provider.id, 'cheap');
  assert.match(first[0].selection_reason, /冷启动/);
  assert.equal(typeof first[0].safety_score, 'number');
  h.recordSelection('cheap', 'm');
  const explored = pickCandidates(cfgNoCost('balanced', { routing_exploration_interval: 2 }), h, 'm');
  assert.equal(explored[0].provider.id, 'cheap');
  assert.equal(explored[0].exploration, true);
  assert.match(explored[0].selection_reason, /探索/);
});

test('HealthStore：安全记录实际 cost 的样本、总量和 EWMA', () => {
  const h = new HealthStore({ ewmaAlpha: 0.5 });
  h.recordSuccess('p', 'm', { duration_ms: 10, cost: 0.2 });
  h.recordSuccess('p', 'm', { duration_ms: 10, cost: 0.4 });
  const stats = h.stats('p', 'm');
  assert.equal(stats.cost_samples, 2);
  assert.ok(Math.abs(stats.total_cost_usd - 0.6) < 1e-9);
  assert.ok(Math.abs(stats.ewma_cost_usd - 0.3) < 1e-9);
  assert.equal(stats.last_cost_usd, 0.4);
});

test('route preview：只读、可解释且不泄露凭据/header/base_url', () => {
  const h = new HealthStore();
  const preview = previewRoute(cfg('cost'), h, 'm');
  assert.equal(preview.candidates[0].selected, true);
  assert.equal(preview.candidates[0].selection_reason.includes('成本') || preview.candidates[0].selection_reason.includes('冷启动'), true);
  const text = JSON.stringify(preview);
  assert.equal(text.includes('do-not-preview'), false);
  assert.equal(text.includes('Authorization'), false);
  assert.equal(text.includes('base_url'), false);
});

test('route preview：冷却状态与实际 pickCandidates 一致', () => {
  let now = 1000;
  const h = new HealthStore({ now: () => now, cooldownErrorMs: 100, failureThreshold: 1 });
  h.recordFailure('cheap', 'm', 'network');
  const cfgPriority = { gateway: { routing_strategy: 'priority' }, providers, routes };
  const priorityPreview = previewRoute(cfgPriority, h, 'm', now);
  assert.equal(priorityPreview.candidates.find((x) => x.provider_id === 'cheap').selected, false);
  assert.equal(priorityPreview.candidates.find((x) => x.provider_id === 'fast').selected, true);

  h.recordFailure('fast', 'm', 'network');
  const allCooling = previewRoute(cfgPriority, h, 'm', now);
  assert.equal(allCooling.candidates.filter((x) => x.selected).length, 1);
  assert.equal(allCooling.candidates.find((x) => x.selected).provider_id, 'cheap');
  now += 1000;
});

test('route preview：探索候选的 selected 与 rank 都跟随实际排序', () => {
  const h = new HealthStore({ now: () => 1000 });
  h.recordSuccess('cheap', 'm', { duration_ms: 20, cost: 0.1 });
  h.recordSelection('cheap', 'm');
  const adaptive = cfg('balanced', { routing_exploration_interval: 2 });
  const actual = pickCandidates(adaptive, h, 'm');
  const preview = previewRoute(adaptive, h, 'm', 1000);
  const selected = preview.candidates.find((x) => x.selected);
  assert.equal(selected.provider_id, actual[0].provider.id);
  assert.equal(selected.rank, 1);
  assert.equal(selected.provider_id, 'fast');
  assert.match(selected.selection_reason, /探索/);
});
