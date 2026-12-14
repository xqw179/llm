import test from 'node:test';
import assert from 'node:assert/strict';
import { HealthStore } from '../server/src/core/health.js';

const ms = (n) => 1000 + n;

test('recordSuccess：清零失败计数、清除冷却、记录时间戳与延迟', () => {
  let now = 1000;
  const h = new HealthStore({ cooldownErrorMs: 100, failureThreshold: 1, now: () => now });
  h.recordFailure('p', 'm', 'upstream_5xx', { duration_ms: 50 });
  assert.equal(h.isAvailable('p', 'm'), false);
  now = 5000;
  h.recordSuccess('p', 'm', { duration_ms: 200 });
  const s = h.stats('p', 'm');
  assert.equal(s.consecutive_failures, 0);
  assert.equal(s.cooldown_until, 0);
  assert.equal(s.last_error, null);
  assert.equal(s.last_success_at, 5000);
  assert.equal(s.successes, 1);
  assert.equal(h.isAvailable('p', 'm'), true);
  // alpha 0.2：0.2*200 + 0.8*50 = 80
  assert.equal(s.ewma_latency_ms, 80, '成功也走 EWMA 平滑，不是直接覆盖');
});

test('recordFailure：成功一次即清零连续失败，后续重新积累 grace', () => {
  let now = 1000;
  const h = new HealthStore({ cooldownErrorMs: 100, failureThreshold: 3, now: () => now });
  h.recordFailure('p', 'm', 'network');
  h.recordFailure('p', 'm', 'network');
  h.recordSuccess('p', 'm');
  assert.equal(h.stats('p', 'm').consecutive_failures, 0);
  h.recordFailure('p', 'm', 'network');
  h.recordFailure('p', 'm', 'network');
  assert.equal(h.isAvailable('p', 'm'), true, '清零后未达阈值不冷却');
  h.recordFailure('p', 'm', 'network');
  assert.equal(h.isAvailable('p', 'm'), false, '重新达阈值进入冷却');
});

test('recordFailure：阈值之上指数退避，上限 10 分钟', () => {
  let now = 1000;
  const h = new HealthStore({ cooldownErrorMs: 60000, failureThreshold: 2, now: () => now });
  const cooldowns = [];
  for (let i = 0; i < 8; i += 1) {
    h.recordFailure('p', 'm', 'upstream_5xx');
    cooldowns.push(h.cooldownUntil('p', 'm'));
  }
  // 阈值 2：第 1 次失败在 grace 期不冷却（cooldown_until 仍为 0）；第 2 次 over=1 -> base，之后翻倍
  assert.deepEqual(cooldowns, [0, 61000, 121000, 241000, 481000, 601000, 601000, 601000]);
});

test('recordFailure：auth_failed 使用更长的冷却 base', () => {
  const h = new HealthStore({ cooldownErrorMs: 100, cooldownAuthMs: 500, failureThreshold: 1, now: () => 1000 });
  h.recordFailure('p', 'm', 'auth_failed');
  assert.equal(h.cooldownUntil('p', 'm'), 1500);
  const h2 = new HealthStore({ cooldownErrorMs: 100, cooldownAuthMs: 500, failureThreshold: 1, now: () => 1000 });
  h2.recordFailure('p', 'm', 'upstream_5xx');
  assert.equal(h2.cooldownUntil('p', 'm'), 1100, '非鉴权失败用 error base');
});

test('recordFailure：未知 kind 走 error 冷却', () => {
  const h = new HealthStore({ cooldownErrorMs: 100, failureThreshold: 1, now: () => 1000 });
  h.recordFailure('p', 'm', 'something_new');
  assert.equal(h.cooldownUntil('p', 'm'), 1100);
});

