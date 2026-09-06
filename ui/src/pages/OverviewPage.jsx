import { useCallback, useEffect, useState } from 'react';
import { api } from '../api.js';

const EMPTY = { counts: {}, registered_models: [], upstream_models: [], healthy_models: [], provider_status: [], sidecar: null, catalog: {} };

export default function OverviewPage() {
  const [data, setData] = useState(EMPTY);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const load = useCallback(async () => {
    setLoading(true);
    try { setData(await api.overview()); setError(''); }
    catch (e) { setError(e.message); }
    finally { setLoading(false); }
  }, []);
  useEffect(() => { load(); }, [load]);
  const c = data.counts || {};
  const sidecar = data.sidecar;
  const sidecarLabel = !sidecar ? '未知' : sidecar.status === 'online' ? '在线' : sidecar.status === 'not_required' ? '未需要' : sidecar.status === 'blocked' ? '身份阻塞' : '离线';
  return (
    <div>
      <div className="row between overview-heading">
        <div><h2>首页总览</h2><p className="page-hint">一眼查看配置规模、上游库存和当前可用状态。</p></div>
        <button className="btn secondary" onClick={load} disabled={loading}>{loading ? '刷新中…' : '刷新'}</button>
      </div>
      {error && <div className="alert err">无法读取管理状态：{error}。请确认网关在线并填写正确的管理面板 Key。</div>}
      <div className="overview-grid">
        <Stat label="Providers" value={`${c.enabled_providers ?? 0} / ${c.providers ?? 0}`} hint="已启用 / 已配置" />
        <Stat label="已注册路由模型" value={c.registered_models ?? 0} hint="配置中存在的模型 ID" />
        <Stat label="上游声明模型" value={c.upstream_models ?? 0} hint="最近一次扫描汇总" />
        <Stat label="健康可用模型" value={c.healthy_models ?? 0} hint="至少一个健康路由" tone="ok" />
      </div>
      <div className="card compact overview-card">
        <div className="row between"><strong>模型目录</strong><span className="observe-hint">最近扫描：{data.catalog?.last_scanned_at ? new Date(data.catalog.last_scanned_at).toLocaleString() : '尚未扫描'}</span></div>
        <div className="overview-model-columns">
          <ModelGroup title="已注册路由模型" models={data.registered_models} />
          <ModelGroup title="上游声明模型" models={data.upstream_models} />
          <ModelGroup title="当前健康可用" models={data.healthy_models} tone="ok" />
        </div>
      </div>
      <div className="card compact overview-card">
        <div className="row between"><strong>运行状态</strong><span className={`badge ${sidecar?.status === 'online' || sidecar?.status === 'not_required' ? 'ok' : 'warn'}`}>Merge sidecar：{sidecarLabel}</span></div>
        {sidecar?.reason && <div className="observe-hint overview-reason">{sidecar.reason}</div>}
        <div className="runtime-strip">
          <span>路由策略：<b>{data.runtime?.routing_strategy === 'adaptive' ? '自适应' : '优先级'}</b></span>
          <span>日志落盘：<b>{data.runtime?.logs?.persistent ? '已启用' : '未启用'}</b></span>
          {data.runtime?.logs?.persistent && <span>日志文件：<b>{formatBytes(data.runtime.logs.current_file_bytes)} / {formatBytes(data.runtime.logs.max_file_bytes)}</b></span>}
          <span>活动并发：<b>{Object.values(data.runtime?.concurrency?.providers || {}).reduce((sum, n) => sum + Number(n || 0), 0)}</b></span>
          {data.runtime?.logs?.disk_free_bytes != null && <span className={data.runtime.logs.disk_warning ? 'runtime-warning' : ''}>磁盘可用：<b>{formatBytes(data.runtime.logs.disk_free_bytes)}</b></span>}
        </div>
        <div className="overview-provider-list">
          {(data.provider_status || []).map((p) => {
            const catalog = p.catalog;
            const status = !p.enabled ? '未启用' : catalog?.status === 'ok' ? `${catalog.models.length} 个上游模型` : catalog?.status === 'error' ? `扫描失败：${catalog.error || '未知错误'}` : '尚未扫描';
            return <div className="overview-provider" key={p.id}><span className={`dot ${!p.enabled ? 'unknown' : catalog?.status === 'ok' ? 'ok' : catalog?.status === 'error' ? 'cooling' : 'unknown'}`} /><span className="overview-provider-name">{p.name} <code>{p.id}</code></span><span className="observe-hint">{status} · {p.route_count} 条路由</span></div>;
          })}
          {(data.provider_status || []).length === 0 && <span className="empty-state">暂无 Provider 或管理接口不可用。</span>}
        </div>
      </div>
    </div>
  );
}

function Stat({ label, value, hint, tone }) {
  return <div className="overview-stat"><div className={`overview-stat-value ${tone || ''}`}>{value}</div><div className="overview-stat-label">{label}</div><div className="overview-stat-hint">{hint}</div></div>;
}

function ModelGroup({ title, models, tone }) {
  return <div className="overview-model-group"><div className={`overview-section-title ${tone || ''}`}>{title} <span>{models.length}</span></div><div className="model-chips chips-scroll">{models.length ? models.slice(0, 80).map((m) => <code key={m} className="model-chip">{m}</code>) : <span className="empty-state-inline">暂无</span>}</div>{models.length > 80 && <div className="observe-hint">还有 {models.length - 80} 个</div>}</div>;
}

function formatBytes(value) {
  const n = Number(value) || 0;
  if (n >= 1024 ** 3) return `${(n / 1024 ** 3).toFixed(1)} GB`;
  if (n >= 1024 ** 2) return `${(n / 1024 ** 2).toFixed(1)} MB`;
  if (n >= 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${n} B`;
}
