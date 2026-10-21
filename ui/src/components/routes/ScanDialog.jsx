import { useEffect, useRef, useState } from 'react';
import { fmtLogTime } from '../../timeFmt.js';
import { useFocusTrap } from '../../useFocusTrap.js';
import {
  summarizeSites, keyShareGroups, groupFailedSites, splitAddable, groupBySource,
  filterByKeyword, shortProviderType, splitFailedByImpact,
} from '../../scanSummary.js';

// 扫描结果弹窗。做成弹窗不是为了「省地方」，而是因为结果的结构是
// 「25 行站点表 + 4 个建议 + 112 个长尾」，塞进页面流里只能把下面的模型卡
// 挤出首屏；弹窗给的是独立滚动和一屏读完的宽度。
// 信息优先级按「要不要动手」排：扫不通 > 可补挂 > 可添加 > 单站目录。
export default function ScanDialog({
  onClose,
  providers, scanById, scanning, lastScannedAt,
  patchable, addable, supportMap, routeCountByProvider,
  addableFilter, setAddableFilter,
  onStartScan, onRescanProvider, rescanningId,
  onAttachMissing, onRegisterModel,
  registeredCount,
}) {
  const cardRef = useRef(null);
  useFocusTrap(cardRef, true);
  // 批量重扫的进度：逐个串行跑，避免十几个站点同时打上游
  const [bulk, setBulk] = useState(null);

  useEffect(() => {
    const onKey = (e) => {
      if (e.key !== 'Escape') return;
      // 确认框浮在本弹窗之上时，Esc 应该只关确认框。两个处理器都挂在 window 上，
      // 不挡一下会把两层一起关掉。
      if (document.querySelector('.confirm-card')) return;
      onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const sites = summarizeSites(providers, scanById);
  const failed = splitFailedByImpact(sites.failed, routeCountByProvider);
  const shareInfo = keyShareGroups(providers, scanById);
  // 同一把 key 的多个失败端点并成一行，「×3」比三行同样的提示更能说明是一个问题
  const failGroups = groupFailedSites(sites.failed, shareInfo);
  // 挂了路由的排前面，同类里按影响的路由数降序：一段固定高度的表里，
  // 排在折叠线以下的等于没看见，最该修的必须最先出现
  const groupRoutes = (g) => g.ids.reduce((sum, id) => sum + (routeCountByProvider?.[id] || 0), 0);
  const orderedFailGroups = [...failGroups]
    .sort((a, b) => (groupRoutes(b) > 0) - (groupRoutes(a) > 0) || groupRoutes(b) - groupRoutes(a));
  // 有失败时正常站点先收起；否则（全绿）直接展开
  const [showOk, setShowOk] = useState(null);
  const okVisible = showOk ?? sites.failCount === 0;
  const { multi: multiAddable, single } = splitAddable(addable, supportMap);
  const sources = groupBySource(single);
  const kw = addableFilter.trim().toLowerCase();
  const visibleMulti = filterByKeyword(multiAddable, addableFilter);
  // 搜索同时作用于两块：只筛单站会让人以为多站里没匹配
  const visibleSources = sources
    .map((g) => ({ ...g, models: kw ? g.models.filter((m) => m.toLowerCase().includes(kw)) : g.models }))
    .filter((g) => g.models.length > 0);
  const singleMatches = visibleSources.reduce((n, g) => n + g.models.length, 0);

  async function rescanAllFailed() {
    const ids = sites.failed.map((f) => f.provider.id);
    setBulk({ done: 0, total: ids.length });
    for (const id of ids) {
      await onRescanProvider(id);
      setBulk((prev) => (prev ? { ...prev, done: prev.done + 1 } : prev));
    }
    setBulk(null);
  }

  // 合并行里的多个端点要一个个重扫，否则同一把 key 会同时打上游
  async function rescanGroup(ids, index, total) {
    setBulk({ done: index, total });
    for (const id of ids) {
      await onRescanProvider(id);
      setBulk((prev) => (prev ? { ...prev, done: prev.done + 1 } : prev));
    }
    setBulk(null);
  }

  const busy = Boolean(rescanningId) || Boolean(bulk);

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div
        className="modal-card scan-dialog"
        ref={cardRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="scan-dialog-title"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="scan-dialog-head">
          <h3 id="scan-dialog-title">全站模型扫描</h3>
          <span className="observe-hint">
            {sites.total} 站 · {sites.enabled} 启用
            {lastScannedAt > 0 ? ` · 扫描于 ${fmtLogTime(lastScannedAt)}` : ''}
          </span>
          <button type="button" className="icon-btn" aria-label="关闭" onClick={onClose}>✕</button>
        </div>

        <div className="stat-tile-row">
          <div className={`stat-tile${failed.impacting.length > 0 ? ' alarm' : ''}`}>
            <div className="stat-tile-value">{failed.impacting.length}</div>
            <div className="stat-tile-label">站影响请求</div>
            <div className="stat-tile-hint">
              {failed.impacting.length > 0
                ? `共 ${failed.impactedRoutes} 条路由`
                : failed.catalogOnly.length > 0 ? `${failed.catalogOnly.length} 站仅目录` : '无需处理'}
            </div>
          </div>
          <div className="stat-tile">
            <div className="stat-tile-value">{sites.okCount}</div>
            <div className="stat-tile-label">站可用</div>
            <div className="stat-tile-hint">{sites.pendingCount > 0 ? `${sites.pendingCount} 站待扫` : '拉取正常'}</div>
          </div>
          <div className="stat-tile">
            <div className="stat-tile-value">{sites.modelCount}</div>
            <div className="stat-tile-label">上游模型</div>
            <div className="stat-tile-hint">去重后</div>
          </div>
          <div className="stat-tile">
            <div className="stat-tile-value">{registeredCount}</div>
            <div className="stat-tile-label">已注册路由</div>
            <div className="stat-tile-hint">多站可互为 fallback</div>
          </div>
        </div>

        {/* 主体单独滚动：遮罩本来也在滚，两层滚动容器会让滚动目标变得不可预测 */}
        <div className="scan-dialog-body">

        <section className="scan-dialog-section">
          <div className="scan-dialog-sec-head">
            <span>站点扫描结果</span>
            {sites.failCount > 1 && (
              <button type="button" className="link-btn" onClick={rescanAllFailed} disabled={busy}>
                {bulk ? `重扫 ${bulk.done}/${bulk.total}…` : `重扫全部失败（${sites.failCount}）`}
              </button>
            )}
            {/* 11 行失败记录已经很长，正常的 7 行再铺开就会把「可补挂 / 建议添加」
                压到折叠线以下。没有失败时才默认展开，那时别处没东西可看。 */}
            {sites.ok.length > 0 && (
              <button type="button" className="link-btn scan-ok-toggle" onClick={() => setShowOk((v) => !v)}>
                {showOk ? '收起正常站点' : `展开正常站点（${sites.okCount} 站）`}
              </button>
            )}
          </div>
          <div className="scan-site-table">
            {orderedFailGroups.map((group) => {
              const many = group.ids.length > 1;
              const rescanning = group.ids.some((id) => id === rescanningId);
              const routes = groupRoutes(group);
              return (
                <div className="scan-site-row failed" key={group.key}>
                  <span className="scan-site-id" title={group.ids.join('\n')}>
                    {many ? `${group.ids[0]} ×${group.ids.length}` : group.ids[0]}
                  </span>
                  <span className="scan-site-type" title={group.types.join(' / ')}>
                    {group.types.map(shortProviderType).join(' / ')}
                  </span>
                  <span className="scan-site-verdict">
                    <span className={`scan-site-tag${routes > 0 ? ' warn' : ''}`}>
                      {routes > 0 ? `影响 ${routes} 条路由` : '仅目录'}
                    </span>
                    <b>{group.label}</b>
                    {group.hint && <em>{group.hint}</em>}
                  </span>
                  <button
                    type="button"
                    className="btn secondary notif-action"
                    disabled={busy}
                    onClick={() => (many ? rescanGroup(group.ids, 0, group.ids.length) : onRescanProvider(group.ids[0]))}
                  >
                    {rescanning ? '重扫中…' : many ? `重扫 ${group.ids.length} 站` : '重扫'}
                  </button>
                </div>
              );
            })}
            {okVisible && sites.ok.map(({ provider, models }) => (
              <div className="scan-site-row" key={provider.id}>
                <span className="scan-site-id">{provider.id}</span>
                <span className="scan-site-type">{shortProviderType(provider.type)}</span>
                <span className="scan-site-verdict ok">{models.length} 个模型</span>
                <span />
              </div>
            ))}
            {sites.pending.map((provider) => (
              <div className="scan-site-row pending" key={provider.id}>
                <span className="scan-site-id">{provider.id}</span>
                <span className="scan-site-type">{shortProviderType(provider.type)}</span>
                <span className="scan-site-verdict">待扫描</span>
                <span />
              </div>
            ))}
          </div>
          {sites.offCount > 0 && (
            <div className="observe-hint scan-dialog-foot">
              {sites.offCount} 站未启用，不参与扫描
            </div>
          )}
        </section>

        {patchable.length > 0 && (
          <section className="scan-dialog-section">
            <div className="scan-dialog-sec-head">
              <span>已注册但有站点没挂上</span>
              <span className="observe-hint">{patchable.length} 个 · 点标签补进优先级末尾</span>
            </div>
            <div className="model-chips">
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
          </section>
        )}

        {multiAddable.length > 0 && (
          <section className="scan-dialog-section">
            <div className="scan-dialog-sec-head">
              <span>建议添加</span>
              <span className="health-count ok">多站支持 {multiAddable.length} 个</span>
              <span className="observe-hint">能挂 fallback 链，才是路由价值</span>
            </div>
            <div className="scan-suggest-list">
              {visibleMulti.map(({ model, sites: siteList }) => (
                <div className="scan-suggest-row" key={model}>
                  <code className="scan-suggest-id">{model}</code>
                  <span className="scan-suggest-sites">{siteList.join(' · ')}</span>
                  <button
                    type="button"
                    className="btn secondary notif-action"
                    onClick={() => onRegisterModel(model, siteList)}
                  >
                    添加
                  </button>
                </div>
              ))}
              {visibleMulti.length === 0 && (
                <div className="observe-hint">多站支持里没有匹配「{addableFilter}」的模型</div>
              )}
            </div>
          </section>
        )}

        {single.length > 0 && (
          <details
            className="scan-dialog-section scan-low"
            // 展开后内容在折叠线以下，不滚一下等于点了没反应。只滚主体容器：
            // scrollIntoView 会连带滚动外层的遮罩，把弹窗标题和统计块顶出视野。
            onToggle={(e) => {
              if (!e.currentTarget.open) return;
              const body = e.currentTarget.closest('.scan-dialog-body');
              if (body) body.scrollTo({ top: body.scrollHeight });
            }}
          >
            <summary className="scan-low-summary">
              <span className="scan-low-caret" aria-hidden>▸</span>
              <span>单站目录</span>
              <span className="health-count">{single.length} 个</span>
              <span className="observe-hint">
                {sources.slice(0, 3).map((g) => `${g.site} ${g.models.length}`).join(' · ')}
                {sources.length > 3 ? ' …' : ''}
              </span>
              <span className="observe-hint scan-low-why">单站无 fallback，默认收起</span>
            </summary>
            <div className="scan-low-body">
              <input
                placeholder="搜索模型 id…"
                value={addableFilter}
                onChange={(e) => setAddableFilter(e.target.value)}
                className="addable-filter"
              />
              {kw && <div className="observe-hint scan-match-count">单站匹配 {singleMatches} / {single.length} 个</div>}
              {visibleSources.map((group) => (
                <details className="scan-source-group" key={group.site}>
                  <summary>
                    <span className="scan-source-name">{group.site}</span>
                    <span className="observe-hint">{group.models.length} 个</span>
                  </summary>
                  <div className="model-chips chips-scroll">
                    {group.models.map((m) => (
                      <code
                        key={m}
                        className="model-chip clickable"
                        title={`仅 ${group.site} 支持`}
                        onClick={() => onRegisterModel(m, [group.site])}
                      >
                        {m}
                      </code>
                    ))}
                  </div>
                </details>
              ))}
            </div>
          </details>
        )}

        </div>

        <div className="scan-dialog-actions">
          <button type="button" className="btn secondary" onClick={onStartScan} disabled={scanning}>
            {scanning ? '扫描中…' : '重新扫描'}
          </button>
          <button type="button" className="btn" onClick={onClose}>关闭</button>
        </div>
      </div>
    </div>
  );
}
