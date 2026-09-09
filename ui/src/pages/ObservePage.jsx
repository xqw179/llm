import { useState, useEffect, useCallback, useRef, useMemo } from 'react';
import { api } from '../api.js';
import { goTest } from '../nav.js';
import { useVisiblePolling } from '../useVisiblePolling.js';
import { formatTokens, formatHitRate } from '../tokenUsage.js';

// 合并原 Health / Logs 两页：三个子页签（用量/健康/日志）+ 页内过滤 + 日志折叠聚合。
// 日志轮询走 ?after_seq= 增量接口，只搬新增条目；页面不可见时整体停摆。
const MAX_RENDERED = 150;
// 子页签记忆在 sessionStorage：切页回来不丢位置，关浏览器即重置
const TAB_KEY = 'llgw_observe_tab';

// 花费统计卡：从当前进程内存日志环的 usage.cost 累计，不依赖 mgmt_ key。
// 只统计有 cost 的请求（merge 等上游会返回）；这不是跨重启的持久化账单。
function SpendCard() {
  const [spend, setSpend] = useState(null);
  const [loading, setLoading] = useState(false);
  async function load() {
    setLoading(true);
    try { setSpend(await api.spend()); } catch {}
    setLoading(false);
  }
  useEffect(() => { load(); }, []);
  if (!spend) return null;
  return (
    <div className="card" style={{ marginBottom: 12 }}>
      <div className="row between" style={{ marginBottom: 6 }}>
        <span style={{ fontSize: 13, fontWeight: 600 }}>花费（当前进程日志环）</span>
        <button className="btn secondary" onClick={load} disabled={loading} style={{ fontSize: 12 }}>{loading ? '…' : '刷新'}</button>
      </div>
      {spend.total_calls === 0 ? (
        <span style={{ color: 'var(--muted)', fontSize: 13 }}>当前保留日志中暂无带 cost 的请求（需要上游返回 usage.cost，如 merge）</span>
      ) : (
        <>
          <div style={{ fontSize: 20, fontWeight: 700, marginBottom: 6 }}>
            ${spend.total_cost.toFixed(6)} <span style={{ fontSize: 13, color: 'var(--muted)' }}>· {spend.total_calls} 次调用</span>
          </div>
          <div className="meta" style={{ marginBottom: 8 }}>{spend.note || '仅统计当前进程内存日志环中保留的成功请求；重启或滚出后不再计入'}</div>
          <table>
            <thead><tr><th>Provider</th><th>花费 (USD)</th><th>调用次数</th></tr></thead>
            <tbody>
              {spend.providers.map((p) => (
                <tr key={p.id}>
                  <td>{p.id}</td>
                  <td>${p.cost.toFixed(6)}</td>
                  <td>{p.calls}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      )}
    </div>
  );
}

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

// 日用量卡：置顶展示今天（UTC）的用量大数字，下方是完整日桶逐日表。
// 与 TokenUsageCard 的窗口切换解耦——直接拉全量 /api/usage 的 days，
// 不受「近7天/近30天/全部」选择影响；默认只铺最近 14 天，更早的收进
// 「显示全部」按钮，避免账本用久之后把页面顶成双份长表。
const DAILY_TABLE_DEFAULT_ROWS = 14;

function DailyUsageCard() {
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

// Token 用量统计卡：读服务端持久化总账（/api/usage，按 模型×provider×下游agent
// 累计、落盘跨重启不清零）。口径：只计成功请求；input 含缓存命中；
// 上游没报 usage 的成功请求计入调用次数但 token 记 0。
// 模型区块默认折叠成一行汇总（模型名+总量），点击展开明细——模型多时页面不至于被刷穿。
// 近7天/近30天的顶部总量来自精确 UTC 日桶；模型/Provider 明细仍是累计组，
// 仅按最后活跃时间筛选，因此在窗口模式下明确标注口径，避免把累计组误认成日账。
function TokenUsageCard() {
  const [usage, setUsage] = useState(null);
  const [expandedModels, setExpandedModels] = useState(() => new Set());
  // 时间窗口：null=全部累计，7/30=只看最后活跃时间在最近 N 天的分组（按 updated_at）；
  // 分组内仍返回从总账开始的累计值。
  const [windowDays, setWindowDays] = useState(null);
  const load = useCallback(async () => {
    try { setUsage(await api.usage(windowDays)); } catch {}
  }, [windowDays]);
  useEffect(() => { load(); }, [load]);
  // 总账变化节奏比日志慢，跟随观测页 3 秒轮询刷新即可
  useVisiblePolling(load, 3000, [load]);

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
          { label: '估算花费', value: `$${Number(t.cost_usd || 0).toFixed(6)}`, color: 'var(--text)' },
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
            <thead><tr><th>日期</th><th>调用</th><th>输入</th><th>输出</th><th>缓存命中</th><th>花费 USD</th></tr></thead>
            <tbody>
              {usage.days.map((d) => <tr key={d.date}>
                <td>{d.date}</td><td>{d.calls}</td><td>{formatTokens(d.input_tokens)}</td><td>{formatTokens(d.output_tokens)}</td><td>{formatTokens(d.cache_read_tokens)}</td><td>${Number(d.cost_usd || 0).toFixed(6)}</td>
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
                {formatTokens(m.input_tokens + m.output_tokens)} tok · 输入 {formatTokens(m.input_tokens)} · 输出 {formatTokens(m.output_tokens)} · 缓存命中 {formatTokens(m.cache_read_tokens)} · ${m.cost_usd.toFixed(6)} · {m.calls} 次
              </span>
            </div>
            {open && (
              <table style={{ marginTop: 8 }}>
                <thead>
                  <tr>
                    <th>Provider</th><th>下游</th><th>调用</th><th>输入</th><th>输出</th><th>总 Tokens</th><th>缓存命中</th><th>花费 USD</th>
                  </tr>
                </thead>
                <tbody>
                  {m.rows.map((g) => (
                    <tr key={g.key}>
                      <td>{g.provider_id}</td>
                      <td>{g.agent}</td>
                      <td>{g.calls}</td>
                      <td>{formatTokens(g.input_tokens)}</td>
                      <td>{formatTokens(g.output_tokens)}</td>
                      <td>{formatTokens(g.input_tokens + g.output_tokens)}</td>
                      <td>
                        {formatTokens(g.cache_read_tokens)}
                        <span className="meta">（{formatHitRate(g.cache_hit_rate)}）</span>
                      </td>
                      <td>${Number(g.cost_usd || 0).toFixed(6)}</td>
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

// 日志过滤 + 折叠聚合是纯逻辑：连续同 model+provider+成功 的请求压成一条摘要。
// 失败请求（final_status>=400 或无状态）永远独立成行且排在最前。
function collapseSuccessfulLogs(items) {
  const failures = [];
  const okRuns = [];        // { model, provider_id, client_kind, count, lastAt, lastSeq }
  const runMap = new Map(); // key -> okRuns 下标，保持首次出现顺序
  for (const log of items) {
    const ok = log.final_status != null && log.final_status < 400;
    if (!ok) { failures.push(log); continue; }
    const key = `${log.model || '-'}::${log.provider_id || '-'}::${log.client_kind || '-'}`;
    if (runMap.has(key)) {
      const run = okRuns[runMap.get(key)];
      run.count += 1;
      if ((log.seq || 0) > (run.lastSeq || 0)) { run.lastSeq = log.seq; run.lastAt = log.at; }
    } else {
      runMap.set(key, okRuns.length);
      okRuns.push({ model: log.model || '-', provider_id: log.provider_id || '-', client_kind: log.client_kind || '-', count: 1, lastSeq: log.seq, lastAt: log.at });
    }
  }
  // 新请求排前面的体验与日志流一致：运行摘要按最新 seq 降序，失败按原有顺序（items 本身新在前）
  okRuns.sort((a, b) => (b.lastSeq || 0) - (a.lastSeq || 0));
  return { failures, okRuns };
}

// 展开一条折叠运行后的原始成功日志（按 seq 匹配会漏跨轮次条目，直接按 key 过滤全量）
function logsOfRun(items, run) {
  return items.filter((l) =>
    l.final_status != null && l.final_status < 400
    && (l.model || '-') === run.model
    && (l.provider_id || '-') === run.provider_id
    && (l.client_kind || '-') === run.client_kind
  );
}

function LogEntry({ log, expanded, onToggle }) {
  function statusBadge(status) {
    if (!status) return <span className="badge muted">-</span>;
    if (status < 300) return <span className="badge ok">{status}</span>;
    if (status < 500) return <span className="badge warn">{status}</span>;
    return <span className="badge err">{status}</span>;
  }
  return (
    <div className="log-entry">
      <div className="row between" style={{ cursor: 'pointer' }} onClick={onToggle}>
        <span>
          {statusBadge(log.final_status)}{' '}
          <strong>{log.model}</strong>{' '}
          <span className="meta">via {log.client_kind}</span>{' '}
          {log.provider_id && <span className="meta">→ {log.provider_id}</span>}
          {/* 上游因 max_tokens 截断是"成功但内容不完整"，行首亮出避免被当成正常成功 */}
          {log.truncated && (
            <span className="badge warn" title={`输出被 max_tokens 截断（finish_reason=${log.finish_reason || 'length'}），回复不完整；可检查 max_tokens/网关 default_max_tokens 配置`}>已截断</span>
          )}
          {log.client_agent && log.client_agent !== 'unknown' && (
            <span className="badge muted" title="下游客户端类型（按 User-Agent 识别）">{log.client_agent}</span>
          )}
          {log.stream && <span className="badge muted">stream</span>}
          {typeof log.cost === 'number' && <span className="badge muted">${log.cost.toFixed(6)}</span>}
          {/* 缓存命中量是判断提示缓存有没有真的生效的唯一信号，直接摆在行首 */}
          {log.cache_read_tokens > 0 && (
            <span className="badge muted" title="命中提示缓存的输入 token">缓存命中 {log.cache_read_tokens}</span>
          )}
          {log.cache_write_tokens > 0 && (
            <span className="badge muted" title="写入提示缓存的输入 token">缓存写入 {log.cache_write_tokens}</span>
          )}
        </span>
        <span className="meta">{new Date(log.at).toLocaleTimeString()} · {log.duration_ms}ms</span>
      </div>
      {expanded && (
        <div>
          {log.model && (
            <div style={{ margin: '6px 0' }}>
              <button className="btn secondary" onClick={() => goTest(log.model)}>
                去测试控制台复现（{log.model}{log.provider_id ? ` → ${log.provider_id}` : ''}）
              </button>
            </div>
          )}
          <pre>{JSON.stringify(log, null, 2)}</pre>
        </div>
      )}
    </div>
  );
}

export default function ObservePage() {
  const [tab, setTab] = useState(() => sessionStorage.getItem(TAB_KEY) || 'usage');
  const [health, setHealth] = useState([]);
  const [items, setItems] = useState([]);
  const [auto, setAuto] = useState(true);
  const [onlyFail, setOnlyFail] = useState(false);
  const [filterModel, setFilterModel] = useState('');
  const [filterProvider, setFilterProvider] = useState('');
  const [expanded, setExpanded] = useState(null);
  const [expandedRuns, setExpandedRuns] = useState(() => new Set());
  const [error, setError] = useState('');
  const lastSeq = useRef(0);
  const bootIdRef = useRef(null);

  function switchTab(next) {
    setTab(next);
    sessionStorage.setItem(TAB_KEY, next);
  }

  const loadAll = useCallback(async () => {
    try {
      const [h, ping, l] = await Promise.all([api.health(), api.ping(), api.logs(100)]);
      if (ping?.boot_id) bootIdRef.current = ping.boot_id;
      setHealth(h);
      setItems(l);
      lastSeq.current = l.reduce((m, x) => Math.max(m, x.seq || 0), 0);
      setError('');
    } catch (e) {
      setError(e.message);
    }
  }, []);

  // 增量刷新：健康全量（条目很少）+ 日志只拉 seq 之后的新条目。
  // 三个子页签共用同一条轮询：切页不重新挂载，回来数据就是新的。
  const poll = useCallback(async () => {
    try {
      const [h, ping, fresh] = await Promise.all([api.health(), api.ping(), api.logsSince(lastSeq.current)]);
      // 网关重启后日志 seq 从 0 重新计数:继续用旧游标会漏掉一整批新日志
      // (要等计数器重新涨过旧值)。boot_id 变了就重置游标和已渲染列表,
      // 下一轮从 0 全量补齐;本轮回传的 fresh 是按旧游标算的,直接丢弃。
      if (ping?.boot_id && bootIdRef.current && ping.boot_id !== bootIdRef.current) {
        bootIdRef.current = ping.boot_id;
        lastSeq.current = 0;
        setItems([]);
        setHealth(h);
        setError('');
        return;
      }
      if (ping?.boot_id) bootIdRef.current = ping.boot_id;
      setHealth(h);
      if (fresh.length > 0) {
        lastSeq.current = fresh[fresh.length - 1].seq;
        setItems((prev) => [...[...fresh].reverse(), ...prev].slice(0, MAX_RENDERED));
      }
      setError('');
    } catch (e) {
      setError(e.message);
    }
  }, []);

  useEffect(() => { loadAll(); }, [loadAll]);
  useVisiblePolling(poll, auto ? 3000 : null, [poll, auto]);

  async function reset(provider_id, model) {
    try {
      setHealth(await api.resetHealth(provider_id, model));
    } catch (e) {
      setError(e.message);
    }
  }

  async function clear() {
    if (!confirm('清空所有本地日志？（只影响网关内存日志，不影响 provider 侧记录）')) return;
    try {
      await api.clearLogs();
      lastSeq.current = 0;
      setItems([]);
      setExpandedRuns(new Set());
    } catch (e) {
      setError(e.message);
    }
  }

  function cooldownLeft(e) {
    if (e.available || !e.cooldown_until) return '-';
    const s = Math.max(0, Math.ceil((e.cooldown_until - Date.now()) / 1000));
    return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
  }

  // 过滤选项从当前已渲染日志派生：模型/provider 下拉不需要全量枚举
  const knownModels = useMemo(
    () => [...new Set(items.map((l) => l.model).filter(Boolean))].sort(),
    [items],
  );
  const knownProviders = useMemo(
    () => [...new Set(items.map((l) => l.provider_id).filter(Boolean))].sort(),
    [items],
  );

  const filtered = items.filter((l) => {
    if (onlyFail && l.final_status != null && l.final_status < 400) return false;
    if (filterModel && l.model !== filterModel) return false;
    if (filterProvider && l.provider_id !== filterProvider) return false;
    return true;
  });

  const { failures, okRuns } = useMemo(() => collapseSuccessfulLogs(filtered), [filtered]);
  // 折叠运行点开后展示其原始日志；运行的 key 含 seq 无意义，用 model::provider::kind 定位
  function toggleRun(runKey) {
    setExpandedRuns((prev) => {
      const next = new Set(prev);
      if (next.has(runKey)) next.delete(runKey); else next.add(runKey);
      return next;
    });
  }

  return (
    <div>
      <div className="row between">
        <h2>观测</h2>
        <div className="row">
          <label style={{ fontSize: 13, color: 'var(--muted)' }}>
            <input type="checkbox" checked={auto} onChange={(e) => setAuto(e.target.checked)} /> 实时刷新
          </label>
          <button className="btn secondary" onClick={loadAll}>刷新</button>
          {tab === 'logs' && <button className="btn danger" onClick={clear}>清空日志</button>}
        </div>
      </div>
      {error && <div className="alert err">{error}</div>}

      {/* 子页签：沿用侧栏 active 的视觉语言 */}
      <div className="observe-tabs">
        {[
          { id: 'usage', label: '用量' },
          { id: 'health', label: '健康' },
          { id: 'logs', label: `日志${failures.length > 0 ? `（${failures.length} 失败）` : ''}` },
        ].map((t) => (
          <button
            key={t.id}
            className={tab === t.id ? 'active' : ''}
            onClick={() => switchTab(t.id)}
          >
            {t.label}
          </button>
        ))}
      </div>

      {tab === 'usage' && (
        <>
          <DailyUsageCard />
          <TokenUsageCard />
          <SpendCard />
        </>
      )}

      {tab === 'health' && (
        <div className="card">
          <table>
            <thead>
              <tr>
                <th>Provider</th><th>模型</th><th>可用</th><th>成功率</th><th>EWMA 延迟</th><th>选择次数</th><th>连续失败</th>
                <th>最近错误</th><th>冷却剩余</th><th>最近成功</th><th></th>
              </tr>
            </thead>
            <tbody>
              {health.map((e) => (
                <tr key={`${e.provider_id}::${e.model}`}>
                  <td>{e.provider_id}</td>
                  <td>{e.model}</td>
                  <td><span className={`badge ${e.available ? 'ok' : 'err'}`}>{e.available ? '可用' : '冷却中'}</span></td>
                  <td>{(e.successes || e.failures) ? `${Math.round((e.successes || 0) / ((e.successes || 0) + (e.failures || 0)) * 100)}% (${e.successes || 0}/${(e.successes || 0) + (e.failures || 0)})` : '-'}</td>
                  <td>{Number.isFinite(e.ewma_latency_ms) ? `${Math.round(e.ewma_latency_ms)}ms` : '-'}</td>
                  <td>{e.selections || 0}</td>
                  <td>{e.consecutive_failures}</td>
                  <td>{e.last_error || '-'}</td>
                  <td className="cooldown-left">{cooldownLeft(e)}</td>
                  <td>{e.last_success_at ? new Date(e.last_success_at).toLocaleTimeString() : '-'}</td>
                  <td>
                    <button className="btn secondary" onClick={() => reset(e.provider_id, e.model)}>重置</button>{' '}
                    <button className="btn secondary" title="去测试控制台验证此模型" onClick={() => goTest(e.model)}>测试</button>
                  </td>
                </tr>
              ))}
              {health.length === 0 && (
                <tr><td colSpan={11} style={{ color: 'var(--muted)' }}>暂无健康记录（还没有任何请求发生过失败/成功）</td></tr>
              )}
            </tbody>
          </table>
        </div>
      )}

      {tab === 'logs' && (
        <div className="card">
          <div className="row between" style={{ marginBottom: 6 }}>
            <span style={{ fontSize: 13, fontWeight: 600 }}>请求日志</span>
            <span className="observe-hint">
              {auto ? '每 3 秒增量更新（页面切后台自动暂停）' : '实时刷新已关闭'}
            </span>
          </div>
          <div className="row" style={{ marginBottom: 10 }}>
            <label style={{ fontSize: 13, color: 'var(--muted)' }}>
              <input type="checkbox" checked={onlyFail} onChange={(e) => setOnlyFail(e.target.checked)} /> 仅失败
            </label>
            <select value={filterModel} onChange={(e) => setFilterModel(e.target.value)} style={{ fontSize: 12 }}>
              <option value="">全部模型</option>
              {knownModels.map((m) => <option key={m} value={m}>{m}</option>)}
            </select>
            <select value={filterProvider} onChange={(e) => setFilterProvider(e.target.value)} style={{ fontSize: 12 }}>
              <option value="">全部 Provider</option>
              {knownProviders.map((p) => <option key={p} value={p}>{p}</option>)}
            </select>
            {(filterModel || filterProvider || onlyFail) && (
              <button className="btn secondary" style={{ fontSize: 12 }} onClick={() => { setFilterModel(''); setFilterProvider(''); setOnlyFail(false); }}>
                清除过滤
              </button>
            )}
            <span className="observe-hint">
              {filtered.length}/{items.length} 条
            </span>
          </div>

          {/* 失败请求完整一行、排最前：观测页十有八九是来找失败的 */}
          {failures.map((log) => (
            <LogEntry
              key={log.id || log.seq}
              log={log}
              expanded={expanded === log.seq}
              onToggle={() => setExpanded(expanded === log.seq ? null : log.seq)}
            />
          ))}

          {/* 成功请求按 model+provider+kind 折叠成一行摘要，点开看原始条目 */}
          {okRuns.map((run) => {
            const runKey = `${run.model}::${run.provider_id}::${run.client_kind}`;
            const open = expandedRuns.has(runKey);
            return (
              <div className="log-entry" key={runKey}>
                <div className="row between" style={{ cursor: 'pointer' }} onClick={() => toggleRun(runKey)}>
                  <span>
                    <span className="badge ok">200</span>{' '}
                    <strong>{run.model}</strong>{' '}
                    <span className="meta">via {run.client_kind}</span>{' '}
                    {run.provider_id !== '-' && <span className="meta">→ {run.provider_id}</span>}
                    <span className="badge muted" title="窗口内连续成功的同路由请求折叠计数">×{run.count}</span>
                  </span>
                  <span className="meta">最近 {run.lastAt ? new Date(run.lastAt).toLocaleTimeString() : '-'}{open ? ' · 点击收起' : ' · 点击展开'}</span>
                </div>
                {open && logsOfRun(filtered, run).map((log) => (
                  <div key={log.seq} style={{ paddingLeft: 16 }}>
                    <LogEntry log={log} expanded={expanded === log.seq} onToggle={() => setExpanded(expanded === log.seq ? null : log.seq)} />
                  </div>
                ))}
              </div>
            );
          })}

          {failures.length === 0 && okRuns.length === 0 && (
            <div style={{ color: 'var(--muted)' }}>
              {items.length === 0 ? '暂无日志' : '没有匹配过滤条件的日志'}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
