import { useState, useEffect, useCallback } from 'react';
import { api } from '../../api.js';
import { useVisiblePolling } from '../../useVisiblePolling.js';
import { formatTokens } from '../../tokenUsage.js';

// 日用量卡：置顶展示今天（UTC）的用量大数字，下方是完整日桶逐日表。
// 与 TokenUsageCard 的窗口切换解耦——直接拉全量 /api/usage 的 days，
// 不受「近7天/近30天/全部」选择影响；默认只铺最近 14 天，更早的收进
// 「显示全部」按钮，避免账本用久之后把页面顶成双份长表。
const DAILY_TABLE_DEFAULT_ROWS = 14;

export default function DailyUsageCard() {
  const [usage, setUsage] = useState(null);
  const [showAll, setShowAll] = useState(false);
  const load = useCallback(async () => {
    try { setUsage(await api.usage()); } catch {}
  }, []);
  useEffect(() => { load(); }, [load]);
  useVisiblePolling(load, 3000, [load]);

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
      <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap', marginBottom: 10 }}>
        {[
          { label: `今日（${todayUtc}）调用`, value: String(today.calls), color: 'var(--text)' },
          { label: '输入', value: formatTokens(today.input_tokens), color: 'var(--text)' },
          { label: '输出', value: formatTokens(today.output_tokens), color: 'var(--text)' },
          { label: '缓存命中', value: formatTokens(today.cache_read_tokens), color: 'var(--ok)' },
          { label: '估算花费', value: `$${Number(today.cost_usd || 0).toFixed(6)}`, color: 'var(--text)' },
        ].map((s) => (
          <div
            key={s.label}
            style={{
              flex: '1 1 120px', minWidth: 120, background: 'var(--panel-2)',
              border: '1px solid var(--border)', borderRadius: 8, padding: '10px 12px',
            }}
          >
            <div style={{ fontSize: 20, fontWeight: 700, color: s.color }}>{s.value}</div>
            <div style={{ fontSize: 12, color: 'var(--muted)', marginTop: 2 }}>{s.label}</div>
          </div>
        ))}
      </div>

      {days.length === 0 ? (
        <span style={{ color: 'var(--muted)', fontSize: 13 }}>总账暂无任何成功请求记录</span>
      ) : (
        <>
          <table>
            <thead><tr><th>日期</th><th>调用</th><th>输入</th><th>输出</th><th>缓存命中</th><th>花费 USD</th></tr></thead>
            <tbody>
              {visibleDays.map((d) => (
                <tr key={d.date} style={d.date === todayUtc ? { fontWeight: 700 } : undefined}>
                  <td>{d.date}{d.date === todayUtc ? '（今天）' : ''}</td>
                  <td>{d.calls}</td>
                  <td>{formatTokens(d.input_tokens)}</td>
                  <td>{formatTokens(d.output_tokens)}</td>
                  <td>{formatTokens(d.cache_read_tokens)}</td>
                  <td>${Number(d.cost_usd || 0).toFixed(6)}</td>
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
