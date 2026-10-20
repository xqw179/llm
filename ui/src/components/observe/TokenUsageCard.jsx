import { useState, useEffect, useCallback } from 'react';
import { api } from '../../api.js';
import { useVisiblePolling } from '../../useVisiblePolling.js';
import { formatTokens, formatHitRate, formatCost } from '../../tokenUsage.js';

// 用量时间窗口切换：服务端按组级最后调用时间过滤，废除模型不再永久占格。
function UsageWindowSwitch({ windowDays, onChange }) {
  return (
    <div className="row" style={{ gap: 4 }}>
      {[
        { days: 7, label: '近7天' },
        { days: 30, label: '近30天' },
        { days: null, label: '全部' },
      ].map((w) => (
        <button
          key={w.label}
          className={`btn secondary ${windowDays === w.days ? 'active' : ''}`}
          style={{
            fontSize: 12, padding: '3px 10px',
            ...(windowDays === w.days ? { borderColor: 'var(--accent)', color: 'var(--accent)' } : {}),
          }}
          onClick={() => onChange(w.days)}
        >
          {w.label}
        </button>
      ))}
    </div>
  );
}

// Token 用量统计卡：读服务端持久化总账（/api/usage，按 模型×provider×下游agent
// 累计、落盘跨重启不清零）。口径：只计成功请求；input 含缓存命中；
// 上游没报 usage 的成功请求计入调用次数但 token 记 0。
// 模型区块默认折叠成一行汇总（模型名+总量），点击展开明细——模型多时页面不至于被刷穿。
// 近7天/近30天的顶部总量来自精确 UTC 日桶；模型/Provider 明细仍是累计组，
// 仅按最后活跃时间筛选，因此在窗口模式下明确标注口径，避免把累计组误认成日账。
// 默认「全部」窗口时复用 ObservePage 下发的完整账本（与 DailyUsageCard 共享，
// 不重复请求）；只有切到近7天/近30天才单独按窗口拉取。
export default function TokenUsageCard({ fullUsage }) {
  const [expandedModels, setExpandedModels] = useState(() => new Set());
  // 时间窗口：null=全部累计（复用 fullUsage），7/30=只看最后活跃时间在最近 N 天
  // 的分组（按 updated_at）；分组内仍返回从总账开始的累计值。
  const [windowDays, setWindowDays] = useState(null);
  const [windowUsage, setWindowUsage] = useState(null);
  const loadWindow = useCallback(async () => {
    if (!windowDays) { setWindowUsage(null); return; }
    try { setWindowUsage(await api.usage(windowDays)); } catch {}
  }, [windowDays]);
  useEffect(() => { loadWindow(); }, [loadWindow]);
  // 仅在选中窗口时轮询；默认「全部」走 fullUsage，不发额外请求
  useVisiblePolling(loadWindow, windowDays ? 3000 : null, [loadWindow, windowDays]);

  const usage = windowDays ? windowUsage : fullUsage;

  const t = windowDays ? usage?.period_totals : usage?.totals;
  const windowLabel = windowDays ? `最近 ${windowDays} 天` : '全部';
  if (!t || t.calls === 0) {
    return (
      <div className="card" style={{ marginBottom: 12 }}>
        <div className="row between" style={{ marginBottom: 6 }}>
          <span style={{ fontSize: 13, fontWeight: 600 }}>Token 用量</span>
          <UsageWindowSwitch windowDays={windowDays} onChange={setWindowDays} />
        </div>
        <span style={{ color: 'var(--muted)', fontSize: 13 }}>
          {windowDays ? `${windowLabel}暂无成功请求的用量记录（可切回"全部"看累计）` : '暂无成功请求的用量记录'}
        </span>
      </div>
    );
  }

  // 按模型聚合区块：groups 是 模型×provider×agent 粒度，这里上卷到模型一级。
  const modelMap = new Map();
  for (const g of usage.groups) {
    if (!modelMap.has(g.model)) {
      modelMap.set(g.model, { model: g.model, calls: 0, input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cost_usd: 0, rows: [] });
    }
    const m = modelMap.get(g.model);
    m.calls += g.calls;
    m.input_tokens += g.input_tokens;
    m.output_tokens += g.output_tokens;
    m.cache_read_tokens += g.cache_read_tokens;
    m.cost_usd += Number(g.cost_usd || 0);
    m.rows.push(g);
  }
  const models = [...modelMap.values()].sort((a, b) => b.calls - a.calls || a.model.localeCompare(b.model));

  function toggleModel(model) {
    setExpandedModels((prev) => {
      const next = new Set(prev);
      if (next.has(model)) next.delete(model); else next.add(model);
      return next;
    });
  }

  return (
    <div className="card" style={{ marginBottom: 12 }}>
      <div className="row between" style={{ marginBottom: 10 }}>
        <span style={{ fontSize: 13, fontWeight: 600 }}>
          Token 用量（{windowDays ? `${windowLabel}${usage?.period_estimated ? '日桶（含旧账估算）' : '完整 UTC 日桶'}` : '累计总账，重启不清零'}）
        </span>
        <UsageWindowSwitch windowDays={windowDays} onChange={setWindowDays} />
      </div>
      {/* 顶部大数字块：第一眼看的总量；总 Tokens = 输入 + 输出 */}
      <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap', marginBottom: 12 }}>
        {[
          { label: '总 Tokens', value: formatTokens(t.input_tokens + t.output_tokens), color: 'var(--text)' },
          { label: '输入', value: formatTokens(t.input_tokens), color: 'var(--text)' },
          { label: '输出', value: formatTokens(t.output_tokens), color: 'var(--text)' },
          { label: '缓存命中', value: formatTokens(t.cache_read_tokens), color: 'var(--ok)' },
          { label: '缓存命中率', value: formatHitRate(t.cache_hit_rate), color: 'var(--ok)' },
          { label: '调用次数', value: String(t.calls), color: 'var(--text)' },
          { label: '估算花费', value: formatCost(t.cost_usd), color: 'var(--text)' },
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

      {windowDays && (usage.days?.length || 0) > 0 && (
        <div className="usage-days">
          <div className="observe-hint">按完整 UTC 日期统计{usage.period_estimated ? '；从旧版迁移的历史累计只可估算到最后活跃日' : ''}</div>
          <table>
            <thead><tr><th>日期</th><th className="num">调用</th><th className="num">输入</th><th className="num">输出</th><th className="num">缓存命中</th><th className="num">花费 USD</th></tr></thead>
            <tbody>
              {usage.days.map((d) => <tr key={d.date}>
                <td>{d.date}</td><td className="num">{d.calls}</td><td className="num">{formatTokens(d.input_tokens)}</td><td className="num">{formatTokens(d.output_tokens)}</td><td className="num">{formatTokens(d.cache_read_tokens)}</td><td className="num">{formatCost(d.cost_usd)}</td>
              </tr>)}
            </tbody>
          </table>
        </div>
      )}

      {/* 按模型区块：默认折叠为一行汇总，点击展开 provider×下游 明细表 */}
      {models.map((m) => {
        const open = expandedModels.has(m.model);
        return (
          <div
            key={m.model}
            style={{
              background: 'var(--panel-2)', border: '1px solid var(--border)',
              borderRadius: 8, padding: '8px 12px', marginBottom: 8,
            }}
          >
            <div
              className="model-header"
              onClick={() => toggleModel(m.model)}
              title={open ? '收起明细' : '展开明细'}
            >
              <div className="model-heading">
                <span className={`chevron ${open ? 'open' : ''}`}>▶</span>
                <span className="model-name">{m.model}</span>
              </div>
              <span style={{ fontSize: 12, color: 'var(--muted)' }}>
                {formatTokens(m.input_tokens + m.output_tokens)} tok · 输入 {formatTokens(m.input_tokens)} · 输出 {formatTokens(m.output_tokens)} · 缓存命中 {formatTokens(m.cache_read_tokens)} · {formatCost(m.cost_usd)} · {m.calls} 次
              </span>
            </div>
            {open && (
              <table style={{ marginTop: 8 }}>
                <thead>
                  <tr>
                    <th>Provider</th><th>下游</th><th className="num">调用</th><th className="num">输入</th><th className="num">输出</th><th className="num">总 Tokens</th><th className="num">缓存命中</th><th className="num">花费 USD</th>
                  </tr>
                </thead>
                <tbody>
                  {m.rows.map((g) => (
                    <tr key={g.key}>
                      <td>{g.provider_id}</td>
                      <td>{g.agent}</td>
                      <td className="num">{g.calls}</td>
                      <td className="num">{formatTokens(g.input_tokens)}</td>
                      <td className="num">{formatTokens(g.output_tokens)}</td>
                      <td className="num">{formatTokens(g.input_tokens + g.output_tokens)}</td>
                      <td className="num">
                        {formatTokens(g.cache_read_tokens)}
                        <span className="meta">（{formatHitRate(g.cache_hit_rate)}）</span>
                      </td>
                      <td className="num">{formatCost(g.cost_usd)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
        );
      })}

      {/* 下游 agent 维度：谁在用网关一目了然 */}
      {(usage.by_agent?.length || 0) > 0 && (
        <div style={{ marginTop: 4 }}>
          <div style={{ fontSize: 12, color: 'var(--muted)', marginBottom: 6 }}>按下游客户端</div>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            {usage.by_agent.map((a) => (
              <span
                key={a.agent}
                className="badge muted"
                title={`输入 ${formatTokens(a.input_tokens)} · 输出 ${formatTokens(a.output_tokens)}`}
              >
                {a.agent} · {a.calls} 次 · {formatTokens(a.input_tokens + a.output_tokens)} tok
              </span>
            ))}
          </div>
        </div>
      )}
      <div className="meta" style={{ marginTop: 6 }}>
        {windowDays ? `顶部和日期表是${windowLabel}完整 UTC 日桶${usage.period_estimated ? '（旧版迁移数据含估算）' : ''}；下方模型/Provider 明细只按最后活跃时间筛选，数值仍为该组累计` : '自网关首次启用总账起累计'}；点击模型行展开明细，区块按调用次数排序
      </div>
    </div>
  );
}
