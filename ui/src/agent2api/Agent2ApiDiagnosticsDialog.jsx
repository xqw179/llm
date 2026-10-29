import { useEffect, useMemo, useRef, useState } from 'react';
import { useFocusTrap } from '../useFocusTrap.js';
import { fmtClock, fmtTime } from '../agent2apiFormat.js';
import {
  checkinBadge, fmtAgo, levelLabel, levelTone, summarizeLevels,
} from '../agent2apiLogs.js';

// Agent2API 诊断弹窗：失败请求 / 签到台账 / 事件日志 / 自动签到。
//
// 为什么做成弹窗而不是页面下半截：这四块都是「出事时才看」的长表格，
// 事件日志一屏 80 条、失败请求还带整段上游报错。铺在页面流里会把账号表
// 挤出首屏，而账号表才是每天真正要看的东西。弹窗给的是独立滚动 + 全宽表格，
// 关掉之后页面回到「状态 / 签到 / 账号」三块。凭证与模型也一并收进来，
// 它们一年也不改一次，却一直在页面上占着两屏。
//
// 页签而不是一屏堆四块：四块的信息密度都很高，纵向堆叠等于每块都只露半截，
// 还得靠滚动找。页签把「我要看什么」变成一次点击，且切页签不重新请求
// （数据由父组件统一轮询）。

const TABS = [
  { id: 'errors', label: '失败请求' },
  { id: 'checkin', label: '签到台账' },
  { id: 'logs', label: '事件日志' },
  { id: 'schedule', label: '自动签到' },
  // 凭证与模型都属「偶尔看一眼」的只读信息，留在页面上只是占纵向空间
  { id: 'creds', label: '凭证与模型' },
];

/**
 * 自动签到那一轮的失败明细。
 *
 * 上游写进 `lastResult.failed` 的是**字符串**（形如 `名字（错误）`，见
 * Agent2API `auto_checkin.rs::record_success`），不是对象 —— 早先按对象渲染
 * 会显示成一列破折号。这里两种都认，对象形态给未来留个口子。
 */
function formatFailure(item) {
  if (typeof item === 'string') return item;
  if (item && typeof item === 'object') {
    const who = item.name || item.accountName || item.accountId || '未知账号';
    const why = item.error || item.message || '';
    return why ? `${who}（${why}）` : who;
  }
  return '未知失败';
}

const LEVEL_OPTIONS = [
  { value: '', label: '全部级别' },
  { value: 'error', label: '错误' },
  { value: 'warn', label: '警告' },
  { value: 'info', label: '信息' },
  { value: 'debug', label: '调试' },
];

