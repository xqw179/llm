import { useState, useEffect, useCallback, useRef } from 'react';
import { api } from '../api.js';
import { goTest } from '../nav.js';
import { useVisiblePolling } from '../useVisiblePolling.js';
import { formatTokens, formatHitRate } from '../tokenUsage.js';

// 合并原 Health / Logs 两页：上半健康表，下半增量日志流。
// 日志轮询走 ?after_seq= 增量接口，只搬新增条目；页面不可见时整体停摆。
const MAX_RENDERED = 150;

// 花费统计卡：从日志的 usage.cost 累计，不依赖 mgmt_ key。
// 只统计有 cost 的请求（merge 等上游会返回），显示每个 provider 的累计花费和调用次数。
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
        <span style={{ fontSize: 13, fontWeight: 600 }}>累计花费（来自 usage.cost）</span>
        <button className="btn secondary" onClick={load} disabled={loading} style={{ fontSize: 12 }}>{loading ? '…' : '刷新'}</button>
      </div>
      {spend.total_calls === 0 ? (
        <span style={{ color: 'var(--muted)', fontSize: 13 }}>暂无带 cost 的请求记录（需要上游返回 usage.cost，如 merge）</span>
      ) : (
        <>
          <div style={{ fontSize: 20, fontWeight: 700, marginBottom: 6 }}>
            ${spend.total_cost.toFixed(6)} <span style={{ fontSize: 13, color: 'var(--muted)' }}>· {spend.total_calls} 次调用</span>
          </div>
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

// Token 用量统计卡：读服务端持久化总账（/api/usage，按 模型×provider×下游agent
// 累计、落盘跨重启不清零）。口径：只计成功请求；input 含缓存命中；
// 上游没报 usage 的成功请求计入调用次数但 token 记 0。
function TokenUsageCard() {
  const [usage, setUsage] = useState(null);
  const load = useCallback(async () => {
    try { setUsage(await api.usage()); } catch {}
  }, []);
  useEffect(() => { load(); }, [load]);
  // 总账变化节奏比日志慢，跟随观测页 3 秒轮询刷新即可
  useVisiblePolling(load, 3000, [load]);

  const t = usage?.totals;
  if (!t || t.calls === 0) {
    return (
      <div className="card" style={{ marginBottom: 12 }}>
        <div style={{ fontSize: 13, fontWeight: 600, marginBottom: 6 }}>Token 用量（累计总账）</div>
        <span style={{ color: 'var(--muted)', fontSize: 13 }}>暂无成功请求的用量记录</span>
      </div>
    );
  }
  return (
    <div className="card" style={{ marginBottom: 12 }}>
      <div style={{ fontSize: 13, fontWeight: 600, marginBottom: 10 }}>Token 用量（累计总账，重启不清零）</div>
      {/* 顶部大数字块：第一眼看的总量；总 Tokens = 输入 + 输出 */}
      <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap', marginBottom: 12 }}>
        {[
          { label: '总 Tokens', value: formatTokens(t.input_tokens + t.output_tokens), color: 'var(--text)' },
          { label: '输入', value: formatTokens(t.input_tokens), color: 'var(--text)' },
          { label: '输出', value: formatTokens(t.output_tokens), color: 'var(--text)' },
          { label: '缓存命中', value: formatTokens(t.cache_read_tokens), color: 'var(--ok)' },
          { label: '缓存命中率', value: formatHitRate(t.cache_hit_rate), color: 'var(--ok)' },
          { label: '调用次数', value: String(t.calls), color: 'var(--text)' },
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

      {/* 下游 agent 维度：谁在用网关一目了然 */}
      {(usage.by_agent?.length || 0) > 0 && (
        <div style={{ marginBottom: 12 }}>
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

      <table>
        <thead>
          <tr>
            <th>模型 / Provider</th><th>下游</th><th>调用</th><th>输入</th><th>输出</th><th>总 Tokens</th><th>缓存命中</th>
          </tr>
        </thead>
        <tbody>
          {usage.groups.map((g) => (
            <tr key={g.key}>
              <td><strong>{g.model}</strong> <span className="meta">via {g.provider_id}</span></td>
              <td>{g.agent}</td>
              <td>{g.calls}</td>
              <td>{formatTokens(g.input_tokens)}</td>
              <td>{formatTokens(g.output_tokens)}</td>
              <td>{formatTokens(g.input_tokens + g.output_tokens)}</td>
              <td>
                {formatTokens(g.cache_read_tokens)}
                <span className="meta">（{formatHitRate(g.cache_hit_rate)}）</span>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <div className="meta" style={{ marginTop: 6 }}>
        自网关首次启用总账起累计；明细表较大时按调用次数排序
      </div>
    </div>
  );
}

export default function ObservePage() {
  const [health, setHealth] = useState([]);
  const [items, setItems] = useState([]);
  const [auto, setAuto] = useState(true);
  const [onlyFail, setOnlyFail] = useState(false);
  const [expanded, setExpanded] = useState(null);
  const [error, setError] = useState('');
  const lastSeq = useRef(0);
  const bootIdRef = useRef(null);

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

  // 增量刷新：健康全量（条目很少）+ 日志只拉 seq 之后的新条目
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
    } catch (e) {
      setError(e.message);
    }
  }

  function statusBadge(status) {
    if (!status) return <span className="badge muted">-</span>;
    if (status < 300) return <span className="badge ok">{status}</span>;
    if (status < 500) return <span className="badge warn">{status}</span>;
    return <span className="badge err">{status}</span>;
  }

  function cooldownLeft(e) {
    if (e.available || !e.cooldown_until) return '-';
    const s = Math.max(0, Math.ceil((e.cooldown_until - Date.now()) / 1000));
    return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
  }

  const visibleLogs = onlyFail
    ? items.filter((l) => l.final_status == null || l.final_status >= 400)
    : items;

  return (
    <div>
      <div className="row between">
        <h2>观测</h2>
        <div className="row">
          <label style={{ fontSize: 13, color: 'var(--muted)' }}>
            <input type="checkbox" checked={auto} onChange={(e) => setAuto(e.target.checked)} /> 实时刷新
          </label>
          <label style={{ fontSize: 13, color: 'var(--muted)' }}>
            <input type="checkbox" checked={onlyFail} onChange={(e) => setOnlyFail(e.target.checked)} /> 仅失败
          </label>
          <button className="btn secondary" onClick={loadAll}>刷新</button>
          <button className="btn danger" onClick={clear}>清空日志</button>
        </div>
      </div>
      {error && <div className="alert err">{error}</div>}

      <TokenUsageCard />

      <SpendCard />

      <div className="card">
        <table>
          <thead>
            <tr>
              <th>Provider</th><th>模型</th><th>可用</th><th>连续失败</th>
              <th>最近错误</th><th>冷却剩余</th><th>最近成功</th><th></th>
            </tr>
          </thead>
          <tbody>
            {health.map((e) => (
              <tr key={`${e.provider_id}::${e.model}`}>
                <td>{e.provider_id}</td>
                <td>{e.model}</td>
                <td><span className={`badge ${e.available ? 'ok' : 'err'}`}>{e.available ? '可用' : '冷却中'}</span></td>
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
              <tr><td colSpan={8} style={{ color: 'var(--muted)' }}>暂无健康记录（还没有任何请求发生过失败/成功）</td></tr>
            )}
          </tbody>
        </table>
      </div>

      <div className="card">
        <div className="row between" style={{ marginBottom: 6 }}>
          <span style={{ fontSize: 13, fontWeight: 600 }}>请求日志</span>
          <span className="observe-hint">
            {auto ? '每 3 秒增量更新（页面切后台自动暂停）' : '实时刷新已关闭'}
            {onlyFail && ` · 已过滤，仅显示失败 ${visibleLogs.length}/${items.length} 条`}
          </span>
        </div>
        {visibleLogs.map((log) => (
          <div className="log-entry" key={log.id || log.seq}>
            <div className="row between" style={{ cursor: 'pointer' }} onClick={() => setExpanded(expanded === log.seq ? null : log.seq)}>
              <span>
                {statusBadge(log.final_status)}{' '}
                <strong>{log.model}</strong>{' '}
                <span className="meta">via {log.client_kind}</span>{' '}
                {log.provider_id && <span className="meta">→ {log.provider_id}</span>}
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
            {expanded === log.seq && (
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
        ))}
        {visibleLogs.length === 0 && (
          <div style={{ color: 'var(--muted)' }}>{onlyFail ? '没有失败的请求' : '暂无日志'}</div>
        )}
      </div>
    </div>
  );
}
