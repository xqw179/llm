// Token 用量聚合纯函数的回归测试：无 DOM 依赖，node --test 直接跑。
import test from 'node:test';
import assert from 'node:assert/strict';
import { aggregateTokenUsage, formatTokens, formatHitRate, formatCost } from '../ui/src/tokenUsage.js';

const ok = (over = {}) => ({ final_status: 200, model: 'gpt-5.6-luna', provider_id: 'codex-local', ...over });

test('aggregateTokenUsage：按 模型×provider 聚合，input 含缓存命中的总量口径', () => {
  const { groups, totals } = aggregateTokenUsage([
    ok({ input_tokens: 1000, output_tokens: 100, cache_read_tokens: 800 }),
    ok({ input_tokens: 2000, output_tokens: 50, cache_read_tokens: 1500 }),
    ok({ model: 'm2', provider_id: 'merge', input_tokens: 500, output_tokens: 500, cache_write_tokens: 120 }),
  ]);
  assert.equal(groups.length, 2);
  const g1 = groups.find((g) => g.model === 'gpt-5.6-luna');
  assert.equal(g1.calls, 2);
  assert.equal(g1.input_tokens, 3000);
  assert.equal(g1.output_tokens, 150);
  assert.equal(g1.cache_read_tokens, 2300);
  assert.equal(g1.cache_entries, 2);
  assert.equal(g1.cache_write_tokens, 0);
  assert.ok(Math.abs(g1.cache_hit_rate - 2300 / 3000) < 1e-9);
  assert.equal(groups.find((g) => g.model === 'm2').cache_write_tokens, 120);
  assert.equal(totals.calls, 3);
  assert.equal(totals.input_tokens, 3500);
  assert.equal(totals.output_tokens, 650);
});

test('aggregateTokenUsage：跳过失败请求；无 usage 的成功请求计入 calls 但 token 为 0', () => {
  const { groups, totals } = aggregateTokenUsage([
    ok({ final_status: 400, input_tokens: null, output_tokens: null }),
    ok({ final_status: 499, input_tokens: 999, output_tokens: 9 }),
    ok({ input_tokens: null, output_tokens: null, cache_read_tokens: null }),
    ok({ input_tokens: 100, output_tokens: null, cache_read_tokens: null }),
  ]);
  assert.equal(groups.length, 1);
  assert.equal(groups[0].calls, 2); // 一条无 usage 的成功 + 一条只有 input 的成功
  assert.equal(groups[0].input_tokens, 100);
  assert.equal(groups[0].output_tokens, 0);
  assert.equal(groups[0].cache_entries, 0);
  assert.equal(groups[0].cache_hit_rate, 0); // input>0 但无缓存明细 → 命中率 0
  assert.equal(totals.calls, 2);
});

test('aggregateTokenUsage：空/非数组输入返回零值骨架，命中率 null', () => {
  for (const empty of [[], null, undefined]) {
    const { groups, totals } = aggregateTokenUsage(empty);
    assert.deepEqual(groups, []);
    assert.equal(totals.calls, 0);
    assert.equal(totals.input_tokens, 0);
    assert.equal(totals.cache_hit_rate, null);
  }
});

test('aggregateTokenUsage：同模型不同 provider 分开统计；排序按调用数降序', () => {
  const { groups } = aggregateTokenUsage([
    ok({ model: 'mA', provider_id: 'p2' }),
    ok({ model: 'mB', provider_id: 'p1' }),
    ok({ model: 'mB', provider_id: 'p1' }),
    ok({ model: 'mA', provider_id: 'p1' }),
  ]);
  assert.deepEqual(groups.map((g) => `${g.model}/${g.provider_id}`), ['mB/p1', 'mA/p1', 'mA/p2']);
});

test('formatTokens：千分位缩写，命中率 null 显示 -', () => {
  assert.equal(formatTokens(999), '999');
  // 后缀必须大写：小写 m 会被读成分钟（21m → 21 分钟 vs 2100 万 token）
  assert.equal(formatTokens(1000), '1.0K');
  assert.equal(formatTokens(45111), '45K');
  assert.equal(formatTokens(1_234_567), '1.2M');
  assert.equal(formatTokens(21_000_000), '21M');
  assert.equal(formatTokens(2_500_000_000), '2.5B');
  assert.equal(formatTokens(NaN), '-');
  assert.equal(formatHitRate(null), '-');
  assert.equal(formatHitRate(0.2308), '23.1%');
  assert.equal(formatHitRate(0), '0.0%');
});

test('formatCost：精度随量级自适应，去掉无意义的尾零', () => {
  // 大额按账单习惯固定两位，不再拖六位小数
  assert.equal(formatCost(0.42), '$0.42');
  assert.equal(formatCost(12), '$12.00');
  assert.equal(formatCost(1234.5), '$1234.50');
  // 小额需要保住有效位（$0.000112 不能变成 $0.00）
  assert.equal(formatCost(0.000112), '$0.000112');
  assert.equal(formatCost(0.0001), '$0.0001');
  assert.equal(formatCost(0.5), '$0.5');
  // 0 / 空值 / 非数值统一成 $0
  assert.equal(formatCost(0), '$0');
  assert.equal(formatCost(null), '$0');
  assert.equal(formatCost(undefined), '$0');
  assert.equal(formatCost(NaN), '$0');
  // 四舍五入到 0 的极小值要显式标出，不能假装免费
  assert.equal(formatCost(0.0000001), '$<0.000001');
});
