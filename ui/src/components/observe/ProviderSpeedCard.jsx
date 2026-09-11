import { useState, useEffect, useCallback } from 'react';
import { api } from '../../api.js';
import { useVisiblePolling } from '../../useVisiblePolling.js';

// 按 provider 聚合真实解码速率：output_tokens / (duration_ms - first_chunk_ms)。
// first_chunk_ms 是 2026-09-10 之后新打点字段，旧记录没有值会跳过。
// 只统计流式 + 有首帧打点 + 有输出 token 的成功请求；样本少于 3 条不可靠不显示。
export default function ProviderSpeedCard() {
  const [logs, setLogs] = useState([]);
  const [loading, setLoading] = useState(false);
  const load = useCallback(async () => {
    setLoading(true);
    try { setLogs(await api.logs(200)); } catch {}
    setLoading(false);
  }, []);
  useEffect(() => { load(); }, [load]);
  // 观测页本身在轮询日志，卡片跟随 5 秒节流
  useVisiblePolling(load, 5000, [load]);

  const byProvider = new Map();
  for (const l of logs) {
    if (!l || l.final_status !== 200 || !l.stream) continue;
    if (typeof l.first_chunk_ms !== 'number' || typeof l.duration_ms !== 'number') continue;
    if (!l.output_tokens || l.output_tokens <= 0) continue;
    const genMs = l.duration_ms - l.first_chunk_ms;
    if (genMs < 100) continue; // 生成窗口太短，速率不可读
    const rate = l.output_tokens / (genMs / 1000);
    if (!byProvider.has(l.provider_id)) byProvider.set(l.provider_id, []);
    byProvider.get(l.provider_id).push(rate);
  }
  const rows = [...byProvider.entries()]
    .map(([provider, rates]) => {
      rates.sort((a, b) => a - b);
      const p50 = rates[Math.floor(rates.length * 0.5)];
      const p90 = rates[Math.floor(rates.length * 0.9)];
      return { provider, n: rates.length, p50, p90 };
    })
    .filter((r) => r.n >= 3) // 少于 3 条不可靠，剔除
    .sort((a, b) => b.p50 - a.p50);

  if (rows.length === 0) {
    return (
      <div className="card" style={{ marginBottom: 12 }}>
        <div className="row between" style={{ marginBottom: 6 }}>
          <span style={{ fontSize: 13, fontWeight: 600 }}>Provider 实测解码速率</span>
          <button className="btn secondary" onClick={load} disabled={loading} style={{ fontSize: 12 }}>{loading ? '…' : '刷新'}</button>
        </div>
        <span style={{ color: 'var(--muted)', fontSize: 13 }}>暂无带 first_chunk_ms 的流式请求（前端打点新特性，启动后才会有数据）</span>
      </div>
    );
  }

  return (
    <div className="card" style={{ marginBottom: 12 }}>
      <div className="row between" style={{ marginBottom: 6 }}>
        <span style={{ fontSize: 13, fontWeight: 600 }}>Provider 实测解码速率（扣除首帧等待）</span>
        <button className="btn secondary" onClick={load} disabled={loading} style={{ fontSize: 12 }}>{loading ? '…' : '刷新'}</button>
      </div>
      <table>
        <thead><tr><th>Provider</th><th>样本数</th><th>速率 p50</th><th>速率 p90</th></tr></thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.provider}>
              <td>{r.provider}</td>
              <td>{r.n}</td>
              <td>{r.p50.toFixed(1)} tok/s</td>
              <td>{r.p90.toFixed(1)} tok/s</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
