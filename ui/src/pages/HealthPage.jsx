import { useState, useEffect, useCallback } from 'react';
import { api } from '../api.js';

export default function HealthPage() {
  const [items, setItems] = useState([]);
  const [error, setError] = useState('');
  const [auto, setAuto] = useState(true);

  const reload = useCallback(async () => {
    try {
      setItems(await api.health());
      setError('');
    } catch (e) {
      setError(e.message);
    }
  }, []);

  useEffect(() => {
    reload();
    if (!auto) return;
    const t = setInterval(reload, 5000);
    return () => clearInterval(t);
  }, [auto, reload]);

  async function reset(provider_id, model) {
    try {
      await api.resetHealth(provider_id, model);
      await reload();
    } catch (e) {
      setError(e.message);
    }
  }

  return (
    <div>
      <div className="row between">
        <h2>Health</h2>
        <label style={{ fontSize: 13, color: 'var(--muted)' }}>
          <input type="checkbox" checked={auto} onChange={(e) => setAuto(e.target.checked)} /> 每 5 秒自动刷新
        </label>
      </div>
      {error && <div className="alert err">{error}</div>}
      <div className="card">
        <table>
          <thead>
            <tr>
              <th>Provider</th><th>模型</th><th>可用</th><th>连续失败</th>
              <th>最近错误</th><th>冷却至</th><th>最近成功</th><th></th>
            </tr>
          </thead>
          <tbody>
            {items.map((e) => (
              <tr key={`${e.provider_id}::${e.model}`}>
                <td>{e.provider_id}</td>
                <td>{e.model}</td>
                <td><span className={`badge ${e.available ? 'ok' : 'err'}`}>{e.available ? '可用' : '冷却中'}</span></td>
                <td>{e.consecutive_failures}</td>
                <td>{e.last_error || '-'}</td>
                <td>{e.cooldown_until ? new Date(e.cooldown_until).toLocaleTimeString() : '-'}</td>
                <td>{e.last_success_at ? new Date(e.last_success_at).toLocaleTimeString() : '-'}</td>
                <td><button className="btn secondary" onClick={() => reset(e.provider_id, e.model)}>重置</button></td>
              </tr>
            ))}
            {items.length === 0 && (
              <tr><td colSpan={8} style={{ color: 'var(--muted)' }}>暂无健康记录（还没有任何请求发生过失败/成功）</td></tr>
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}
