import { useState } from 'react';
import { fmtLogTime } from '../../timeFmt.js';

// 扫描结果派生分类（在父组件算好传入，保持本组件纯展示）：
//   patchable = 已注册但有站点没挂上；addable = 上游有但没注册过
export default function ScanPanel({
  providers, scanById, scanning, lastScannedAt,
  patchable, addable, covered, supportMap,
  addableFilter, setAddableFilter,
  onStartScan, onRescanProvider, rescanningId,
  onAttachMissing, onRegisterModel,
  expandedScanError, setExpandedScanError,
  hasRoutes,
}) {
  const hasResults = Object.keys(scanById).length > 0 || scanning;
  const kw = addableFilter.trim().toLowerCase();
  const visibleAddable = kw ? addable.filter((m) => m.toLowerCase().includes(kw)) : addable;
  // 默认只渲染 24 个标签。扫描结果里未注册的模型动辄两百多个，全铺开既找不到
  // 目标，也会把下面的已注册模型挤出首屏；搜索框才是这里的主入口。
  const ADDABLE_LIMIT = 24;
  const [addableLimit, setAddableLimit] = useState(ADDABLE_LIMIT);
  const shownAddable = visibleAddable.slice(0, addableLimit);
  // 面板默认收起：这是「手动扫一次、看一眼」的诊断结果，不是常驻内容。
  // 只有一条路由都没有（首次配置）时才默认展开——那时它是空白页上唯一的入口。
  const [open, setOpen] = useState(null);
  const [siteOpen, setSiteOpen] = useState(false);
  const expanded = open ?? !hasRoutes;

  // 站点状态压成一行计数：25 个徽标铺三行、占掉近百像素，而这里 95% 的时间
  // 只看「有没有站点挂了」。明细按需展开。
  let okCount = 0;
  let failCount = 0;
  let pendingCount = 0;
  let offCount = 0;
  for (const p of providers) {
    const s = scanById[p.id];
    if (!p.enabled) offCount += 1;
    else if (!s || s.status === 'loading') pendingCount += 1;
    else if (s.status === 'ok') okCount += 1;
    else failCount += 1;
  }

  return (
    <div className="card compact scan-card">
      <details className="scan-details" open={expanded}>
        <summary
          className="scan-summary"
          onClick={(e) => { e.preventDefault(); setOpen(!expanded); }}
        >
          <span className="scan-summary-title">
            <span className="scan-title-icon" aria-hidden>⌕</span>
            全站可用模型
            {(patchable.length > 0 || addable.length > 0) && (
              <span className="scan-summary-counts">
                {patchable.length > 0 && <span className="health-count cooling">可补挂 {patchable.length}</span>}
                {addable.length > 0 && <span className="health-count ok">可添加 {addable.length}</span>}
              </span>
            )}
            {!scanning && lastScannedAt > 0 && (
              <span className="observe-hint">上次扫描 {fmtLogTime(lastScannedAt)}</span>
            )}
            {!expanded && failCount > 0 && (
              <span className="health-count cooling">{failCount} 站获取不到</span>
            )}
          </span>
          <button
            className="btn secondary"
            onClick={(e) => { e.preventDefault(); e.stopPropagation(); onStartScan(); }}
            disabled={scanning}
          >
            {scanning ? '扫描中…' : lastScannedAt ? '重新扫描' : '扫描全部站点'}
          </button>
        </summary>

        {expanded && hasResults && (
          <div className="scan-site-line">
            <span className="scan-dot ok" aria-hidden />
            <span>{okCount} 站可用</span>
            {failCount > 0 && (
              <>
                <span className="scan-dot cooling" aria-hidden />
                <span className="scan-fail-count">{failCount} 站获取不到</span>
              </>
            )}
            {pendingCount > 0 && <span>{pendingCount} 站待扫描</span>}
            {offCount > 0 && <span className="scan-off-count">{offCount} 站未启用</span>}
            <button
              type="button"
              className="scan-site-toggle"
              onClick={() => setSiteOpen((v) => !v)}
            >
              {siteOpen ? '收起站点明细' : '站点明细'}
            </button>
          </div>
        )}
        {expanded && siteOpen && hasResults && (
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
        {expanded && siteOpen && expandedScanError && scanById[expandedScanError]?.status === 'fail' && (
          <div className="scan-fail-error">
            <span style={{ flex: 1 }}>{scanById[expandedScanError].error || '未知错误'}</span>
            <button
              className="btn secondary notif-action"
              disabled={rescanningId === expandedScanError}
              onClick={() => onRescanProvider?.(expandedScanError)}
            >
              {rescanningId === expandedScanError ? '重扫中…' : '重扫此站点'}
            </button>
          </div>
        )}

        {/* 分类一：已注册路由 + 多站支持 + 有缺漏 -> 点标签补挂缺失的站 */}
        {expanded && patchable.length > 0 && (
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
                  onClick={() => onAttachMissing(model, missing)}
                >
                  {model} <span className="chip-plus">+{missing.join('/')}</span>
                </code>
              ))}
            </div>
          </div>
        )}
        {expanded && covered.length > 0 && (
          <div className="observe-hint scan-covered">
            另有 {covered.length} 个多站支持的模型已完整覆盖（{covered.slice(0, 5).join('、')}{covered.length > 5 ? ' …' : ''}）
          </div>
        )}

        {/* 分类二：上游有、但还没注册任何路由 -> 点标签创建并挂上全部支持站 */}
        {expanded && addable.length > 0 && (
          <div className="scan-section">
            <div className="row between scan-section-title scan-section-title-strong">
              <span><span className="scan-dot ok" aria-hidden /> 可添加的新模型（{addable.length} 个，按支持站点数排序，点标签一键创建）</span>
              <input
                placeholder="搜索模型 id…"
                value={addableFilter}
                onChange={(e) => { setAddableFilter(e.target.value); setAddableLimit(ADDABLE_LIMIT); }}
                className="addable-filter"
              />
            </div>
            {kw && (
              <div className="observe-hint scan-match-count">
                匹配 {visibleAddable.length} / {addable.length} 个
              </div>
            )}
            <div className="model-chips chips-scroll">
              {shownAddable.map((m) => (
                <code
                  key={m}
                  className="model-chip clickable"
                  title={`支持：${supportMap[m].join(', ')}`}
                  onClick={() => onRegisterModel(m, supportMap[m])}
                >
                  {m} <span className="chip-plus">+{supportMap[m].length}</span>
                </code>
              ))}
              {kw && visibleAddable.length === 0 && (
                <span className="observe-hint">没有匹配「{addableFilter}」的未注册模型</span>
              )}
            </div>
            {visibleAddable.length > shownAddable.length && (
              <button
                type="button"
                className="btn secondary scan-more-btn"
                onClick={() => setAddableLimit((n) => n + 120)}
              >
                再显示 {Math.min(120, visibleAddable.length - shownAddable.length)} 个（共 {visibleAddable.length} 个）
              </button>
            )}
          </div>
        )}
      </details>

      {!scanning && Object.keys(scanById).length === 0 && (
        <div className="observe-hint scan-hint">
          点「扫描全部站点」用各家真实 Key 拉取可用模型列表；匿名 provider 也会参与扫描。
        </div>
      )}
    </div>
  );
}
