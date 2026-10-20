import { useState } from 'react';
import { formatTokens, formatCost } from '../../tokenUsage.js';

// 日用量卡：置顶展示今天（UTC）的用量大数字，下方是完整日桶逐日表。
// 数据由 ObservePage 统一拉取下发（与 TokenUsageCard 共享同一份 /api/usage，
// 不再各自重复请求）；窗口切换不影响本卡——直接铺完整日桶。
// 默认只铺最近 14 天，更早的收进「显示全部」按钮，避免账本用久之后把页面
// 顶成双份长表。
const DAILY_TABLE_DEFAULT_ROWS = 14;

export default function DailyUsageCard({ usage }) {
  const [showAll, setShowAll] = useState(false);

  const days = usage?.days || [];
  // 服务端日桶按 UTC 日落账，今日行必须同口径定位，不能用本地日期
  const todayUtc = new Date().toISOString().slice(0, 10);
  const today = days.find((d) => d.date === todayUtc)
    || { date: todayUtc, calls: 0, input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cost_usd: 0 };
  const visibleDays = showAll ? days : days.slice(0, DAILY_TABLE_DEFAULT_ROWS);

  return (
    <div className="card" style={{ marginBottom: 12 }} data-testid="daily-usage-card">
      <div className="row between" style={{ marginBottom: 6 }}>
        <span style={{ fontSize: 13, fontWeight: 600 }}>日用量（按 UTC 日期）</span>
        <span className="meta">
          按服务端持久总账的完整日桶统计{usage?.period_estimated ? '；旧版迁移数据含估算' : ''}
        </span>
      </div>

      {/* 今日置顶：进观测页第一眼先看到今天跑了多少 */}
      <div className="stat-tile-row" style={{ marginBottom: 10 }}>
        {[
          { label: `今日（${todayUtc}）调用`, value: String(today.calls), color: 'var(--text)' },
          { label: '输入', value: formatTokens(today.input_tokens), color: 'var(--text)' },
          { label: '输出', value: formatTokens(today.output_tokens), color: 'var(--text)' },
          { label: '缓存命中', value: formatTokens(today.cache_read_tokens), color: 'var(--ok)' },
          { label: '估算花费', value: formatCost(today.cost_usd), color: 'var(--text)' },
        ].map((s) => (
          <div key={s.label} className="stat-tile">
            <div className="stat-tile-value" style={{ color: s.color }}>{s.value}</div>
            <div className="stat-tile-label">{s.label}</div>
          </div>
        ))}
      </div>

      {days.length > 1 && <UsageTrend days={days} />}

      {days.length === 0 ? (
        <span style={{ color: 'var(--muted)', fontSize: 13 }}>总账暂无任何成功请求记录</span>
      ) : (
        <>
          <table>
            <thead><tr><th>日期</th><th className="num">调用</th><th className="num">输入</th><th className="num">输出</th><th className="num">缓存命中</th><th className="num">花费 USD</th></tr></thead>
            <tbody>
              {visibleDays.map((d) => (
                <tr key={d.date} style={d.date === todayUtc ? { fontWeight: 700 } : undefined}>
                  <td>{d.date}{d.date === todayUtc ? '（今天）' : ''}</td>
                  <td className="num">{d.calls}</td>
                  <td className="num">{formatTokens(d.input_tokens)}</td>
                  <td className="num">{formatTokens(d.output_tokens)}</td>
                  <td className="num">{formatTokens(d.cache_read_tokens)}</td>
                  <td className="num">{formatCost(d.cost_usd)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {days.length > DAILY_TABLE_DEFAULT_ROWS && (
            <div style={{ marginTop: 6 }}>
              <button className="btn secondary" style={{ fontSize: 12 }} onClick={() => setShowAll((v) => !v)}>
                {showAll ? '收起' : `显示全部（共 ${days.length} 天）`}
              </button>
            </div>
          )}
        </>
      )}
    </div>
  );
}

// 柱高基准取「好看的整数」而不是原始最大值，刻度才不会是 7/13/97 这种读数。
// 1/2/5 × 10ⁿ：7 次 → 10，12 次 → 20，137 次 → 200。
function niceMaxCount(n) {
  if (!Number.isFinite(n) || n <= 0) return 1;
  const mag = 10 ** Math.floor(Math.log10(n));
  const scaled = n / mag;
  const nice = scaled <= 1 ? 1 : scaled <= 2 ? 2 : scaled <= 5 ? 5 : 10;
  return nice * mag;
}

// Y 轴刻度是「调用次数」，整数比 1.0K 好读；到万级才值得缩写。
function axisCount(n) {
  if (!Number.isFinite(n) || n < 10_000) return String(Math.round(n));
  return formatTokens(n);
}

// 调用趋势：总账里本来就有逐日桶，这里只做可视化，不新增接口。
// 没有数据的日期不会出现在 days 里，所以这是"活跃日"序列——tooltip 里
// 带日期，避免把间隔当成连续天。
function UsageTrend({ days }) {
  const [span, setSpan] = useState(14);
  const slice = days.slice(0, span).slice().reverse();
  const rawMax = Math.max(...slice.map((d) => Number(d.calls) || 0), 1);
  const yMax = niceMaxCount(rawMax);
  // 三条网格：顶 / 中 / 底。中线取 yMax/2，保持与柱高同一坐标系
  const gridAt = [1, 0.5, 0];
  return (
    <div className="usage-trend-wrap">
      <div className="row between">
        <span className="observe-hint">调用趋势 · 最近 {slice.length} 个活跃日</span>
        <div className="row usage-trend-tabs">
          {[7, 14, 30].map((n) => (
            <button
              key={n}
              type="button"
              className={`usage-trend-tab${span === n ? ' active' : ''}`}
              onClick={() => setSpan(n)}
            >
              {n} 天
            </button>
          ))}
        </div>
      </div>
      <div className="usage-trend-chart">
        {/* Y 轴：默认隐藏，窄屏时优先保住柱子宽度，由 CSS 决定显示 */}
        <div className="usage-trend-yaxis" aria-hidden="true">
          {gridAt.map((f) => (
            <span key={f}>{axisCount(yMax * f)}</span>
          ))}
        </div>
        <div className="usage-trend-area">
          <div className="usage-trend-grid" aria-hidden="true">
            {gridAt.map((f) => (
              <i key={f} style={{ bottom: `${f * 100}%` }} />
            ))}
          </div>
          <div className="usage-trend" role="img" aria-label={`最近 ${slice.length} 个活跃日的调用量，最高 ${rawMax} 次`}>
            {slice.map((d) => {
              const calls = Number(d.calls) || 0;
              return (
                <div
                  className="usage-trend-col"
                  key={d.date}
                  title={[
                    d.date,
                    `${calls} 次调用`,
                    `输入 ${formatTokens(d.input_tokens)} / 输出 ${formatTokens(d.output_tokens)}`,
                    `缓存命中 ${formatTokens(d.cache_read_tokens)}`,
                    formatCost(d.cost_usd),
                  ].join(' · ')}
                >
                  <div className="usage-trend-bar" style={{ height: `${Math.max(2, (calls / yMax) * 100)}%` }} />
                </div>
              );
            })}
          </div>
        </div>
      </div>
      <div className="row between usage-trend-axis usage-trend-axis-indent">
        <span>{slice[0]?.date}</span>
        <span>{slice[slice.length - 1]?.date}</span>
      </div>
    </div>
  );
}
