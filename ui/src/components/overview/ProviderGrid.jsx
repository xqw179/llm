// Provider 状态网格：把运行状态卡里的 provider 文字列表改成网格卡片。
// 纯文字列表看不出「谁扫描过、谁有并发在跑」；网格里每张卡同屏可比，
// 扫描结果、路由数、实时并发都在一格内。
//
// provider_status 来自 /api/catalog；concurrency 来自 overview.runtime。
export default function ProviderGrid({ providers = [], concurrency = {} }) {
  if (providers.length === 0) {
    return <span className="empty-state">暂无 Provider 或管理接口不可用。</span>;
  }
  return (
    <div className="provider-grid">
      {providers.map((p) => {
        const catalog = p.catalog;
        const dotClass = !p.enabled
          ? 'unknown'
          : catalog?.status === 'ok' ? 'ok'
            : catalog?.status === 'error' ? 'cooling' : 'unknown';
        const inFlight = Number(concurrency?.providers?.[p.id] || 0);
        return (
          <div key={p.id} className={`provider-grid-card${p.enabled ? '' : ' provider-grid-card--off'}`}>
            <div className="provider-grid-head">
              <span className={`dot ${dotClass}`} />
              <span className="provider-grid-name">{p.name}</span>
              {!p.enabled && <span className="badge muted">未启用</span>}
            </div>
            <code className="provider-grid-id">{p.id}</code>
            <div className="provider-grid-meta">
              <span title="该 provider 的路由条目数">
                路由 <b>{p.route_count}</b>
              </span>
              {catalog?.status === 'ok' && (
                <span title="最近扫描得到的上游模型数">
                  上游 <b>{catalog.models.length}</b>
                </span>
              )}
              {inFlight > 0 && (
                <span className="provider-grid-concurrent" title="正在处理的请求数">
                  并发 <b>{inFlight}</b>
                </span>
              )}
            </div>
            {catalog?.status === 'error' && (
              <div className="provider-grid-error" title={catalog.error || '扫描失败'}>
                扫描失败：{(catalog.error || '未知错误').slice(0, 40)}
              </div>
            )}
            {catalog?.status !== 'ok' && catalog?.status !== 'error' && p.enabled && (
              <div className="provider-grid-hint">尚未扫描</div>
            )}
          </div>
        );
      })}
    </div>
  );
}
