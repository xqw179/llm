import { useState, useEffect, useCallback } from 'react';
import { api } from '../../api.js';
import { useVisiblePolling } from '../../useVisiblePolling.js';
import { formatTokens } from '../../tokenUsage.js';
import { detectBrokenProviders } from '../../brokenProviders.js';
import LatencyTimelineCard from './LatencyTimelineCard.jsx';

// 首页「实时健康面板」：不点进观测页也能回答“系统现在正常吗”。
// 四块信息全部复用现有 API，不新增服务端接口：
//  - 近1小时错误率（从 /api/logs 的 100 条派生）
//  - 冷却中/连续失败的 provider（/api/health）
//  - 今日（UTC）用量大数字（/api/usage 日桶）
//  - 30 分钟延迟时间轴（复用 LatencyTimelineCard）
// 轮询 10 秒一档，比观测页慢——首页只要“大致健康”，不需要秒级追踪。
export default function HealthDashboard() {
  const [logs, setLogs] = useState([]);
  const [health, setHealth] = useState([]);
  const [usage, setUsage] = useState(null);

  const load = useCallback(async () => {
    try {
      const [l, h, u] = await Promise.all([api.logs(100), api.health(), api.usage()]);
      setLogs(l); setHealth(h); setUsage(u);
    } catch { /* 离线时保持旧数据，顶部离线徽章已提示 */ }
  }, []);
  useEffect(() => { load(); }, [load]);
  useVisiblePolling(load, 10000, [load]);

  // 近 1 小时窗口的成功/失败统计（日志已按新在前返回）
  const cutoff = Date.now() - 3600 * 1000;
  const recent = logs.filter((l) => l.final_status != null && Date.parse(l.at) >= cutoff);
  const recentFail = recent.filter((l) => l.final_status >= 400);
  const errRate = recent.length > 0 ? (recentFail.length / recent.length * 100) : null;

  const cooling = health.filter((e) => !e.available);
  const broken = detectBrokenProviders(logs);
  const coolingNames = [...new Set(cooling.map((e) => e.provider_id))];

  // 今日 UTC 日桶
  const todayUtc = new Date().toISOString().slice(0, 10);
  const today = usage?.days?.find((d) => d.date === todayUtc)
    || { calls: 0, input_tokens: 0, output_tokens: 0, cost_usd: 0 };

  return (
    <div className="card compact overview-card" data-testid="health-dashboard">
      <div className="row between overview-control-row">
        <div>
          <strong>实时健康</strong>
          <div className="observe-hint">近 1 小时请求与上游状态；详细诊断见「观测」页</div>
        </div>
        <span className="meta">{recent.length > 0 ? `样本 ${recent.length} 条` : '暂无近 1 小时请求'}</span>
      </div>

      <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap', margin: '10px 0' }}>
        {[
          {
            label: '近1小时错误率',
            value: errRate == null ? '—' : `${errRate.toFixed(1)}%`,
            color: errRate == null ? 'var(--muted)' : errRate >= 10 ? 'var(--err, #d9534f)' : errRate > 0 ? 'var(--warn, #f0ad4e)' : 'var(--ok, #5cb85c)',
            hint: `${recentFail.length} 失败 / ${recent.length} 请求`,
          },
          {
            label: '冷却中 Provider',
            value: String(coolingNames.length),
            color: coolingNames.length > 0 ? 'var(--err, #d9534f)' : 'var(--ok, #5cb85c)',
            hint: coolingNames.length > 0 ? coolingNames.join('、') : '全部可用',
          },
          {
            label: '今日调用（UTC）',
            value: String(today.calls),
            color: 'var(--text)',
            hint: `输入 ${formatTokens(today.input_tokens)} · 输出 ${formatTokens(today.output_tokens)}`,
          },
          {
            label: '今日花费',
            value: `$${Number(today.cost_usd || 0).toFixed(4)}`,
            color: 'var(--text)',
            hint: '来自持久总账的 UTC 日桶',
          },
        ].map((s) => (
          <div
            key={s.label}
            title={s.hint}
            style={{
              flex: '1 1 150px', minWidth: 150, background: 'var(--panel-2)',
              border: '1px solid var(--border)', borderRadius: 8, padding: '10px 12px',
            }}
          >
            <div style={{ fontSize: 20, fontWeight: 700, color: s.color }}>{s.value}</div>
            <div style={{ fontSize: 12, color: 'var(--muted)', marginTop: 2 }}>{s.label}</div>
            <div style={{ fontSize: 11, color: 'var(--muted)', marginTop: 2, opacity: 0.8 }}>{s.hint}</div>
          </div>
        ))}
      </div>

      <LatencyTimelineCard logs={logs} />

      {broken.length > 0 && (
        <div className="observe-hint" style={{ color: 'var(--err, #d9534f)' }}>
          ⚠ 连续失败 ≥3：{broken.map((b) => `${b.provider_id}×${b.consecutive}`).join('、')}
        </div>
      )}
    </div>
  );
}
