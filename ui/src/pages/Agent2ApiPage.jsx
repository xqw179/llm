import { useCallback, useEffect, useState } from 'react';
import { api } from '../api.js';

// Agent2API 状态页：把本地 Agent2API 网关（复用 WorkBuddy 等桌面客户端登录态
// 的那个 Rust 网关）的账号、模型与用量镜像到本面板。
//
// ── 为什么只读 ──────────────────────────────────────────────
// 账号的登录/刷新、模型启停、凭证导入都在 Agent2API 自己的面板里做。那些操作
// 涉及登录态与密钥，本项目不越权代理；这一页只回答「它现在活着吗、挂着谁、
// 开了哪些模型、用量多少」。
//
// ── 未连接是常态而非故障 ────────────────────────────────────
// Agent2API 是可选的本地伴生服务，没起的时候这一页显示「未连接」并给出基址，
// 不当作错误。因此服务端返回 200 + available:false，这里也不弹红。

function fmtTime(ms) {
  if (!ms) return '—';
  const d = new Date(Number(ms));
  return Number.isNaN(d.getTime()) ? '—' : d.toLocaleString();
}

function fmtNum(n) {
  if (!Number.isFinite(Number(n))) return '—';
  const v = Number(n);
  if (v >= 1e6) return `${(v / 1e6).toFixed(2)}M`;
  if (v >= 1e3) return `${(v / 1e3).toFixed(1)}k`;
  return String(v);
}

function fmtPct(v) {
  return Number.isFinite(Number(v)) ? `${(Number(v) * 100).toFixed(1)}%` : '—';
}

// 到期时间用「还剩多久」比绝对时间更好判断要不要处理
function expiryHint(ms) {
  if (!ms) return null;
  const left = Number(ms) - Date.now();
  if (!Number.isFinite(left)) return null;
  if (left <= 0) return { tone: 'err', text: '已过期' };
  const days = Math.floor(left / 86400000);
  const hours = Math.floor((left % 86400000) / 3600000);
  if (days >= 1) return { tone: days <= 3 ? 'warn' : 'ok', text: `还剩 ${days} 天` };
  return { tone: hours <= 6 ? 'warn' : 'ok', text: `还剩 ${hours} 小时` };
}