export default function Agent2ApiDiagnosticsDialog({
  diag, diagError, diagLoading, onClose, onReload,
  level, setLevel, category, setCategory,
  keyword, setKeyword, keywordInput, setKeywordInput,
  snap, expiryHint,
  initialTab = 'errors',
}) {
  const cardRef = useRef(null);
  useFocusTrap(cardRef, true);
  const [tab, setTab] = useState(initialTab);

  // Esc 只关弹窗；如果上面还压着确认框（签到确认之类），交给确认框自己处理。
  useEffect(() => {
    const onKey = (e) => {
      if (e.key !== 'Escape') return;
      if (document.querySelector('.confirm-card')) return;
      onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const requestErrors = diag?.requestErrors || [];
  const checkinRecords = diag?.checkinRecords || [];
  const logs = diag?.logs || [];
  const schedule = diag?.schedule || null;
  const categories = diag?.categories || {};
  const byLevel = diag?.logStats?.byLevel || null;
  // 页签上的角标：不用点进去就知道哪块有东西。错误数用上游全量统计
  // （byLevel），不是当前筛选结果 —— 筛了「只看警告」也不该让角标变成 0。
  const visibleLevels = useMemo(() => summarizeLevels(logs), [logs]);

  const tabs = TABS.map((item) => {
    if (item.id === 'errors') {
      return { ...item, count: diag?.requestErrorTotal ?? requestErrors.length };
    }
    if (item.id === 'checkin') {
      return { ...item, count: checkinRecords.length };
    }
    if (item.id === 'logs') {
      return { ...item, count: byLevel?.error ?? visibleLevels.error };
    }
    return item;
  });

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div
        className="modal-card agent2api-dialog"
        ref={cardRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="agent2api-dialog-title"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="scan-dialog-head">
          <h3 id="agent2api-dialog-title">Agent2API 诊断</h3>
          <span className="observe-hint">
            {diag?.base ? <code>{diag.base}</code> : '报错与日志'}
            {diagLoading ? ' · 刷新中…' : ''}
          </span>
          <button type="button" className="icon-btn" aria-label="关闭" onClick={onClose}>✕</button>
        </div>

        <div className="agent2api-dialog-tabs" role="tablist">
          {tabs.map((item) => (
            <button
              key={item.id}
              type="button"
              role="tab"
              aria-selected={tab === item.id}
              className={tab === item.id ? 'active' : ''}
              onClick={() => setTab(item.id)}
            >
              {item.label}
              {item.count != null && item.count !== '' ? <span className="tab-count">{item.count}</span> : null}
            </button>
          ))}
          <button type="button" className="link-btn agent2api-dialog-refresh" onClick={onReload} disabled={diagLoading}>
            {diagLoading ? '刷新中…' : '刷新'}
          </button>
        </div>

        <div className="scan-dialog-body">
          {diagError ? (
            <div className="alert err" style={{ margin: '12px 16px 0' }}>
              诊断数据读取失败：{diagError}
              <button type="button" className="btn secondary" style={{ marginLeft: 10 }} onClick={onReload}>重试</button>
            </div>
          ) : null}
          {diag && !diag.available ? (
            <p className="muted" style={{ padding: '12px 16px 0' }}>
              读不到诊断数据（{diag.reason || '未连接'}）。
            </p>
          ) : null}

          {tab === 'errors' ? (
            <section className="scan-dialog-section">
              <div className="scan-dialog-sec-head">
                <span>失败请求</span>
                <span className="observe-hint">
                  最近 {requestErrors.length} 条
                  {diag?.requestErrorTotal ? ` / 共 ${diag.requestErrorTotal}` : ''} · 按时间倒序
                </span>
              </div>
              {diag?.errors?.requestErrors ? (
                <p className="muted">读取失败：{diag.errors.requestErrors}</p>
              ) : requestErrors.length ? (
                <div className="table-scroll">
                  <table>
                    <thead>
                      <tr>
                        <th>时间</th>
                        <th>状态</th>
                        <th>模型</th>
                        <th>账号</th>
                        <th>耗时</th>
                        <th>原因</th>
                      </tr>
                    </thead>
                    <tbody>
                      {requestErrors.map((item) => (
                        <tr key={item.id || `${item.ts}-${item.status}`}>
                          <td title={fmtTime(item.ts)}>
                            {fmtClock(item.ts)} <span className="muted">{fmtAgo(item.ts)}</span>
                          </td>
                          <td><span className="badge err">{item.status ?? '—'}</span></td>
                          <td>{item.model || '—'}</td>
                          <td>
                            {item.accountName || '—'}
                            {item.providerLabel ? <span className="muted"> · {item.providerLabel}</span> : null}
                          </td>
                          <td>{Number.isFinite(item.durationMs) ? `${item.durationMs}ms` : '—'}</td>
                          <td className="cell-wrap" style={{ maxWidth: 420 }}>{item.error || '—'}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              ) : (
                <p className="muted">没有失败请求。</p>
              )}
            </section>
          ) : null}

          {tab === 'checkin' ? (
            <section className="scan-dialog-section">
              <div className="scan-dialog-sec-head">
                <span>签到台账</span>
                <span className="observe-hint">最近 {checkinRecords.length} 条 · 含每次签到的成败与上游原文</span>
              </div>
              {diag?.errors?.checkinRecords ? (
                <p className="muted">读取失败：{diag.errors.checkinRecords}</p>
              ) : checkinRecords.length ? (
                <div className="table-scroll">
                  <table>
                    <thead>
                      <tr>
                        <th>时间</th>
                        <th>账号</th>
                        <th>结果</th>
                        <th>来源</th>
                        <th>说明</th>
                      </tr>
                    </thead>
                    <tbody>
                      {checkinRecords.map((item) => {
                        const badge = checkinBadge(item);
                        return (
                          <tr key={item.rowId ?? `${item.accountId}-${item.ts}`}>
                            <td title={fmtTime(item.ts)}>
                              {fmtClock(item.ts)} <span className="muted">{fmtAgo(item.ts)}</span>
                            </td>
                            <td>{item.accountName || item.accountId || '—'}</td>
                            <td><span className={`badge ${badge.tone}`}>{badge.label}</span></td>
                            <td>{item.reason || item.source || '—'}</td>
                            <td className="cell-wrap" style={{ maxWidth: 420 }}>
                              {item.error || item.message || '—'}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              ) : (
                <p className="muted">还没有签到记录。</p>
              )}
            </section>
          ) : null}

          {tab === 'logs' ? (
            <section className="scan-dialog-section">
              <div className="scan-dialog-sec-head">
                <span>事件日志</span>
                <span className="observe-hint">
                  {logs.length} 条
                  {diag?.logStats?.total ? ` / 共 ${diag.logStats.total}` : ''}
                  {visibleLevels.error ? ` · 本屏错误 ${visibleLevels.error}` : ''}
                  {visibleLevels.warn ? ` · 警告 ${visibleLevels.warn}` : ''}
                  {diag?.logStats?.max ? ` · 上限 ${diag.logStats.max}` : ''}
                </span>
              </div>
              <div className="row" style={{ marginBottom: 10, gap: 8, flexWrap: 'wrap' }}>
                <select value={level} onChange={(e) => setLevel(e.target.value)} title="按级别筛选">
                  {LEVEL_OPTIONS.map((opt) => (
                    <option key={opt.value} value={opt.value}>{opt.label}</option>
                  ))}
                </select>
                <select value={category} onChange={(e) => setCategory(e.target.value)} title="按分类筛选">
                  <option value="">全部分类</option>
                  {Object.entries(categories).map(([id, label]) => (
                    <option key={id} value={id}>{label}</option>
                  ))}
                </select>
                <input
                  value={keywordInput}
                  onChange={(e) => setKeywordInput(e.target.value)}
                  onKeyDown={(e) => { if (e.key === 'Enter') setKeyword(keywordInput); }}
                  placeholder="关键词（回车搜索）"
                  style={{ minWidth: 180 }}
                />
                <button
                  type="button"
                  className="btn secondary"
                  onClick={() => setKeyword(keywordInput)}
                  disabled={diagLoading}
                >
                  {diagLoading ? '查询中…' : '查询'}
                </button>
                <button
                  type="button"
                  className="btn secondary"
                  onClick={() => {
                    setLevel('error'); setCategory(''); setKeyword(''); setKeywordInput('');
                  }}
                >
                  只看错误
                </button>
                {(level || category || keyword) ? (
                  <button
                    type="button"
                    className="btn secondary"
                    onClick={() => {
                      setLevel(''); setCategory(''); setKeyword(''); setKeywordInput('');
                    }}
                  >
                    清除筛选
                  </button>
                ) : null}
              </div>
              {diag?.errors?.logs ? (
                <p className="muted">读取失败：{diag.errors.logs}</p>
              ) : logs.length ? (
                <div>
                  {logs.map((item) => (
                    <div className="log-entry" key={item.id ?? `${item.ts}-${item.message}`}>
                      <div className="meta">
                        <span className={`badge ${levelTone(item.level)}`}>{levelLabel(item.level)}</span>
                        {item.category ? (
                          <span className="muted"> · {categories[item.category] || item.category}</span>
                        ) : null}
                        <span className="muted"> · {fmtClock(item.ts)} · {fmtAgo(item.ts)}</span>
                        <span className="muted"> · #{item.id}</span>
                      </div>
                      <div className="cell-wrap">{item.message}</div>
                    </div>
                  ))}
                </div>
              ) : (
                <p className="muted">没有匹配的日志。</p>
              )}
            </section>
          ) : null}

          {tab === 'schedule' ? (
            <section className="scan-dialog-section">
              <div className="scan-dialog-sec-head">
                <span>自动签到计划</span>
                <span className={`badge ${schedule?.enabled ? 'ok' : 'warn'}`}>
                  {schedule?.enabled ? '已启用' : '未启用'}
                </span>
              </div>
              {!schedule ? (
                <p className="muted">
                  读不到计划（{diag?.errors?.schedule || '未连接'}）。
                </p>
              ) : (
                <>
                  {!schedule.enabled ? (
                    <p className="muted">
                      自动签到是关的 —— 除了在 Agent2API 页手动点「签到」，没有谁会替你领积分。
                      要让它在每天固定时间自动签，得去 Agent2API 自己的面板打开定时签到。
                    </p>
                  ) : (
                    <p className="muted">
                      每天 {schedule.time || '—'} 自动签
                      {schedule.nextRunAt ? `，下次 ${fmtTime(schedule.nextRunAt)}` : ''}
                      {schedule.lastFiredDate
                        ? `，上次 ${schedule.lastFiredDate}${schedule.lastFiredToday ? '（今天已跑过）' : ''}`
                        : ''}
                    </p>
                  )}
                  <p className="muted">
                    勾选的 provider：
                    {schedule.providers.length ? schedule.providers.join('、') : '（无）'}
                  </p>
                  {schedule.lastResult ? (
                    <p className="muted">
                      最近一轮 {fmtClock(schedule.lastResult.at)} {fmtAgo(schedule.lastResult.at)}：
                      成功 {schedule.lastResult.succeeded ?? '—'}/{schedule.lastResult.total ?? '—'}
                      {schedule.lastResult.failedCount ? `，失败 ${schedule.lastResult.failedCount}` : ''}
                      {schedule.lastResult.reason ? `（${schedule.lastResult.reason}）` : ''}
                    </p>
                  ) : (
                    <p className="muted">还没有跑过。</p>
                  )}
                  {schedule.lastResult?.failed?.length ? (
                    <>
                      <div className="scan-dialog-sec-head" style={{ marginTop: 12 }}>
                        <span>失败明细</span>
                        <span className="observe-hint">
                          只留前 {schedule.lastResult.failed.length} 条
                          {schedule.lastResult.failedCount > schedule.lastResult.failed.length
                            ? `（共 ${schedule.lastResult.failedCount} 条）`
                            : ''}
                        </span>
                      </div>
                      <ul className="agent2api-fail-list">
                        {schedule.lastResult.failed.map((item, index) => (
                          <li key={`${formatFailure(item)}-${index}`}>{formatFailure(item)}</li>
                        ))}
                      </ul>
                    </>
                  ) : null}
                </>
              )}
            </section>
          ) : null}
          {tab === 'creds' ? (
            <section className="scan-dialog-section">
              <div className="scan-dialog-sec-head">
                <span>凭证</span>
                <span className="observe-hint">当前登录账号的 token 状态</span>
              </div>
              {!snap ? (
                <p className="muted">读不到快照。</p>
              ) : (
                <>
                  <div className="table-scroll">
                    <table>
                      <tbody>
                        <tr>
                          <th>到期时间</th>
                          <td>
                            {fmtTime(snap.tokenExpiresAt)}
                            {(() => {
                              const hint = expiryHint ? expiryHint(snap.tokenExpiresAt) : null;
                              return hint
                                ? <> · <span className={`badge ${hint.tone}`}>{hint.text}</span></>
                                : null;
                            })()}
                          </td>
                        </tr>
                        <tr>
                          <th>可自动续期</th>
                          <td>{snap.canRefresh ? '是' : '否'}</td>
                        </tr>
                        {snap.accountName ? (
                          <tr>
                            <th>当前账号</th>
                            <td>{snap.accountName}{snap.accountType ? ` · ${snap.accountType}` : ''}</td>
                          </tr>
                        ) : null}
                      </tbody>
                    </table>
                  </div>

                  <div className="scan-dialog-sec-head" style={{ marginTop: 14 }}>
                    <span>对 /v1 开放的模型</span>
                    <span className="observe-hint">{snap.exposedModels?.length ?? 0} 个</span>
                  </div>
                  {snap.exposedModels?.length ? (
                    <p>
                      {snap.exposedModels.map((id) => (
                        <code key={id} style={{ marginRight: 8 }}>{id}</code>
                      ))}
                    </p>
                  ) : (
                    <p className="muted">没有开放任何模型。</p>
                  )}
                  <p className="muted" style={{ marginTop: 10 }}>
                    凭证由 Agent2API 维护；这一页只读，续期与重新登录请到它自己的面板操作。
                  </p>
                </>
              )}
            </section>
          ) : null}

        </div>

        <div className="scan-dialog-foot">
          <span className="observe-hint">
            数据与 Agent2API 页一同刷新（每 10 秒，页面不可见时暂停）
          </span>
          <button type="button" className="btn secondary" onClick={onClose}>关闭</button>
        </div>
      </div>
    </div>
  );
}