test('recordFailure：duration_ms 支持数字 meta 与对象 meta 两种形态', () => {
  const h = new HealthStore({ ewmaAlpha: 1, failureThreshold: 1 });
  h.recordFailure('p', 'm', 'network', 30);
  assert.equal(h.stats('p', 'm').ewma_latency_ms, 30);
  h.recordFailure('p', 'm', 'network', { duration_ms: 70 });
  assert.equal(h.stats('p', 'm').ewma_latency_ms, 70);
  h.recordFailure('p', 'm', 'network', { durationMs: 90 });
  assert.equal(h.stats('p', 'm').ewma_latency_ms, 90);
});

test('recordFailure：非法/负延迟不污染 EWMA', () => {
  const h = new HealthStore({ ewmaAlpha: 0.5, failureThreshold: 9 });
  h.recordSuccess('p', 'm', { duration_ms: 100 });
  assert.equal(h.stats('p', 'm').ewma_latency_ms, 100);
  for (const bad of [-5, NaN, Infinity, 'abc', null, undefined]) {
    h.recordFailure('p', 'm', 'network', { duration_ms: bad });
  }
  assert.equal(h.stats('p', 'm').ewma_latency_ms, 100, '非法延迟必须被忽略');
});

test('EWMA 延迟按 alpha 平滑，首样本直接赋值', () => {
  const h = new HealthStore({ ewmaAlpha: 0.2, failureThreshold: 9 });
  h.recordSuccess('p', 'm', { duration_ms: 100 });
  assert.equal(h.stats('p', 'm').ewma_latency_ms, 100);
  h.recordSuccess('p', 'm', { duration_ms: 200 });
  // 0.2*200 + 0.8*100 = 120
  assert.equal(h.stats('p', 'm').ewma_latency_ms, 120);
});

test('失败阈值向下取整且至少为 1；非法配置回退默认 3', () => {
  // 构造期先于夹紧执行，这里覆盖 0/负数/NaN 的边界
  assert.equal(new HealthStore({ failureThreshold: 2.7 }).failureThreshold, 2, '小数向下取整');
  assert.equal(new HealthStore({ failureThreshold: -5 }).failureThreshold, 1, '负数至少为 1');
  assert.equal(new HealthStore({}).failureThreshold, 3, '不传时默认 3');
  assert.equal(new HealthStore({ failureThreshold: undefined }).failureThreshold, 3);
  assert.equal(new HealthStore({ failureThreshold: 'abc' }).failureThreshold, 3);
  assert.equal(new HealthStore({ failureThreshold: 100 }).failureThreshold, 100, '大值保留');
  // 疑似 bug：Number(0) || 3 把 0 当 falsy，结果不是夹紧的 1 而是默认 3
  assert.equal(new HealthStore({ failureThreshold: 0 }).failureThreshold, 3);
});

test('ewmaAlpha 夹紧到 [0.01, 1]，NaN/0 回退默认 0.2', () => {
  assert.equal(new HealthStore({ ewmaAlpha: 5 }).ewmaAlpha, 1);
  assert.equal(new HealthStore({ ewmaAlpha: 0.5 }).ewmaAlpha, 0.5);
  assert.equal(new HealthStore({}).ewmaAlpha, 0.2);
  assert.equal(new HealthStore({ ewmaAlpha: 'x' }).ewmaAlpha, 0.2);
  // 与 failureThreshold 同样的 falsy 陷阱：Number(0) || 0.2 得到 0.2 而非 0.01
  assert.equal(new HealthStore({ ewmaAlpha: 0 }).ewmaAlpha, 0.2);
});

test('豁免条目：失败计数照记但不冷却，isAvailable 始终为 true', () => {
  let now = 1000;
  const h = new HealthStore({ cooldownErrorMs: 100, failureThreshold: 2, now: () => now });
  for (let i = 0; i < 5; i += 1) h.recordFailure('p', 'm', 'timeout', {}, true);
  const s = h.stats('p', 'm');
  assert.equal(s.consecutive_failures, 5, '豁免时失败计数必须累计');
  assert.equal(s.failures, 5);
  assert.equal(s.cooldown_until, 0, '豁免时不能置冷却截止时间');
  assert.equal(h.cooldownUntil('p', 'm'), 0);
  assert.equal(h.isAvailable('p', 'm'), true);
  now = 100000;
  assert.equal(h.isAvailable('p', 'm'), true, '豁免条目不受时间影响');
});

