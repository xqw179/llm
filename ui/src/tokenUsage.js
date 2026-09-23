// Token 用量聚合是观测页统计卡的纯逻辑：输入 /api/logs 的日志条目数组，
// 输出按 模型×provider 分组的 token 汇总。无 DOM 依赖，tests/tokenUsage.test.js 可直接跑。

// 只把真正的数字当数值；日志里的 null（上游没返回）和缺失不算 0。
function num(v) {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

// 只统计成功请求：失败请求没有 usage（token 全空），混进来会把"请求次数"
// 和"有用量次数"弄混。成功但上游没回 usage 的条目仍计入 calls（只是 token 为 0）。
// 缓存命中是输入的子集口径（input 已含 cache_read），命中率 = cache_read / input。
export function aggregateTokenUsage(logs) {
  const byGroup = new Map();
  for (const log of Array.isArray(logs) ? logs : []) {
    if (!log || log.final_status == null || log.final_status >= 400) continue;
    const key = `${log.model || '-'}::${log.provider_id || '-'}`;
    if (!byGroup.has(key)) {
      byGroup.set(key, {
        key,
        model: log.model || '-',
        provider_id: log.provider_id || '-',
        calls: 0,
        input_tokens: 0,
        output_tokens: 0,
        cache_read_tokens: 0,
        cache_write_tokens: 0,
        cache_entries: 0,
      });
    }
    const g = byGroup.get(key);
    g.calls += 1;
    const input = num(log.input_tokens);
    const output = num(log.output_tokens);
    const cacheRead = num(log.cache_read_tokens);
    const cacheWrite = num(log.cache_write_tokens);
    if (input != null) g.input_tokens += input;
    if (output != null) g.output_tokens += output;
    if (cacheRead != null) {
      g.cache_read_tokens += cacheRead;
      g.cache_entries += 1;
    }
    if (cacheWrite != null) g.cache_write_tokens += cacheWrite;
  }
  const groups = [...byGroup.values()].map((g) => ({
    ...g,
    cache_hit_rate: g.input_tokens > 0 ? g.cache_read_tokens / g.input_tokens : null,
  }));
  const totals = groups.reduce(
    (acc, g) => ({
      calls: acc.calls + g.calls,
      input_tokens: acc.input_tokens + g.input_tokens,
      output_tokens: acc.output_tokens + g.output_tokens,
      cache_read_tokens: acc.cache_read_tokens + g.cache_read_tokens,
    }),
    { calls: 0, input_tokens: 0, output_tokens: 0, cache_read_tokens: 0 },
  );
  totals.cache_hit_rate = totals.input_tokens > 0 ? totals.cache_read_tokens / totals.input_tokens : null;
  // 调用多的排前面，同量级按模型名稳定排序，避免轮询刷新时行序跳动
  groups.sort((a, b) => b.calls - a.calls || a.model.localeCompare(b.model) || a.provider_id.localeCompare(b.provider_id));
  return { groups, totals };
}

// token 数展示格式：千位以下原样，过千用 k，过百万用 m，过十亿用 b，保留最多一位小数。
export function formatTokens(n) {
  if (!Number.isFinite(n)) return '-';
  if (n < 1000) return String(n);
  if (n < 1_000_000) return `${(n / 1000).toFixed(n < 10_000 ? 1 : 0)}k`;
  if (n < 1_000_000_000) return `${(n / 1_000_000).toFixed(n < 10_000_000 ? 1 : 0)}m`;
  return `${(n / 1_000_000_000).toFixed(n < 10_000_000_000 ? 1 : 0)}b`;
}

// 命中率展示：null（无输入样本）显示 '-'，否则百分比保留一位小数。
export function formatHitRate(rate) {
  if (rate == null || !Number.isFinite(rate)) return '-';
  return `${(rate * 100).toFixed(1)}%`;
}
