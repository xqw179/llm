import { useState, useEffect, useCallback } from 'react';
import { api } from '../../api.js';

// 花费统计卡：从当前进程内存日志环的 usage.cost 累计，不依赖 mgmt_ key。
// 只统计有 cost 的请求（merge 等上游会返回）；这不是跨重启的持久化账单。
export default function SpendCard() {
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
