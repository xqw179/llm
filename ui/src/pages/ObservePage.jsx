import { useState, useEffect, useCallback, useRef, useMemo } from 'react';
import { api } from '../api.js';
import { goTest } from '../nav.js';
import { useVisiblePolling } from '../useVisiblePolling.js';
import { confirmAction } from '../confirm.jsx';
import DailyUsageCard from '../components/observe/DailyUsageCard.jsx';
import TokenUsageCard from '../components/observe/TokenUsageCard.jsx';
import ProviderSpeedCard from '../components/observe/ProviderSpeedCard.jsx';
import SpendCard from '../components/observe/SpendCard.jsx';
import LatencyTimelineCard from '../components/observe/LatencyTimelineCard.jsx';
import LogEntry from '../components/observe/LogEntry.jsx';
import { fmtLogTime } from '../timeFmt.js';

// 合并原 Health / Logs 两页：三个子页签（用量/健康/日志）+ 页内过滤 + 日志折叠聚合。
// 本文件只保留页签切换、日志轮询/过滤/折叠与健康表；用量/速度/时间轴等卡片
// 已拆分到 ui/src/components/observe/ 下的独立文件。
// 日志轮询走 ?after_seq= 增量接口，只搬新增条目；页面不可见时整体停摆。
const MAX_RENDERED = 150;
// 子页签记忆在 sessionStorage：切页回来不丢位置，关浏览器即重置
const TAB_KEY = 'llgw_observe_tab';

// 日志过滤 + 折叠聚合是纯逻辑：连续同 model+provider+成功 的请求压成一条摘要。
// 失败请求（final_status>=400 或无状态）永远独立成行且排在最前。
function collapseSuccessfulLogs(items) {
  const failures = [];
  const okRuns = [];        // { model, provider_id, client_kind, count, lastAt, lastSeq }
  const runMap = new Map(); // key -> okRuns 下标，保持首次出现顺序
  for (const log of items) {
    const ok = log.final_status != null && log.final_status < 400;
    if (!ok) { failures.push(log); continue; }
    const key = `${log.model || '-'}::${log.provider_id || '-'}::${log.client_kind || '-'}`;
    if (runMap.has(key)) {
      const run = okRuns[runMap.get(key)];
      run.count += 1;
      if ((log.seq || 0) > (run.lastSeq || 0)) { run.lastSeq = log.seq; run.lastAt = log.at; }
    } else {
      runMap.set(key, okRuns.length);
      okRuns.push({ model: log.model || '-', provider_id: log.provider_id || '-', client_kind: log.client_kind || '-', count: 1, lastSeq: log.seq, lastAt: log.at });
    }
  }
  // 新请求排前面的体验与日志流一致：运行摘要按最新 seq 降序，失败按原有顺序（items 本身新在前）
  okRuns.sort((a, b) => (b.lastSeq || 0) - (a.lastSeq || 0));
  // 失败置顶 section 内部按 at 值倒序：最新的失败在最上面，和日志流阅读方向一致
  failures.sort((a, b) => (Date.parse(b.at) || 0) - (Date.parse(a.at) || 0));
  return { failures, okRuns };
}

// 展开一条折叠运行后的原始成功日志（按 seq 匹配会漏跨轮次条目，直接按 key 过滤全量）
function logsOfRun(items, run) {
  return items.filter((l) =>
    l.final_status != null && l.final_status < 400
    && (l.model || '-') === run.model
    && (l.provider_id || '-') === run.provider_id
    && (l.client_kind || '-') === run.client_kind
  );
}

