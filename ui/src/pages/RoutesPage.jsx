import { useState, useEffect, useCallback } from 'react';
import { api } from '../api.js';
import { groupProviders } from '../providerGroups.js';
import { toast } from '../toast.jsx';
import { goTest } from '../nav.js';
import { useVisiblePolling } from '../useVisiblePolling.js';

// 扫描结果放模块级（跨组件重挂载存活）：只手动触发、不自动扫描，
// Routing 页来回切换时上次的扫描结果不丢。
const scanCache = { providersKey: '', at: 0, byId: {} };

export default function RoutesPage() {
  const [routes, setRoutes] = useState({});
  const [providers, setProviders] = useState([]);
  const [newModel, setNewModel] = useState('');
  const [expanded, setExpanded] = useState(() => new Set());
  const [health, setHealth] = useState([]);
  // 扫描结果渲染态：pid -> {status:'loading'|'ok'|'fail', models?, error?}
  const [scanById, setScanById] = useState(() => ({ ...scanCache.byId }));
  const [scanning, setScanning] = useState(false);
  // 「可添加的新模型」搜索框
  const [addableFilter, setAddableFilter] = useState('');
  // 挂载 provider 的两步选择器：{ [model]: 已选站点分组键 }。先选站点，
  // 站点有多个可挂类型时才需要第二步选类型；只有一个可挂项时选完站点直接挂。
  const [picker, setPicker] = useState({});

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
    } catch (e) {
      toast.err(e.message);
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

  async function addModel(e) {
    e.preventDefault();
    const model = newModel.trim();
    if (!model) return;
    if (routes[model]) { toast.err(`模型 "${model}" 已存在`); return; }
    try {
      await api.setRoute(model, []);
      setNewModel('');
      setExpanded((prev) => new Set(prev).add(model));
      await reload();
    } catch (e) {
      toast.err(e.message);
    }
  }

  async function removeModel(model, e) {
    e.stopPropagation();
    if (!confirm(`删除模型路由 "${model}"？`)) return;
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

  // ---- 全站扫描（按钮触发，不自动）：并行拉每个启用 provider 的真实模型列表 ----
  function startScan() {
    const targets = providers.filter((p) => p.enabled && p.api_key);
    if (targets.length === 0) {
      toast.err('没有可扫描的 provider：需要「启用」且配置了 api_key');
      return;
    }
    setScanning(true);
    scanCache.providersKey = targets.map((p) => p.id).sort().join(',');
    scanCache.at = Date.now();
    scanCache.byId = {};
    setScanById({});
    let pending = targets.length;
    for (const p of targets) {
      api.providerModels(p.id)
        .then((d) => {
          scanCache.byId[p.id] = { status: 'ok', models: d.models };
          setScanById((prev) => ({ ...prev, [p.id]: { status: 'ok', models: d.models } }));
        })
        .catch((e) => {
          const msg = e.body?.error?.message || e.message || '获取不到';
          scanCache.byId[p.id] = { status: 'fail', error: msg };
          setScanById((prev) => ({ ...prev, [p.id]: { status: 'fail', error: msg } }));
        })
        .finally(() => {
          pending -= 1;
          if (pending <= 0) setScanning(false);
        });
    }
  }

  // 扫描结果的分类逻辑：
  //   supportMap = 模型 -> 支持它的站点列表（只算扫描成功的站）
  //   已注册路由的模型：有缺挂载 -> patchable（点标签补挂缺的站）；全挂齐 -> covered
  //   没注册过的模型 -> addable（点标签创建路由并挂上全部支持站）
  async function attachMissing(model, missing) {
    if (!confirm(`把 ${missing.join(', ')} 追加进 "${model}" 的优先级末尾？`)) return;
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
    if (!confirm(`创建路由 "${model}" 并挂上 ${supporters.join(', ')}？个别 id 可能是 embedding/绘图类、不能对话，建好后建议在测试控制台验证。`)) return;
    try {
      await api.setRoute(model, supporters.map((pid, i) => ({ provider_id: pid, priority: i + 1, enabled: true })));
      await reload();
    } catch (e) {
      toast.err(e.message);
    }
  }

  const models = Object.keys(routes);
  const healthMap = new Map(health.map((e) => [`${e.provider_id}::${e.model}`, e]));
  function healthInfo(model, providerId) {
    const e = healthMap.get(`${providerId}::${model}`);
    if (!e) return { className: 'unknown', label: '未测试' };
    if (e.available) return { className: 'ok', label: '可用' };
    const seconds = Math.max(0, Math.ceil((e.cooldown_until - Date.now()) / 1000));
    return { className: 'cooling', label: `冷却 ${seconds}s` };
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
      <p style={{ color: 'var(--muted)', fontSize: 13, marginTop: -4 }}>
        同一个模型 ID 可配置多个 provider，按优先级依次尝试，失败自动降级到下一个。点模型名展开/收起。
      </p>

      <div className="card compact">
        <div className="row between">
          <span style={{ fontSize: 13, fontWeight: 600 }}>全站可用模型</span>
          <div className="row">
            {!scanning && scanCache.at > 0 && (
              <span className="observe-hint">上次扫描 {new Date(scanCache.at).toLocaleTimeString()}</span>
            )}
            <button className="btn secondary" onClick={startScan} disabled={scanning}>
              {scanning ? '扫描中…' : scanCache.at ? '重新扫描' : '扫描全部站点'}
            </button>
          </div>
        </div>

        {(Object.keys(scanById).length > 0 || scanning) && (
          <div className="scan-status">
            {providers.map((p) => {
              const s = scanById[p.id];
              if (!p.enabled) return <span key={p.id} className="badge muted" title="未启用，不参与扫描">{p.id} · 未启用</span>;
              if (!p.api_key) return <span key={p.id} className="badge muted" title="没有配置 api_key，无法探测">{p.id} · 无 key</span>;
              if (!s) return <span key={p.id} className="badge muted">{p.id} · 待扫</span>;
              if (s.status === 'loading') return <span key={p.id} className="badge warn">{p.id} · 拉取中…</span>;
              if (s.status === 'fail') return <span key={p.id} className="badge err" title={s.error}>{p.id} · 获取不到</span>;
              return <span key={p.id} className="badge ok" title={`${s.models.length} 个可用模型`}>{p.id} · {s.models.length} 个</span>;
            })}
          </div>
        )}

        {/* 分类一：已注册路由 + 多站支持 + 有缺漏 -> 点标签补挂缺失的站 */}
        {patchable.length > 0 && (
          <div style={{ marginTop: 10 }}>
            <div style={{ fontSize: 12, color: 'var(--muted)', marginBottom: 4 }}>
              共有模型有缺挂（已注册、但下面这些站支持却没挂上），点标签补进优先级末尾：
            </div>
            <div className="model-chips chips-scroll">
              {patchable.map(({ model, missing }) => (
                <code
                  key={model}
                  className="model-chip clickable selected"
                  title={`补挂：${missing.join(', ')}`}
                  onClick={() => attachMissing(model, missing)}
                >
                  {model} ← 缺 {missing.join('/')}
                </code>
              ))}
            </div>
          </div>
        )}
        {covered.length > 0 && (
          <div className="observe-hint" style={{ marginTop: 6 }}>
            另有 {covered.length} 个多站支持的模型已完整覆盖（{covered.slice(0, 5).join('、')}{covered.length > 5 ? ' …' : ''}）
          </div>
        )}

        {/* 分类二：上游有、但还没注册任何路由 -> 点标签创建并挂上全部支持站 */}
        {addable.length > 0 && (
          <div style={{ marginTop: 10 }}>
            <div className="row between" style={{ marginBottom: 4 }}>
              <span style={{ fontSize: 12, color: 'var(--muted)' }}>
                可添加的新模型（上游有、还没注册路由，按支持的站点数排序），点标签一键创建：
              </span>
              <input
                placeholder="搜索模型 id…"
                value={addableFilter}
                onChange={(e) => setAddableFilter(e.target.value)}
                style={{ width: 170, fontSize: 12, padding: '3px 8px' }}
              />
            </div>
            {kw && (
              <div className="observe-hint" style={{ marginBottom: 4 }}>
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
                  {m} ({supportMap[m].length}) +
                </code>
              ))}
              {kw && visibleAddable.length === 0 && (
                <span className="observe-hint">没有匹配「{addableFilter}」的未注册模型</span>
              )}
            </div>
          </div>
        )}

        {!scanning && Object.keys(scanById).length === 0 && (
          <div className="observe-hint" style={{ marginTop: 6 }}>
            点「扫描全部站点」用各家真实 key 拉取可用模型列表（获取不到的会标注原因）
          </div>
        )}
      </div>

      <div className="card compact">
        <form className="row" onSubmit={addModel}>
          <input
            placeholder="新增模型 ID，例如 glm-5.3"
            value={newModel}
            onChange={(e) => setNewModel(e.target.value)}
            style={{ flex: 1 }}
          />
          <button className="btn" type="submit">新增</button>
        </form>
      </div>

      {models.map((model) => {
        const list = [...(routes[model] || [])].sort((a, b) => a.priority - b.priority);
        const unusedProviders = providers.filter((p) => !list.some((r) => r.provider_id === p.id));
        const isOpen = expanded.has(model);
        const enabledCount = list.filter((r) => r.enabled).length;

        return (
          <div className="card compact" key={model}>
            <div className="model-header" onClick={() => toggleExpanded(model)}>
              <span>
                <span className={`chevron ${isOpen ? 'open' : ''}`}>▶</span>{' '}
                <span className="model-name">{model}</span>
                <span className="model-meta">{list.length} provider{list.length !== 1 ? 's' : ''} · {enabledCount} 启用</span>
              <span className="route-health-summary">
                {list.map((r) => { const h = healthInfo(model, r.provider_id); return <span key={r.provider_id} title={`${r.provider_id}: ${h.label}`}><span className={`dot ${h.className}`} /> {r.provider_id}</span>; })}
              </span>
              <button className="icon-btn" title="去测试控制台验证此模型" onClick={(e) => { e.stopPropagation(); goTest(model); }}>测</button>
              </span>
              <button className="icon-btn danger" title="删除此模型" onClick={(e) => removeModel(model, e)}>✕</button>
            </div>

            {isOpen && (
              <div style={{ marginTop: 8 }}>
                {list.map((r, i) => {
                  const p = provider(r.provider_id);
                  return (
                    <div className="provider-row" key={r.provider_id}>
                      <span className="priority">{r.priority}</span>
                      <span className="pname">
                        {p ? p.name : r.provider_id}
                        {p && <span className="ptype"> · {p.type}</span>}
                      </span>
                      <span className={`badge ${r.enabled ? 'ok' : 'muted'}`}>{r.enabled ? '启用' : '禁用'}</span>
                      {(() => { const h = healthInfo(model, r.provider_id); return <span className="route-health" title={h.label}><span className={`dot ${h.className}`} /> {h.label}</span>; })()}
                      <button className="icon-btn" title="上移" disabled={i === 0} onClick={() => move(model, i, -1)}>↑</button>
                      <button className="icon-btn" title="下移" disabled={i === list.length - 1} onClick={() => move(model, i, 1)}>↓</button>
                      <button className="icon-btn" title={r.enabled ? '禁用' : '启用'} onClick={() => toggleRouteEnabled(model, r.provider_id)}>{r.enabled ? '⏸' : '▶'}</button>
                      <button className="icon-btn danger" title="移除" onClick={() => removeProviderFromModel(model, r.provider_id)}>✕</button>
                    </div>
                  );
                })}
                {list.length === 0 && (
                  <div style={{ color: 'var(--muted)', fontSize: 12, padding: '4px 0' }}>还没有配置任何 provider</div>
                )}
                {(() => {
                  // 未挂载条目按站点分组：先选站点，再选该站内未挂载的类型。
                  // 没有可挂内容时给出明确空态，不能让控件凭空消失（看起来像坏了）。
                  if (providers.length === 0) {
                    return <div style={{ color: 'var(--muted)', fontSize: 12, marginTop: 6 }}>还没有 provider，先去 Providers 页添加</div>;
                  }
                  const groups = groupProviders(unusedProviders);
                  if (groups.length === 0) {
                    return <div style={{ color: 'var(--muted)', fontSize: 12, marginTop: 6 }}>该模型已挂载全部站点</div>;
                  }
                  const chosenKey = picker[model] || '';
                  const chosen = groups.find((g) => g.key === chosenKey);
                  return (
                    <span className="row" style={{ gap: 6, marginTop: 6 }}>
                      <select
                        className="add-provider-select"
                        style={{ marginTop: 0 }}
                        value={chosenKey}
                        onChange={(e) => chooseSite(model, e.target.value, groups)}
                      >
                        <option value="">+ 选择站点…</option>
                        {groups.map((g) => {
                          const types = new Set(g.members.map((m) => m.type)).size;
                          return (
                            <option key={g.key} value={g.key}>
                              {g.name}{types > 1 ? ` · ${types} 类型` : ''}
                            </option>
                          );
                        })}
                      </select>
                      {chosen && chosen.members.length > 1 && (
                        <select
                          className="add-provider-select"
                          style={{ marginTop: 0 }}
                          value=""
                          onChange={(e) => chooseProviderEntry(model, e.target.value)}
                        >
                          <option value="">选择类型…</option>
                          {chosen.members.map((m) => {
                            const dup = chosen.members.filter((x) => x.type === m.type).length > 1;
                            return <option key={m.id} value={m.id}>{dup ? `${m.type} (${m.id})` : m.type}</option>;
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
        <div className="card compact" style={{ color: 'var(--muted)' }}>还没有配置任何模型路由，先在上方新增一个模型 ID</div>
      )}
    </div>
  );
}
