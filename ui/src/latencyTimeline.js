// 近30分钟延迟时间轴的纯逻辑：输入 /api/logs 的日志条目数组，
// 输出 15 个 2 分钟桶的 TTFT / 总延迟均值，供 ObservePage health 页签的
// 迷你 SVG 双线图消费。无 DOM 依赖，tests/latencyTimeline.test.js 可直接跑。

const BUCKET_MS = 2 * 60 * 1000;
const BUCKETS = 15; // 2 分钟 × 15 = 滚动 30 分钟窗口
export const WINDOW_MS = BUCKET_MS * BUCKETS;

function num(v) {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

// 只统计成功且带首帧打点的请求：first_chunk_ms 是流式路径才有的打点字段，
// 非流式（或旧记录）没有值，混进来会把"首帧等待"算成 0 造成假象。
export function buildLatencyTimeline(logs, now = Date.now()) {
  const sums = Array.from({ length: BUCKETS }, () => ({ ttft: 0, dur: 0, count: 0 }));
  let samples = 0;
  for (const log of Array.isArray(logs) ? logs : []) {
    if (!log || log.final_status !== 200) continue;
    const ttft = num(log.first_chunk_ms);
    const dur = num(log.duration_ms);
    if (ttft == null || dur == null) continue;
    const at = Date.parse(log.at);
    if (!Number.isFinite(at)) continue;
    const ageMs = now - at;
    if (ageMs >= WINDOW_MS) continue; // 窗口外的旧记录直接丢
    // 时钟轻微超前的记录夹进最新一桶，别整条丢掉
    const idx = BUCKETS - 1 - Math.floor(Math.max(ageMs, 0) / BUCKET_MS);
    const bucket = sums[idx];
    bucket.ttft += ttft;
    bucket.dur += dur;
    bucket.count += 1;
    samples += 1;
  }
  const points = sums.map((b) => (b.count === 0 ? null : {
    avg_ttft: b.ttft / b.count,
    avg_duration: b.dur / b.count,
    count: b.count,
  }));
  // last = 读取时最新一个有数据的桶（时间轴最右端的实际数字）
  let last = null;
  for (let i = BUCKETS - 1; i >= 0; i -= 1) {
    if (points[i]) { last = { ...points[i], bucket_index: i }; break; }
  }
  return { points, last, samples };
}

// Y 轴自动缩放：向上取整到 1/2/5×10^k 的"好看"刻度，避免轴顶出现奇怪数字
export function niceCeilMs(v) {
  if (!Number.isFinite(v) || v <= 0) return 1000;
  const pow = 10 ** Math.floor(Math.log10(v));
  for (const m of [1, 2, 5, 10]) {
    if (m * pow >= v) return m * pow;
  }
  return 10 * pow;
}

// 延迟展示：<1s 用 ms，≥1s 用秒（10s 内保留 1 位小数）
export function formatMs(v) {
  if (!Number.isFinite(v)) return '-';
  if (v < 1000) return `${Math.round(v)}ms`;
  return `${(v / 1000).toFixed(v < 10_000 ? 1 : 0)}s`;
}
