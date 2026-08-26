import { useState, useEffect, useCallback } from 'react';
import { api } from '../api.js';

export default function LogsPage() {
  const [items, setItems] = useState([]);
  const [error, setError] = useState('');
  const [expanded, setExpanded] = useState(null);

  const reload = useCallback(async () => {
    try {
      setItems(await api.logs(150));
      setError('');
    } catch (e) {
      setError(e.message);
    }
  }, []);

  useEffect(() => { reload(); }, [reload]);

  async function clear() {
    if (!confirm('清空所有本地日志？（只影响网关内存日志，不影响 provider 侧记录）')) return;
    try {
      await api.clearLogs();
      await reload();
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

  return (
    <div>
      <div className="row between">
        <h2>Logs</h2>
        <div className="row">
          <button className="btn secondary" onClick={reload}>刷新</button>
          <button className="btn danger" onClick={clear}>清空</button>
        </div>
      </div>
      {error && <div className="alert err">{error}</div>}
      <div className="card">
        {items.map((log) => (
          <div className="log-entry" key={log.id}>
            <div className="row between" style={{ cursor: 'pointer' }} onClick={() => setExpanded(expanded === log.id ? null : log.id)}>
              <span>
                {statusBadge(log.final_status)}{' '}
                <strong>{log.model}</strong>{' '}
                <span className="meta">via {log.client_kind}</span>{' '}
                {log.provider_id && <span className="meta">→ {log.provider_id}</span>}
                {log.stream && <span className="badge muted">stream</span>}
              </span>
              <span className="meta">{new Date(log.at).toLocaleTimeString()} · {log.duration_ms}ms</span>
            </div>
            {expanded === log.id && (
              <pre>{JSON.stringify(log, null, 2)}</pre>
            )}
          </div>
        ))}
        {items.length === 0 && <div style={{ color: 'var(--muted)' }}>暂无日志</div>}
      </div>
    </div>
  );
}