test('豁免条目：快照标 cooldown_disabled 且 state 仍随失败累计', () => {
  const h = new HealthStore({ failureThreshold: 5, now: () => 1000 });
  // recordFailure 的 cooldownDisabled 参数只决定「不置冷却」，字段由 markCooldownDisabled 写入
  h.recordFailure('p', 'm', 'timeout', {}, true);
  h.recordFailure('p', 'm', 'timeout', {}, true);
  assert.equal(h.stats('p', 'm').cooldown_disabled, undefined, 'recordFailure 不写豁免标记字段');
  h.markCooldownDisabled('p', 'm', true);
  const e = h.snapshot().find((x) => x.provider_id === 'p');
  assert.equal(e.cooldown_disabled, true);
  assert.equal(e.state, 'degraded', '豁免中失败未达阈值，状态是 degraded 而非 ok');
  assert.equal(e.available, true);
});

test('markCooldownDisabled：事后开启立刻解除已有冷却', () => {
  const h = new HealthStore({ cooldownErrorMs: 60000, failureThreshold: 1, now: () => 1000 });
  h.recordFailure('p', 'm', 'network');
  assert.equal(h.isAvailable('p', 'm'), false);
  h.markCooldownDisabled('p', 'm', true);
  assert.equal(h.isCooldownDisabled('p', 'm'), true);
  assert.equal(h.isAvailable('p', 'm'), true, '事后豁免必须立刻解除冷却');
  assert.notEqual(h.stats('p', 'm').cooldown_until, 0, '历史冷却截止时间本身不清零，只是不再生效');
});

test('markCooldownDisabled：事后关闭恢复冷却语义', () => {
  const h = new HealthStore({ cooldownErrorMs: 60000, failureThreshold: 1, now: () => 1000 });
  h.recordFailure('p', 'm', 'network');
  h.markCooldownDisabled('p', 'm', true);
  assert.equal(h.isAvailable('p', 'm'), true);
  h.markCooldownDisabled('p', 'm', false);
  assert.equal(h.isCooldownDisabled('p', 'm'), false);
  assert.equal(h.isAvailable('p', 'm'), false, '关闭豁免后冷却状态恢复');
});

test('markCooldownDisabled：对未记录过的条目会创建条目', () => {
  const h = new HealthStore({ now: () => 1000 });
  h.markCooldownDisabled('p', 'm', true);
  assert.equal(h.isAvailable('p', 'm'), true);
  assert.equal(h.snapshot().length, 1);
});

test('markCooldownDisabled：非布尔值归一化为布尔', () => {
  const h = new HealthStore({ now: () => 1000 });
  h.markCooldownDisabled('p', 'm', 1);
  assert.equal(h.isCooldownDisabled('p', 'm'), true);
  h.markCooldownDisabled('p', 'm', 0);
  assert.equal(h.isCooldownDisabled('p', 'm'), false);
  h.markCooldownDisabled('p', 'm', 'yes');
  assert.equal(h.isCooldownDisabled('p', 'm'), true);
});

test('applyRouteCooldownFlag 与 markCooldownDisabled 等价', () => {
  const h = new HealthStore({ failureThreshold: 1, now: () => 1000 });
  h.applyRouteCooldownFlag('p', 'm', true);
  assert.equal(h.isCooldownDisabled('p', 'm'), true);
  h.applyRouteCooldownFlag('p', 'm', false);
  assert.equal(h.isCooldownDisabled('p', 'm'), false);
});

test('豁免与冷却可混合：一个 provider 豁免、另一个正常冷却', () => {
  const h = new HealthStore({ cooldownErrorMs: 100, failureThreshold: 1, now: () => 1000 });
  h.recordFailure('strict', 'm', 'network', {}, false);
  h.recordFailure('exempt', 'm', 'network', {}, true);
  assert.equal(h.isAvailable('strict', 'm'), false);
  assert.equal(h.isAvailable('exempt', 'm'), true);
});