export default function Agent2ApiPage() {
  const [snap, setSnap] = useState(null);
  const [error, setError] = useState(null);
  const [loading, setLoading] = useState(true);
  // 签到进行中：按钮要禁用，避免连点触发多次上游请求
  const [checking, setChecking] = useState(false);
  const [checkinNote, setCheckinNote] = useState(null);

  const load = useCallback(async () => {
    try {
      setSnap(await api.agent2api());
      setError(null);
    } catch (err) {
      setError(err?.message || String(err));
    } finally {
      setLoading(false);
    }
  }, []);

  // 手动签到：唯一会改动 Agent2API 状态的操作。成功后重新拉一次快照，
  // 让「今天已签到」和连续天数立刻反映出来。
  const doCheckin = useCallback(async () => {
    setChecking(true);
    setCheckinNote(null);
    try {
      const result = await api.agent2apiCheckin();
      if (result?.ok) {
        setCheckinNote({ tone: 'ok', text: result.message || '签到成功' });
      } else if (result?.alreadyCheckedIn) {
        setCheckinNote({ tone: 'muted', text: result.message || '今天已签到' });
      } else {
        setCheckinNote({ tone: 'err', text: result?.message || '签到失败' });
      }
      await load();
    } catch (err) {
      setCheckinNote({ tone: 'err', text: err?.message || String(err) });
    } finally {
      setChecking(false);
    }
  }, [load]);

  useEffect(() => {
    load();
    // 与日志页同一口径：页面不可见时不轮询，切回来立刻补一次。
    let timer = null;
    const tick = () => {
      if (document.hidden) return;
      load();
    };
    const start = () => {
      if (timer) clearInterval(timer);
      timer = setInterval(tick, 10000);
    };
    const onVisible = () => {
      if (!document.hidden) load();
    };
    document.addEventListener('visibilitychange', onVisible);
    start();
    return () => {
      if (timer) clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [load]);

  if (loading) {
    return <div className="page"><p className="muted">正在读取 Agent2API 状态…</p></div>;
  }

  if (error) {
    return (
      <div className="page">
        <h2>Agent2API</h2>
        <p className="err">读取失败：{error}</p>
        <button type="button" onClick={load}>重试</button>
      </div>
    );
  }

  if (!snap?.available) {
    return (
      <div className="page">
        <h2>Agent2API</h2>
        <p className="muted">
          未连接。基址 <code>{snap?.base || '—'}</code>
          {snap?.reason ? `（${snap.reason}）` : ''}
        </p>
        <p className="muted">
          它在 Electron/Tauri 桌面端里随应用启动；没启动或端口被占时这一页就是这个样子，
          agent2api provider 的路由此时会失败。
        </p>
        <button type="button" onClick={load}>重新检测</button>
      </div>
    );
  }

  const stats = snap.stats || {};
  const totals = (stats.accounts || []).reduce(
    (acc, item) => ({
      requests: acc.requests + (item.requests || 0),
      success: acc.success + (item.success || 0),
      tokens: acc.tokens + (item.totalTokens || 0),
    }),
    { requests: 0, success: 0, tokens: 0 },
  );
  const cacheRate = stats.cacheRates?.last24h?.rate;

  return (
    <div className="page">
      <h2>Agent2API</h2>
      <p className="muted">
        本地登录态网关 · <code>{snap.base}</code>
      </p>

      <div className="card-grid" style={{ display: 'flex', gap: 12, flexWrap: 'wrap', margin: '12px 0' }}>
        <div className="card" style={{ padding: 12, minWidth: 150 }}>
          <div className="muted">状态</div>
          <div><span className={`badge ${snap.loggedIn ? 'ok' : 'err'}`}>{snap.status || (snap.loggedIn ? 'ok' : '未登录')}</span></div>
        </div>
        <div className="card" style={{ padding: 12, minWidth: 150 }}>
          <div className="muted">账号</div>
          <div>{snap.accountName || '—'}{snap.accountType ? ` · ${snap.accountType}` : ''}</div>
        </div>
        <div className="card" style={{ padding: 12, minWidth: 150 }}>
          <div className="muted">模型</div>
          <div>开放 {snap.exposedModels?.length ?? 0} / 声明 {snap.declaredModels ?? '—'}</div>
        </div>
        <div className="card" style={{ padding: 12, minWidth: 150 }}>
          <div className="muted">请求 / 成功</div>
          <div>{fmtNum(totals.requests)} / {fmtNum(totals.success)}</div>
        </div>
        <div className="card" style={{ padding: 12, minWidth: 150 }}>
          <div className="muted">Token（24h 缓存命中）</div>
          <div>{fmtNum(totals.tokens)} · {fmtPct(cacheRate)}</div>
        </div>
      </div>

      <h3>签到</h3>
      {snap.checkin?.available ? (
        <>
          <div className="card-grid" style={{ display: 'flex', gap: 12, flexWrap: 'wrap', margin: '12px 0' }}>
            <div className="card" style={{ padding: 12, minWidth: 150 }}>
              <div className="muted">今天</div>
              <div>
                <span className={`badge ${snap.checkin.todayCheckedIn ? 'ok' : 'warn'}`}>
                  {snap.checkin.todayCheckedIn ? '已签到' : '未签到'}
                </span>
              </div>
            </div>
            <div className="card" style={{ padding: 12, minWidth: 150 }}>
              <div className="muted">连续签到</div>
              <div>{snap.checkin.streakDays ?? '—'} 天</div>
            </div>
            <div className="card" style={{ padding: 12, minWidth: 150 }}>
              <div className="muted">单日积分</div>
              <div>{snap.checkin.dailyCredit ?? '—'}</div>
            </div>
            <div className="card" style={{ padding: 12, minWidth: 150 }}>
              <div className="muted">活动</div>
              <div>{snap.checkin.activityName || '—'}{snap.checkin.season ? ` · S${snap.checkin.season}` : ''}</div>
            </div>
          </div>
          <p className="muted">
            活动截止 {snap.checkin.endTime || '—'}
            {snap.checkin.dates?.length ? ` · 最近签到：${snap.checkin.dates.slice(0, 5).join('、')}` : ''}
          </p>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <button
              type="button"
              onClick={doCheckin}
              disabled={checking || snap.checkin.todayCheckedIn}
              title={snap.checkin.todayCheckedIn ? '今天已经签到过了' : '向上游领取今日积分'}
            >
              {checking ? '签到中…' : '立即签到'}
            </button>
            {checkinNote ? <span className={`badge ${checkinNote.tone}`}>{checkinNote.text}</span> : null}
          </div>
          <p className="muted" style={{ marginTop: 8 }}>
            签到会用账号登录态向 WorkBuddy 上游发起领取请求。今天已签到时上游返回
            「今天已签到」，属正常结果，不重复计分。
          </p>
        </>
      ) : (
        <p className="muted">读不到签到状态（Agent2API 未登录或该平台没有签到活动）。</p>
      )}

      <h3>凭证</h3>
      <table>
        <tbody>
          <tr>
            <th>到期时间</th>
            <td>
              {fmtTime(snap.tokenExpiresAt)}
              {(() => {
                const hint = expiryHint(snap.tokenExpiresAt);
                return hint ? <> · <span className={`badge ${hint.tone}`}>{hint.text}</span></> : null;
              })()}
            </td>
          </tr>
          <tr>
            <th>可自动续期</th>
            <td>{snap.canRefresh ? '是' : '否'}</td>
          </tr>
        </tbody>
      </table>

      <h3>账号</h3>
      {snap.accounts?.length ? (
        <table>
          <thead>
            <tr>
              <th>名称</th>
              <th>版本</th>
              <th>启用</th>
              <th>可用</th>
              <th>到期</th>
            </tr>
          </thead>
          <tbody>
            {snap.accounts.map((item) => {
              const hint = expiryHint(item.expiresAt);
              return (
                <tr key={item.id}>
                  <td>{item.name || item.id}</td>
                  <td>{item.edition || '—'}</td>
                  <td><span className={`badge ${item.enabled ? 'ok' : 'muted'}`}>{item.enabled ? '是' : '否'}</span></td>
                  <td><span className={`badge ${item.available ? 'ok' : 'err'}`}>{item.available ? '正常' : '异常'}</span></td>
                  <td>{fmtTime(item.expiresAt)}{hint ? <> · <span className={`badge ${hint.tone}`}>{hint.text}</span></> : null}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      ) : (
        <p className="muted">没有账号。到 Agent2API 自己的面板里添加一个。</p>
      )}

      <h3>对 /v1 开放的模型</h3>
      {snap.exposedModels?.length ? (
        <p>
          {snap.exposedModels.map((id) => (
            <code key={id} style={{ marginRight: 8 }}>{id}</code>
          ))}
        </p>
      ) : (
        <p className="muted">没有开放任何模型。</p>
      )}

      <p className="muted" style={{ marginTop: 16 }}>
        除「立即签到」外，这一页只读。添加账号、启停模型、刷新凭证请到 Agent2API
        自己的桌面面板里操作。
      </p>

      <button type="button" onClick={load}>刷新</button>
    </div>
  );
}