export default function ObservePage() {
  const [tab, setTab] = useState(() => sessionStorage.getItem(TAB_KEY) || 'usage');
  const [health, setHealth] = useState([]);
  const [items, setItems] = useState([]);
  const [auto, setAuto] = useState(true);
  const [onlyFail, setOnlyFail] = useState(false);
  const [filterModel, setFilterModel] = useState('');
  const [filterProvider, setFilterProvider] = useState('');
  const [expanded, setExpanded] = useState(null);
  const [expandedRuns, setExpandedRuns] = useState(() => new Set());
  // 成功折叠 subsection 默认收起：进来先看失败，成功流量是背景噪音
  const [showSuccesses, setShowSuccesses] = useState(false);
  const [error, setError] = useState('');
  const lastSeq = useRef(0);
  const bootIdRef = useRef(null);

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
    } catch (e) {
      setError(e.message);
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

  async function reset(provider_id, model) {
    try {
      setHealth(await api.resetHealth(provider_id, model));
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
      setExpandedRuns(new Set());
      setShowSuccesses(false);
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
        case 'model': return e.model || '';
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

  const { failures, okRuns } = useMemo(() => collapseSuccessfulLogs(filtered), [filtered]);
  // 成功折叠块内原始条目数：标题「成功（M）」里的 M 是请求条数，不是运行组数
  const okCount = okRuns.reduce((s, r) => s + r.count, 0);
  // 折叠运行点开后展示其原始日志；运行的 key 含 seq 无意义，用 model::provider::kind 定位
  function toggleRun(runKey) {
    setExpandedRuns((prev) => {
      const next = new Set(prev);
      if (next.has(runKey)) next.delete(runKey); else next.add(runKey);
      return next;
    });
  }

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
          <DailyUsageCard />
          <TokenUsageCard />
          <ProviderSpeedCard />
          <SpendCard />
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
                <th>可用</th>
                <SortTh label="成功率" sortKey="success" sort={sort} onSort={toggleSort} />
                <SortTh label="EWMA 延迟" sortKey="ewma" sort={sort} onSort={toggleSort} />
                <SortTh label="选择次数" sortKey="selections" sort={sort} onSort={toggleSort} />
                <SortTh label="连续失败" sortKey="failures" sort={sort} onSort={toggleSort} />
                <th>最近错误</th><th>冷却剩余</th>
                <SortTh label="最近成功" sortKey="last_ok" sort={sort} onSort={toggleSort} />
                <th></th>
              </tr>
            </thead>
            <tbody>
              {sortedHealth.map((e) => (
                <tr key={`${e.provider_id}::${e.model}`}>
                  <td>{e.provider_id}</td>
                  <td>{e.model}</td>
                  <td><span className={`badge ${e.available ? 'ok' : 'err'}`}>{e.available ? '可用' : '冷却中'}</span></td>
                  <td>{(e.successes || e.failures) ? `${Math.round((e.successes || 0) / ((e.successes || 0) + (e.failures || 0)) * 100)}% (${e.successes || 0}/${(e.successes || 0) + (e.failures || 0)})` : '-'}</td>
                  <td>{Number.isFinite(e.ewma_latency_ms) ? `${Math.round(e.ewma_latency_ms)}ms` : '-'}</td>
                  <td>{e.selections || 0}</td>
                  <td>{e.consecutive_failures}</td>
                  <td>{e.last_error || '-'}</td>
                  <td className="cooldown-left">{cooldownLeft(e)}</td>
                  <td>{e.last_success_at ? fmtLogTime(e.last_success_at) : '-'}</td>
                  <td>
                    <button className="btn secondary" onClick={() => reset(e.provider_id, e.model)}>重置</button>{' '}
                    <button className="btn secondary" title="去测试控制台验证此模型" onClick={() => goTest(e.model)}>测试</button>
                  </td>
                </tr>
              ))}
              {health.length === 0 && (
                <tr><td colSpan={11} style={{ color: 'var(--muted)' }}>暂无健康记录（还没有任何请求发生过失败/成功）</td></tr>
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
              <button className="btn secondary" style={{ fontSize: 12 }} onClick={() => { setFilterModel(''); setFilterProvider(''); setOnlyFail(false); setShowSuccesses(false); }}>
                清除过滤
              </button>
            )}
            <span className="observe-hint">
              {filtered.length}/{items.length} 条
            </span>
          </div>

          {/* 失败请求置顶 section：观测页十有八九是来找失败的，标题直接给计数 */}
          {failures.length > 0 && (
            <div
              className="model-header"
              style={{ borderBottom: '1px solid var(--border)', padding: '8px 0' }}
            >
              <div className="model-heading">
                <span className="model-name">失败（{failures.length}）</span>
              </div>
              <span className="meta" style={{ fontSize: 12 }}>按时间倒序</span>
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

          {/* 成功折叠块：默认收起成一行汇总，点开后再看按 model+provider+kind 的运行摘要 */}
          {okRuns.length > 0 && (
            <div
              className="model-header"
              onClick={() => setShowSuccesses((v) => !v)}
              style={{ borderBottom: '1px solid var(--border)', padding: '8px 0', cursor: 'pointer' }}
              title={showSuccesses ? '收起成功请求' : '展开成功请求'}
            >
              <div className="model-heading">
                <span className={`chevron ${showSuccesses ? 'open' : ''}`}>▶</span>
                <span className="model-name">成功（{okCount}）</span>
              </div>
              <span className="meta" style={{ fontSize: 12 }}>
                {okRuns.length} 组运行{showSuccesses ? ' · 点击收起' : ' · 点击展开'}
              </span>
            </div>
          )}
          {showSuccesses && okRuns.map((run) => {
            const runKey = `${run.model}::${run.provider_id}::${run.client_kind}`;
            const open = expandedRuns.has(runKey);
            return (
              <div className="log-entry" key={runKey}>
                <div className="row between" style={{ cursor: 'pointer' }} onClick={() => toggleRun(runKey)}>
                  <span>
                    <span className="badge ok">200</span>{' '}
                    <strong>{run.model}</strong>{' '}
                    <span className="meta">via {run.client_kind}</span>{' '}
                    {run.provider_id !== '-' && <span className="meta">→ {run.provider_id}</span>}
                    <span className="badge muted" title="窗口内连续成功的同路由请求折叠计数">×{run.count}</span>
                  </span>
                  <span className="meta">最近 {run.lastAt ? fmtLogTime(run.lastAt) : '-'}{open ? ' · 点击收起' : ' · 点击展开'}</span>
                </div>
                {open && logsOfRun(filtered, run).map((log) => (
                  <div key={log.seq} style={{ paddingLeft: 16 }}>
                    <LogEntry log={log} expanded={expanded === log.seq} onToggle={() => setExpanded(expanded === log.seq ? null : log.seq)} />
                  </div>
                ))}
              </div>
            );
          })}

          {failures.length === 0 && okRuns.length === 0 && (
            <div style={{ color: 'var(--muted)' }}>
              {items.length === 0 ? '暂无日志' : '没有匹配过滤条件的日志'}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function SortTh({ label, sortKey, sort, onSort }) {
  const active = sort?.key === sortKey;
  return (
    <th
      className="th-sort"
      onClick={() => onSort(sortKey)}
      aria-sort={active ? (sort.dir === 1 ? 'ascending' : 'descending') : 'none'}
      title={`按${label}排序`}
    >
      {label}
      <span className="sort-arrow">{active ? (sort.dir === 1 ? '▲' : '▼') : ''}</span>
    </th>
  );
}
