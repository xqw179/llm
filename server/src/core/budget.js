// 成本护栏：拿总账的 UTC 日桶（logs/usage-ledger.json 的 days）对「今日」「本月」
// 两个口径做预算判定。这里只做判定，不自己记账——口径必须和 usageLedger 同源，
// 否则面板显示的钱和触发拦截的钱会对不上。
//
// 设计取舍：
// - 限额 0 / 缺失 = 不限。默认全 0，也就是装好之后什么都不拦。
// - 默认只告警（enforce:false）。本地个人网关一旦硬拦就把自己锁死了，而成本本身
//   是估算值（网关只对配了 cost_usd 的通道计价，订阅/免费通道记 0），拿估算值做
//   硬性拦截必须由用户显式选择。
// - 超限判定用 >=：花到限额就算到顶，不留「再花一点」的缝。
// - 日/月任一超限即超限，reason 记第一个命中的口径，便于前端说清楚为什么被拦。

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

function utcDayKey(now) {
  return new Date(now).toISOString().slice(0, 10);
}

function limitOf(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

// days 可以是数组，也可以是 ledger.days 的 values() 迭代器——
// 调用方在热路径上不必为了判定再展开一次数组。
export function summarizeBudget(days, budget = {}, now = Date.now()) {
  const dailyLimit = limitOf(budget?.daily_usd);
  const monthlyLimit = limitOf(budget?.monthly_usd);
  const today = utcDayKey(now);
  const month = today.slice(0, 7);
  let dailySpent = 0;
  let monthlySpent = 0;
  for (const d of days ?? []) {
    const date = String(d?.date || '');
    if (!DAY_RE.test(date)) continue;
    // cost_usd 可能被手改配置写成字符串，统一按数字累加
    const cost = Number(d?.cost_usd);
    if (!Number.isFinite(cost) || cost < 0) continue;
    if (date === today) dailySpent += cost;
    if (date.slice(0, 7) === month) monthlySpent += cost;
  }
  const dailyExceeded = dailyLimit > 0 && dailySpent >= dailyLimit;
  const monthlyExceeded = monthlyLimit > 0 && monthlySpent >= monthlyLimit;
  const exceeded = dailyExceeded || monthlyExceeded;
  // 两个口径同时超限时优先报日预算：日预算更贴近「今天已经花完了」的直觉
  const reason = dailyExceeded ? 'daily' : monthlyExceeded ? 'monthly' : null;
  return {
    today,
    month,
    daily: {
      limit_usd: dailyLimit,
      spent_usd: dailySpent,
      remaining_usd: dailyLimit > 0 ? Math.max(0, dailyLimit - dailySpent) : null,
      // 用于进度条；未设预算时为 null，前端显示「未设预算」而不是 0%
      ratio: dailyLimit > 0 ? dailySpent / dailyLimit : null,
      exceeded: dailyExceeded,
    },
    monthly: {
      limit_usd: monthlyLimit,
      spent_usd: monthlySpent,
      remaining_usd: monthlyLimit > 0 ? Math.max(0, monthlyLimit - monthlySpent) : null,
      ratio: monthlyLimit > 0 ? monthlySpent / monthlyLimit : null,
      exceeded: monthlyExceeded,
    },
    exceeded,
    reason,
    // 只有「超限 + 显式开启 enforce」才真的拒绝请求
    enforce: budget?.enforce === true,
    blocked: exceeded && budget?.enforce === true,
  };
}

// 请求侧判定：返回 null 表示放行，否则返回要回给客户端的错误体。
// 独立成函数是为了让 handler 里的分支只有一行，也方便单测直接断言文案。
export function budgetBlockError(state, model) {
  if (!state?.blocked) return null;
  const scope = state.reason === 'monthly' ? '本月' : '今日';
  const bucket = state.reason === 'monthly' ? state.monthly : state.daily;
  const spent = Number(bucket.spent_usd || 0).toFixed(4);
  const limit = Number(bucket.limit_usd || 0).toFixed(2);
  return {
    type: 'budget_exceeded',
    message: `${scope}成本已达 $${spent}，超过预算 $${limit}，网关已停止转发（模型 "${model}"）。请调高 gateway.budget 或设置 enforce=false 只告警。`,
    reason: state.reason,
    spent_usd: bucket.spent_usd,
    limit_usd: bucket.limit_usd,
    scope: state.reason === 'monthly' ? 'monthly' : 'daily',
  };
}
