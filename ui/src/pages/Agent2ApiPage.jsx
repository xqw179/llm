import { useCallback, useEffect, useState } from 'react';
import { api } from '../api.js';
import { useVisiblePolling } from '../useVisiblePolling.js';
import { checkinAtLabel, expiryHint, summarizeCheckinResult } from '../agent2apiLogs.js';
import { fmtClock, fmtNum, fmtPct, fmtTime } from '../agent2apiFormat.js';
import Agent2ApiDiagnosticsDialog from '../agent2api/Agent2ApiDiagnosticsDialog.jsx';

// Agent2API 状态页：把本地 Agent2API 网关（复用 WorkBuddy 等桌面客户端登录态
// 的那个 Rust 网关）的账号、模型、用量、**报错与日志**镜像到本面板。
//
// ── 为什么要把日志搬过来 ────────────────────────────────────
// 这个网关平时不开自己的桌面面板，出事时（429 冷却、凭证过期、签到被上游拒）
// 唯一的线索只写在他的事件日志 / 请求日志 / 签到台账里。原来这一页只有
// 「正常 / 异常」两格，异常了也不知道为什么，只能去开那个面板。所以这里把
// 三份诊断数据一起拉过来：失败请求、签到台账、事件日志（可按级别/分类/关键词筛）。
// 这些内容不进页面流，收在一个弹窗里（Agent2ApiDiagnosticsDialog）—— 它们是
// 「出事才看」的长表格，铺在页面上会把每天都要看的账号表挤出首屏。
//
// ── 写操作只有一个 ─────────────────────────────────────────
// 签到。账号增删、模型启停、凭证导入仍在 Agent2API 自己的面板里 —— 那些涉及
// 登录态与密钥，本项目不越权代理。
//
// ── 未连接是常态而非故障 ────────────────────────────────────
// Agent2API 是可选的本地伴生服务，没起的时候这一页显示「未连接」并给出基址，
// 不当作错误。