test('isAvailable：未记录的条目返回 true', () => {
  const h = new HealthStore({ now: () => 1000 });
  assert.equal(h.isAvailable('ghost', 'm'), true);
});

test('isAvailable：显式传入 now 参数覆盖注入时钟', () => {
  const h = new HealthStore({ cooldownErrorMs: 100, failureThreshold: 1, now: () => 1000 });
  h.recordFailure('p', 'm', 'network');
  assert.equal(h.isAvailable('p', 'm', 1050), false);
  assert.equal(h.isAvailable('p', 'm', 1100), true, '显式 now 到期即恢复');
});

test('state：ok / degraded / cooling 三态边界', () => {
  const h = new HealthStore({ failureThreshold: 3, cooldownErrorMs: 100, now: () => 1000 });
  assert.equal(h.state(h.entry('ok', 'm')), 'ok');
  h.recordFailure('d', 'm', 'network');
  assert.equal(h.state(h.entry('d', 'm')), 'degraded');
  h.recordFailure('d', 'm', 'network');
  h.recordFailure('d', 'm', 'network');
  assert.equal(h.state(h.entry('d', 'm')), 'cooling');
  // 冷却到期但失败计数仍在 -> degraded
  assert.equal(h.state(h.entry('d', 'm'), 5000), 'degraded');
});

test('state：豁免条目在冷却时间窗内仍算可用，但状态不是 ok', () => {
  const h = new HealthStore({ failureThreshold: 1, now: () => 1000 });
  h.recordFailure('p', 'm', 'network', {}, true);
  assert.equal(h.isAvailable('p', 'm'), true);
  assert.equal(h.state(h.entry('p', 'm')), 'degraded');
});

test('stats：未记录条目返回结构完整的默认快照', () => {
  const h = new HealthStore({ now: () => 1000 });
  const s = h.stats('ghost', 'm');
  assert.deepEqual(s, {
    provider_id: 'ghost', model: 'm', consecutive_failures: 0, cooldown_until: 0,
    successes: 0, failures: 0, ewma_latency_ms: null, selections: 0,
    cost_samples: 0, total_cost_usd: 0, ewma_cost_usd: null, last_cost_usd: null,
    last_success_at: null, last_failure_at: null, last_selected_at: null,
  });
});

test('snapshot：包含 state、available、failure_threshold 派生字段', () => {
  let now = 1000;
  const h = new HealthStore({ failureThreshold: 4, cooldownErrorMs: 100, now: () => now });
  h.recordSuccess('ok', 'm', { duration_ms: 10 });
  h.recordFailure('warn', 'm', 'network');
  h.recordFailure('cool', 'm', 'network');
  h.recordFailure('cool', 'm', 'network');
  h.recordFailure('cool', 'm', 'network');
  h.recordFailure('cool', 'm', 'network');
  const byId = Object.fromEntries(h.snapshot().map((e) => [e.provider_id, e]));
  assert.equal(byId.ok.state, 'ok');
  assert.equal(byId.ok.available, true);
  assert.equal(byId.ok.failure_threshold, 4);
  assert.equal(byId.warn.state, 'degraded');
  assert.equal(byId.cool.state, 'cooling');
  assert.equal(byId.cool.available, false);
  now = 100000;
  const recovered = Object.fromEntries(h.snapshot().map((e) => [e.provider_id, e]));
  assert.equal(recovered.cool.available, true);
  assert.equal(recovered.cool.state, 'degraded', '冷却到期但失败计数仍在');
});

test('snapshot：快照是条目的拷贝，修改不影响内部状态', () => {
  const h = new HealthStore({ failureThreshold: 1, now: () => 1000 });
  h.recordFailure('p', 'm', 'network');
  const snap = h.snapshot();
  snap[0].consecutive_failures = 999;
  assert.equal(h.stats('p', 'm').consecutive_failures, 1);
});

