import { useState, useEffect, useCallback, useRef } from 'react';
import { api } from '../api.js';
import { groupProviders, credentialLabelOf } from '../providerGroups.js';
import { toast } from '../toast.jsx';
import { goTest } from '../nav.js';
import { useVisiblePolling } from '../useVisiblePolling.js';
import { fmtLogTime } from '../timeFmt.js';
import { confirmAction } from '../confirm.jsx';
import { useFocusTrap } from '../useFocusTrap.js';
import CopyButton from '../components/CopyButton.jsx';
import PopoverMenu from '../components/PopoverMenu.jsx';

// 扫描结果放模块级（跨组件重挂载存活）：只手动触发、不自动扫描，
// Routing 页来回切换时上次的扫描结果不丢。
const scanCache = { signature: '', at: 0, byId: {} };

function providerSignature(items) {
  return items.map((item) => [
    item.id, item.type, item.base_url, item.api_key, item.api_key_fingerprint, item.enabled ? 1 : 0,
  ].join(':')).sort().join('|');
}

export default function RoutesPage() {
  const [routes, setRoutes] = useState({});
  // 初始加载未完成时 models.length===0 会误渲染「还没有配置任何模型」空态，
  // 用 loaded 区分「没加载完」和「真的没有」
  const [loaded, setLoaded] = useState(false);
  const [loadError, setLoadError] = useState('');
  const [providers, setProviders] = useState([]);
  // 新增模型弹窗的草稿见 createDraft；旧的内联输入框已移除
  const [expanded, setExpanded] = useState(() => new Set());
  const [health, setHealth] = useState([]);
  // 扫描结果渲染态：pid -> {status:'loading'|'ok'|'fail', models?, error?}
  const [scanById, setScanById] = useState(() => ({ ...scanCache.byId }));
  const [scanning, setScanning] = useState(false);
  const [expandedScanError, setExpandedScanError] = useState(null);
  const [rescanningId, setRescanningId] = useState(null);
  const scanRun = useRef(0);
  // 模型列表与扫描结果各自独立筛选，避免把已注册模型隐藏后误以为未注册。
  const [modelFilter, setModelFilter] = useState('');
  const [addableFilter, setAddableFilter] = useState('');
  // 新增模型弹窗：打开时记录正在创建的 id 与预选站点；关闭即丢弃草稿
  const [createDraft, setCreateDraft] = useState(null);
  // 挂载 provider 的两步选择器：{ [model]: 已选站点分组键 }。先选站点，
  // 站点有多个可挂类型时才需要第二步选类型；只有一个可挂项时选完站点直接挂。
  const [picker, setPicker] = useState({});
  // 上游模型行内编辑：{ [`${model}::${providerId}`]: 输入框当前值 }，null 表示未在编辑。
  const [upstreamEdit, setUpstreamEdit] = useState({});

  const reloadHealth = useCallback(async () => {
    try { setHealth(await api.health()); } catch { /* 主配置仍可用时不阻断路由页 */ }
  }, []);
  useEffect(() => { reloadHealth(); }, [reloadHealth]);
  useVisiblePolling(reloadHealth, 10000, [reloadHealth]);

  async function reload() {
    try {
      const [r, p] = await Promise.all([api.listRoutes(), api.listProviders()]);
      setRoutes(r);
      setProviders(p);
      setLoadError('');
      // Load the persisted server-side catalog so the inventory survives page
      // changes, reloads, and browser restarts. Config failures must not hide
      // the existing routing list, hence this is deliberately best-effort.
      try {
        const catalog = await api.catalog();
        const byId = Object.fromEntries((catalog.by_provider || []).map((item) => [item.provider_id, {
          status: item.status === 'ok' ? 'ok' : 'fail', models: item.models || [], error: item.error || '扫描失败',
        }]));
        scanCache.byId = byId;
        scanCache.at = catalog.last_scanned_at ? Date.parse(catalog.last_scanned_at) : 0;
        setScanById({ ...byId });
      } catch { /* older server or missing catalog: manual scan remains available */ }
      const signature = providerSignature(p.filter((item) => item.enabled));
      if (scanCache.signature && scanCache.signature !== signature) {
        const hadScan = scanCache.at > 0;
        scanCache.signature = signature;
        if (hadScan) {
          scanRun.current += 1;
          scanCache.at = 0;
          scanCache.byId = {};
          setScanById({});
          setScanning(false);
        }
      }
      scanCache.signature = signature;
      setLoaded(true);
    } catch (e) {
      // 只 toast 的话首次加载失败会留下「空配置」假象：表格区域没有任何错误提示
      setLoadError(e.message);
      toast.err(e.message);
      setLoaded(true);
    }
  }

  useEffect(() => { reload(); }, []);

  function toggleExpanded(model) {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(model)) next.delete(model);
      else next.add(model);
      return next;
    });
  }

  // 模型一多时逐个展开是痛点：一键全开方便对照，全收回到概览态
  function expandAll() { setExpanded(new Set(models)); }
  function collapseAll() { setExpanded(new Set()); }

  async function addModel(e) {
    e.preventDefault();
    const model = createDraft.id.trim();
    if (!model) return;
    if (routes[model]) { toast.err(`模型 "${model}" 已存在`); return; }
    // 弹窗里勾选的站点按勾选顺序排优先级；一个没选就建空路由，之后手动挂
    const picked = (createDraft.picked || [])
      .map((pid) => providers.find((p) => p.id === pid))
      .filter(Boolean);
    if (picked.length > 0) {
      const dupe = picked.filter((p) => picked.some((q) => q !== p && p.type === q.type));
      if (dupe.length > 0) {
        toast.err(`同类型站点只能挂一个：${[...new Set(dupe.map((p) => p.type))].join('、')} 有重复`);
        return;
      }
    }
    try {
      await api.setRoute(model, picked.map((p, i) => ({ provider_id: p.id, priority: i + 1, enabled: true })));
      setCreateDraft(null);
      setExpanded((prev) => new Set(prev).add(model));
      await reload();
      toast.ok(picked.length > 0 ? `已创建 ${model}，挂载 ${picked.length} 个站点` : `已创建空路由 ${model}，请展开挂载站点`);
    } catch (err) {
      toast.err(err.message);
    }
  }

  function openCreateDialog(presetId = '') {
    setCreateDraft({ id: presetId, picked: [], error: '' });
  }

  function togglePickInDraft(pid) {
    setCreateDraft((prev) => {
      if (!prev) return prev;
      const has = prev.picked.includes(pid);
      // 同类型互斥：勾一个就把已勾的同类型替换掉
      const target = providers.find((p) => p.id === pid);
      const picked = has
        ? prev.picked.filter((x) => x !== pid)
        : [...prev.picked.filter((x) => providers.find((p) => p.id === x)?.type !== target?.type), pid];
      return { ...prev, picked };
    });
  }

  async function removeModel(model, e) {
    e.stopPropagation();
    if (!(await confirmAction({
      title: '删除路由',
      message: `删除模型路由 "${model}"？`,
      danger: true,
      confirmText: '删除',
    }))) return;
    try {
      await api.deleteRoute(model);
      await reload();
    } catch (e) {
      toast.err(e.message);
    }
  }

  async function addProviderToModel(model, providerId) {
    if (!providerId) return;
    const list = routes[model] || [];
    if (list.some((r) => r.provider_id === providerId)) return;
    const next = [...list, { provider_id: providerId, priority: list.length + 1, enabled: true }];
    try {
      await api.setRoute(model, next);
      await reload();
    } catch (e) {
      toast.err(e.message);
    }
  }

  // 移除路由行：不弹确认，成功后给一条可撤销的 toast（8 秒窗口）。
  // 本地工具的误操作用撤销救，比确认框体验好；窗口要够长所以单独放宽到 8s。
  async function removeProviderFromModel(model, providerId) {
    const prev = [...(routes[model] || [])];
    const removed = prev.find((r) => r.provider_id === providerId);
    if (!removed) return;
    try {
      await api.setRoute(model, prev.filter((r) => r.provider_id !== providerId));
      await reload();
      toast.ok(`已从 "${model}" 移除 ${providerId}`, {
        duration: 8000,
        action: { label: '撤销', onClick: () => restoreRoute(model, removed) },
      });
    } catch (e) {
      toast.err(e.message);
    }
  }

  // 撤销移除：把移除的条目按原优先级插回当前列表并重新编号，而不是整体
  // 回滚——期间用户可能又重新挂载或调整过顺序，整体回滚会覆盖这些操作。
  // 期间模型被整个删掉也能恢复（PUT /routes/:model 会按需创建路由）。
  async function restoreRoute(model, removed) {
    try {
      const current = await api.listRoutes();
      const list = (current[model] || []).filter((r) => r.provider_id !== removed.provider_id);
      const pos = Math.min(removed.priority - 1, list.length);
      list.splice(pos, 0, { ...removed });
      await api.setRoute(model, list.map((r, i) => ({ ...r, priority: i + 1 })));
      await reload();
    } catch (e) {
      toast.err(e.message);
    }
  }

  async function move(model, index, dir) {
    const list = [...(routes[model] || [])];
    const j = index + dir;
    if (j < 0 || j >= list.length) return;
    [list[index], list[j]] = [list[j], list[index]];
    const next = list.map((r, i) => ({ ...r, priority: i + 1 }));
    try {
      await api.setRoute(model, next);
      await reload();
    } catch (e) {
      toast.err(e.message);
    }
  }

  // 置顶：把指定 provider 提到 P1。这是路由调整最高频的操作
  // （「现在主用切到它」），比连续点上移快得多。
  async function moveToTop(model, providerId) {
    const list = [...(routes[model] || [])];
    const index = list.findIndex((r) => r.provider_id === providerId);
    if (index <= 0) return;
    const [item] = list.splice(index, 1);
    list.unshift(item);
    const next = list.map((r, i) => ({ ...r, priority: i + 1 }));
    try {
      await api.setRoute(model, next);
      await reload();
      toast.ok(`已把 ${providerId} 提为 ${model} 的 P1`);
    } catch (e) {
      toast.err(e.message);
    }
  }

  async function toggleRouteEnabled(model, providerId) {
    const next = (routes[model] || []).map((r) =>
      r.provider_id === providerId ? { ...r, enabled: !r.enabled } : r
    );
    try {
      await api.setRoute(model, next);
      await reload();
    } catch (e) {
      toast.err(e.message);
    }
  }

  // 保存路由条目的上游模型名：空串 = 清除 upstream_model（恢复默认同网关 ID）。
  // 后端 PUT 会按条目整体重写，这里必须显式带上其它字段，只展开原条目不够。
  async function saveUpstreamModel(model, providerId, raw) {
    const value = raw.trim();
    const next = (routes[model] || []).map((r) => {
      if (r.provider_id !== providerId) return { ...r };
      const { upstream_model: _drop, ...rest } = r;
      return value ? { ...rest, upstream_model: value } : rest;
    });
    try {
      await api.setRoute(model, next);
      setUpstreamEdit((prev) => ({ ...prev, [`${model}::${providerId}`]: null }));
      await reload();
      toast.ok(value ? `已设 ${providerId} 上游模型 → ${value}` : `已恢复 ${providerId} 使用网关模型 ID`);
    } catch (e) {
      toast.err(e.message);
    }
  }

  async function saveMaxConcurrency(model, providerId, raw) {
    const value = String(raw ?? '').trim();
    if (value && (!Number.isInteger(Number(value)) || Number(value) <= 0)) {
      toast.err('路由并发上限必须是正整数，留空表示不限');
      return;
    }
    const next = (routes[model] || []).map((r) => {
      if (r.provider_id !== providerId) return { ...r };
      const { max_concurrency: _drop, ...rest } = r;
      return value ? { ...rest, max_concurrency: Number(value) } : rest;
    });
    try {
      await api.setRoute(model, next);
      await reload();
      toast.ok(value ? `已将 ${providerId} 路由并发设为 ${value}` : `已取消 ${providerId} 路由并发限制`);
    } catch (e) { toast.err(e.message); }
  }

  // route 级成本覆盖：同一 provider 的不同模型定价常常不同，这里比 provider 级更细。
  // 空串=清除覆盖，回退到 provider 的 cost_usd。
  // 豁免自动冷却：失败次数照记但不冷却，用于「先观察不自动切走」。
  // 单条切换，其余路由条目原样保留。
  async function toggleCooldownDisabled(model, providerId) {
    const current = (routes[model] || []).find((r) => r.provider_id === providerId);
    const next = (routes[model] || []).map((r) => {
      if (r.provider_id !== providerId) return { ...r };
      const { cooldown_disabled: _drop, ...rest } = r;
      return { ...rest, cooldown_disabled: !current?.cooldown_disabled };
    });
    try {
      await api.setRoute(model, next);
      await reload();
      const now = !current?.cooldown_disabled;
      toast.ok(now ? `${providerId} 已豁免自动冷却（失败不切走）` : `${providerId} 恢复自动冷却`);
    } catch (e) { toast.err(e.message); }
  }

  async function saveRouteCost(model, providerId, value) {
    const trimmed = String(value ?? '').trim();
    if (trimmed && (!Number.isFinite(Number(trimmed)) || Number(trimmed) < 0)) {
      toast.err('路由成本必须是 0 或正数，留空表示继承 provider 配置');
      return;
    }
    const next = (routes[model] || []).map((r) => {
      if (r.provider_id !== providerId) return { ...r };
      const { cost_usd: _drop, ...rest } = r;
      return trimmed ? { ...rest, cost_usd: Number(trimmed) } : rest;
    });
    try {
      await api.setRoute(model, next);
      await reload();
      toast.ok(trimmed ? `已将 ${providerId} 路由成本设为 ${trimmed}` : `已取消 ${providerId} 路由成本覆盖`);
    } catch (e) { toast.err(e.message); }
  }

  function provider(id) {
    return providers.find((x) => x.id === id);
  }

  // 两步挂载：选站点；该站只剩一个可挂条目时直接挂上，不弹第二步。
  function chooseSite(model, siteKey, groups) {
    if (!siteKey) return;
    const g = groups.find((x) => x.key === siteKey);
    if (g && g.members.length === 1) {
      setPicker((prev) => ({ ...prev, [model]: '' }));
      addProviderToModel(model, g.members[0].id);
      return;
    }
    setPicker((prev) => ({ ...prev, [model]: siteKey }));
  }

  function chooseProviderEntry(model, providerId) {
    if (!providerId) return;
    setPicker((prev) => ({ ...prev, [model]: '' }));
    addProviderToModel(model, providerId);
  }

  // ---- 全站扫描（按钮触发，不自动）：服务端以小并发拉取并持久化结果 ----
  async function startScan() {
    const targets = providers.filter((p) => p.enabled);
    if (targets.length === 0) {
      toast.err('没有可扫描的 provider：请先启用至少一个 provider');
      return;
    }
    const run = ++scanRun.current;
    setScanning(true);
    setExpandedScanError(null);
    scanCache.signature = providerSignature(targets);
    scanCache.at = Date.now();
    scanCache.byId = Object.fromEntries(targets.map((p) => [p.id, { status: 'loading' }]));
    setScanById({ ...scanCache.byId });
    try {
      const result = await api.scanCatalog();
      if (run !== scanRun.current) return;
      const byId = Object.fromEntries((result.providers || []).map((item) => [item.provider_id, {
        status: item.ok ? 'ok' : 'fail', models: item.models || [], error: item.error || '获取不到',
      }]));
      scanCache.byId = byId;
      scanCache.at = result.scanned_at ? Date.parse(result.scanned_at) : Date.now();
      setScanById({ ...byId });
      toast.ok(`扫描完成：${result.upstream_models?.length ?? 0} 个上游模型`);
    } catch (e) {
      if (run === scanRun.current) toast.err(e.message);
    } finally {
      if (run === scanRun.current) setScanning(false);
    }
  }

  // 单 provider 重扫：失败站点单独重跑，不牵动其他 provider
  async function rescanProvider(providerId) {
    setRescanningId(providerId);
    try {
      const result = await api.scanProvider(providerId);
      const item = (result.providers || [])[0];
      if (!item) throw new Error('服务端未返回扫描结果');
      scanCache.byId = {
        ...scanCache.byId,
        [providerId]: { status: item.ok ? 'ok' : 'fail', models: item.models || [], error: item.error || '获取不到' },
      };
      scanCache.at = result.scanned_at ? Date.parse(result.scanned_at) : Date.now();
      setScanById({ ...scanCache.byId });
      if (item.ok) {
        toast.ok(`${providerId} 重扫完成：${(item.models || []).length} 个模型`);
        setExpandedScanError(null);
      } else {
        toast.err(`${providerId} 仍然失败：${item.error || '未知错误'}`);
      }
    } catch (e) {
      toast.err(e.message);
    } finally {
      setRescanningId(null);
    }
  }

  // 扫描结果的分类逻辑：
  //   supportMap = 模型 -> 支持它的站点列表（只算扫描成功的站）
  //   已注册路由的模型：有缺挂载 -> patchable（点标签补挂缺的站）；全挂齐 -> covered
  //   没注册过的模型 -> addable（点标签创建路由并挂上全部支持站）
  async function attachMissing(model, missing) {
    if (!(await confirmAction({
      title: '追加 Provider',
      message: `把 ${missing.join(', ')} 追加进 "${model}" 的优先级末尾？`,
      confirmText: '追加',
    }))) return;
    try {
      let list = [...(routes[model] || [])];
      for (const pid of missing) {
        // 逐个串行写：每个 PUT 都会 saveConfig 落盘，避免并发竞态
        await api.setRoute(model, [...list, { provider_id: pid, priority: list.length + 1, enabled: true }]);
        list = [...list, { provider_id: pid, priority: list.length + 1, enabled: true }];
      }
      await reload();
    } catch (e) {
      toast.err(e.message);
    }
  }

  async function registerModel(model, supporters) {
    if (!(await confirmAction({
      title: '创建路由',
      message: `创建路由 "${model}" 并挂上 ${supporters.join(', ')}？个别 id 可能是 embedding/绘图类、不能对话，建好后建议在测试控制台验证。`,
      confirmText: '创建',
    }))) return;
    try {
      await api.setRoute(model, supporters.map((pid, i) => ({ provider_id: pid, priority: i + 1, enabled: true })));
      await reload();
    } catch (e) {
      toast.err(e.message);
    }
  }

  const allModels = Object.keys(routes).sort((a, b) => a.localeCompare(b));
  const modelKeyword = modelFilter.trim().toLowerCase();
  const models = allModels.filter((model) => !modelKeyword || model.toLowerCase().includes(modelKeyword));
  const healthMap = new Map(health.map((e) => [`${e.provider_id}::${e.model}`, e]));
  function healthInfo(model, providerId) {
    const e = healthMap.get(`${providerId}::${model}`);
    if (!e) return { className: 'unknown', label: '未测试' };
    if (e.available) return { className: 'ok', label: '可用' };
    const seconds = Math.max(0, Math.ceil((e.cooldown_until - Date.now()) / 1000));
    return { className: 'cooling', label: `冷却 ${seconds}s` };
  }

  function healthSummary(model, list) {
    const summary = { ok: 0, cooling: 0, unknown: 0 };
    for (const route of list) summary[healthInfo(model, route.provider_id).className] += 1;
    return summary;
  }

  // 扫描结果派生分类：见上面 startScan 后的注释
  const supportMap = {};
  for (const [pid, s] of Object.entries(scanById)) {
    if (s.status !== 'ok') continue;
    for (const m of s.models) {
      if (!supportMap[m]) supportMap[m] = [];
      supportMap[m].push(pid);
    }
  }
  const patchable = [];
  const covered = [];
  for (const m of Object.keys(supportMap).sort()) {
    if (!routes[m]) continue; // 没注册过的进 addable
    const attached = new Set(routes[m].map((r) => r.provider_id));
    const missing = supportMap[m].filter((pid) => !attached.has(pid));
    if (missing.length > 0) patchable.push({ model: m, missing });
    else covered.push(m);
  }
  // 可添加的按「支持站数」降序（站越多越值得挂），同数按字母序
  const addable = Object.keys(supportMap)
    .sort((a, b) => supportMap[b].length - supportMap[a].length || a.localeCompare(b))
    .filter((m) => !routes[m]);
  const kw = addableFilter.trim().toLowerCase();
  const visibleAddable = kw ? addable.filter((m) => m.toLowerCase().includes(kw)) : addable;

  return (
    <div>
      <h2>Models / Routing</h2>
      <p className="page-hint">
        同一个模型 ID 可配置多个 provider，按优先级依次尝试，失败自动降级到下一个。点模型名展开/收起。
      </p>

      <div className="card compact scan-card">
        <details className="scan-details" open={Object.keys(scanById).length > 0 || scanning}>
          <summary className="scan-summary">
            <span className="scan-summary-title">
              <span className="scan-title-icon" aria-hidden>⌕</span>
              全站可用模型
              {(patchable.length > 0 || addable.length > 0) && (
                <span className="scan-summary-counts">
                  {patchable.length > 0 && <span className="health-count cooling">可补挂 {patchable.length}</span>}
                  {addable.length > 0 && <span className="health-count ok">可添加 {addable.length}</span>}
                </span>
              )}
              {!scanning && scanCache.at > 0 && (
                <span className="observe-hint">上次扫描 {fmtLogTime(scanCache.at)}</span>
              )}
            </span>
            <button className="btn secondary" onClick={startScan} disabled={scanning}>
              {scanning ? '扫描中…' : scanCache.at ? '重新扫描' : '扫描全部站点'}
            </button>
          </summary>

          {(Object.keys(scanById).length > 0 || scanning) && (
            <div className="scan-status">
              {providers.map((p) => {
                const s = scanById[p.id];
                if (!p.enabled) return <span key={p.id} className="badge muted" title="未启用，不参与扫描">{p.id} · 未启用</span>;
                if (!s) return <span key={p.id} className="badge muted">{p.id} · {p.api_key ? '待扫' : '匿名待扫'}</span>;
                if (s.status === 'loading') return <span key={p.id} className="badge warn">{p.id} · 拉取中…</span>;
                if (s.status === 'fail') return (
                  <button
                    key={p.id}
                    className={`badge err scan-fail-badge${expandedScanError === p.id ? ' open' : ''}`}
                    title="点击展开失败原因"
                    onClick={() => setExpandedScanError(expandedScanError === p.id ? null : p.id)}
                  >
                    {p.id} · 获取不到 {expandedScanError === p.id ? '▾' : '▸'}
                  </button>
                );
                return <span key={p.id} className="badge ok" title={`${s.models.length} 个可用模型`}>{p.id} · {s.models.length} 个</span>;
              })}
            </div>
          )}
          {expandedScanError && scanById[expandedScanError]?.status === 'fail' && (
            <div className="scan-fail-error">
              <span style={{ flex: 1 }}>{scanById[expandedScanError].error || '未知错误'}</span>
              <button
                className="btn secondary notif-action"
                disabled={rescanningId === expandedScanError}
                onClick={() => rescanProvider(expandedScanError)}
              >
                {rescanningId === expandedScanError ? '重扫中…' : '重扫此站点'}
              </button>
            </div>
          )}

          <div className="catalog-legend" aria-label="模型目录分类">
            <span><b>已注册路由</b>：配置在网关 routes 中</span>
            <span><b>上游声明</b>：最近扫描由 provider 返回</span>
            <span><b>健康可用</b>：已实际请求成功且未处于冷却</span>
          </div>

          {/* 分类一：已注册路由 + 多站支持 + 有缺漏 -> 点标签补挂缺失的站 */}
          {patchable.length > 0 && (
            <div className="scan-section">
              <div className="scan-section-title scan-section-title-strong">
                <span className="scan-dot cooling" aria-hidden />
                共有模型有缺挂（{patchable.length} 个，点标签补进优先级末尾）
              </div>
              <div className="model-chips chips-scroll">
                {patchable.map(({ model, missing }) => (
                  <code
                    key={model}
                    className="model-chip clickable selected"
                    title={`补挂：${missing.join(', ')}`}
                    onClick={() => attachMissing(model, missing)}
                  >
                    {model} <span className="chip-plus">+{missing.join('/')}</span>
                  </code>
                ))}
              </div>
            </div>
          )}
          {covered.length > 0 && (
            <div className="observe-hint scan-covered">
              另有 {covered.length} 个多站支持的模型已完整覆盖（{covered.slice(0, 5).join('、')}{covered.length > 5 ? ' …' : ''}）
            </div>
          )}

          {/* 分类二：上游有、但还没注册任何路由 -> 点标签创建并挂上全部支持站 */}
          {addable.length > 0 && (
            <div className="scan-section">
              <div className="row between scan-section-title scan-section-title-strong">
                <span><span className="scan-dot ok" aria-hidden /> 可添加的新模型（{addable.length} 个，按支持站点数排序，点标签一键创建）</span>
                <input
                  placeholder="搜索模型 id…"
                  value={addableFilter}
                  onChange={(e) => setAddableFilter(e.target.value)}
                  className="addable-filter"
                />
              </div>
              {kw && (
                <div className="observe-hint scan-match-count">
                  匹配 {visibleAddable.length} / {addable.length} 个
                </div>
              )}
              <div className="model-chips chips-scroll">
                {visibleAddable.map((m) => (
                  <code
                    key={m}
                    className="model-chip clickable"
                    title={`支持：${supportMap[m].join(', ')}`}
                    onClick={() => registerModel(m, supportMap[m])}
                  >
                    {m} <span className="chip-plus">+{supportMap[m].length}</span>
                  </code>
                ))}
                {kw && visibleAddable.length === 0 && (
                  <span className="observe-hint">没有匹配「{addableFilter}」的未注册模型</span>
                )}
              </div>
            </div>
          )}
        </details>

        {!scanning && Object.keys(scanById).length === 0 && (
          <div className="observe-hint scan-hint">
            点「扫描全部站点」用各家真实 Key 拉取可用模型列表；匿名 provider 也会参与扫描。
          </div>
        )}
      </div>

      <div className="card compact model-toolbar">
        <div className="model-toolbar-row">
          <button className="btn model-create-btn" type="button" onClick={() => openCreateDialog()}>
            <span aria-hidden>＋</span> 新增模型
          </button>
          <div className="model-filter-row">
            <input
              aria-label="搜索已注册模型"
              className="model-filter"
              placeholder="搜索模型 ID…"
              value={modelFilter}
              onChange={(e) => setModelFilter(e.target.value)}
            />
            <button className="btn secondary model-expand-btn" type="button" onClick={expandAll} disabled={models.length === 0 || expanded.size === models.length}>全部展开</button>
            <button className="btn secondary model-expand-btn" type="button" onClick={collapseAll} disabled={expanded.size === 0}>全部收起</button>
            <span className="observe-hint">显示 {models.length} / {Object.keys(routes).length} 个模型</span>
          </div>
        </div>
      </div>

      {models.map((model) => {
        const list = [...(routes[model] || [])].sort((a, b) => a.priority - b.priority);
        const unusedProviders = providers.filter((p) => !list.some((r) => r.provider_id === p.id));
        const isOpen = expanded.has(model);
        const enabledCount = list.filter((r) => r.enabled).length;
        const summary = healthSummary(model, list);
        // 收起态也要能看到「谁在扛量」：第一个启用且 provider 存在的路由就是实际首选
        const active = list.find((r) => r.enabled && providers.some((p) => p.id === r.provider_id));
        const activeName = active ? (providers.find((p) => p.id === active.provider_id)?.name || active.provider_id) : null;
        const activeHealth = active ? healthInfo(model, active.provider_id) : null;

        return (
          <div className="card compact model-card" key={model}>
            <div className="model-header">
              <div
                className="model-heading"
                role="button"
                tabIndex={0}
                aria-expanded={isOpen}
                onClick={() => toggleExpanded(model)}
                onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggleExpanded(model); } }}
              >
                <span className={`chevron ${isOpen ? 'open' : ''}`}>▶</span>{' '}
                <span className="model-name">{model}</span>
                <span className="model-meta">{list.length} 路由 · {enabledCount} 启用</span>
                <span className="model-health-counts">
                  {summary.ok > 0 && <span className="health-count ok">{summary.ok} 可用</span>}
                  {summary.cooling > 0 && <span className="health-count cooling">{summary.cooling} 冷却</span>}
                  {summary.unknown > 0 && <span className="health-count unknown">{summary.unknown} 未测试</span>}
                </span>
                {activeName ? (
                  <span className={`model-active ${activeHealth.className}`} title={`首选 ${activeName}：${activeHealth.label}`}>
                    <span className={`dot ${activeHealth.className}`} />
                    {activeName}
                  </span>
                ) : (
                  <span className="model-active none">无可用首选</span>
                )}
              </div>
              <div className="model-actions">
                <CopyButton text={model} title="复制模型 ID" />
                <button className="icon-btn" type="button" title="去测试控制台验证此模型" onClick={(e) => { e.stopPropagation(); goTest(model); }}>测</button>
                <button className="icon-btn danger" type="button" title="删除此模型" onClick={(e) => removeModel(model, e)}>✕</button>
              </div>
            </div>
            <div className="route-health-summary">
              {list.map((r) => { const h = healthInfo(model, r.provider_id); return <span key={r.provider_id} title={`${r.provider_id}: ${h.label}${r.enabled ? '' : '（已禁用）'}`}><span className={`dot ${h.className}`} />{!r.enabled ? <s>{r.provider_id}</s> : r.provider_id}</span>; })}
            </div>

            {isOpen && (
              <div className="route-details">
                {list.map((r, i) => {
                  const p = provider(r.provider_id);
                  const editKey = `${model}::${r.provider_id}`;
                  const editing = upstreamEdit[editKey] != null;
                  return (
                    <div className={`provider-row${p ? '' : ' provider-row-missing'}`} key={r.provider_id}>
                      <span className="priority">P{r.priority}</span>
                      <span className="route-reorder">
                        <button
                          className="icon-btn route-move-btn"
                          type="button"
                          title="上移（提高优先级）"
                          aria-label="上移"
                          disabled={i === 0}
                          onClick={() => move(model, i, -1)}
                        >↑</button>
                        <button
                          className="icon-btn route-move-btn"
                          type="button"
                          title="下移（降低优先级）"
                          aria-label="下移"
                          disabled={i === list.length - 1}
                          onClick={() => move(model, i, 1)}
                        >↓</button>
                      </span>
                      <span className="pname">
                        <span className="route-provider-title">{p ? p.name : 'Provider 已删除'}</span>
                        <span className="route-provider-id">{r.provider_id}</span>
                        {p && <span className="ptype">{p.type} · {credentialLabelOf(p)}</span>}
                      </span>
                      {editing ? (
                        <input
                          className="upstream-model-edit"
                          autoFocus
                          value={upstreamEdit[editKey]}
                          placeholder={`上游模型名，留空=同 ${model}`}
                          title="Enter 保存，Esc 取消"
                          onChange={(e) => setUpstreamEdit((prev) => ({ ...prev, [editKey]: e.target.value }))}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') { e.preventDefault(); saveUpstreamModel(model, r.provider_id, upstreamEdit[editKey]); }
                            if (e.key === 'Escape') setUpstreamEdit((prev) => ({ ...prev, [editKey]: null }));
                          }}
                          onBlur={() => setUpstreamEdit((prev) => ({ ...prev, [editKey]: null }))}
                        />
                      ) : (
                        <button
                          className="upstream-model-chip"
                          type="button"
                          title={`发往该 provider 的上游模型名，点击编辑${r.upstream_model ? '' : '（当前与网关模型 ID 相同）'}`}
                          onClick={() => setUpstreamEdit((prev) => ({ ...prev, [editKey]: r.upstream_model || '' }))}
                        >
                          {r.upstream_model ? <>→ <code>{r.upstream_model}</code></> : <span className="upstream-model-default">同模型 ID</span>}
                        </button>
                      )}
                      <span className={`badge ${r.enabled ? 'ok' : 'muted'}`}>{r.enabled ? '启用' : '禁用'}</span>
                      {r.cooldown_disabled && (
                        <span className="badge warn" title="失败达到阈值也不会自动冷却，始终留在候选里">豁免冷却</span>
                      )}
                      {(() => { const h = healthInfo(model, r.provider_id); return <span className={`route-health route-health-${h.className}`} title={h.label}><span className={`dot ${h.className}`} /> {h.label}</span>; })()}
                       <PopoverMenu summaryAriaLabel={`${model} 在 ${r.provider_id} 上的更多操作`} className="route-actions-popover">
                          <label className="route-limit" title="这条模型路由的最大并发；留空表示不限">
                            并发
                            <input
                              key={`${editKey}:${r.max_concurrency ?? ''}`}
                              className="route-limit-input"
                              type="number"
                              min="1"
                              step="1"
                              defaultValue={r.max_concurrency ?? ''}
                              placeholder="不限"
                              onKeyDown={(e) => { if (e.key === 'Enter') e.currentTarget.blur(); }}
                              onBlur={(e) => {
                                if (String(r.max_concurrency ?? '') !== e.currentTarget.value.trim()) {
                                  saveMaxConcurrency(model, r.provider_id, e.currentTarget.value);
                                }
                              }}
                            />
                          </label>
                          <label className="route-limit" title="这条路由的成本估算（USD/请求），覆盖 provider 级；留空表示继承 provider 配置">
                            成本
                            <input
                              key={`${editKey}:cost:${r.cost_usd ?? ''}`}
                              className="route-limit-input"
                              type="number"
                              min="0"
                              step="0.0001"
                              defaultValue={r.cost_usd ?? ''}
                              placeholder="继承"
                              onKeyDown={(e) => { if (e.key === 'Enter') e.currentTarget.blur(); }}
                              onBlur={(e) => {
                                if (String(r.cost_usd ?? '') !== e.currentTarget.value.trim()) {
                                  saveRouteCost(model, r.provider_id, e.currentTarget.value);
                                }
                              }}
                            />
                          </label>
                          <button type="button" disabled={i === 0} onClick={() => moveToTop(model, r.provider_id)}>置顶</button>
                          <button type="button" disabled={i === 0} onClick={() => move(model, i, -1)}>上移</button>
                          <button type="button" disabled={i === list.length - 1} onClick={() => move(model, i, 1)}>下移</button>
                          <button type="button" onClick={() => toggleRouteEnabled(model, r.provider_id)}>{r.enabled ? '禁用' : '启用'}</button>
                          <button
                            type="button"
                            className={r.cooldown_disabled ? 'danger-text' : ''}
                            title={r.cooldown_disabled ? '恢复自动冷却' : '豁免后失败达到阈值也不冷却，始终留在候选里'}
                            onClick={() => toggleCooldownDisabled(model, r.provider_id)}
                          >
                            {r.cooldown_disabled ? '恢复冷却' : '豁免冷却'}
                          </button>
                          <button type="button" className="danger-text" onClick={() => removeProviderFromModel(model, r.provider_id)}>移除</button>
                        </PopoverMenu>
                    </div>
                  );
                })}
                {list.length === 0 && (
                  <div className="empty-state-inline">还没有配置任何 provider</div>
                )}
                {(() => {
                  // 未挂载条目按站点分组：先选站点，再选该站内未挂载的类型。
                  // 没有可挂内容时给出明确空态，不能让控件凭空消失（看起来像坏了）。
                  if (providers.length === 0) {
                    return <div className="empty-state-inline">还没有 provider，先去 Providers 页添加</div>;
                  }
                  const groups = groupProviders(unusedProviders);
                  if (groups.length === 0) {
                    return <div className="empty-state-inline">该模型已挂载全部站点</div>;
                  }
                  const chosenKey = picker[model] || '';
                  const chosen = groups.find((g) => g.key === chosenKey);
                  return (
                    <span className="row route-picker">
                      <select
                        className="add-provider-select"
                        value={chosenKey}
                        onChange={(e) => chooseSite(model, e.target.value, groups)}
                      >
                        <option value="">+ 选择站点…</option>
                        {groups.map((g) => {
                          const types = new Set(g.members.map((m) => m.type)).size;
                          return (
                            <option key={g.key} value={g.key}>
                              {g.name} · {g.credentials.length} 个凭据{types > 1 ? ` · ${types} 类型` : ''}
                            </option>
                          );
                        })}
                      </select>
                      {chosen && chosen.members.length > 1 && (
                        <select
                          className="add-provider-select"
                          value=""
                          onChange={(e) => chooseProviderEntry(model, e.target.value)}
                        >
                          <option value="">选择类型…</option>
                          {chosen.members.map((m) => {
                            const dup = chosen.members.filter((x) => x.type === m.type).length > 1;
                            const credential = credentialLabelOf(m);
                            return <option key={m.id} value={m.id}>
                              {dup ? `${m.type} (${credential} · ${m.id})` : `${m.type} · ${credential}`}
                            </option>;
                          })}
                        </select>
                      )}
                    </span>
                  );
                })()}
              </div>
            )}
          </div>
        );
      })}
      {models.length === 0 && (
        <div className="card compact empty-state">
          {!loaded
            ? [88, 72, 80, 64].map((w, i) => (
              <div key={i} className="skeleton-row" style={{ width: `${w}%`, marginBottom: 14 }} />
            ))
            : loadError
              ? <span>加载路由配置失败：{loadError} <button className="btn secondary" type="button" onClick={() => reload()}>重试</button></span>
              : allModels.length === 0 ? '还没有配置任何模型路由，先在上方新增一个模型 ID'
              : `没有匹配「${modelFilter}」的模型，请调整搜索条件`}
        </div>
      )}

      {createDraft && (
        <CreateModelDialog
          draft={createDraft}
          providers={providers}
          routes={routes}
          onIdChange={(id) => setCreateDraft((prev) => prev && { ...prev, id })}
          onTogglePick={togglePickInDraft}
          onSubmit={addModel}
          onClose={() => setCreateDraft(null)}
        />
      )}
    </div>
  );
}

