import { useMemo } from 'react';
import { buildLatencyTimeline, niceCeilMs, formatMs } from '../../latencyTimeline.js';

// 近30分钟延迟时间轴（health 页签）：TTFT（虚线）与总延迟（实线）的迷你 SVG 双线图，
// 让"什么时候上游慢了"一眼可见。数据复用 ObservePage 主日志轮询传入的 logs，
// 不再自己拉 /api/logs；纯浏览器 SVG，不引入任何图表依赖。
// 分桶/聚合逻辑在 ../latencyTimeline.js。
export default function LatencyTimelineCard({ logs }) {
  const timeline = useMemo(() => buildLatencyTimeline(logs), [logs]);
  const { points, last } = timeline;

  const W = 560; const H = 150;
  const PAD = { left: 44, right: 12, top: 12, bottom: 20 };
  const plotW = W - PAD.left - PAD.right;
  const plotH = H - PAD.top - PAD.bottom;
  // X 轴固定 15 桶，从旧到新；Y 轴在所有 ttft/duration 值上自动缩放
  const values = points.flatMap((p) => (p ? [p.avg_ttft, p.avg_duration] : []));
  const yMax = niceCeilMs(Math.max(...values, 0));

  const x = (i) => PAD.left + (plotW * i) / (points.length - 1);
  const y = (v) => PAD.top + plotH - (plotH * v) / yMax;
  // 有数据的相邻桶之间连线（跳过空桶）；只有孤点时不画线只画点
  const pathOf = (pick) => points
    .map((p, i) => (p ? `${i === 0 || !points[i - 1] ? 'M' : 'L'}${x(i).toFixed(1)},${y(pick(p)).toFixed(1)}` : ''))
    .join(' ')
    .replace(/M([-\d.,]+)\s+M/g, 'M$1 L'); // 空桶断线：把连续 M 接起来

  const now = new Date();
  const label = (i) => new Date(now.getTime() - (points.length - 1 - i) * 2 * 60 * 1000)
    .toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

  return (
    <div className="card" style={{ marginBottom: 12 }} data-testid="latency-timeline-card">
      <div className="row between" style={{ marginBottom: 6 }}>
        <span style={{ fontSize: 13, fontWeight: 600 }}>近30分钟延迟时间轴（每格 2 分钟）</span>
        <span className="meta" style={{ fontSize: 12 }}>
          <span style={{ borderBottom: '1px dashed var(--muted)' }}>首帧 TTFT</span>
          {'  ·  '}
          <span style={{ borderBottom: '1px solid var(--text)' }}>总延迟</span>
          {last && (
            <span title="时间轴最右端有数据桶的实际均值">
              {'  ·  最新格：首帧 '}{formatMs(last.avg_ttft)} / 总 {formatMs(last.avg_duration)}（{last.count} 次）
            </span>
          )}
        </span>
      </div>
      {!last ? (
        <span style={{ color: 'var(--muted)', fontSize: 13 }}>
          暂无带首帧打点数据，等流式请求产生后自动出现
        </span>
      ) : (
        <svg
          viewBox={`0 0 ${W} ${H}`}
          style={{ width: '100%', height: 'auto', display: 'block' }}
          role="img"
          aria-label="近30分钟 TTFT 与总延迟双线图"
        >
          {/* 横向网格 + Y 轴刻度（0/中/顶） */}
          {[0, 0.5, 1].map((f) => (
            <g key={f}>
              <line x1={PAD.left} x2={W - PAD.right} y1={y(yMax * f)} y2={y(yMax * f)} stroke="var(--border)" strokeWidth="1" />
              <text x={PAD.left - 6} y={y(yMax * f) + 4} textAnchor="end" fontSize="10" fill="var(--muted)">
                {formatMs(yMax * f)}
              </text>
            </g>
          ))}
          {/* X 轴时间刻度：最旧 / 中间 / 最新（now） */}
          {[0, 7, 14].map((i) => (
            <text key={i} x={x(i)} y={H - 4} textAnchor={i === 0 ? 'start' : i === 14 ? 'end' : 'middle'} fontSize="10" fill="var(--muted)">
              {label(i)}
            </text>
          ))}
          {/* 总延迟：实线 */}
          <path d={pathOf((p) => p.avg_duration)} fill="none" stroke="var(--text)" strokeWidth="1.8" strokeLinejoin="round" />
          {/* 首帧 TTFT：虚线 */}
          <path d={pathOf((p) => p.avg_ttft)} fill="none" stroke="var(--muted)" strokeWidth="1.5" strokeDasharray="4 3" strokeLinejoin="round" />
          {/* 每个有数据桶画一个点，孤点也能读数 */}
          {points.map((p, i) => p && (
            <g key={i}>
              <circle cx={x(i)} cy={y(p.avg_duration)} r="2.2" fill="var(--text)" />
              <circle cx={x(i)} cy={y(p.avg_ttft)} r="2" fill="var(--muted)" />
            </g>
          ))}
        </svg>
      )}
    </div>
  );
}
