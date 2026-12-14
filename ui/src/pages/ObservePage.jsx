import { useState, useEffect, useCallback, useRef, useMemo } from 'react';
import React from 'react';
import { api } from '../api.js';
import { goTest } from '../nav.js';
import { useVisiblePolling } from '../useVisiblePolling.js';
import { confirmAction } from '../confirm.jsx';
import DailyUsageCard from '../components/observe/DailyUsageCard.jsx';
import BudgetCard from '../components/observe/BudgetCard.jsx';
import TokenUsageCard from '../components/observe/TokenUsageCard.jsx';
import ProviderSpeedCard from '../components/observe/ProviderSpeedCard.jsx';
import LatencyTimelineCard from '../components/observe/LatencyTimelineCard.jsx';
import LogEntry from '../components/observe/LogEntry.jsx';
import { fmtLogTime } from '../timeFmt.js';
import { formatCost } from '../tokenUsage.js';
import { toast } from '../toast.jsx';
import { entryHealthKey, describeRouteEntry } from '../routeIdentity.js';

// 合并原 Health / Logs 两页：三个子页签（用量/健康/日志）+ 页内过滤。
// 本文件只保留页签切换、日志轮询/过滤与健康表；用量/速度/时间轴等卡片
// 已拆分到 ui/src/components/observe/ 下的独立文件。
// 日志轮询走 ?after_seq= 增量接口，只搬新增条目；页面不可见时整体停摆。
const MAX_RENDERED = 150;
// 成功日志默认折叠：只铺前 N 条，其余收进「显示剩余」
const SUCCESS_PREVIEW = 5;
// 子页签记忆在 sessionStorage：切页回来不丢位置，关浏览器即重置
const TAB_KEY = 'llgw_observe_tab';
const FILTER_KEY = 'llgw_observe_filters';

