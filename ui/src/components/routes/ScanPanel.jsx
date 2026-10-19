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
}) {
  const hasResults = Object.keys(scanById).length > 0 || scanning;
  const kw = addableFilter.trim().toLowerCase();
  const visibleAddable = kw ? addable.filter((m) => m.toLowerCase().includes(kw)) : addable;
  // 一次最多渲染 40 个标签：249 个 chip 会铺满五屏，既找不到目标模型，也把
  // 下面的已注册模型全挤到视口之外。搜索框才是这里的主入口。
  const ADDABLE_LIMIT = 40;
  const shownAddable = visibleAddable.slice(0, ADDABLE_LIMIT);

  return (
    <div className="card compact scan-card">
      <details className="scan-details" open={hasResults}>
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
            {!scanning && lastScannedAt > 0 && (
              <span className="observe-hint">上次扫描 {fmtLogTime(lastScannedAt)}</span>
            )}
          </span>
          <button className="btn secondary" onClick={onStartScan} disabled={scanning}>
            {scanning ? '扫描中…' : lastScannedAt ? '重新扫描' : '扫描全部站点'}
          </button>
        </summary>

        {hasResults && (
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
              onClick={() => onRescanProvider?.(expandedScanError)}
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
                  onClick={() => onAttachMissing(model, missing)}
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
            {visibleAddable.length > ADDABLE_LIMIT && (
              <div className="observe-hint">
                只显示前 {ADDABLE_LIMIT} 个（共 {visibleAddable.length} 个），输入模型名关键词可精确筛选。
              </div>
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
