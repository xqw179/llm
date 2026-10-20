import test from 'node:test';
import assert from 'node:assert/strict';
import { summarizeBudget, budgetBlockError } from '../server/src/core/budget.js';

// 固定"现在"：2026-10-20T10:00:00Z，本月是 2026-10
const NOW = Date.parse('2026-10-20T10:00:00Z');
const day = (date, cost_usd) => ({ date, cost_usd });

test('未配置预算（全 0 / 缺失）时永不超限', () => {
  const state = summarizeBudget([day('2026-10-20', 999)], {}, NOW);
  assert.equal(state.daily.limit_usd, 0);
  assert.equal(state.monthly.limit_usd, 0);
  assert.equal(state.daily.ratio, null, '未设预算时没有比例，前端要显示「未设预算」');
  assert.equal(state.daily.remaining_usd, null);
  assert.equal(state.exceeded, false);
  assert.equal(state.blocked, false);
});

test('日预算：按 UTC 日桶累加，只算今天', () => {
  const state = summarizeBudget([
    day('2026-10-20', 0.6),
    day('2026-10-19', 5), // 昨天的不影响今日
  ], { daily_usd: 1 }, NOW);
  assert.equal(state.daily.spent_usd, 0.6);
  assert.equal(state.exceeded, false);
  assert.ok(Math.abs(state.daily.ratio - 0.6) < 1e-9);
});

test('日预算：花到限额即超限（>=，不是 >）', () => {
  const state = summarizeBudget([day('2026-10-20', 1)], { daily_usd: 1 }, NOW);
  assert.equal(state.daily.exceeded, true, '正好等于上限必须算超限，否则最后一点额度永远用不完');
  assert.equal(state.exceeded, true);
  assert.equal(state.reason, 'daily');
});

test('月预算：累加当月所有日桶，不含上月', () => {
  const state = summarizeBudget([
    day('2026-10-01', 3),
    day('2026-10-31', 4),
    day('2026-10-20', 3),
    day('2026-09-30', 100), // 上月，必须忽略
  ], { monthly_usd: 9 }, NOW);
  assert.equal(state.monthly.spent_usd, 10);
  assert.equal(state.monthly.exceeded, true);
  assert.equal(state.reason, 'monthly');
});

test('日预算与月预算同时超限时，reason 优先报 daily', () => {
  const state = summarizeBudget([day('2026-10-20', 5)], { daily_usd: 1, monthly_usd: 2 }, NOW);
  assert.equal(state.daily.exceeded, true);
  assert.equal(state.monthly.exceeded, true);
  assert.equal(state.reason, 'daily', '日预算更贴近「今天已经花完了」的直觉，优先报它');
});

test('超限但未开 enforce：只告警，不拦截', () => {
  const state = summarizeBudget([day('2026-10-20', 50)], { daily_usd: 1, enforce: false }, NOW);
  assert.equal(state.exceeded, true);
  assert.equal(state.enforce, false);
  assert.equal(state.blocked, false);
  assert.equal(budgetBlockError(state, 'gpt-x'), null, '没有 blocked 就不能生成拦截错误');
});

test('超限且 enforce：生成 402 错误体，文案带口径与金额', () => {
  const state = summarizeBudget([day('2026-10-20', 2.5)], { daily_usd: 1, enforce: true }, NOW);
  assert.equal(state.blocked, true);
  const err = budgetBlockError(state, 'gpt-x');
  assert.equal(err.type, 'budget_exceeded');
  assert.equal(err.scope, 'daily');
  assert.equal(err.limit_usd, 1);
  assert.match(err.message, /今日成本已达 \$2\.5000/);
  assert.match(err.message, /gpt-x/);
  assert.match(err.message, /enforce=false/);
});

test('月预算超限的文案用「本月」，scope 为 monthly', () => {
  const state = summarizeBudget([day('2026-10-02', 30)], { monthly_usd: 10, enforce: true }, NOW);
  const err = budgetBlockError(state, 'm1');
  assert.equal(err.scope, 'monthly');
  assert.match(err.message, /本月成本/);
});

test('脏日桶被跳过：非法日期、负数、非数字成本都不参与累加', () => {
  const state = summarizeBudget([
    day('2026-10-20', 0.5),
    day('not-a-date', 100),
    day('2026-10-20', -5),
    day('2026-10-20', 'abc'),
  ], { daily_usd: 1 }, NOW);
  assert.equal(state.daily.spent_usd, 0.5, '手改过的账本可能有脏值，不能让它凭空触发拦截');
  assert.equal(state.exceeded, false);
});

test('接受迭代器（热路径上直接喂 ledger.days.values()）', () => {
  const map = new Map([
    ['2026-10-20', { date: '2026-10-20', cost_usd: 0.8 }],
    ['2026-10-19', { date: '2026-10-19', cost_usd: 0.8 }],
  ]);
  const state = summarizeBudget(map.values(), { daily_usd: 1 }, NOW);
  assert.equal(state.daily.spent_usd, 0.8);
  assert.equal(state.monthly.spent_usd, 1.6);
});

test('跨月边界：月初零点按 UTC 切换口径', () => {
  const novFirst = Date.parse('2026-11-01T00:00:00Z');
  const state = summarizeBudget([
    day('2026-10-31', 9),
    day('2026-11-01', 0.1),
  ], { daily_usd: 1, monthly_usd: 1 }, novFirst);
  assert.equal(state.daily.spent_usd, 0.1, '新的一天只算新日桶');
  assert.equal(state.monthly.spent_usd, 0.1, '上月的钱不能算进本月预算');
  assert.equal(state.exceeded, false);
});