export default function ObservePage() {
  const [tab, setTab] = useState(() => sessionStorage.getItem(TAB_KEY) || 'usage');
  const [health, setHealth] = useState([]);
  const [items, setItems] = useState([]);
  // 首次拉取未完成时 health=[] 会闪一下「暂无健康记录」再被真实数据覆盖
  const [booted, setBooted] = useState(false);
  const [auto, setAuto] = useState(true);
  const [onlyFail, setOnlyFail] = useState(() => {
    try { return !!JSON.parse(sessionStorage.getItem(FILTER_KEY))?.onlyFail; } catch { return false; }
  });
  const [filterModel, setFilterModel] = useState(() => {
    try { return JSON.parse(sessionStorage.getItem(FILTER_KEY))?.model || ''; } catch { return ''; }
  });
  const [filterProvider, setFilterProvider] = useState(() => {
    try { return JSON.parse(sessionStorage.getItem(FILTER_KEY))?.provider || ''; } catch { return ''; }
  });
  const [expanded, setExpanded] = useState(null);
  // 健康表行内展开的次要列（选择次数/累计/最近成功/错误明细/成本）
  const [healthDetail, setHealthDetail] = useState(null);
  // 成功日志默认只铺前几条：失败才是来这页的理由，成功量大时不该刷屏
  const [showAllSuccesses, setShowAllSuccesses] = useState(false);
  const [error, setError] = useState('');
  // 用量数据统一在这里拉：DailyUsageCard 与 TokenUsageCard（默认窗口）共享同一份
  // /api/usage，不再各打一次；仅在用量页签时轮询，其他页签不浪费
  const [usage, setUsage] = useState(null);
  const [budget, setBudget] = useState(null);
  const lastSeq = useRef(0);
  const bootIdRef = useRef(null);

  // 过滤条件随刷新保留（与页签同一策略），关浏览器即重置
  useEffect(() => {
    try { sessionStorage.setItem(FILTER_KEY, JSON.stringify({ onlyFail, model: filterModel, provider: filterProvider })); } catch {}
  }, [onlyFail, filterModel, filterProvider]);

  function switchTab(next) {
    setTab(next);
    sessionStorage.setItem(TAB_KEY, next);
  }

  const loadAll = useCallback(async () => {
    try {
      const [h, ping, l] = await Promise.all([api.health(), api.ping(), api.logs(100)]);
      if (ping?.boot_id) bootIdRef.current = ping.boot_id;
      setHealth(h);
      setItems(l);
      lastSeq.current = l.reduce((m, x) => Math.max(m, x.seq || 0), 0);
      setError('');
      setBooted(true);
    } catch (e) {
      setError(e.message);
      setBooted(true);
    }
  }, []);

  // 增量刷新：健康全量（条目很少）+ 日志只拉 seq 之后的新条目。
  // 三个子页签共用同一条轮询：切页不重新挂载，回来数据就是新的。
  const poll = useCallback(async () => {
    try {
      const [h, ping, fresh] = await Promise.all([api.health(), api.ping(), api.logsSince(lastSeq.current)]);
      // 网关重启后日志 seq 从 0 重新计数:继续用旧游标会漏掉一整批新日志
      // (要等计数器重新涨过旧值)。boot_id 变了就重置游标和已渲染列表,
      // 下一轮从 0 全量补齐;本轮回传的 fresh 是按旧游标算的,直接丢弃。
      if (ping?.boot_id && bootIdRef.current && ping.boot_id !== bootIdRef.current) {
        bootIdRef.current = ping.boot_id;
        lastSeq.current = 0;
        setItems([]);
        setHealth(h);
        setError('');
        return;
      }
      if (ping?.boot_id) bootIdRef.current = ping.boot_id;
      setHealth(h);
      if (fresh.length > 0) {
        lastSeq.current = fresh[fresh.length - 1].seq;
        setItems((prev) => [...[...fresh].reverse(), ...prev].slice(0, MAX_RENDERED));
      }
      setError('');
    } catch (e) {
      setError(e.message);
    }
  }, []);

  useEffect(() => { loadAll(); }, [loadAll]);
  useVisiblePolling(poll, auto ? 3000 : null, [poll, auto]);

  const loadUsage = useCallback(async () => {
    try { setUsage(await api.usage()); } catch {}
  }, []);
  useEffect(() => { if (tab === 'usage') loadUsage(); }, [tab, loadUsage]);
  useVisiblePolling(loadUsage, tab === 'usage' && auto ? 3000 : null, [loadUsage, tab, auto]);

  // 预算状态跟用量同一个刷新节奏：两者都是「现在花了多少」的读数，
  // 分开轮询只会在面板上出现"用量跳了、进度条没跳"的错位
  const loadBudget = useCallback(async () => {
    try { setBudget(await api.budget()); } catch { /* 老服务端没有这个接口时静默隐藏 */ }
  }, []);
  useEffect(() => { if (tab === 'usage') loadBudget(); }, [tab, loadBudget]);
  useVisiblePolling(loadBudget, tab === 'usage' && auto ? 3000 : null, [loadBudget, tab, auto]);

  // 健康表的行身份是 (provider, model, upstream)：同一站点在同一模型下挂了多个
  // 上游模型时各有独立冷却，重置也必须只清那一条。
  async function reset(provider_id, model, upstream_model) {
    try {
      setHealth(await api.resetHealth(provider_id, model, upstream_model || null));
      toast.ok(`已重置 ${describeRouteEntry(model, { provider_id, upstream_model })} · ${model} 的健康记录`);
    } catch (e) {
      setError(e.message);
    }
  }

  async function clear() {
    if (!(await confirmAction({
      title: '清空日志',
      message: '清空所有本地日志？只影响网关内存日志，不影响 provider 侧记录。',
      danger: true,
      confirmText: '清空',
    }))) return;
    try {
      await api.clearLogs();
      lastSeq.current = 0;
      setItems([]);
      toast.ok('日志已清空');
    } catch (e) {
      setError(e.message);
    }
  }

  function cooldownLeft(e) {
    if (e.available || !e.cooldown_until) return '-';
    const s = Math.max(0, Math.ceil((e.cooldown_until - Date.now()) / 1000));
    return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
  }

  // 健康表排序：点击表头 升序 → 降序 → 恢复默认；空值永远排最后
  const [sort, setSort] = useState(null);
  function toggleSort(key) {
    setSort((prev) => (prev?.key === key
      ? (prev.dir === 1 ? { key, dir: -1 } : null)
      : { key, dir: 1 }));
  }
  const sortedHealth = useMemo(() => {
    if (!sort) return health;
    const valueOf = (e) => {
      switch (sort.key) {
        case 'provider': return e.provider_id || '';
        // 同一 provider 下同模型可能有多个上游模型，排序时把上游一起当次要键，
        // 否则两行在稳定排序里谁前谁后取决于快照顺序。
        case 'model': return `${e.model || ''}::${e.upstream_model || ''}`;
        case 'success': {
          const total = (e.successes || 0) + (e.failures || 0);
          return total > 0 ? (e.successes || 0) / total : null;
        }
        case 'ewma': return Number.isFinite(e.ewma_latency_ms) ? e.ewma_latency_ms : null;
        case 'selections': return e.selections || 0;
        case 'failures': return e.consecutive_failures || 0;
        case 'last_ok': return e.last_success_at ? Date.parse(e.last_success_at) : null;
        default: return null;
      }
    };
    return [...health].sort((a, b) => {
      const va = valueOf(a);
      const vb = valueOf(b);
      if (va == null && vb == null) return 0;
      if (va == null) return 1;
      if (vb == null) return -1;
      if (typeof va === 'string') return sort.dir * va.localeCompare(vb);
      return sort.dir * (va - vb);
    });
  }, [health, sort]);

  // 过滤选项从当前已渲染日志派生：模型/provider 下拉不需要全量枚举
  const knownModels = useMemo(
    () => [...new Set(items.map((l) => l.model).filter(Boolean))].sort(),
    [items],
  );
  const knownProviders = useMemo(
    () => [...new Set(items.map((l) => l.provider_id).filter(Boolean))].sort(),
    [items],
  );

  const filtered = items.filter((l) => {
    if (onlyFail && l.final_status != null && l.final_status < 400) return false;
    if (filterModel && l.model !== filterModel) return false;
    if (filterProvider && l.provider_id !== filterProvider) return false;
    return true;
  });

  // 失败置顶 + 成功跟随平铺：最新失败在最上面，与日志流阅读方向一致
  const failures = useMemo(
    () => filtered
      .filter((l) => l.final_status == null || l.final_status >= 400)
      .sort((a, b) => (Date.parse(b.at) || 0) - (Date.parse(a.at) || 0)),
    [filtered],
  );
  const successes = useMemo(
    () => filtered.filter((l) => l.final_status != null && l.final_status < 400),
    [filtered],
  );

  return (
    <div>
      <div className="row between">
        <h2>观测</h2>
        <div className="row">
          <label style={{ fontSize: 13, color: 'var(--muted)' }}>
            <input type="checkbox" checked={auto} onChange={(e) => setAuto(e.target.checked)} /> 实时刷新
          </label>
          <button className="btn secondary" onClick={loadAll}>刷新</button>
          {tab === 'logs' && <button className="btn danger" onClick={clear}>清空日志</button>}
        </div>
      </div>
      {error && <div className="alert err">{error}</div>}

      {/* 子页签：沿用侧栏 active 的视觉语言 */}
      <div className="observe-tabs">
        {[
          { id: 'usage', label: '用量' },
          { id: 'health', label: '健康' },
          { id: 'logs', label: `日志${failures.length > 0 ? `（${failures.length} 失败）` : ''}` },
        ].map((t) => (
          <button
            key={t.id}
            className={tab === t.id ? 'active' : ''}
            onClick={() => switchTab(t.id)}
          >
            {t.label}
          </button>
        ))}
      </div>

      {tab === 'usage' && (
        <>
          <BudgetCard budget={budget} />
          <DailyUsageCard usage={usage} />
          <TokenUsageCard fullUsage={usage} />
          <ProviderSpeedCard logs={items} />
        </>
      )}

      {tab === 'health' && (
        <>
          <LatencyTimelineCard logs={items} />
          <div className="card table-scroll">
          <table>
            <thead>
              <tr>
                <SortTh label="Provider" sortKey="provider" sort={sort} onSort={toggleSort} />
                <SortTh label="模型" sortKey="model" sort={sort} onSort={toggleSort} />
                <th>状态</th>
                <SortTh label="成功率" sortKey="success" sort={sort} onSort={toggleSort} className="num" />
                <SortTh label="EWMA 延迟" sortKey="ewma" sort={sort} onSort={toggleSort} className="num" />
                <SortTh label="连续失败" sortKey="failures" sort={sort} onSort={toggleSort} className="num" />
                <th className="num">冷却剩余</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              {sortedHealth.map((e) => {
                // 同站点同模型可以有多条上游模型，各自独立冷却；行 key 必须带上游，
                // 否则两行共用一个 key，详情展开和「重置」会串到另一条。
                const rowKey = entryHealthKey(e.model, e);
                const open = healthDetail === rowKey;
                return (
                  <React.Fragment key={rowKey}>
                    <tr className={open ? 'row-expanded' : ''}>
                      <td>{e.provider_id}</td>
                      <td>
                        {e.model}
                        {e.upstream_model && (
                          <span className="upstream-model-chip route-health-upstream" title="发往该 provider 的上游模型名（与网关模型 ID 不同）">
                            → {e.upstream_model}
                          </span>
                        )}
                      </td>
                      <td><span className={`badge ${e.state === 'cooling' ? 'err' : e.state === 'degraded' ? 'warn' : 'ok'}`}>{e.state === 'cooling' ? '冷却中' : e.state === 'degraded' ? `告警 ${e.consecutive_failures}/${e.failure_threshold || 3}` : '可用'}</span></td>
                      <td className="num">{(e.successes || e.failures) ? `${Math.round((e.successes || 0) / ((e.successes || 0) + (e.failures || 0)) * 100)}% (${e.successes || 0}/${(e.successes || 0) + (e.failures || 0)})` : '-'}</td>
                      <td className="num">{Number.isFinite(e.ewma_latency_ms) ? `${Math.round(e.ewma_latency_ms)}ms` : '-'}</td>
                      <td className="num">{e.consecutive_failures}</td>
                      <td className="cooldown-left num">{cooldownLeft(e)}</td>
                      <td>
                        <button className="btn secondary" title="展开次要信息" onClick={() => setHealthDetail(open ? null : rowKey)}>{open ? '收起' : '详情'}</button>{' '}
                        <button
                          className="btn secondary"
                          title={`只重置 ${describeRouteEntry(e.model, e)} 这一条的健康记录`}
                          onClick={() => reset(e.provider_id, e.model, e.upstream_model)}
                        >重置</button>{' '}
                        <button className="btn secondary" title="去测试控制台验证此模型" onClick={() => goTest(e.model)}>测试</button>
                      </td>
                    </tr>
                    {open && (
                      <tr className="row-detail">
                        <td colSpan={8}>
                          <div className="detail-grid">
                            <div><b>选择次数</b><span>{e.selections || 0}</span></div>
                            <div><b>累计成功 / 失败</b><span>{e.successes || 0} / {e.failures || 0}</span></div>
                            <div><b>最近成功</b><span>{e.last_success_at ? fmtLogTime(e.last_success_at) : '-'}</span></div>
                            <div><b>最近错误</b><span className="cell-wrap">{e.last_error || '-'}</span></div>
                            {Number.isFinite(e.ewma_cost_usd) && <div><b>EWMA 成本</b><span>{formatCost(e.ewma_cost_usd)}</span></div>}
                            {Number.isFinite(e.total_cost_usd) && e.total_cost_usd > 0 && <div><b>累计成本</b><span>{formatCost(e.total_cost_usd)}</span></div>}
                            {e.last_failure_at && <div><b>最近失败</b><span>{fmtLogTime(e.last_failure_at)}</span></div>}
                          </div>
                        </td>
                      </tr>
                    )}
                  </React.Fragment>
                );
              })}
              {health.length === 0 && !booted && (
                <tr><td colSpan={8} className="list-state"><div className="skeleton-row" style={{ width: '62%' }} /></td></tr>
              )}
              {health.length === 0 && booted && (
                <tr><td colSpan={8} style={{ color: 'var(--muted)' }}>暂无健康记录（还没有任何请求发生过失败/成功）</td></tr>
              )}
            </tbody>
          </table>
          </div>
        </>
      )}

      {tab === 'logs' && (
        <div className="card">
          <div className="row between" style={{ marginBottom: 6 }}>
            <span style={{ fontSize: 13, fontWeight: 600 }}>请求日志</span>
            <span className="observe-hint">
              {auto ? '每 3 秒增量更新（页面切后台自动暂停）' : '实时刷新已关闭'}
            </span>
          </div>
          <div className="row" style={{ marginBottom: 10 }}>
            <label style={{ fontSize: 13, color: 'var(--muted)' }}>
              <input type="checkbox" checked={onlyFail} onChange={(e) => setOnlyFail(e.target.checked)} /> 仅失败
            </label>
            <select value={filterModel} onChange={(e) => setFilterModel(e.target.value)} style={{ fontSize: 12 }}>
              <option value="">全部模型</option>
              {knownModels.map((m) => <option key={m} value={m}>{m}</option>)}
            </select>
            <select value={filterProvider} onChange={(e) => setFilterProvider(e.target.value)} style={{ fontSize: 12 }}>
              <option value="">全部 Provider</option>
              {knownProviders.map((p) => <option key={p} value={p}>{p}</option>)}
            </select>
            {(filterModel || filterProvider || onlyFail) && (
              <button className="btn secondary" style={{ fontSize: 12 }} onClick={() => { setFilterModel(''); setFilterProvider(''); setOnlyFail(false); }}>
                清除过滤
              </button>
            )}
            <span className="observe-hint">
              {filtered.length}/{items.length} 条
            </span>
          </div>

          {/* 失败请求置顶 section：观测页十有八九是来找失败的，标题直接给计数 */}
          {failures.length > 0 && (
            <div className="log-section">
              <div className="log-section-title">失败（{failures.length}）</div>
              <span className="observe-hint">按时间倒序</span>
            </div>
          )}
          {failures.map((log) => (
            <LogEntry
              key={log.id || log.seq}
              log={log}
              expanded={expanded === log.seq}
              onToggle={() => setExpanded(expanded === log.seq ? null : log.seq)}
            />
          ))}

          {/* 成功请求：默认只铺前 N 条，量大时收进「显示剩余」 */}
          {successes.length > 0 && (
            <div className="log-section">
              <div className="log-section-title">成功（{successes.length}）</div>
              <span className="observe-hint">按时间倒序</span>
            </div>
          )}
          {(showAllSuccesses ? successes : successes.slice(0, SUCCESS_PREVIEW)).map((log) => (
            <LogEntry
              key={log.id || log.seq}
              log={log}
              expanded={expanded === log.seq}
              onToggle={() => setExpanded(expanded === log.seq ? null : log.seq)}
            />
          ))}
          {!showAllSuccesses && successes.length > SUCCESS_PREVIEW && (
            <button
              className="btn secondary log-show-more"
              onClick={() => setShowAllSuccesses(true)}
            >
              显示剩余 {successes.length - SUCCESS_PREVIEW} 条成功日志
            </button>
          )}

          {failures.length === 0 && successes.length === 0 && (
            <div style={{ color: 'var(--muted)' }}>
              {items.length === 0 ? '暂无日志' : '没有匹配过滤条件的日志'}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function SortTh({ label, sortKey, sort, onSort, className = '' }) {
  const active = sort?.key === sortKey;
  return (
    <th
      className={`th-sort ${className}`.trim()}
      onClick={() => onSort(sortKey)}
      aria-sort={active ? (sort.dir === 1 ? 'ascending' : 'descending') : 'none'}
      title={`按${label}排序`}
    >
      {label}
      <span className="sort-arrow">{active ? (sort.dir === 1 ? '▲' : '▼') : ''}</span>
    </th>
  );
}
