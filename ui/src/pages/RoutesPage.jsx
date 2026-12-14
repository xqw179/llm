import { useState, useEffect, useCallback, useRef } from 'react';
import { api } from '../api.js';
import { toast } from '../toast.jsx';
import { goTest } from '../nav.js';
import { useVisiblePolling } from '../useVisiblePolling.js';
import { confirmAction } from '../confirm.jsx';
import { describeHealth } from '../healthState.js';
import { BUCKET, rankModels, countProblems, isProblem } from '../modelOrder.js';
import {
  routeRowKey, entryHealthKey, healthKeyOf, sameRouteEntry, buildRouteEntry, buildRouteList,
  trimUpstream, normalizeUpstreamModel, describeRouteEntry,
} from '../routeIdentity.js';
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
  // catalog 快照：provider_id -> 该站点的上游模型候选。新增模型弹窗和行内
  // 「添加上游模型」都从这里取候选，不再让用户手敲模型名。
  const [catalogById, setCatalogById] = useState({});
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
  const [modelStatus, setModelStatus] = useState('all');
  const [addableFilter, setAddableFilter] = useState('');
  // 新增模型弹窗：打开时记录正在创建的 id 与已选条目；关闭即丢弃草稿。
  // picks 是 [{provider_id, upstream_model}]，同一 provider 可以多条。
  const [createDraft, setCreateDraft] = useState(null);
  // 挂载条目的选择器：{ [model]: { providerId, upstream } }。先选站点/类型，
  // 再从该站点的 catalog 里选上游模型（留空 = 与网关模型 ID 相同）。
  const [picker, setPicker] = useState({});
  // 上游模型行内编辑：{ [routeRowKey]: 输入框当前值 }，null 表示未在编辑。
  const [upstreamEdit, setUpstreamEdit] = useState({});
  // 模型级默认思考强度：{ [model]: { loaded, supported, value, saving, error } }。
  // 服务端旧版本没有 /api/routes/:model/defaults 时 supported=false，控件隐藏。
  const [defaults, setDefaults] = useState({});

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
        setCatalogById(Object.fromEntries(Object.entries(byId).map(([pid, item]) => [pid, item.models])));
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
  function expandAll() { setExpanded(prev => new Set([...prev, ...models])); }
  function collapseAll() { setExpanded(prev => new Set([...prev].filter(id => !models.includes(id)))); }

  // 单个模型的默认思考强度。读取失败时按「服务端不支持」处理并隐藏控件，
  // 不让旧服务端把整张卡片带进错误态；只有一个模型一次请求，展开时才读。
  // 用 ref 挡重复请求：StrictMode 下 effect 会跑两遍，state updater 里做副作用不可靠。
  const defaultsLoading = useRef(new Set());
  const loadDefaults = useCallback(async (model) => {
    if (defaultsLoading.current.has(model)) return;
    defaultsLoading.current.add(model);
    setDefaults((prev) => (prev[model]?.loaded ? prev : {
      ...prev,
      [model]: { loaded: false, loading: true, supported: false, value: '', saving: false, error: '' },
    }));
    try {
      const data = await api.routeDefaults(model);
      const value = normalizeReasoning(data?.reasoning_effort);
      setDefaults((prev) => ({
        ...prev,
        [model]: { loaded: true, loading: false, supported: true, value, saving: false, error: '' },
      }));
    } catch (err) {
      setDefaults((prev) => ({
        ...prev,
        [model]: {
          loaded: true, loading: false, supported: false, value: '', saving: false,
          error: err.status === 404 ? '' : err.message,
        },
      }));
    } finally {
      defaultsLoading.current.delete(model);
    }
  }, []);

  async function saveDefaults(model, value) {
    const next = normalizeReasoning(value);
    setDefaults((prev) => ({ ...prev, [model]: { ...(prev[model] || {}), saving: true, error: '' } }));
    try {
      const data = await api.setRouteDefaults(model, { reasoning_effort: next || null });
      const saved = normalizeReasoning(data?.reasoning_effort ?? next);
      setDefaults((prev) => ({
        ...prev,
        [model]: { loaded: true, loading: false, supported: true, value: saved, saving: false, error: '' },
      }));
      toast.ok(saved ? `已将 ${model} 的默认思考强度设为 ${saved}` : `已清除 ${model} 的默认思考强度`);
    } catch (err) {
      setDefaults((prev) => ({
        ...prev,
        [model]: { ...(prev[model] || {}), saving: false, error: err.message },
      }));
      toast.err(err.message);
    }
  }

  async function addModel(e) {
    e.preventDefault();
    const model = createDraft.id.trim();
    if (!model) return;
    if (routes[model]) { toast.err(`模型 "${model}" 已存在`); return; }
    // 弹窗里勾选的条目按勾选顺序排优先级；一个没选就建空路由，之后手动挂。
    // 身份是 provider + upstream_model：同一站点可以命中多条。
    const next = buildRouteList(model, (createDraft.picks || [])
      .filter((p) => providers.some((x) => x.id === p.provider_id)));
    try {
      await api.setRoute(model, next);
      setCreateDraft(null);
      setExpanded((prev) => new Set(prev).add(model));
      await reload();
      toast.ok(next.length > 0 ? `已创建 ${model}，挂载 ${next.length} 条上游路由` : `已创建空路由 ${model}，请展开挂载站点`);
    } catch (err) {
      toast.err(err.message);
    }
  }

  function openCreateDialog(presetId = '') {
    setCreateDraft({ id: presetId, picks: [], error: '' });
  }

  // 勾选/取消一条「站点 + 上游模型」。同一 provider 的不同上游模型可以同时勾选；
  // 只有 provider + upstream 完全相同才算重复。
  // 不根据勾选自动改写模型 ID：网关模型 ID 是这条路由对外的名字，跟某个上游
  // 模型名撞上会让该条被当成「同网关 ID」而丢掉 upstream_model。
  function togglePickInDraft(providerId, upstreamModel) {
    setCreateDraft((prev) => {
      if (!prev) return prev;
      const upstream = trimUpstream(upstreamModel);
      const picks = prev.picks || [];
      const has = picks.some((p) => p.provider_id === providerId && trimUpstream(p.upstream_model) === upstream);
      const nextPicks = has
        ? picks.filter((p) => !(p.provider_id === providerId && trimUpstream(p.upstream_model) === upstream))
        : [...picks, { provider_id: providerId, upstream_model: upstream }];
      return { ...prev, picks: nextPicks };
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

  // 追加一条「站点 + 上游模型」。身份已存在时不重复追加，只提示。
  // priority 用「当前最大 priority + 1」，不能用 list.length + 1——历史配置里
  // 可能有重复/跳号的 priority，用长度会和既有条目撞号。
  async function addProviderToModel(model, providerId, upstreamModel) {
    if (!providerId) return;
    const candidate = buildRouteEntry(model, providerId, upstreamModel);
    const list = routes[model] || [];
    if (list.some((r) => sameRouteEntry(model, r, candidate))) {
      toast.err(describeRouteEntry(model, candidate) + ' 已经挂在这个模型上了');
      return;
    }
    const nextPriority = list.reduce((max, r) => Math.max(max, Number(r.priority) || 0), 0) + 1;
    const next = [...list, { ...candidate, priority: nextPriority, enabled: true }];
    try {
      await api.setRoute(model, next);
      setPicker((prev) => ({ ...prev, [model]: { providerId: '', upstream: '' } }));
      await reload();
      toast.ok(`已挂载 ${describeRouteEntry(model, candidate)}`);
    } catch (err) {
      toast.err(err.message);
    }
  }

  // 移除路由条目：按身份（provider + upstream_model）定位，不按 provider 批量删。
  // 不弹确认，成功后给一条可撤销的 toast（8 秒窗口）。
  async function removeRouteEntry(model, key) {
    const prev = [...(routes[model] || [])];
    const removed = prev.find((r) => routeRowKey(model, r) === key);
    if (!removed) return;
    try {
      await api.setRoute(model, prev.filter((r) => routeRowKey(model, r) !== key));
      await reload();
      toast.ok(`已从 "${model}" 移除 ${describeRouteEntry(model, removed)}`, {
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
      const list = (current[model] || []).filter((r) => !sameRouteEntry(model, r, removed));
      const pos = Math.min(removed.priority - 1, list.length);
      list.splice(pos, 0, { ...removed });
      await api.setRoute(model, list.map((r, i) => ({ ...r, priority: i + 1 })));
      await reload();
    } catch (err) {
      toast.err(err.message);
    }
  }

  // 上下移按身份定位、在「按 priority 排序后的视图」里交换，再整体重编号。
  // 不能拿展示下标直接索引 routes[model]：卡片是按 priority 排过序渲染的，
  // 而配置数组顺序不保证一致，用下标会移动错行。
  async function move(model, key, dir) {
    const list = [...(routes[model] || [])].sort((a, b) => (a.priority ?? 999) - (b.priority ?? 999));
    const index = list.findIndex((r) => routeRowKey(model, r) === key);
    const j = index + dir;
    if (index < 0 || j < 0 || j >= list.length) return;
    [list[index], list[j]] = [list[j], list[index]];
    const next = list.map((r, i) => ({ ...r, priority: i + 1 }));
    try {
      await api.setRoute(model, next);
      await reload();
    } catch (err) {
      toast.err(err.message);
    }
  }

  // 置顶：把指定条目提到 P1。这是路由调整最高频的操作
  // （「现在主用切到它」），比连续点上移快得多。同站点多上游时按身份找；
  // 在按 priority 排序后的视图里操作，和卡片上的 P 编号一致。
  async function moveToTop(model, key) {
    const list = [...(routes[model] || [])].sort((a, b) => (a.priority ?? 999) - (b.priority ?? 999));
    const index = list.findIndex((r) => routeRowKey(model, r) === key);
    if (index <= 0) return;
    const [item] = list.splice(index, 1);
    list.unshift(item);
    const next = list.map((r, i) => ({ ...r, priority: i + 1 }));
    try {
      await api.setRoute(model, next);
      await reload();
      toast.ok(`已把 ${describeRouteEntry(model, item)} 提为 ${model} 的 P1`);
    } catch (err) {
      toast.err(err.message);
    }
  }

  async function toggleRouteEnabled(model, key) {
    const next = (routes[model] || []).map((r) =>
      routeRowKey(model, r) === key ? { ...r, enabled: !r.enabled } : r
    );
    try {
      await api.setRoute(model, next);
      await reload();
    } catch (err) {
      toast.err(err.message);
    }
  }

  // 保存路由条目的上游模型名：空串 = 清除 upstream_model（恢复默认同网关 ID）。
  // 身份会随之改变，所以先按旧身份定位，再检查新身份是否与其它条目撞车。
  // 后端 PUT 会按条目整体重写，这里必须显式带上其它字段，只展开原条目不够。
  async function saveUpstreamModel(model, key, raw) {
    const list = [...(routes[model] || [])];
    const index = list.findIndex((r) => routeRowKey(model, r) === key);
    if (index === -1) return;
    const value = normalizeUpstreamModel(model, raw);
    const target = { ...list[index] };
    if (value) target.upstream_model = value;
    else delete target.upstream_model;
    const dup = list.some((r, i) => i !== index && sameRouteEntry(model, r, target));
    if (dup) {
      toast.err(`${describeRouteEntry(model, target)} 已经存在，不能把两条路由改成同一个上游模型`);
      return;
    }
    const next = list.map((r, i) => (i === index ? target : r));
    try {
      await api.setRoute(model, next);
      setUpstreamEdit((prev) => ({ ...prev, [key]: null }));
      await reload();
      toast.ok(value
        ? `已设 ${target.provider_id} 上游模型 → ${value}`
        : `已恢复 ${target.provider_id} 使用网关模型 ID`);
    } catch (err) {
      toast.err(err.message);
    }
  }

  async function saveMaxConcurrency(model, key, raw) {
    const value = String(raw ?? '').trim();
    if (value && (!Number.isInteger(Number(value)) || Number(value) <= 0)) {
      toast.err('路由并发上限必须是正整数，留空表示不限');
      return;
    }
    const next = (routes[model] || []).map((r) => {
      if (routeRowKey(model, r) !== key) return { ...r };
      const { max_concurrency: _drop, ...rest } = r;
      return value ? { ...rest, max_concurrency: Number(value) } : rest;
    });
    try {
      await api.setRoute(model, next);
      await reload();
    } catch (err) { toast.err(err.message); }
  }

  // 权重：同 priority 内按 weight 加权抽样。注意 router 只有在「权重存在差异」
  // 时才随机；全部相等会按 id 字母序固定排序。想让两把 key 分摊流量，必须给
  // 不同的值（如 3 和 2），都填 1 等于固定先打 id 靠前的那个。
  async function saveWeight(model, key, raw) {
    const value = Number(String(raw ?? '').trim());
    if (!Number.isFinite(value) || value <= 0) {
      toast.err('权重必须是正数，例如 1、2、3');
      return;
    }
    const next = (routes[model] || []).map((r) => (
      routeRowKey(model, r) === key ? { ...r, weight: value } : r
    ));
    try {
      await api.setRoute(model, next);
      await reload();
    } catch (err) { toast.err(err.message); }
  }

  // route 级成本覆盖：同一 provider 的不同模型定价常常不同，这里比 provider 级更细。
  // 空串=清除覆盖，回退到 provider 的 cost_usd。
  async function saveRouteCost(model, key, value) {
    const trimmed = String(value ?? '').trim();
    if (trimmed && (!Number.isFinite(Number(trimmed)) || Number(trimmed) < 0)) {
      toast.err('路由成本必须是 0 或正数，留空表示继承 provider 配置');
      return;
    }
    const next = (routes[model] || []).map((r) => {
      if (routeRowKey(model, r) !== key) return { ...r };
      const { cost_usd: _drop, ...rest } = r;
      return trimmed ? { ...rest, cost_usd: Number(trimmed) } : rest;
    });
    try {
      await api.setRoute(model, next);
      await reload();
    } catch (err) { toast.err(err.message); }
  }

  // 豁免自动冷却：失败次数照记但不冷却，用于「先观察不自动切走」。
  // 单条切换，其余路由条目原样保留。
  async function toggleCooldownDisabled(model, key) {
    const current = (routes[model] || []).find((r) => routeRowKey(model, r) === key);
    const next = (routes[model] || []).map((r) => {
      if (routeRowKey(model, r) !== key) return { ...r };
      const { cooldown_disabled: _drop, ...rest } = r;
      return { ...rest, cooldown_disabled: !current?.cooldown_disabled };
    });
    try {
      await api.setRoute(model, next);
      await reload();
      const now = !current?.cooldown_disabled;
      toast.ok(now
        ? `${describeRouteEntry(model, current)} 已豁免自动冷却（失败不切走）`
        : `${describeRouteEntry(model, current)} 恢复自动冷却`);
    } catch (err) { toast.err(err.message); }
  }

  // 行内挂载：先选站点/协议，再选该站点的上游模型（catalog 候选）。
  function setPickerFor(model, patch) {
    setPicker((prev) => ({
      ...prev,
      [model]: { providerId: '', upstream: '', ...(prev[model] || {}), ...patch },
    }));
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
      setCatalogById(Object.fromEntries(Object.entries(byId).map(([pid, item]) => [pid, item.models])));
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
      setCatalogById((prev) => ({ ...prev, [providerId]: item.models || [] }));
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
      let nextPriority = list.reduce((max, r) => Math.max(max, Number(r.priority) || 0), 0) + 1;
      for (const pid of missing) {
        const candidate = buildRouteEntry(model, pid, '');
        // 已经有默认身份（同模型 ID）的条目就不重复追加
        if (list.some((r) => sameRouteEntry(model, r, candidate))) continue;
        // 逐个串行写：每个 PUT 都会 saveConfig 落盘，避免并发竞态
        list = [...list, { ...candidate, priority: nextPriority, enabled: true }];
        nextPriority += 1;
        await api.setRoute(model, list);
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
      const list = buildRouteList(model, supporters.map((pid) => ({ provider_id: pid })));
      await api.setRoute(model, list);
      await reload();
    } catch (err) {
      toast.err(err.message);
    }
  }

  const allModels = Object.keys(routes).sort((a, b) => a.localeCompare(b));
  const modelKeyword = modelFilter.trim().toLowerCase();
  // 健康表按 (provider, model, upstream) 索引：同站点多上游各有独立冷却。
  const healthMap = new Map(health.map((e) => [entryHealthKey(e.model, e), e]));
  // 状态判定统一走 describeHealth：只读 available 会把「连续失败但冷却已过期」
  // 画成绿色可用，和观测页的「告警 N/3」自相矛盾。
  function healthInfo(model, providerId, upstreamModel) {
    return describeHealth(healthMap.get(healthKeyOf(providerId, model, upstreamModel)));
  }

  // 排序与「需要处理」计数同源：先按风险分档，档内按字母。搜索是在分档之后
  // 过滤，所以搜出来的结果仍保持风险优先。
  const ranked = rankModels(allModels, routes, providers, healthInfo);
  const problemCount = countProblems(ranked);
  const providerNames = new Map(providers.map(p => [p.id, p.name]));
  const unmounted = ranked.filter(row => row.bucket === BUCKET.UNMOUNTED).length;
  const filters = [
    ['all', '全部', ranked.length, () => true],
    ['ok', '正常', ranked.length - problemCount - unmounted, bucket => bucket === BUCKET.OK],
    ['problem', '需处理', problemCount, isProblem],
    ['empty', '未挂载', unmounted, bucket => bucket === BUCKET.UNMOUNTED],
  ];
  const matchesStatus = filters.find(([id]) => id === modelStatus)[3];
  const matchesSearch = value => value?.toLowerCase().includes(modelKeyword);
  const models = ranked
    .filter(row => matchesStatus(row.bucket))
    .filter(({ model }) => !modelKeyword || matchesSearch(model) || routes[model]?.some(r =>
      matchesSearch(r.provider_id) || matchesSearch(providerNames.get(r.provider_id)) || matchesSearch(r.upstream_model)))
    .map(row => row.model);
  const allOpen = models.length > 0 && models.every(model => expanded.has(model));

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
    // 只把「连默认身份（同网关 ID）都没挂」的站点算缺失：该站点已经用别的上游
    // 模型服务这个 ID 时，再补一条默认条目会改变路由行为，不是「缺挂载」。
    const missing = supportMap[m].filter((pid) => !attached.has(pid));
    if (missing.length > 0) patchable.push({ model: m, missing });
  }
  // 可添加的按「支持站数」降序（站越多越值得挂），同数按字母序
  const addable = Object.keys(supportMap)
    .sort((a, b) => supportMap[b].length - supportMap[a].length || a.localeCompare(b))
    .filter((m) => !routes[m]);

  return (
    <div>
      <div className="row between routes-heading">
        <h2>Models / Routing</h2>
        <button className="btn" type="button" onClick={() => openCreateDialog()}>
          <span aria-hidden>＋</span> 新增模型
        </button>
      </div>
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

      <div className="model-toolbar">
        <div className="row between">
          <div className="route-filters" role="group" aria-label="按路由状态筛选">
            {filters.map(([id, label, count]) => (
              <button key={id} type="button" aria-pressed={modelStatus === id}
                onClick={() => setModelStatus(id)}>
                {label} <b className={id === 'problem' && count ? 'warn-count' : ''}>{count}</b>
              </button>
            ))}
          </div>
          <input type="search" aria-label="搜索已注册模型" className="model-filter"
            placeholder="搜索模型、上游模型或站点" value={modelFilter}
            onChange={e => setModelFilter(e.target.value)} />
        </div>
        <div className="row between">
          <span className="observe-hint" aria-live="polite">显示 {models.length} / {ranked.length} 个模型</span>
          <button className="link-btn" type="button" disabled={!models.length}
            onClick={allOpen ? collapseAll : expandAll}>{allOpen ? '全部收起' : '全部展开'}</button>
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
            catalogById={catalogById}
            isOpen={isOpen}
            healthInfo={healthInfo}
            picker={picker[model]}
            upstreamEdit={upstreamEdit}
            defaults={defaults[model]}
            onToggle={() => toggleExpanded(model)}
            onExpandLoad={() => loadDefaults(model)}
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
            onRemoveEntry={removeRouteEntry}
            onAddEntry={addProviderToModel}
            onPickerChange={(patch) => setPickerFor(model, patch)}
            onSaveDefaults={saveDefaults}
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
              : <span>没有符合条件的模型。<button className="link-btn" onClick={() => {
                  setModelFilter(''); setModelStatus('all');
                }}>清除筛选</button></span>}
        </div>
      )}

      {createDraft && (
        <CreateModelDialog
          draft={createDraft}
          providers={providers}
          routes={routes}
          catalogById={catalogById}
          onIdChange={(id) => setCreateDraft((prev) => prev && { ...prev, id })}
          onTogglePick={togglePickInDraft}
          onSubmit={addModel}
          onClose={() => setCreateDraft(null)}
        />
      )}
    </div>
  );
}

// 默认思考强度的取值域：UI 只暴露 low/medium/high + 清除。
// 服务端还接受 none/minimal（兼容面），所以读到这类值时原样保留展示，
// 不能归一成「不设置」——那会让用户以为配置没生效。
function normalizeReasoning(value) {
  if (typeof value !== 'string') return '';
  const v = value.trim().toLowerCase();
  return v || '';
}
