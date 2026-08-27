import { useState, useEffect, useCallback, useRef } from 'react';
import { api } from '../api.js';
import { useVisiblePolling } from '../useVisiblePolling.js';

// 合并原 Health / Logs 两页：上半健康表，下半增量日志流。
// 日志轮询走 ?after_seq= 增量接口，只搬新增条目；页面不可见时整体停摆。
const MAX_RENDERED = 150;

export default function ObservePage() {
  const [health, setHealth] = useState([]);
  const [items, setItems] = useState([]);
  const [auto, setAuto] = useState(true);
  const [onlyFail, setOnlyFail] = useState(false);
  const [expanded, setExpanded] = useState(null);
  const [error, setError] = useState('');
  const lastSeq = useRef(0);

  const loadAll = useCallback(async () => {
    try {
      const [h, l] = await Promise.all([api.health(), api.logs(100)]);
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
      const [h, fresh] = await Promise.all([api.health(), api.logsSince(lastSeq.current)]);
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
                <td><button className="btn secondary" onClick={() => reset(e.provider_id, e.model)}>重置</button></td>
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
                {log.stream && <span className="badge muted">stream</span>}
              </span>
              <span className="meta">{new Date(log.at).toLocaleTimeString()} · {log.duration_ms}ms</span>
            </div>
            {expanded === log.seq && (
              <pre>{JSON.stringify(log, null, 2)}</pre>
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
