// 近30分钟延迟时间轴纯函数的回归测试：无 DOM 依赖，node --test 直接跑。
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildLatencyTimeline, niceCeilMs, formatMs, WINDOW_MS } from '../ui/src/latencyTimeline.js';

const NOW = Date.parse('2026-09-10T12:00:00.000Z');
// 相对 NOW 倒退 ageMs 生成一条成功流式日志
const ok = (ageMs, ttft, dur, over = {}) => ({
  final_status: 200,
  at: new Date(NOW - ageMs).toISOString(),
  first_chunk_ms: ttft,
  duration_ms: dur,
  ...over,
});

test('buildLatencyTimeline：2 分钟分桶聚合 avg_ttft / avg_duration', () => {
  // 30s 和 90s 同落最新一桶（index 14）
  const { points, last, samples } = buildLatencyTimeline([
    ok(30_000, 100, 1000),
    ok(90_000, 300, 2000),
    // 150s 落前一桶（index 13）
    ok(150_000, 500, 3000),
  ], NOW);
  assert.equal(samples, 3);
  assert.equal(points[14].count, 2);
  assert.equal(points[14].avg_ttft, 200);
  assert.equal(points[14].avg_duration, 1500);
  assert.equal(points[13].count, 1);
  assert.equal(points[13].avg_ttft, 500);
  assert.equal(points[13].avg_duration, 3000);
  assert.equal(last.bucket_index, 14);
  assert.equal(last.avg_duration, 1500);
});

test('buildLatencyTimeline：只统计 final_status===200 且有 first_chunk_ms 的记录', () => {
  const { points, samples } = buildLatencyTimeline([
    ok(30_000, 100, 1000, { final_status: 599 }),        // 失败：跳过
    { final_status: 200, at: new Date(NOW - 60_000).toISOString(), duration_ms: 1000 }, // 无 first_chunk_ms（非流式）：跳过
    ok(60_000, 100, 1000, { first_chunk_ms: null }),      // null 打点：跳过
    ok(30_000, 200, 2500),                                 // 有效
  ], NOW);
  assert.equal(samples, 1);
  assert.equal(points[14].count, 1);
  assert.equal(points[14].avg_ttft, 200);
  assert.equal(points[14].avg_duration, 2500);
});

test('buildLatencyTimeline：窗口外记录丢弃，空窗口返回 null 点 + last=null', () => {
  const empty = buildLatencyTimeline([ok(WINDOW_MS + 1, 100, 1000)], NOW);
  assert.equal(empty.samples, 0);
  assert.equal(empty.points.length, 15);
  assert.ok(empty.points.every((p) => p === null));
  assert.equal(empty.last, null);

  const mixed = buildLatencyTimeline([ok(WINDOW_MS, 100, 1000), ok(60_000, 200, 2000)], NOW);
  // WINDOW_MS 整（age >= 30min）刚好出窗；只有 60s 那条入窗
  assert.equal(mixed.samples, 1);
});

test('buildLatencyTimeline：输入 null/非数组安全返回空时间轴', () => {
  const t = buildLatencyTimeline(null, NOW);
  assert.equal(t.samples, 0);
  assert.equal(t.points.length, 15);
  assert.equal(t.last, null);
});

test('niceCeilMs：向上取整到 1/2/5×10^k 好看刻度', () => {
  assert.equal(niceCeilMs(1000), 1000);
  assert.equal(niceCeilMs(1001), 2000);
  assert.equal(niceCeilMs(4300), 5000);
  assert.equal(niceCeilMs(6000), 10_000);
  assert.equal(niceCeilMs(12_000), 20_000);
  assert.equal(niceCeilMs(80_000), 100_000);
  assert.equal(niceCeilMs(0), 1000); // 非法值兜底
});

test('formatMs：秒/毫秒自适应展示', () => {
  assert.equal(formatMs(850), '850ms');
  assert.equal(formatMs(1234), '1.2s');
  assert.equal(formatMs(9800), '9.8s');
  assert.equal(formatMs(12_345), '12s');
  assert.equal(formatMs(null), '-');
});
