import Dashboard from '../components/overview/Dashboard.jsx';
import { useVisiblePolling } from '../useVisiblePolling.js';
import { useCallback, useEffect, useState } from 'react';
import { api } from '../api.js';
import HealthDashboard from '../components/observe/HealthDashboard.jsx';
import TrustBar from '../components/overview/TrustBar.jsx';
import ProviderGrid from '../components/overview/ProviderGrid.jsx';
import QuickConnect from '../components/overview/QuickConnect.jsx';
import { fmtLogTime } from '../timeFmt.js';
import { formatCost as formatUsd } from '../tokenUsage.js';
import { toast } from '../toast.jsx';

const EMPTY = { counts: {}, registered_models: [], upstream_models: [], healthy_models: [], provider_status: [], sidecar: null, catalog: {} };

export default function OverviewPage() {
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [metrics, setMetrics] = useState({});
  const [data, setData] = useState(EMPTY);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [routingSaving, setRoutingSaving] = useState(false);
  const [catalogSaving, setCatalogSaving] = useState(false);
  const [catalogDraft, setCatalogDraft] = useState({ enabled: false, intervalMinutes: 360 });
  const [scanning, setScanning] = useState(false);
  const [diagBusy, setDiagBusy] = useState(false);
  const [net, setNet] = useState(null);
  const [netDraft, setNetDraft] = useState(null);
  const [netSaving, setNetSaving] = useState(false);
  // 首页「快速接入」需要网关的 local_api_key（掩码）与 host/port
  const [gateway, setGateway] = useState(null);
  useEffect(() => {
    api.gatewayConfig().then(setGateway).catch(() => setGateway(null));
  }, []);
  const loadNetwork = useCallback(async () => {
    try {
      const settings = await api.networkSettings();
      setNet(settings);
      setNetDraft({ network_mode: settings.network_mode, egress_proxy: settings.egress_proxy });
    } catch {}
  }, []);
  useEffect(() => { loadNetwork(); }, [loadNetwork]);
  async function saveNetwork() {
    setNetSaving(true);
    try {
      const saved = await api.setNetworkSettings({ network_mode: netDraft.network_mode, egress_proxy: netDraft.egress_proxy });
      setNet((prev) => ({ ...prev, ...saved }));
      setNetDraft({ network_mode: saved.network_mode, egress_proxy: saved.egress_proxy });
      toast.ok('网络设置已保存，重启网关后完整生效');
    } catch (e) { toast.err(e.message); }
    finally { setNetSaving(false); }
  }
  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [overview, usage, logs, health] = await Promise.allSettled([
        api.overview(), api.usage(), api.logs(100), api.health(),
      ]);
      setMetrics({ usage: usage.value, logs: logs.value, health: health.value, at: Date.now() });
      if (overview.status === 'rejected') { setData(EMPTY); throw overview.reason; }
      setData(overview.value);
      setError('');
    }
    catch (e) { setError(e.message); }
    finally { setLoading(false); }
  }, []);
  useEffect(() => { load(); }, [load]);
  useVisiblePolling(load, 30000, [load]);
  const sidecar = data.sidecar;
  const scheduler = data.runtime?.catalog_scheduler;
  useEffect(() => {
    if (catalogSaving || !scheduler) return;
    setCatalogDraft({
      enabled: scheduler.enabled === true,
      intervalMinutes: scheduler.interval_minutes || 360,
    });
  }, [catalogSaving, scheduler?.enabled, scheduler?.interval_minutes]);
  const routingValue = data.runtime?.routing_strategy === 'adaptive'
    ? `adaptive:${data.runtime?.routing_profile || 'balanced'}` : 'priority';
  const previews = data.routing_previews || [];
  // 首页只突出"现在没有可用候选"的模型；其余的候选明细收进折叠区，
  // 需要时再看。15 张表平铺是 5 屏高度的主要来源。
  const blockedModels = previews.filter((p) => !(p.candidates || []).some((c) => c.available));
  async function saveRouting(value) {
    const [strategy, profile = 'balanced'] = value.split(':');
    setRoutingSaving(true);
    try {
      await api.setRoutingSettings({
        strategy, profile,
        exploration_interval: data.runtime?.routing_exploration_interval ?? 20,
      });
      await load();
    } catch (e) { setError(e.message); }
    finally { setRoutingSaving(false); }
  }
  async function saveCatalog(enabled, intervalMinutes = scheduler?.interval_minutes || 360) {
    const next = { enabled, intervalMinutes: Number(intervalMinutes) };
    setCatalogDraft(next);
    setCatalogSaving(true);
    try { await api.setCatalogSettings({ enabled, interval_minutes: next.intervalMinutes }); await load(); }
    catch (e) {
      setCatalogDraft({ enabled: scheduler?.enabled === true, intervalMinutes: scheduler?.interval_minutes || 360 });
      setError(e.message);
    } finally { setCatalogSaving(false); }
  }
  async function scanNow() {
    setScanning(true);
    try { await api.scanCatalog(); await load(); }
    catch (e) { setError(e.message); }
    finally { setScanning(false); }
  }
  // 诊断包：把健康快照、失败率告警、无兜底模型、脱敏配置和最近日志一次性
  // 拉下来存成文件。出问题时先存证再排查，比事后翻日志环可靠。
  async function downloadDiagnostics() {
    setDiagBusy(true);
    try {
      const bundle = await api.diagnostics();
      const blob = new Blob([JSON.stringify(bundle, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = `llm-gateway-diagnostics-${new Date().toISOString().replace(/[:.]/g, '-')}.json`;
      document.body.appendChild(link);
      link.click();
      link.remove();
      URL.revokeObjectURL(url);
      toast.ok('诊断包已下载（凭据已脱敏）');
    } catch (e) { toast.err(e.message); }
    finally { setDiagBusy(false); }
  }
  const sidecarLabel = !sidecar ? '未知' : sidecar.status === 'online' ? '在线' : sidecar.status === 'not_required' ? '未需要' : sidecar.status === 'blocked' ? '身份阻塞' : '离线';
  return (
    <div>
      <Dashboard data={data} metrics={metrics} loading={loading} refresh={load} error={error}>
        <FleetHealth data={data} />
      </Dashboard>
      {gateway && <details className="dash-fold">
        <summary>快速接入</summary>
        <QuickConnect gateway={gateway} />
      </details>}
      <details className="dash-fold">
        <summary>模型目录与路由配置</summary>
        <div className="card compact overview-card">
          <div className="row between overview-control-row">
            <div><strong>模型目录</strong><div className="observe-hint">最近扫描：{data.catalog?.last_scanned_at ? fmtLogTime(data.catalog.last_scanned_at) : '尚未扫描'}</div></div>
            <div className="row">
              <label className="overview-inline-control"><input type="checkbox" checked={catalogDraft.enabled} disabled={catalogSaving} onChange={(e) => saveCatalog(e.target.checked, catalogDraft.intervalMinutes)} /> 自动扫描</label>
              <select aria-label="自动扫描周期" value={catalogDraft.intervalMinutes} disabled={catalogSaving} onChange={(e) => saveCatalog(catalogDraft.enabled, e.target.value)}>
                <option value="15">每 15 分钟</option><option value="60">每小时</option><option value="360">每 6 小时</option><option value="1440">每天</option>
              </select>
              <button className="btn secondary" disabled={catalogSaving || scanning || scheduler?.running} onClick={scanNow}>{scanning || scheduler?.running ? '扫描中…' : '立即扫描'}</button>
            </div>
          </div>
          {scheduler?.enabled && <div className="observe-hint overview-reason">下次扫描：{scheduler.next_run_at ? fmtLogTime(scheduler.next_run_at) : '正在安排'}；自动与手动扫描共享同一运行锁。</div>}
          <div className="overview-model-columns">
            <ModelGroup title="已注册路由模型" models={data.registered_models} />
            <ModelGroup title="上游声明模型" models={data.upstream_models} />
            <ModelGroup title="当前健康可用" models={data.healthy_models} tone="ok" />
          </div>
          <div className="catalog-legend" aria-label="模型可信等级">
            <span><b>已验证</b>：完成过真实推理</span><span><b>上游声明</b>：模型列表中存在</span><span><b>仅注册</b>：只有本地路由配置</span>
          </div>
          {(data.redundancy?.single_candidate_count ?? 0) > 0 && (
            <div className="observe-hint">其中 {data.redundancy.single_candidate_count} 个模型只有单候选，provider 故障时没有兜底（不算故障，明细见 Models / Routing）。</div>
          )}
          <TrustBar trust={data.model_trust || []} />
          {/* 这里原本铺开 100 个模型 chip，与上面三列模型目录是同一份数据。
              首页只回答"要不要动手"，明细留给 Models / Routing 页。 */}
        </div>
        <div className="card compact overview-card">
          <div className="row between overview-control-row">
            <div><strong>智能路由决策</strong><div className="observe-hint">评分只使用成功率、延迟、成本与优先级，不包含请求内容。</div></div>
            <select aria-label="路由策略" value={routingValue} disabled={routingSaving} onChange={(e) => saveRouting(e.target.value)}>
              <option value="priority">固定优先级（兼容模式）</option>
              <option value="adaptive:balanced">自适应 · 均衡</option>
              <option value="adaptive:reliability">自适应 · 稳定优先</option>
              <option value="adaptive:latency">自适应 · 速度优先</option>
              <option value="adaptive:cost">自适应 · 成本优先</option>
            </select>
          </div>
          {blockedModels.length > 0 && (
            <div className="fleet-block">
              <div className="row">
                <span className="badge err">{blockedModels.length} 个模型当前没有可用候选</span>
                <span className="observe-hint">放宽冷却、补 provider 或检查上游后自动恢复</span>
              </div>
              <div className="trust-list">
                {blockedModels.map((p) => <span key={p.model} className="trust-chip"><code>{p.model}</code></span>)}
              </div>
            </div>
          )}
          <details className="scan-details routing-details">
            <summary className="scan-summary">
              <span className="scan-summary-title">
                全部 {previews.length} 个模型的候选与评分
                <span className="observe-hint">含冷却状态、安全评分与选择原因</span>
              </span>
            </summary>
            <div className="routing-preview-list">
            {previews.map((preview) => {
              const selected = preview.candidates?.find((candidate) => candidate.selected);
              const candidates = [...(preview.candidates || [])].sort(compareCandidates);
              return (
                <div className="routing-preview-row" key={preview.model}>
                  <div className="routing-preview-model-head">
                    <div className="routing-preview-model-name">
                      <code>{preview.model}</code>
                      <span className="observe-hint">{preview.strategy === 'adaptive' ? `自适应 · ${preview.profile || 'balanced'}` : '固定优先级'}</span>
                    </div>
                    <div className="routing-preview-selected">
                      {selected ? <><b>{selected.provider_name}</b> <span className="badge ok">当前首选</span></> : <span className="observe-hint">暂无可用候选</span>}
                    </div>
                  </div>
                  <div className="routing-preview-candidates" aria-label={`${preview.model} 的路由候选`}>
                    <div className="routing-preview-candidate routing-preview-candidate-header" aria-hidden="true">
                      <span>候选 Provider</span><span>状态</span><span>评分</span><span>性能与成本</span><span>选择原因</span>
                    </div>
                    {candidates.map((candidate) => {
                      const status = candidate.available
                        ? (candidate.selected ? { className: 'ok', label: '当前首选' } : { className: 'muted', label: '可用候选' })
                        : { className: 'warn', label: '冷却/不可用' };
                      return (
                        <div className={`routing-preview-candidate${candidate.selected ? ' selected' : ''}`} key={`${candidate.provider_id}::${candidate.upstream_model || ''}`}>
                          <span className="routing-preview-provider">
                            <b>{candidate.rank ? `P${candidate.rank} ` : ''}{candidate.provider_name}</b>
                            <code>{candidate.provider_id}</code>
                            {candidate.upstream_model && candidate.upstream_model !== preview.model && (
                              <span className="upstream-model-chip" title="发往该 provider 的上游模型名（与网关模型 ID 不同）">→ {candidate.upstream_model}</span>
                            )}
                          </span>
                          <span><span className={`badge ${status.className}`}>{status.label}</span></span>
                          <span className="routing-preview-score">{candidate.score == null ? '—' : candidate.score} <small>安全 {candidate.safety_score ?? '—'}/100</small></span>
                          <span className="routing-preview-safety" title={`安全评分 ${candidate.safety_score ?? 0}/100`}>
                            <span
                              className={`routing-preview-safety-fill safety-${safetyTier(candidate.safety_score)}`}
                              style={{ width: `${Math.max(2, Math.min(100, Number(candidate.safety_score) || 0))}%` }}
                            />
                          </span>
                          <span className="routing-preview-metrics">
                            <span>{formatMilliseconds(candidate.ewma_latency_ms)}</span>
                            <span>{formatCost(candidate.ewma_cost_usd)}</span>
                            <small>{candidate.attempts ?? 0} 次样本</small>
                          </span>
                          <span className="routing-preview-reason">{candidate.selection_reason || '暂无原因'}</span>
                        </div>
                      );
                    })}
                  </div>
                </div>
              );
            })}
            {previews.length === 0 && <span className="empty-state">暂无已注册模型。</span>}
            </div>
          </details>
        </div>
        {(data.catalog?.events || []).length > 0 && <div className="card compact overview-card"><strong>最近模型变化</strong><div className="catalog-events">{data.catalog.events.slice(0, 12).map((event, index) => <div key={`${event.time}-${event.provider_id}-${event.model_id || ''}-${index}`}><span className="observe-hint">{fmtLogTime(event.time)}</span><code>{event.provider_id}</code><span>{eventLabel(event)}</span>{event.model_id && <code>{event.model_id}</code>}</div>)}</div></div>}
      </details>
      <details className="dash-fold" onToggle={e => setDetailsOpen(e.currentTarget.open)}>
        <summary>运行诊断与网络设置</summary>
          {detailsOpen && <HealthDashboard />}
        <div className="card compact overview-card">
          <div className="row between"><strong>运行状态</strong><div className="row">
            <button className="btn secondary" onClick={downloadDiagnostics} disabled={diagBusy}>{diagBusy ? '打包中…' : '下载诊断包'}</button>
            <span className={`badge ${sidecar?.status === 'online' || sidecar?.status === 'not_required' ? 'ok' : 'warn'}`}>Python 出口：{sidecarLabel}</span>
          </div></div>
          {sidecar?.reason && <div className="observe-hint overview-reason">{sidecar.reason}</div>}
          <div className="runtime-strip">
            <span>路由策略：<b>{data.runtime?.routing_strategy === 'adaptive' ? '自适应' : '优先级'}</b></span>
            <span>日志落盘：<b>{data.runtime?.logs?.persistent ? '已启用' : '未启用'}</b></span>
            {data.runtime?.logs?.persistent && <span>日志文件：<b>{formatBytes(data.runtime.logs.current_file_bytes)} / {formatBytes(data.runtime.logs.max_file_bytes)}</b></span>}
            <span>活动并发：<b>{Object.values(data.runtime?.concurrency?.providers || {}).reduce((sum, n) => sum + Number(n || 0), 0)}</b></span>
            {data.runtime?.logs?.disk_free_bytes != null && <span className={data.runtime.logs.disk_warning ? 'runtime-warning' : ''}>磁盘可用：<b>{formatBytes(data.runtime.logs.disk_free_bytes)}</b></span>}
          </div>
          <ProviderGrid providers={data.provider_status || []} concurrency={data.runtime?.concurrency} />
        </div>
        {net && netDraft && (
          <div className="card compact overview-card">
            <details className="scan-details">
              <summary className="scan-summary">
                <span className="scan-summary-title">
                  网络设置
                  <span className="observe-hint">
                    {netDraft.network_mode === 'split' ? '分流（provider 直连）' : '全代理'}
                    {net.derived_bypass?.length ? ` · 直连 ${net.derived_bypass.length} 个主机` : ''}
                    {net.network_mode_env ? ` · 环境变量覆盖为 ${net.network_mode_env}` : ''}
                  </span>
                </span>
              </summary>
            <div className="row" style={{ marginTop: 6 }}>
              <select
                aria-label="网络模式"
                value={netDraft.network_mode}
                disabled={netSaving}
                onChange={(e) => setNetDraft({ ...netDraft, network_mode: e.target.value })}
              >
                <option value="proxy-all">全代理（普通 provider 也走代理）</option>
                <option value="split">分流（普通 provider 直连）</option>
              </select>
              <input
                aria-label="Python 出口代理地址"
                placeholder="出口代理，如 http://127.0.0.1:10808，留空跟随全局代理"
                value={netDraft.egress_proxy}
                disabled={netSaving}
                onChange={(e) => setNetDraft({ ...netDraft, egress_proxy: e.target.value })}
                style={{ flex: 1, minWidth: 220 }}
              />
              <button
                className="btn secondary"
                disabled={netSaving}
                onClick={saveNetwork}
              >
                {netSaving ? '保存中…' : '保存网络设置'}
              </button>
            </div>
            <div className="observe-hint" style={{ marginTop: 4 }}>
              {netDraft.network_mode === 'split'
                ? '分流：普通 provider 直连；标了 egress=python 的 provider 经 Python 出口走上面的代理。'
                : '全代理：Node provider 走代理；Python 出口同样走代理。'}
              {netDraft.network_mode === 'split' && !netDraft.egress_proxy.trim() && ' 注意：分流模式下 Python 出口无代理，被站点防护拦截的上游仍会失败。'}
              保存写入配置文件，完整生效需重启网关。
            </div>
            {net.derived_bypass?.length > 0 && (
              <div className="observe-hint">当前直连主机：{net.derived_bypass.join('、')}（provider 级 network=direct 自动加入）</div>
            )}
            </details>
          </div>
        )}
      </details>
    </div>
  );
}

// 稳定性体检：把"正在坏但还没坏透"的情况摆到首页。两类信号分开显示——
// 失败率异常是已经在流血，单候选是还没有兜底；混在一起会让人分不清优先级。
function FleetHealth({ data }) {
  const alerts = data.health_alerts || [];
  const redundancy = data.redundancy || {};
  const unavailable = redundancy.models_without_candidates || [];
  // 单候选不是告警：大多数模型本来就只挂一个上游，把它当红线会稀释真正的信号。
  // 只有"正在失败"和"根本没候选"才值得在首页占位。
  if (!alerts.length && !unavailable.length) return null;
  return (
    <div className="card compact overview-card">
      <div className="row between">
        <strong>稳定性体检</strong>
        <span className="observe-hint">统计窗口为本进程启动至今</span>
      </div>
      {alerts.length > 0 && (
        <div className="fleet-block">
          <div className="row">
            <span className="badge err">{alerts.length} 个组合失败率异常</span>
            <span className="observe-hint">失败率 ≥ 20% 且样本 ≥ 10 次</span>
          </div>
          <div className="fleet-rows">
            {alerts.slice(0, 8).map((a) => (
              <div className="fleet-row" key={`${a.provider_id}::${a.model}::${a.upstream_model || ''}`}>
                <code>{a.model}</code>
                <span className="observe-hint">{a.provider_id}{a.upstream_model ? ` → ${a.upstream_model}` : ''}</span>
                <span className="badge err">{Math.round(a.failure_rate * 100)}%</span>
                <span className="observe-hint">{a.failures}/{a.attempts} 次失败{a.last_error ? ` · ${a.last_error}` : ''}</span>
              </div>
            ))}
          </div>
          {alerts.length > 8 && <div className="observe-hint">另有 {alerts.length - 8} 个组合未显示，完整清单见诊断包</div>}
        </div>
      )}
      {unavailable.length > 0 && (
        <div className="fleet-block">
          <div className="row"><span className="badge err">{unavailable.length} 个模型没有可用候选</span><span className="observe-hint">调用必然失败</span></div>
          <div className="trust-list">{unavailable.slice(0, 30).map((model) => <code key={model} className="model-chip">{model}</code>)}</div>
        </div>
      )}
    </div>
  );
}

// 安全评分分档上色：>=70 可用、40-70 观察期、<40 高风险，与徽章语义一致
function safetyTier(score) {
  const n = Number(score);
  if (!Number.isFinite(n)) return 'muted';
  if (n >= 70) return 'ok';
  if (n >= 40) return 'warn';
  return 'err';
}

function eventLabel(event) {
  return ({ model_added: '新增模型', model_removed: '模型下线', scan_failed: '扫描失败', scan_recovered: '扫描恢复' })[event.type] || event.type;
}

function formatMilliseconds(value) {
  return value == null ? '延迟 —' : `延迟 ${Math.round(Number(value))} ms`;
}

function formatCost(value) {
  return value == null ? '成本 —' : `成本 ${formatUsd(value)}`;
}

function compareCandidates(a, b) {
  if (a.rank == null && b.rank == null) return String(a.provider_name || '').localeCompare(String(b.provider_name || ''));
  if (a.rank == null) return 1;
  if (b.rank == null) return -1;
  return a.rank - b.rank;
}

// 首页的模型目录只做"抽样展示"：每个分组给 6 个代表，其余交给 Models / Routing
// 页。263 个上游模型平铺出来除了撑高页面，没有任何决策价值。
function ModelGroup({ title, models, tone }) {
  const HEAD = 6;
  return <div className="overview-model-group"><div className={`overview-section-title ${tone || ''}`}>{title} <span>{models.length}</span></div><div className="model-chips chips-scroll">{models.length ? models.slice(0, HEAD).map((m) => <code key={m} className="model-chip">{m}</code>) : <span className="empty-state-inline">暂无</span>}</div>{models.length > HEAD && <div className="observe-hint">还有 {models.length - HEAD} 个，见 Models / Routing</div>}</div>;
}

function formatBytes(value) {
  const n = Number(value) || 0;
  if (n >= 1024 ** 3) return `${(n / 1024 ** 3).toFixed(1)} GB`;
  if (n >= 1024 ** 2) return `${(n / 1024 ** 2).toFixed(1)} MB`;
  if (n >= 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${n} B`;
}