// 新增模型弹窗：填模型 ID，顺手勾上要挂载的站点（同类型互斥），一次建好
// 完整路由。旧的内联输入框只能建空路由，挂站点得再展开模型逐个选。
function CreateModelDialog({ draft, providers, routes, onIdChange, onTogglePick, onSubmit, onClose }) {
  const cardRef = useRef(null);
  const idInputRef = useRef(null);
  useFocusTrap(cardRef, true);
  const idInputId = 'create-model-id';

  useEffect(() => {
    const t = requestAnimationFrame(() => idInputRef.current?.focus());
    const onKey = (e) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => { cancelAnimationFrame(t); window.removeEventListener('keydown', onKey); };
  }, [onClose]);

  const id = draft.id.trim();
  const dupe = id && routes[id];
  const valid = id && !dupe;

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <form
        className="modal-card create-model-card"
        ref={cardRef}
        onClick={(e) => e.stopPropagation()}
        onSubmit={onSubmit}
      >
        <div className="create-model-head">
          <h3>新增模型路由</h3>
          <button type="button" className="icon-btn" aria-label="关闭" onClick={onClose}>✕</button>
        </div>
        <p className="create-model-hint">
          填一个模型 ID，再勾选要挂载的站点。同类型只能挂一个（协议不同则可共存）。不勾直接创建空路由，之后展开模型手动挂。
        </p>
        <label className="create-model-label" htmlFor={idInputId}>模型 ID</label>
        <input
          id={idInputId}
          ref={idInputRef}
          className={dupe ? 'invalid' : ''}
          placeholder="例如 glm-5.3"
          value={draft.id}
          onChange={(e) => onIdChange(e.target.value)}
          aria-invalid={dupe ? 'true' : 'false'}
        />
        {dupe && <div className="create-model-error">模型 "{id}" 已存在，请换一个</div>}

        <div className="create-model-label">挂载站点 <span className="observe-hint">{draft.picked.length} 已选</span></div>
        <div className="create-pick-list">
          {groupProviders(providers).map((g) => (
            <div key={g.key} className="create-pick-group">
              <div className="create-pick-group-head">{g.name}</div>
              {g.members.map((m) => {
                const on = draft.picked.includes(m.id);
                return (
                  <label key={m.id} className={`create-pick-item${on ? ' on' : ''}${!m.enabled ? ' disabled' : ''}`}>
                    <input
                      type="checkbox"
                      checked={on}
                      disabled={!m.enabled}
                      onChange={() => onTogglePick(m.id)}
                    />
                    <span className={`type-chip type-chip--${m.type}`}>{m.type}</span>
                    <span className="create-pick-name">{m.id}</span>
                    {!m.enabled && <span className="badge muted">未启用</span>}
                  </label>
                );
              })}
            </div>
          ))}
          {providers.length === 0 && <div className="observe-hint">还没有 provider，先去 Providers 页添加</div>}
        </div>

        <div className="row create-model-actions">
          <span className="observe-hint">
            {valid ? (draft.picked.length ? `将创建并挂载 ${draft.picked.length} 个站点` : '将创建空路由') : '请先填写模型 ID'}
          </span>
          <button type="button" className="btn secondary" onClick={onClose}>取消</button>
          <button type="submit" className="btn" disabled={!valid}>创建路由</button>
        </div>
      </form>
    </div>
  );
}
