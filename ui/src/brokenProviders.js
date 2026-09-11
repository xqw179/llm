// 全局故障横幅的纯逻辑：输入 /api/logs 的日志条目数组（新在前），
// 输出「当前连续失败段达到阈值」的 provider 列表。无 DOM 依赖，
// tests/failureBanner.test.js 可直接跑。检测口径与服务端熔断一致：
// 同一 provider 的连续失败（中间没有成功请求打断）≥ 阈值（默认 3）。
export const FAILURE_THRESHOLD = 3;

// 返回 [{ provider_id, model, consecutive, lastError, lastAt }]，按连续失败数降序
export function detectBrokenProviders(items, threshold = FAILURE_THRESHOLD) {
  if (!Array.isArray(items) || items.length === 0) return [];
  // 日志是新在前；从最旧往回数每个 provider 的「当前连续失败段」
  const oldestFirst = [...items].reverse();
  // provider -> { consecutive, model, lastError, lastAt }
  const state = new Map();
  for (const l of oldestFirst) {
    if (!l?.provider_id) continue;
    const s = state.get(l.provider_id) || { consecutive: 0, model: l.model, lastError: null, lastAt: null };
    const failed = l.final_status == null || l.final_status >= 400;
    if (failed) {
      s.consecutive += 1;
      s.lastError = l.error || `HTTP ${l.final_status}`;
      s.lastAt = l.at;
      if (l.model) s.model = l.model;
    } else {
      s.consecutive = 0; // 成功打断连续失败段
      s.lastError = null;
    }
    state.set(l.provider_id, s);
  }
  const broken = [];
  for (const [provider_id, s] of state.entries()) {
    if (s.consecutive >= threshold) {
      broken.push({ provider_id, model: s.model, consecutive: s.consecutive, lastError: s.lastError, lastAt: s.lastAt });
    }
  }
  broken.sort((a, b) => b.consecutive - a.consecutive);
  return broken;
}
