import { fmtLogTime } from '../../timeFmt.js';
import { summarizeSites, splitAddable, splitFailedByImpact } from '../../scanSummary.js';

// 扫描的入口条。原来这里是一个可展开的大面板，但扫描结果的真实形状是
// 「25 行站点状态 + 4 个建议 + 112 个长尾」——摊在页面里必然把模型卡挤出
// 首屏，收起又看不出东西。所以这里只留一行结论，明细交给弹窗。
export default function ScanPanel({
  providers, scanById, scanning, lastScannedAt,
  patchable, addable, supportMap, routeCountByProvider,
  onStartScan, onOpenDetail,
}) {
  const sites = summarizeSites(providers, scanById);
  const { multi } = splitAddable(addable, supportMap);
  const failed = splitFailedByImpact(sites.failed, routeCountByProvider);
  const scanned = Object.keys(scanById).length > 0 || scanning;
  const scanningNow = scanning || sites.pendingCount > 0;

  return (
    <div className="card compact scan-card">
      <div className="scan-strip">
        <span className="scan-title-icon" aria-hidden>⌕</span>
        <span className="scan-strip-title">全站可用模型</span>

        {scanningNow ? (
          <span className="scan-strip-counts">
            <span className="health-count">扫描中 {sites.enabled - sites.pendingCount}/{sites.enabled}</span>
          </span>
        ) : scanned ? (
          <span className="scan-strip-counts">
            <span className="health-count ok">{sites.okCount} 站可用</span>
            {/* 扫不通的站分两档：挂了路由的才影响请求，没挂的失败了也不会有事。
                原来 11 个站一个数字，看着像事故，其实 7 个没人用。 */}
            {failed.impacting.length > 0 && (
              <span
                className="health-count cooling"
                title={`这 ${failed.impacting.length} 站的请求会直接失败，背后共 ${failed.impactedRoutes} 条路由`}
              >
                {failed.impacting.length} 站影响请求
              </span>
            )}
            {failed.catalogOnly.length > 0 && (
              <span
                className="health-count"
                title="没挂任何路由，扫描失败不影响请求，只影响「可添加模型」清单的完整度"
              >
                另 {failed.catalogOnly.length} 站仅目录
              </span>
            )}
            {patchable.length > 0 && (
              <span className="health-count warn">可补挂 {patchable.length}</span>
            )}
            {multi.length > 0 && (
              <span className="health-count ok">可添加 {multi.length}</span>
            )}
          </span>
        ) : (
          <span className="observe-hint">还没扫过</span>
        )}

        {!scanning && lastScannedAt > 0 && (
          <span className="observe-hint scan-strip-time">上次扫描 {fmtLogTime(lastScannedAt)}</span>
        )}

        <div className="scan-strip-actions">
          <button className="btn secondary" onClick={onStartScan} disabled={scanning}>
            {scanning ? '扫描中…' : scanned ? '重新扫描' : '扫描全部站点'}
          </button>
          <button
            className="btn secondary"
            onClick={onOpenDetail}
            disabled={!Object.keys(scanById).length}
            title="查看站点明细、建议添加与单站目录"
          >
            查看详情
          </button>
        </div>
      </div>

      {!scanned && (
        <div className="observe-hint scan-hint">
          点「扫描全部站点」用各家真实 Key 拉取可用模型列表；匿名 provider 也会参与扫描。
        </div>
      )}
    </div>
  );
}
