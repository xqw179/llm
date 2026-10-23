// Agent2API 状态代理：把本地 Agent2API 网关（默认 http://127.0.0.1:3065）的
// 只读状态转成面板能直接消费的形状。
//
// ── 为什么放在网关侧而不是让浏览器直连 ────────────────────────
// 浏览器直连 http://127.0.0.1:3065 会撞两个问题：
//   1. CORS：Agent2API 的 API 没有为跨源面板开白名单；
//   2. 部署形态：面板可能跑在别的机器上（本项目的 host 是 0.0.0.0，
//      局域网/Tailscale 访问是既有能力），此时浏览器的 127.0.0.1 指的是
//      **用户自己的机器**，不是网关所在的那台。
// 因此由服务端代为拉取，面板只认本项目的 /api。
//
// ── 只读 ────────────────────────────────────────────────────
// 这里只做 GET 透传，不提供任何写操作。Agent2API 的账号增删、模型启停、
// 凭证导入都留在它自己的面板里 —— 那些操作涉及登录态与密钥，本项目不越权
// 代理，避免把一个只读状态页变成能改别人账号的入口。
//
// ── 超时与失败口径 ──────────────────────────────────────────
// 单次 4 秒足够本地回环往返；Agent2API 未启动时返回 200 + available:false
// 而不是 5xx —— 面板据此渲染「未连接」态，而不是把整页打成错误页。

const DEFAULT_BASE = 'http://127.0.0.1:3065';
const TIMEOUT_MS = 4000;

/** 从 provider 配置里推导 Agent2API 的根地址（去掉末尾的 /v1）。 */
export function resolveAgent2ApiBase(cfg) {
  const provider = (cfg?.providers || []).find((item) => item?.id === 'agent2api');
  const raw = provider?.base_url || DEFAULT_BASE;
  return String(raw).replace(/\/+$/, '').replace(/\/v1$/, '');
}

async function getJson(base, path) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(`${base}${path}`, {
      headers: { Accept: 'application/json' },
      signal: controller.signal,
    });
    if (!res.ok) return { ok: false, status: res.status };
    return { ok: true, status: res.status, body: await res.json() };
  } catch (error) {
    return { ok: false, error: error?.name === 'AbortError' ? 'timeout' : (error?.message || 'unreachable') };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 汇总面板需要的一份快照。
 * 各子请求并发，任一失败只让对应字段为 null，不影响其它字段。
 */
export async function collectSnapshot(cfg) {
  const base = resolveAgent2ApiBase(cfg);
  const [health, models, accounts, stats, checkin] = await Promise.all([
    getJson(base, '/health'),
    getJson(base, '/v1/models'),
    getJson(base, '/api/accounts'),
    getJson(base, '/api/stats/summary'),
    getJson(base, '/api/checkin/status'),
  ]);

  const reachable = health.ok || models.ok || accounts.ok || stats.ok;
  if (!reachable) {
    return {
      available: false,
      base,
      reason: health.error || 'unreachable',
    };
  }

  const h = health.body || {};
  const login = h.login || {};
  const modelList = (models.body?.data || []).map((item) => item?.id).filter(Boolean);
  const accountList = (accounts.body?.data?.accounts || []).map((item) => ({
    id: item?.id,
    name: item?.displayName,
    enabled: item?.enabled !== false,
    available: item?.available !== false,
    edition: item?.editionLabel || item?.edition || null,
    expiresAt: item?.expiresAt ?? null,
    checkinAt: item?.checkinAt ?? null,
    limiters: item?.limiters ?? null,
  }));

  // 签到状态：上游把真正的进度放在 raw 里（today_checked_in / streak_days），
  // 顶层 continuousDays 在 WorkBuddy 上是 null，不能只读顶层。
  const ci = checkin.body?.data || {};
  const raw = ci.raw || {};

  return {
    available: true,
    base,
    status: h.status ?? null,
    product: h.product ?? null,
    loggedIn: Boolean(login.loggedIn),
    accountName: login.nickname || null,
    accountType: login.accountType || null,
    tokenExpiresAt: h.tokenExpiresAt ?? login.tokenExpiresAt ?? null,
    canRefresh: Boolean(h.canRefresh ?? login.canRefresh),
    // models 是上游声明的总数；exposed 是真正对 /v1 开放的那几个
    declaredModels: typeof h.models === 'number' ? h.models : null,
    exposedModels: modelList,
    accounts: accountList,
    stats: stats.ok ? (stats.body?.data ?? null) : null,
    checkin: checkin.ok ? {
      available: true,
      active: raw.active !== false,
      activityName: raw.activity_name || null,
      todayCheckedIn: Boolean(raw.today_checked_in),
      todayCredit: raw.today_credit ?? null,
      dailyCredit: raw.daily_credit ?? null,
      streakDays: raw.streak_days ?? ci.continuousDays ?? null,
      season: raw.season ?? null,
      endTime: ci.endTime || raw.end_time || null,
      dates: Array.isArray(raw.checkin_dates) ? raw.checkin_dates : [],
    } : { available: false },
  };
}

/**
 * 触发一次手动签到。
 *
 * 与快照不同，这是**写操作**：它会用账号登录态向 WorkBuddy 上游发起领取请求。
 * 因此只在用户点按钮时调用，绝不在轮询里跑。
 *
 * 上游对「今天已签到」返回 409 + code=10001。那不是一个需要冒泡成红色的错误，
 * 而是幂等语义下的正常结果，所以转成 ok:false + alreadyCheckedIn:true 交给
 * 界面用中性提示呈现。
 */
export async function runCheckin(cfg) {
  const base = resolveAgent2ApiBase(cfg);
  const controller = new AbortController();
  // 签到要等上游响应，比读快照慢得多；30 秒覆盖绝大多数情况。
  const timer = setTimeout(() => controller.abort(), 30000);
  try {
    const res = await fetch(`${base}/api/checkin`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: '{}',
      signal: controller.signal,
    });
    let body = null;
    try {
      body = await res.json();
    } catch {
      body = null;
    }
    const code = body?.data?.code ?? null;
    const message = body?.data?.msg || body?.message || null;

    if (res.ok && body?.success !== false) {
      return { ok: true, alreadyCheckedIn: false, message: message || '签到成功' };
    }
    // 10001 = 今天已签到（实测口径，见 http.rs 的 /api/checkin）
    if (res.status === 409 || code === 10001) {
      return { ok: false, alreadyCheckedIn: true, message: message || '今天已签到' };
    }
    return { ok: false, alreadyCheckedIn: false, message: message || `HTTP ${res.status}` };
  } catch (error) {
    return {
      ok: false,
      alreadyCheckedIn: false,
      message: error?.name === 'AbortError' ? '请求超时' : (error?.message || 'unreachable'),
    };
  } finally {
    clearTimeout(timer);
  }
}