test('cost：只接受非负有限数值，非法值不污染样本', () => {
  const h = new HealthStore({ ewmaAlpha: 0.5 });
  h.recordSuccess('p', 'm', { cost_usd: -1 });
  h.recordSuccess('p', 'm', { cost_usd: NaN });
  h.recordSuccess('p', 'm', { cost_usd: 'abc' });
  assert.equal(h.stats('p', 'm').cost_samples, 0);
  assert.equal(h.stats('p', 'm').total_cost_usd, 0);
});

test('cost：total 累积固定到 12 位小数避免浮点尾差', () => {
  const h = new HealthStore({ ewmaAlpha: 0.5 });
  for (let i = 0; i < 10; i += 1) h.recordSuccess('p', 'm', { cost_usd: 0.1 });
  assert.ok(Math.abs(h.stats('p', 'm').total_cost_usd - 1) < 1e-9);
});

test('cost：支持 cost_usd / cost / 嵌套对象形态', () => {
  const h = new HealthStore({ ewmaAlpha: 1 });
  h.recordSuccess('p', 'm', { cost_usd: 0.3 });
  assert.equal(h.stats('p', 'm').last_cost_usd, 0.3);
  h.recordSuccess('p', 'm', { cost: 0.5 });
  assert.equal(h.stats('p', 'm').last_cost_usd, 0.5);
  h.recordSuccess('p', 'm', { cost_usd: { weird: 1 } });
  assert.equal(h.stats('p', 'm').last_cost_usd, 0.5, '对象形态的 cost 必须被忽略');
  // 数字 meta 形态只算延迟：meta 是 number 时 _observeCost 拿到 null，不污染成本统计
  const before = h.stats('p', 'm').cost_samples;
  h.recordSuccess('p', 'm', 5);
  assert.equal(h.stats('p', 'm').ewma_latency_ms, 5, '数字 meta 作为延迟生效');
  assert.equal(h.stats('p', 'm').cost_samples, before, '数字 meta 不应计入 cost 样本');
  assert.equal(h.stats('p', 'm').last_cost_usd, 0.5, 'last_cost_usd 保持上一次真实值');
});

test('cost：对象 meta 不带 cost 时 sample 数为 0（对照数字 meta 的差异）', () => {
  const h = new HealthStore({ ewmaAlpha: 1 });
  h.recordSuccess('p', 'm', { duration_ms: 10 });
  assert.equal(h.stats('p', 'm').cost_samples, 0, '对象 meta 无 cost 不计入样本');
  assert.equal(h.stats('p', 'm').ewma_cost_usd, null);
  assert.equal(h.stats('p', 'm').last_cost_usd, null);
});

test('recordSelection / selectionCount：按模型聚合跨 provider 选择次数', () => {
  const h = new HealthStore({ now: () => 1000 });
  h.recordSelection('a', 'm');
  h.recordSelection('a', 'm');
  h.recordSelection('b', 'm');
  h.recordSelection('a', 'other');
  assert.equal(h.selectionCount('m'), 3);
  assert.equal(h.selectionCount('other'), 1);
  assert.equal(h.selectionCount('missing'), 0);
  assert.equal(h.stats('a', 'm').selections, 2);
  assert.equal(h.stats('a', 'm').last_selected_at, 1000);
});

test('recordSelection：未传时间戳时使用注入时钟', () => {
  let now = 777;
  const h = new HealthStore({ now: () => now });
  h.recordSelection('a', 'm');
  assert.equal(h.stats('a', 'm').last_selected_at, 777);
  now = 888;
  h.recordSelection('a', 'm');
  assert.equal(h.stats('a', 'm').last_selected_at, 888);
});

test('reset：删除单个条目、按 provider 前缀删除、全清', () => {
  const h = new HealthStore({ now: () => 1000 });
  h.recordFailure('p1', 'm1', 'network');
  h.recordFailure('p1', 'm2', 'network');
  h.recordFailure('p2', 'm1', 'network');
  h.reset('p1', 'm1');
  assert.equal(h.map.size, 2);
  assert.equal(h.stats('p1', 'm1').consecutive_failures, 0);
  h.reset('p1');
  assert.equal(h.map.size, 1);
  assert.deepEqual([...h.map.keys()], ['p2::m1']);
  h.reset();
  assert.equal(h.map.size, 0);
});