export default function Agent2ApiPage() {
  const [snap, setSnap] = useState(null);
  // 快照失败不再把整页打成错误页：有旧数据就继续显示，只在顶部挂一条横幅。
  // 原来一次瞬时轮询失败就会白屏，正好在最需要看的时候把日志也一起盖掉了。
  const [snapError, setSnapError] = useState(null);
  const [loading, setLoading] = useState(true);
  // 签到进行中：'all' 或某个账号 id；按钮要禁用，避免连点触发多次上游请求
  const [checking, setChecking] = useState(null);
  const [checkinNote, setCheckinNote] = useState(null);

  const [diag, setDiag] = useState(null);
  const [diagError, setDiagError] = useState(null);
  const [level, setLevel] = useState('');
  const [category, setCategory] = useState('');
  const [keyword, setKeyword] = useState('');
  const [keywordInput, setKeywordInput] = useState('');
  const [diagLoading, setDiagLoading] = useState(false);
  // 诊断弹窗开关：'errors' / 'checkin' / 'logs' / 'schedule' 或 null（关）
  const [diagTab, setDiagTab] = useState(null);
  // 模型管理：selected 是当前展开的模型 id；savingModel 是正在切换的模型 id。
  const [modelQuery, setModelQuery] = useState('');
  const [showDisabled, setShowDisabled] = useState(false);
  const [savingModel, setSavingModel] = useState(null);
  const [modelNote, setModelNote] = useState(null);

  const load = useCallback(async () => {
    try {
      setSnap(await api.agent2api());
      setSnapError(null);
    } catch (err) {
      setSnapError(err?.message || String(err));
    } finally {
      setLoading(false);
    }
  }, []);

  // 启用/停用单个模型。成功后重新拉快照，让「开放 N / 声明 M」立刻更新。
  const toggleModel = useCallback(async (id, nextEnabled) => {
    setSavingModel(id);
    setModelNote(null);
    try {
      await api.agent2apiModelState(id, nextEnabled);
      setModelNote({ tone: 'ok', text: `${nextEnabled ? '已启用' : '已停用'} ${id}` });
      await load();
    } catch (e) {
      setModelNote({ tone: 'err', text: `${id}: ${e.message}` });
    } finally {
      setSavingModel(null);
    }
  }, [load]);

  const loadDiag = useCallback(async () => {
    setDiagLoading(true);
    try {
      setDiag(await api.agent2apiDiagnostics({ level, category, keyword, limit: 80 }));
      setDiagError(null);
    } catch (err) {
      setDiagError(err?.message || String(err));
    } finally {
      setDiagLoading(false);
    }
  }, [level, category, keyword]);

  // 点「签到」：不给 id = 签全部可签账号（上游串行，自己控速避免风控），
  // 给 id = 只签这一个。签完立刻重拉快照与台账 —— checkinAt 是上游写的，
  // 只有重拉才看得到，否则界面还显示「从未签到」。
  const doCheckin = useCallback(async (id = null) => {
    setChecking(id || 'all');
    setCheckinNote(null);
    try {
      const result = await api.agent2apiCheckin(id);
      if (result?.ok) setCheckinNote({ tone: 'ok', text: summarizeCheckinResult(result) });
      else if (result?.alreadyCheckedIn) setCheckinNote({ tone: 'muted', text: summarizeCheckinResult(result) });
      else setCheckinNote({ tone: 'err', text: summarizeCheckinResult(result) });
      await Promise.all([load(), loadDiag()]);
    } catch (err) {
      setCheckinNote({ tone: 'err', text: err?.message || String(err) });
    } finally {
      setChecking(null);
    }
  }, [load, loadDiag]);

  // 首屏：快照拉一次。
  useEffect(() => { load(); }, [load]);

  // 诊断：筛选条件一变就重拉。**不要在 onChange 里再手动调一次 loadDiag** ——
  // loadDiag 的依赖就是这三个 state，手动调会跟这个 effect 各发一次请求。
  useEffect(() => { loadDiag(); }, [loadDiag]);

  // 轮询：10 秒一次。用统一的 useVisiblePolling —— 页面不可见时停摆，切回来
  // 立刻补一次。诊断跟着快照一起刷，它的体积比快照大一个量级（约 15KB），
  // 所以不单独提频。
  // deps 必须带上 load / loadDiag：loadDiag 的闭包捕获了当前筛选条件，
  // 不给 deps 的话轮询会一直用首屏那套空筛选，界面显示「只看错误」，
  // 实际每 10 秒又把全部日志刷回来。
  useVisiblePolling(async () => {
    await Promise.all([load(), loadDiag()]);
  }, 10000, [load, loadDiag]);

  if (loading) {
    return <div className="page"><p className="muted">正在读取 Agent2API 状态…</p></div>;
  }

  // 首次就没拉到快照：没有旧数据可留，给错误 + 重试。
  if (!snap) {
    return (
      <div className="page">
        <h2>Agent2API</h2>
        <div className="alert err">读取失败：{snapError || '未知原因'}</div>
        <button type="button" className="btn secondary" onClick={load}>重试</button>
      </div>
    );
  }

  const stats = snap.stats || {};
  const totals = (stats.accounts || []).reduce(
    (acc, item) => ({
      requests: acc.requests + (item.requests || 0),
      success: acc.success + (item.success || 0),
      tokens: acc.tokens + (item.totalTokens || 0),
    }),
    { requests: 0, success: 0, tokens: 0 },
  );
  const cacheRate = stats.cacheRates?.last24h?.rate;

  // 全量计数来自 /api/logs/stats 的 byLevel（/api/logs 的 data.levels 只是级别名列表）。
  const errorCount = diag?.logStats?.byLevel?.error ?? null;
  const warnCount = diag?.logStats?.byLevel?.warn ?? null;
  const requestErrorCount = diag?.requestErrorTotal ?? (diag?.requestErrors?.length || 0);

  return (
    <div className="page">
      <h2>Agent2API</h2>
      <p className="muted">
        本地登录态网关 · <code>{snap.base}</code>
      </p>

      {/* 快照偶发失败：横幅 + 旧数据继续显示，不整页白掉 */}
      {snapError ? (
        <div className="alert err">
          最近一次刷新失败：{snapError}（下面显示的是上一次成功读取的数据）
          <button type="button" className="btn secondary" style={{ marginLeft: 10 }} onClick={load}>重试</button>
        </div>
      ) : null}

      {!snap.available ? (
        <>
          <p className="muted">
            未连接。基址 <code>{snap.base || '—'}</code>
            {snap.reason ? `（${snap.reason}）` : ''}
          </p>
          <p className="muted">
            它在 Electron/Tauri 桌面端里随应用启动；没启动或端口被占时这一页就是这个样子，
            agent2api provider 的路由此时会失败。
          </p>
          <button type="button" className="btn secondary" onClick={load}>重新检测</button>
        </>
      ) : (
        <>
          <div className="card-grid" style={{ display: 'flex', gap: 12, flexWrap: 'wrap', margin: '12px 0' }}>
            <div className="card" style={{ padding: 12, minWidth: 150 }}>
              <div className="muted">状态</div>
              <div><span className={`badge ${snap.loggedIn ? 'ok' : 'err'}`}>{snap.status || (snap.loggedIn ? 'ok' : '未登录')}</span></div>
            </div>
            <div className="card" style={{ padding: 12, minWidth: 150 }}>
              <div className="muted">账号</div>
              <div>{snap.accountName || '—'}{snap.accountType ? ` · ${snap.accountType}` : ''}</div>
            </div>
            <div className="card" style={{ padding: 12, minWidth: 150 }}>
              <div className="muted">模型</div>
              <div>开放 {snap.exposedModels?.length ?? 0} / 声明 {snap.declaredModels ?? '—'}</div>
            </div>
            <div className="card" style={{ padding: 12, minWidth: 150 }}>
              <div className="muted">请求 / 成功</div>
              <div>{fmtNum(totals.requests)} / {fmtNum(totals.success)}</div>
            </div>
            <div className="card" style={{ padding: 12, minWidth: 150 }}>
              <div className="muted">Token（24h 缓存命中）</div>
              <div>{fmtNum(totals.tokens)} · {fmtPct(cacheRate)}</div>
            </div>
            <div className="card" style={{ padding: 12, minWidth: 150 }}>
              <div className="muted">事件日志（错误 / 警告）</div>
              <div>
                <span className={`badge ${Number(errorCount) > 0 ? 'err' : 'ok'}`}>{errorCount ?? '—'}</span>
                {' / '}
                <span className={`badge ${Number(warnCount) > 0 ? 'warn' : 'muted'}`}>{warnCount ?? '—'}</span>
              </div>
            </div>
          </div>

          <h3>签到</h3>
          {snap.checkin?.available ? (
            <>
              <div className="card-grid" style={{ display: 'flex', gap: 12, flexWrap: 'wrap', margin: '12px 0' }}>
                <div className="card" style={{ padding: 12, minWidth: 150 }}>
                  <div className="muted">今天（当前账号）</div>
                  <div>
                    <span className={`badge ${snap.checkin.todayCheckedIn ? 'ok' : 'warn'}`}>
                      {snap.checkin.todayCheckedIn ? '已签到' : '未签到'}
                    </span>
                  </div>
                </div>
                <div className="card" style={{ padding: 12, minWidth: 150 }}>
                  <div className="muted">连续签到</div>
                  <div>{snap.checkin.streakDays ?? '—'} 天</div>
                </div>
                <div className="card" style={{ padding: 12, minWidth: 150 }}>
                  <div className="muted">单日积分</div>
                  <div>{snap.checkin.dailyCredit ?? '—'}</div>
                </div>
                <div className="card" style={{ padding: 12, minWidth: 150 }}>
                  <div className="muted">活动</div>
                  <div>{snap.checkin.activityName || '—'}{snap.checkin.season ? ` · S${snap.checkin.season}` : ''}</div>
                </div>
              </div>
              <p className="muted">
                活动截止 {snap.checkin.endTime || '—'}
                {snap.checkin.dates?.length ? ` · 最近签到：${snap.checkin.dates.slice(0, 5).join('、')}` : ''}
              </p>
              <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
                <button
                  type="button"
                  className="btn"
                  onClick={() => doCheckin(null)}
                  disabled={checking !== null}
                  title="对所有可签账号逐个签到（上游串行，避免触发风控）"
                >
                  {checking === 'all' ? '签到中…' : '全部账号签到'}
                </button>
                {checkinNote ? <span className={`badge ${checkinNote.tone}`}>{checkinNote.text}</span> : null}
              </div>
              <p className="muted" style={{ marginTop: 8 }}>
                上面「今天」读的是当前登录账号；要签别的账号，用下面账号表里各自的
                「签到」按钮。签到会用账号登录态向 WorkBuddy 上游发起领取请求，今天已签到时
                上游返回「今天已签到」，属正常结果，不重复计分。签到后账号的「最近签到」立即刷新。
              </p>
            </>
          ) : (
            <p className="muted">读不到签到状态（Agent2API 未登录或该平台没有签到活动）。</p>
          )}

          <h3>积分</h3>
          {snap.usage?.available ? (
            <>
              <div className="card-grid" style={{ display: 'flex', gap: 12, flexWrap: 'wrap', margin: '12px 0' }}>
                <div className="card" style={{ padding: 12, minWidth: 150 }}>
                  <div className="muted">全部账号剩余</div>
                  <div style={{ fontSize: 20 }}>{fmtNum(snap.usage.totalLeft)}</div>
                </div>
                {(snap.usage.accounts || []).map((a) => (
                  <div className="card" key={a.id || a.name} style={{ padding: 12, minWidth: 170 }}>
                    <div className="muted">{a.name}</div>
                    <div style={{ fontSize: 18 }}>
                      {a.error ? <span className="badge err">取不到</span> : fmtNum(a.totalLeft)}
                    </div>
                    {!a.error && (
                      <div className="muted" style={{ fontSize: 12 }}>
                        赠送 {fmtNum(a.bonusLeft)} + 套餐 {fmtNum(a.planLeft)}
                        {a.credits?.length ? ` · ${a.credits.length} 个有效权益包` : ''}
                      </div>
                    )}
                    {a.error && <div className="muted" style={{ fontSize: 12 }}>{a.error}</div>}
                  </div>
                ))}
              </div>
              {(snap.usage.accounts || []).some((a) => a.credits?.length) && (
                <details style={{ marginTop: 4 }}>
                  <summary className="muted" style={{ cursor: 'pointer' }}>
                    查看权益包明细（按到期时间排序，快过期的在前）
                  </summary>
                  <div className="table-scroll" style={{ marginTop: 8 }}>
                    <table>
                      <thead>
                        <tr>
                          <th>账号</th>
                          <th>权益包</th>
                          <th>剩余</th>
                          <th>总额</th>
                          <th>到期</th>
                        </tr>
                      </thead>
                      <tbody>
                        {(snap.usage.accounts || []).flatMap((a) => (a.credits || []).map((c, i) => (
                          <tr key={`${a.id || a.name}-${i}`}>
                            <td>{a.name}</td>
                            <td className="cell-truncate" title={c.name}>{c.name}</td>
                            <td>{fmtNum(c.remain)}</td>
                            <td>{fmtNum(c.total)}</td>
                            <td>{fmtTime(c.expireAt)}</td>
                          </tr>
                        )))}
                      </tbody>
                    </table>
                  </div>
                </details>
              )}
              <p className="muted">
                积分是上游按账号发放的额度，用尽即无法调用。这里只列还有余额的权益包——
                已用尽的包有几十条，全列出来会把页面撑爆。
              </p>
            </>
          ) : (
            <p className="muted">读不到积分（Agent2API 未登录或该版本没有该接口）。</p>
          )}

          <h3>协议端点</h3>
          {/* 上半：上游到底有哪些端点（状态码探测，空 body 零成本）。
                下半：网关自己接了几条 provider、各走什么协议。两者对照着看，
                「上游支持 Anthropic 但网关没配」这种缺口才看得见。 */}
          {renderProtocols(snap)}

          <h3>模型</h3>
          {snap.modelCatalog?.available ? (() => {
            const q = modelQuery.trim().toLowerCase();
            const all = snap.modelCatalog.models || [];
            const shown = all
              .filter((m) => (showDisabled ? true : m.exposed || m.enabled))
              .filter((m) => !q || m.id.toLowerCase().includes(q) || (m.name || '').toLowerCase().includes(q));
            const enabledCount = all.filter((m) => m.enabled).length;
            return (
              <>
                <div className="card-grid" style={{ display: 'flex', gap: 12, flexWrap: 'wrap', margin: '12px 0' }}>
                  <div className="card" style={{ padding: 12, minWidth: 150 }}>
                    <div className="muted">对 /v1 开放</div>
                    <div style={{ fontSize: 20 }}>{snap.modelCatalog.exposedCount} / {snap.modelCatalog.total}</div>
                  </div>
                  <div className="card" style={{ padding: 12, minWidth: 150 }}>
                    <div className="muted">已启用（含未开放）</div>
                    <div style={{ fontSize: 20 }}>{enabledCount}</div>
                  </div>
                </div>
                <p className="muted">
                  上游声明了 {snap.modelCatalog.total} 个模型，只有其中一部分对 /v1 开放。
                  点「启用」把已声明的模型接上，这是「新增模型」在这里的实际含义——
                  不是凭空定义新模型。
                </p>
                <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', marginBottom: 10 }}>
                  <input
                    value={modelQuery}
                    onChange={(e) => setModelQuery(e.target.value)}
                    placeholder="搜索模型 id 或名称"
                    style={{ maxWidth: 260 }}
                  />
                  <label className="row" style={{ gap: 6, fontSize: 13, color: 'var(--muted)' }}>
                    <input type="checkbox" checked={showDisabled} onChange={(e) => setShowDisabled(e.target.checked)} />
                    显示全部（含未启用）
                  </label>
                  {modelNote ? <span className={`badge ${modelNote.tone}`}>{modelNote.text}</span> : null}
                </div>
                <div className="table-scroll" style={{ maxHeight: 380 }}>
                  <table>
                    <thead>
                      <tr>
                        <th>模型</th>
                        <th>供应商</th>
                        <th>状态</th>
                        <th>计费</th>
                        <th />
                      </tr>
                    </thead>
                    <tbody>
                      {shown.map((m) => (
                        <tr key={m.id}>
                          <td>
                            <code>{m.id}</code>
                            {m.name && m.name !== m.id ? <div className="muted" style={{ fontSize: 12 }}>{m.name}</div> : null}
                          </td>
                          <td>{m.providerLabel || m.provider || '—'}</td>
                          <td>
                            {m.exposed
                              ? <span className="badge ok">已开放</span>
                              : m.enabled
                                ? <span className="badge warn">已启用未开放</span>
                                : <span className="badge muted">未启用</span>}
                          </td>
                          <td className="muted">{m.credits || '—'}</td>
                          <td>
                            <button
                              type="button"
                              className="btn secondary"
                              style={{ padding: '2px 10px', fontSize: 12 }}
                              disabled={savingModel === m.id || m.exposed}
                              onClick={() => toggleModel(m.id, !m.enabled)}
                              title={m.exposed ? '已对 /v1 开放' : (m.enabled ? '停用该模型' : '启用该模型')}
                            >
                              {savingModel === m.id ? '处理中…' : (m.exposed ? '使用中' : (m.enabled ? '停用' : '启用'))}
                            </button>
                          </td>
                        </tr>
                      ))}
                      {shown.length === 0 && (
                        <tr><td colSpan={5} className="muted">没有匹配的模型。</td></tr>
                      )}
                    </tbody>
                  </table>
                </div>
              </>
            );
          })() : (
            <p className="muted">读不到模型清单（Agent2API 版本过旧或未连接）。</p>
          )}

          <h3>账号</h3>
          {snap.accounts?.length ? (
            <div className="table-scroll">
              <table>
                <thead>
                  <tr>
                    <th>名称</th>
                    <th>版本</th>
                    <th>启用</th>
                    <th>可用</th>
                    <th>最近签到</th>
                    <th>到期</th>
                    <th />
                  </tr>
                </thead>
                <tbody>
                  {snap.accounts.map((item) => {
                    const hint = expiryHint(item.expiresAt);
                    const checked = checkinAtLabel(item.checkinAt);
                    const busy = checking === item.id || checking === 'all';
                    return (
                      <tr key={item.id}>
                        <td>{item.name || item.id}</td>
                        <td>{item.edition || '—'}</td>
                        <td><span className={`badge ${item.enabled ? 'ok' : 'muted'}`}>{item.enabled ? '是' : '否'}</span></td>
                        <td>
                          <span className={`badge ${item.available ? 'ok' : 'err'}`}>{item.available ? '正常' : '异常'}</span>
                          {item.rateLimited ? (
                            <span
                              className="badge warn"
                              style={{ marginLeft: 6 }}
                              title={item.rateLimited.message || '模型级限流冷却中'}
                            >
                              限流 {item.rateLimited.count}
                              {item.rateLimited.nextResetAt ? ` · ${fmtClock(item.rateLimited.nextResetAt)} 恢复` : ''}
                            </span>
                          ) : null}
                        </td>
                        <td title={checked.text}>
                          {item.checkinAt ? checked.text : <span className="muted">从未</span>}
                          {checked.hint ? <span className="muted" style={{ marginLeft: 6 }}>{checked.hint}</span> : null}
                        </td>
                        <td>{fmtTime(item.expiresAt)}{hint ? <> · <span className={`badge ${hint.tone}`}>{hint.text}</span></> : null}</td>
                        <td>
                          <button
                            type="button"
                            className="btn secondary"
                            onClick={() => doCheckin(item.id)}
                            disabled={busy}
                            title="只签这一个账号"
                          >
                            {checking === item.id ? '签到中…' : '签到'}
                          </button>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          ) : (
            <p className="muted">没有账号。到 Agent2API 自己的面板里添加一个。</p>
          )}
          <p className="muted">
            注意「可用」列：Agent2API 对 workbuddy 账号恒报正常，它只表示账号没被停用，
            不代表 token 还活着。判断真死活要看下面的失败请求与事件日志。
          </p>

          {/* 诊断入口：只放一行摘要 + 按钮，具体内容在弹窗里。
              这一行要能回答「有没有事」—— 错误数、失败请求数、签到计划状态，
              点进去才是表格。 */}
          <h3>诊断</h3>
          <div className="card">
            <div className="row between" style={{ marginBottom: 8 }}>
              <span className="log-section-title">报错与日志</span>
              {diagLoading ? <span className="observe-hint">刷新中…</span> : null}
            </div>
            {diagError ? (
              <div className="alert err" style={{ marginBottom: 8 }}>
                诊断数据读取失败：{diagError}
              </div>
            ) : null}
            {diag && !diag.available ? (
              <p className="muted">读不到诊断数据（{diag.reason || '未连接'}）。</p>
            ) : (
              <div className="row" style={{ gap: 16, flexWrap: 'wrap' }}>
                <span>
                  事件日志
                  <span className={`badge ${Number(errorCount) > 0 ? 'err' : 'muted'}`} style={{ marginLeft: 6 }}>
                    错误 {errorCount ?? '—'}
                  </span>
                  <span className={`badge ${Number(warnCount) > 0 ? 'warn' : 'muted'}`} style={{ marginLeft: 4 }}>
                    警告 {warnCount ?? '—'}
                  </span>
                </span>
                <span>
                  失败请求
                  <span className={`badge ${requestErrorCount > 0 ? 'err' : 'muted'}`} style={{ marginLeft: 6 }}>
                    {requestErrorCount}
                  </span>
                </span>
                <span>
                  签到台账
                  <span className="badge muted" style={{ marginLeft: 6 }}>{diag?.checkinRecords?.length ?? 0}</span>
                </span>
                <span>
                  自动签到
                  <span className={`badge ${diag?.schedule?.enabled ? 'ok' : 'warn'}`} style={{ marginLeft: 6 }}>
                    {diag?.schedule ? (diag.schedule.enabled ? '已启用' : '未启用') : '—'}
                  </span>
                </span>
              </div>
            )}
            <div className="row" style={{ marginTop: 10, gap: 8 }}>
              <button type="button" className="btn" onClick={() => setDiagTab('errors')}>
                打开诊断
              </button>
              <button type="button" className="btn secondary" onClick={() => setDiagTab('logs')}>
                事件日志
              </button>
              {errorCount ? (
                <button type="button" className="btn secondary" onClick={() => setDiagTab('logs')}>
                  只看错误
                </button>
              ) : null}
              <button type="button" className="btn secondary" onClick={() => setDiagTab('creds')}>
                凭证与模型
              </button>
            </div>
            <p className="muted" style={{ marginTop: 8 }}>
              失败请求、签到台账、事件日志（可按级别/分类/关键词筛）、自动签到计划、
              凭证与模型都在弹窗里。
            </p>
          </div>

        </>
      )}

      <p className="muted" style={{ marginTop: 16 }}>
        除签到外，这一页只读。添加账号、启停模型、刷新凭证请到 Agent2API
        自己的桌面面板里操作。
      </p>

      <button type="button" className="btn secondary" onClick={() => { load(); loadDiag(); }}>刷新</button>

      {diagTab ? (
        <Agent2ApiDiagnosticsDialog
          diag={diag}
          diagError={diagError}
          diagLoading={diagLoading}
          onClose={() => setDiagTab(null)}
          onReload={loadDiag}
          level={level}
          setLevel={setLevel}
          category={category}
          setCategory={setCategory}
          keyword={keyword}
          setKeyword={setKeyword}
          keywordInput={keywordInput}
          setKeywordInput={setKeywordInput}
          snap={snap}
          expiryHint={expiryHint}
          initialTab={diagTab}
        />
      ) : null}
    </div>
  );
}

// 协议端点区块。抽成函数而不是组件：它只读 snap，没有自己的 state，
// 放在组件外还能避免每次轮询重建一个组件类型（那会让 React 丢掉整棵子树）。
//
// 三列信息，缺一列就会让人误判：
//   上游端点  —— 这个版本到底有没有 /v1/messages
//   网关接线  —— 我们配了几条 provider 指向它，各走什么协议
//   路由占用  —— 这些 provider 被哪些模型用到，优先级多少
// 「上游有、网关没配」和「网关配了、但没接进任何路由」是两种完全不同的故障，
// 面板上必须分得开。
function renderProtocols(snap) {
  const up = snap.upstream;
  const wiring = snap.wiring;

  if (!up?.available && !wiring?.available) {
    return <p className="muted">读不到协议信息（Agent2API 未连接）。</p>;
  }

  const protocols = up?.protocols || [];
  const supportedKeys = new Set(protocols.filter((p) => p.supported).map((p) => p.key));
  const providers = wiring?.providers || [];

  return (
    <>
      <div className="table-scroll" style={{ maxHeight: 220, marginBottom: 12 }}>
        <table>
          <thead>
            <tr>
              <th>上游端点</th>
              <th>路径</th>
              <th>结果</th>
              <th>网关是否已接</th>
            </tr>
          </thead>
          <tbody>
            {protocols.map((p) => (
              <tr key={p.key}>
                <td>{p.label || p.key}</td>
                <td><code>{p.path}</code></td>
                <td>
                  {p.supported
                    ? <span className={`badge ${p.authRejected ? 'warn' : 'ok'}`}>可用{p.status ? ` (${p.status})` : ''}</span>
                    : <span className="badge err">{p.status === 404 ? '不存在 (404)' : (p.error || `不可用${p.status ? ` (${p.status})` : ''}`)}</span>}
                  {p.authRejected ? <span className="muted" style={{ fontSize: 12 }}> 探测用的 key 被拒</span> : null}
                </td>
                <td>
                  {p.key === 'anthropic-count-tokens'
                    ? <span className="muted" style={{ fontSize: 12 }}>随 messages 一起用</span>
                    : (supportedKeys.has(p.key) && hasWiredType(wiring, p.key)
                      ? <span className="badge ok">已接</span>
                      : <span className="badge muted">未接</span>)}
                </td>
              </tr>
            ))}
            {protocols.length === 0 && (
              <tr><td colSpan={4} className="muted">上游没返回任何协议探测结果。</td></tr>
            )}
          </tbody>
        </table>
      </div>

      <div className="card" style={{ marginBottom: 12 }}>
        <div className="muted" style={{ marginBottom: 8 }}>
          网关接线（指向 <code>{wiring?.origin || snap.base}</code> 的 provider）
        </div>
        {providers.length === 0 ? (
          <p className="muted">没有 provider 指向这个地址。</p>
        ) : (
          <div className="table-scroll" style={{ maxHeight: 200 }}>
            <table>
              <thead>
                <tr>
                  <th>provider</th>
                  <th>协议</th>
                  <th>状态</th>
                  <th>被这些模型用到</th>
                </tr>
              </thead>
              <tbody>
                {providers.map((p) => {
                  const usedBy = (wiring.models || []).filter((m) => m.providerId === p.id);
                  return (
                    <tr key={p.id}>
                      <td><code>{p.id}</code></td>
                      <td><code>{p.type}</code></td>
                      <td>
                        <span className={`badge ${p.enabled ? 'ok' : 'muted'}`}>{p.enabled ? '启用' : '禁用'}</span>
                      </td>
                      <td>
                        {usedBy.length === 0
                          ? <span className="badge muted">未接进任何路由</span>
                          : usedBy.map((m) => (
                            <code key={`${m.model}-${m.priority}`} style={{ marginRight: 6 }} title={`priority ${m.priority ?? '—'}`}>
                              {m.model}{m.priority != null ? `·p${m.priority}` : ''}
                            </code>
                          ))}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
        {(wiring?.hints || []).map((hint) => (
          <p key={hint} className="muted" style={{ marginTop: 8 }}>· {hint}</p>
        ))}
      </div>
    </>
  );
}

// 协议 key 与 provider.type 不是一一对应的（Anthropic 的计数端点属于
// anthropic-messages 这条通道），所以单独判一次。
function hasWiredType(wiring, protocolKey) {
  if (!wiring?.available) return false;
  if (protocolKey === 'anthropic-messages') return (wiring.wiredTypes || []).includes('anthropic-messages');
  return (wiring.wiredTypes || []).includes(protocolKey);
}
