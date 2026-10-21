import { useState, useEffect, useCallback, useRef } from 'react';
import { api } from '../api.js';
import { toast } from '../toast.jsx';
import { goTest } from '../nav.js';
import { useVisiblePolling } from '../useVisiblePolling.js';
import { confirmAction } from '../confirm.jsx';
import { describeHealth } from '../healthState.js';
import { rankModels, countProblems, isProblem } from '../modelOrder.js';
import ScanPanel from '../components/routes/ScanPanel.jsx';
import ScanDialog from '../components/routes/ScanDialog.jsx';
import ModelCard from '../components/routes/ModelCard.jsx';
import CreateModelDialog from '../components/routes/CreateModelDialog.jsx';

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
  const [expanded, setExpanded] = useState(() => new Set());
  const [health, setHealth] = useState([]);
  // 扫描结果渲染态：pid -> {status:'loading'|'ok'|'fail', models?, error?}
  const [scanById, setScanById] = useState(() => ({ ...scanCache.byId }));
  const [scanning, setScanning] = useState(false);
  // 扫描结果的明细弹窗。结果形状是「站点表 + 建议 + 长尾」，一行摘要条放不下，
  // 收起又看不出来，所以详情走弹窗。
  const [scanOpen, setScanOpen] = useState(false);
  const [rescanningId, setRescanningId] = useState(null);
  const scanRun = useRef(0);
  // 模型列表与扫描结果各自独立筛选，避免把已注册模型隐藏后误以为未注册。
  const [modelFilter, setModelFilter] = useState('');
  // 「只看需要处理的」：默认关闭。排序已经把问题模型顶到最前，这个开关是给
  // 「模型多到一屏放不下、只想确认哪儿坏了」的场景用的。
  const [onlyProblem, setOnlyProblem] = useState(false);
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
    } catch (err) {
      toast.err(err.message);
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
    } catch (err) {
      toast.err(err.message);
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
    } catch (err) {
      toast.err(err.message);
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
    } catch (err) {
      toast.err(err.message);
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
    } catch (err) {
      toast.err(err.message);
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
    } catch (err) {
      toast.err(err.message);
    }
  }

  async function toggleRouteEnabled(model, providerId) {
    const next = (routes[model] || []).map((r) =>
      r.provider_id === providerId ? { ...r, enabled: !r.enabled } : r
    );
    try {
      await api.setRoute(model, next);
      await reload();
    } catch (err) {
      toast.err(err.message);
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
    } catch (err) {
      toast.err(err.message);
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
    } catch (err) { toast.err(err.message); }
  }

  // 权重：同 priority 内按 weight 加权抽样。注意 router 只有在「权重存在差异」
  // 时才随机；全部相等会按 id 字母序固定排序。想让两把 key 分摊流量，必须给
  // 不同的值（如 3 和 2），都填 1 等于固定先打 id 靠前的那个。
  async function saveWeight(model, providerId, raw) {
    const value = Number(String(raw ?? '').trim());
    if (!Number.isFinite(value) || value <= 0) {
      toast.err('权重必须是正数，例如 1、2、3');
      return;
    }
    const next = (routes[model] || []).map((r) => (
      r.provider_id === providerId ? { ...r, weight: value } : { ...r }
    ));
    try {
      await api.setRoute(model, next);
      await reload();
      toast.ok(`已将 ${providerId} 的权重设为 ${value}`);
    } catch (err) { toast.err(err.message); }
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
    } catch (err) { toast.err(err.message); }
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
    } catch (err) { toast.err(err.message); }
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
      // 扫完直接把明细摊开：点「扫描」的目的就是看结果，不再多点一次
      setScanOpen(true);
      toast.ok(`扫描完成：${result.upstream_models?.length ?? 0} 个上游模型`);
    } catch (err) {
      if (run === scanRun.current) toast.err(err.message);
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
      } else {
        toast.err(`${providerId} 仍然失败：${item.error || '未知错误'}`);
      }
    } catch (err) {
      toast.err(err.message);
    } finally {
      setRescanningId(null);
    }
  }

  // 扫描结果的分类逻辑：
  //   supportMap = 模型 -> 支持它的站点列表（只算扫描成功的站）
  //   已注册路由的模型：有缺挂载 -> patchable（点标签补挂缺的站）
  //   没注册过的模型 -> addable（点标签创建路由并挂上全部支持站）
  //   完全覆盖的不用列，addable 在弹窗里再按「单站/多站」拆档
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
    } catch (err) {
      toast.err(err.message);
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
    } catch (err) {
      toast.err(err.message);
    }
  }

  const allModels = Object.keys(routes).sort((a, b) => a.localeCompare(b));
  const modelKeyword = modelFilter.trim().toLowerCase();
  const healthMap = new Map(health.map((e) => [`${e.provider_id}::${e.model}`, e]));
  // 状态判定统一走 describeHealth：只读 available 会把「连续失败但冷却已过期」
  // 画成绿色可用，和观测页的「告警 N/3」自相矛盾。
  function healthInfo(model, providerId) {
    return describeHealth(healthMap.get(`${providerId}::${model}`));
  }

  // 排序与「需要处理」计数同源：先按风险分档，档内按字母。搜索是在分档之后
  // 过滤，所以搜出来的结果仍保持风险优先。
  const ranked = rankModels(allModels, routes, providers, healthInfo);
  const problemCount = countProblems(ranked);
  const models = ranked
    .filter((row) => (!modelKeyword || row.model.toLowerCase().includes(modelKeyword))
      && (!onlyProblem || isProblem(row.bucket)))
    .map((row) => row.model);

  // 每条 provider 被多少条路由引用。扫描条拿它区分「扫不通且影响请求」和
  // 「扫不通但根本没挂路由」——后者失败了不会让任何请求出错。
  const routeCountByProvider = {};
  for (const list of Object.values(routes)) {
    for (const r of list) {
      routeCountByProvider[r.provider_id] = (routeCountByProvider[r.provider_id] || 0) + 1;
    }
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
  for (const m of Object.keys(supportMap).sort()) {
    if (!routes[m]) continue; // 没注册过的进 addable
    const attached = new Set(routes[m].map((r) => r.provider_id));
    const missing = supportMap[m].filter((pid) => !attached.has(pid));
    if (missing.length > 0) patchable.push({ model: m, missing });
  }
  // 可添加的按「支持站数」降序（站越多越值得挂），同数按字母序
  const addable = Object.keys(supportMap)
    .sort((a, b) => supportMap[b].length - supportMap[a].length || a.localeCompare(b))
    .filter((m) => !routes[m]);

  return (
    <div>
      <h2>Models / Routing</h2>
      <p className="page-hint">
        同一个模型 ID 可配置多个 provider，按优先级依次尝试，失败自动降级到下一个。点模型名展开/收起。
      </p>

      <ScanPanel
        providers={providers}
        scanById={scanById}
        scanning={scanning}
        lastScannedAt={scanCache.at}
        patchable={patchable}
        addable={addable}
        supportMap={supportMap}
        routeCountByProvider={routeCountByProvider}
        onStartScan={startScan}
        onOpenDetail={() => setScanOpen(true)}
      />

      {scanOpen && (
        <ScanDialog
          onClose={() => setScanOpen(false)}
          providers={providers}
          scanById={scanById}
          scanning={scanning}
          lastScannedAt={scanCache.at}
          patchable={patchable}
          addable={addable}
          supportMap={supportMap}
          routeCountByProvider={routeCountByProvider}
          addableFilter={addableFilter}
          setAddableFilter={setAddableFilter}
          onStartScan={startScan}
          onRescanProvider={rescanProvider}
          rescanningId={rescanningId}
          onAttachMissing={attachMissing}
          onRegisterModel={registerModel}
          registeredCount={allModels.length}
        />
      )}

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
            {(problemCount > 0 || onlyProblem) && (
              <button
                className={`btn model-problem-chip${onlyProblem ? ' active' : ''}`}
                type="button"
                aria-pressed={onlyProblem}
                title={problemCount > 0
                  ? '只列出「此刻一条都发不出去」和「有候选但每条都在连续失败」的模型'
                  : '当前没有需要处理的模型，点一下取消筛选'}
                onClick={() => setOnlyProblem((v) => !v)}
              >
                {problemCount > 0 ? `${problemCount} 个需要处理` : '全部正常，取消筛选'}
              </button>
            )}
            <button className="btn secondary model-expand-btn" type="button" onClick={expandAll} disabled={models.length === 0 || expanded.size === models.length}>全部展开</button>
            <button className="btn secondary model-expand-btn" type="button" onClick={collapseAll} disabled={expanded.size === 0}>全部收起</button>
            <span className="observe-hint">显示 {models.length} / {Object.keys(routes).length} 个模型</span>
          </div>
        </div>
      </div>

      {models.map((model) => {
        const list = [...(routes[model] || [])].sort((a, b) => a.priority - b.priority);
        const isOpen = expanded.has(model);

        return (
          <ModelCard
            key={model}
            model={model}
            list={list}
            providers={providers}
            isOpen={isOpen}
            healthInfo={healthInfo}
            picker={picker}
            upstreamEdit={upstreamEdit}
            onToggle={() => toggleExpanded(model)}
            onRemove={removeModel}
            onGoTest={goTest}
            onMove={move}
            onMoveToTop={moveToTop}
            onToggleEnabled={toggleRouteEnabled}
            onToggleCooldown={toggleCooldownDisabled}
            onEditUpstream={(editKey, value) => setUpstreamEdit((prev) => ({ ...prev, [editKey]: value }))}
            onSaveUpstream={saveUpstreamModel}
            onCancelUpstream={(editKey) => setUpstreamEdit((prev) => ({ ...prev, [editKey]: null }))}
            onSaveConcurrency={saveMaxConcurrency}
            onSaveCost={saveRouteCost}
            onSaveWeight={saveWeight}
            onRemoveProvider={removeProviderFromModel}
            onChooseSite={chooseSite}
            onChooseProviderEntry={chooseProviderEntry}
          />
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
              : onlyProblem && !modelKeyword ? '当前没有需要处理的模型：挂载了的都能发出请求，也没有「候选全在失败」'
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
