import { formatCost } from '../../tokenUsage.js';

// 预算金额统一两位小数：这里出现的都是 0.01 以上的数，`超出 $0.4` 挨着
// `$2.40` 会显得随意。只有真的配了小于一分钱的预算才退回 formatCost 保有效位。
function money(n) {
  const v = Number(n) || 0;
  if (v !== 0 && Math.abs(v) < 0.01) return formatCost(v);
  return `$${v.toFixed(2)}`;
}

// 成本护栏进度卡：把「今天/本月已经花了多少、离预算还有多远」摆在用量页最上面。
// 数据来自 /api/budget —— 和请求侧 402 判定共用同一个 summarizeBudget，
// 面板上说"还剩多少"和实际会不会被拦必须永远一致。
//
// 三种状态各有各的说法：
//   未设预算 → 说明能去哪设，不要画一条永远 0% 的进度条忽悠人
//   超限 + 拦截中 → 红，明说请求已经被拒
//   超限 + 仅告警 → 黄，明说还在放行（默认行为，最容易被误读成"没生效"）
export default function BudgetCard({ budget }) {
  if (!budget) {
    return (
      <div className="card compact" data-testid="budget-card">
        <div className="budget-head">
          <span className="budget-title">成本护栏</span>
          <span className="observe-hint">读取中…</span>
        </div>
      </div>
    );
  }

  const buckets = [
    { key: 'daily', label: '今日', scope: budget.daily },
    { key: 'monthly', label: '本月', scope: budget.monthly },
  ];
  const configured = buckets.some((b) => b.scope.limit_usd > 0);

  return (
    <div className="card compact" data-testid="budget-card">
      <div className="budget-head">
        <span className="budget-title">成本护栏</span>
        {!configured && (
          <span className="observe-hint">
            未设预算 · 到设置页「成本护栏」填每日/每月上限后开始统计
          </span>
        )}
        {configured && budget.exceeded && (
          <span className={`badge ${budget.enforce ? 'err' : 'warn'}`}>
            {budget.enforce ? '已超限 · 请求被拦截' : '已超限 · 仅告警'}
          </span>
        )}
        {configured && budget.estimated && (
          <span className="observe-hint" title="日桶里有旧版迁移出来的估算值，花费数字仅供参考">
            含历史估算
          </span>
        )}
      </div>

      {configured && (
        <div className="budget-rows">
          {buckets.filter((b) => b.scope.limit_usd > 0).map(({ key, label, scope }) => {
            // 进度条封顶 100%，超支部分用文案表达——条子冲出容器只会变成噪音
            const pct = Math.min(100, Math.max(0, (scope.ratio ?? 0) * 100));
            const tone = scope.exceeded ? (budget.enforce ? 'err' : 'warn')
              : pct >= 80 ? 'warn' : 'ok';
            return (
              <div className="budget-row" key={key}>
                <span className="budget-label">{label}</span>
                <span className="budget-bar" role="img" aria-label={`${label}预算已用 ${pct.toFixed(0)}%`}>
                  <span className={`budget-bar-fill tone-${tone}`} style={{ width: `${pct}%` }} />
                </span>
                <span className="budget-num">
                  {money(scope.spent_usd)}
                  <span className="budget-sep"> / </span>
                  {money(scope.limit_usd)}
                </span>
                <span className="budget-rest">
                  {scope.exceeded
                    ? `超出 ${money(scope.spent_usd - scope.limit_usd)}`
                    : `剩 ${money(scope.remaining_usd)}`}
                </span>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
