import { useEffect, useState } from 'react';

// 轻量全局 toast：模块级 pub/sub，任何地方 import { toast } 直接发，
// App 顶层挂一个 <ToastHost/> 负责渲染。
//   ok   类 5 秒自动消失（成功提示不该常驻误导下一次操作）；
//   warn 类同样自动消失，但停留更久、配色是警告色：用于「保存成功但没完全
//        按预期生效」这类必须被看见、又不该像报错一样常驻的情形；
//   err 类常驻直到手动关闭（失败原因用户得有机会看全）。
// 相同 (kind, message) 的 toast 同时只保留一条：轮询页每 5 秒重试失败
// 时不能让右上角堆满一模一样的报错。action 预留给「可撤销」类操作
// （如路由行移除后一键恢复），点了 action 顺带关掉这条。

const listeners = new Set();
let seq = 0;

function dismiss(id) {
  for (const fn of listeners) fn({ type: 'remove', id });
}

export function toast(message, kind = 'ok', { action = null, duration = 5000 } = {}) {
  const item = { id: ++seq, message, kind, action };
  for (const fn of listeners) fn({ type: 'add', item });
  if (kind !== 'err') {
    setTimeout(() => dismiss(item.id), duration);
  }
  return item.id;
}

toast.ok = (message, opts) => toast(message, 'ok', opts);
toast.warn = (message, opts) => toast(message, 'warn', { duration: 9000, ...opts });
toast.err = (message, opts) => toast(message, 'err', opts);

export default function ToastHost() {
  const [items, setItems] = useState([]);
  useEffect(() => {
    const onEvent = (e) => {
      if (e.type === 'add') {
        setItems((prev) => {
          if (prev.some((t) => t.kind === e.item.kind && t.message === e.item.message)) return prev;
          return [...prev.slice(-4), e.item]; // 最多同屏 5 条，防异常场景刷屏
        });
      } else {
        setItems((prev) => prev.filter((t) => t.id !== e.id));
      }
    };
    listeners.add(onEvent);
    return () => listeners.delete(onEvent);
  }, []);

  if (items.length === 0) return null;
  return (
    <div className="toast-stack">
      {items.map((t) => (
        <div key={t.id} className={`toast ${t.kind}`}>
          <span className="toast-msg">{t.message}</span>
          {t.action && (
            <button
              type="button"
              className="toast-action"
              onClick={() => { t.action.onClick(); dismiss(t.id); }}
            >
              {t.action.label}
            </button>
          )}
          <button type="button" className="toast-close" aria-label="关闭提示" onClick={() => dismiss(t.id)}>✕</button>
        </div>
      ))}
    </div>
  );
}
