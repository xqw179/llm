// 模型可信度分布条：把 model_trust 的三级信任铺成一条水平堆叠条。
// 首页最该回答的是「我的配置有多少真正跑过」，纯数字 chips 看不出比例，
// 堆叠条一眼分清已验证 / 上游声明 / 仅注册的占比。
//
// 数据全部来自 /api/catalog 的 model_trust，不新增接口。
export default function TrustBar({ trust = [] }) {
  const total = trust.length;
  // recent_failure 是独立标记（任何级别都可能有），单独计数提示风险
  const withFailure = trust.filter((t) => t.recent_failure).length;
  const buckets = [
    { key: 'verified', label: '已验证', className: 'ok' },
    { key: 'declared', label: '上游声明', className: 'warn' },
    { key: 'registered', label: '仅注册', className: 'muted' },
  ];
  const counts = buckets.map((b) => ({
    ...b,
    count: trust.filter((t) => t.trust_level === b.key).length,
  }));

  if (total === 0) {
    return <div className="trustbar-empty">还没有模型记录</div>;
  }

  return (
    <div className="trustbar">
      <div className="trustbar-track" role="img" aria-label={`模型可信度：${counts.map((c) => `${c.label} ${c.count}`).join('，')}`}>
        {counts.map((c) => c.count > 0 && (
          <div
            key={c.key}
            className={`trustbar-seg trustbar-seg--${c.className}`}
            style={{ width: `${(c.count / total) * 100}%` }}
            title={`${c.label}：${c.count} 个（${Math.round((c.count / total) * 100)}%）`}
          />
        ))}
      </div>
      <div className="trustbar-legend">
        {counts.map((c) => (
          <span key={c.key} className="trustbar-legend-item">
            <span className={`trustbar-dot trustbar-dot--${c.className}`} />
            {c.label}
            <b>{c.count}</b>
          </span>
        ))}
        {withFailure > 0 && (
          <span className="trustbar-legend-item trustbar-legend-fail">
            最近失败<b>{withFailure}</b>
          </span>
        )}
      </div>
    </div>
  );
}