test('reset：不传参数清空全部条目', () => {
  const h = new HealthStore({ now: () => 1000 });
  h.recordSuccess('p', 'm');
  h.reset();
  assert.equal(h.map.size, 0);
  assert.equal(h.isAvailable('p', 'm'), true);
});

test('key / entry：相同 provider+model 复用同一条目', () => {
  const h = new HealthStore({ now: () => 1000 });
  assert.equal(h.key('p', 'm'), 'p::m');
  const a = h.entry('p', 'm');
  const b = h.entry('p', 'm');
  assert.equal(a, b);
  assert.equal(h.map.size, 1);
  // 新 entry 字段齐全
  assert.deepEqual(Object.keys(a).sort(), [
    'consecutive_failures', 'cost_samples', 'cooldown_until', 'ewma_cost_usd',
    'ewma_latency_ms', 'failures', 'last_cost_usd', 'last_error', 'last_failure_at',
    'last_selected_at', 'last_success_at', 'model', 'provider_id', 'selections',
    'successes', 'total_cost_usd',
  ].sort());
});

test('key / entry：不同 upstream_model 有独立健康记录，空值仍兼容旧形状', () => {
  const h = new HealthStore({ failureThreshold: 1, cooldownErrorMs: 100, now: () => 1000 });
  h.recordFailure('p', 'group', 'network', {}, false, 'model-a');
  h.recordSuccess('p', 'group', { duration_ms: 20 }, 'model-b');

  assert.equal(h.key('p', 'group', 'model-a'), 'p::group::model-a');
  assert.equal(h.key('p', 'group', 'group'), 'p::group');
  assert.equal(h.stats('p', 'group', 'model-a').failures, 1);
  assert.equal(h.stats('p', 'group', 'model-b').successes, 1);
  assert.equal(h.isAvailable('p', 'group', 1000, 'model-a'), false);
  assert.equal(h.isAvailable('p', 'group', 1000, 'model-b'), true);
  assert.equal(Object.hasOwn(h.stats('p', 'group'), 'upstream_model'), false);
});

test('reset：指定 upstream 只删除该条目，模型 ID upstream 使用旧 key', () => {
  const h = new HealthStore({ now: () => 1000 });
  h.recordFailure('p', 'group', 'network', {}, false, 'model-a');
  h.recordSuccess('p', 'group', {}, 'model-b');
  h.recordFailure('p', 'group', 'network', {}, false, 'group');
  h.reset('p', 'group', 'model-a');
  assert.equal(h.stats('p', 'group', 'model-a').failures, 0);
  assert.equal(h.stats('p', 'group', 'model-b').successes, 1);
  assert.equal(h.stats('p', 'group').failures, 1);
});

test('cooldownUntil：未记录条目返回 0', () => {
  const h = new HealthStore({ now: () => 1000 });
  assert.equal(h.cooldownUntil('ghost', 'm'), 0);
});

test('recordSuccess 也会清掉 last_error', () => {
  const h = new HealthStore({ failureThreshold: 1, now: () => 1000 });
  h.recordFailure('p', 'm', 'upstream_5xx');
  assert.equal(h.stats('p', 'm').last_error, 'upstream_5xx');
  h.recordSuccess('p', 'm');
  assert.equal(h.stats('p', 'm').last_error, null);
  assert.equal(h.stats('p', 'm').last_failure_at, 1000, '失败时间戳是历史记录，不被成功覆盖');
});

test('全冷却场景下 cooldownUntil 可用于挑最早恢复者', () => {
  let now = 1000;
  const h = new HealthStore({ cooldownErrorMs: 1000, failureThreshold: 1, now: () => now });
  h.recordFailure('first', 'm', 'network');
  now = 1500;
  h.recordFailure('second', 'm', 'network');
  assert.ok(h.cooldownUntil('first', 'm') < h.cooldownUntil('second', 'm'), '先失败的恢复更早');
});
