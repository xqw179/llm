import { useMemo } from 'react';
import { detectBrokenProviders } from '../brokenProviders.js';

// 全局故障横幅：消费调用方已轮询的 logs（不新增请求），把「连续失败达到
// 熔断阈值」的 provider 顶成红色横幅。检测逻辑在 ../brokenProviders.js。
// dismissed 用 provider_id 列表记忆本次会话已关闭的横幅，切换页签不复发。
export default function FailureBanner({ logs, dismissed, onDismiss, onGoDetail }) {
  const broken = useMemo(() => detectBrokenProviders(logs), [logs]);
  const visible = broken.filter((b) => !dismissed?.includes(b.provider_id));
  if (visible.length === 0) return null;
  return (
    <>
      {visible.map((b) => (
        <div
          key={b.provider_id}
          className="alert err"
          role="alert"
          style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 8 }}
        >
          <span style={{ flex: 1 }}>
            <strong>{b.provider_id}</strong> 连续失败 {b.consecutive} 次（{b.model}
            {b.lastError ? ` · ${b.lastError}` : ''}），已按熔断阈值停止故障转移；请求会直接失败或走剩余候选
          </span>
          {onGoDetail && (
            <button className="btn secondary" style={{ fontSize: 12 }} onClick={() => onGoDetail(b.provider_id)}>
              查看失败日志
            </button>
          )}
          <button
            className="btn secondary"
            style={{ fontSize: 12 }}
            title="本次会话内不再显示"
            onClick={() => onDismiss(b.provider_id)}
          >
            ✕
          </button>
        </div>
      ))}
    </>
  );
}
