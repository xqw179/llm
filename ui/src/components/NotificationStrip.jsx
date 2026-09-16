import { useMemo, useState } from 'react';
import { detectBrokenProviders } from '../brokenProviders.js';

// 顶部通知条：合并凭据告警与 provider 故障两类信息。多条时折叠为一行摘要，
// 展开看全部——避免凭据告警 + 多个故障横幅 + toast 在顶部三层叠在一起。
// 凭据告警源自服务端配置状态，不可关闭；故障横幅维持按 provider 的会话级忽略。
export default function NotificationStrip({ security, logs, dismissed, onDismiss, onGoDetail }) {
  const [expanded, setExpanded] = useState(false);

  const credentialItems = useMemo(() => {
    const out = [];
    if (security?.local_api_key_is_default) out.push('请更换公开的 gateway.local_api_key。');
    if (security?.admin_api_key_is_default) out.push('请更换公开的 gateway.admin_api_key。');
    if (security?.admin_api_key_uses_local_fallback) out.push('管理端目前兼容复用 local_api_key，请配置独立 admin_api_key。');
    if (security?.admin_api_key_required_for_remote) out.push('当前是非回环监听且未配置 admin_api_key，管理功能已关闭；请先编辑 config/providers.json。');
    return out;
  }, [security]);

  const failureItems = useMemo(
    () => detectBrokenProviders(logs).filter((b) => !dismissed?.includes(b.provider_id)),
    [logs, dismissed],
  );

  const items = [
    ...credentialItems.map((text) => ({ kind: 'cred', text })),
    ...failureItems.map((b) => ({ kind: 'fail', provider_id: b.provider_id, consecutive: b.consecutive, model: b.model, lastError: b.lastError })),
  ];
  if (items.length === 0) return null;

  // 有故障时整体红色，否则凭据告警的琥珀色
  const hasFail = items.some((i) => i.kind === 'fail');
  const stripClass = hasFail ? 'alert err' : 'warning-inline';

  // 单条直接展开，多条默认折叠
  const showDetail = expanded || items.length === 1;

  return (
    <div className={`notif-strip ${stripClass}`} role="alert">
      {!showDetail && (
        <button
          className="notif-summary"
          aria-expanded={false}
          onClick={() => setExpanded(true)}
        >
          <span className="notif-icon">⚠</span>
          <span style={{ flex: 1 }}>
            {items.length} 条通知：
            {credentialItems.length > 0 && ` 凭据未安全配置${credentialItems.length > 1 ? `（${credentialItems.length} 项）` : ''}`}
            {hasFail && ` · ${failureItems.length} 个 provider 连续失败`}
          </span>
          <span className="notif-toggle">展开</span>
        </button>
      )}
      {showDetail && items.map((item) => (
        <div key={item.kind === 'cred' ? item.text : item.provider_id} className="notif-item">
          {item.kind === 'cred' ? (
            <>
              <span className="notif-icon">⚠</span>
              <span style={{ flex: 1 }}>网关凭据尚未安全配置。{item.text}</span>
            </>
          ) : (
            <>
              <span className="notif-icon" style={{ color: 'var(--err)' }}>✕</span>
              <span style={{ flex: 1 }}>
                <strong>{item.provider_id}</strong> 连续失败 {item.consecutive} 次（{item.model}
                {item.lastError ? ` · ${item.lastError}` : ''}），已按熔断阈值停止故障转移；请求会直接失败或走剩余候选
              </span>
              {onGoDetail && (
                <button className="btn secondary notif-action" onClick={() => onGoDetail(item.provider_id)}>
                  查看失败日志
                </button>
              )}
              <button
                className="btn secondary notif-action"
                title="本次会话内不再显示"
                onClick={() => onDismiss(item.provider_id)}
              >
                忽略
              </button>
            </>
          )}
        </div>
      ))}
      {showDetail && items.length > 1 && (
        <button className="notif-toggle-row" onClick={() => setExpanded(false)}>收起</button>
      )}
    </div>
  );
}
