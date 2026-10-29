import { useEffect, useRef, useState } from 'react';
import { useFocusTrap } from './useFocusTrap.js';

let enqueue = null;

export function confirmAction(opts = {}) {
  return new Promise((resolve) => {
    if (!enqueue) {
      // 宿主没挂载时，以前是静默 resolve(false)：调用方以为用户点了「取消」，
      // 实际是被吞掉，删除按钮看上去"没反应"。至少留下可排查的痕迹。
      console.error('confirmAction: ConfirmDialogHost 未挂载，确认请求被丢弃', opts?.title || '');
      resolve(false);
      return;
    }
    enqueue(opts, resolve);
  });
}

export default function ConfirmDialogHost() {
  const [req, setReq] = useState(null);
  const queueRef = useRef([]);
  const currentRef = useRef(null);
  const confirmBtnRef = useRef(null);
  const cardRef = useRef(null);
  useFocusTrap(cardRef, Boolean(req));

  useEffect(() => {
    enqueue = (opts, resolve) => {
      queueRef.current.push({ ...opts, resolve });
      pump();
    };
    function pump() {
      if (currentRef.current || queueRef.current.length === 0) return;
      currentRef.current = queueRef.current.shift();
      setReq(currentRef.current);
    }
    return () => { enqueue = null; };
  }, []);

  function finish(ok) {
    const r = currentRef.current;
    if (!r) return;
    currentRef.current = null;
    r.resolve(ok);
    const next = queueRef.current.shift() || null;
    currentRef.current = next;
    setReq(next);
  }

  useEffect(() => {
    if (!req) return undefined;
    const t = requestAnimationFrame(() => confirmBtnRef.current?.focus());
    const onKey = (e) => { if (e.key === 'Escape') finish(false); };
    window.addEventListener('keydown', onKey);
    return () => { cancelAnimationFrame(t); window.removeEventListener('keydown', onKey); };
  }, [req]);

  if (!req) return null;
  return (
    // confirm-backdrop：确认框可能被从某个弹窗里唤起（例如扫描结果弹窗里点「添加」），
    // 两者都用 .modal-backdrop 的 z-index:100 时，比的是 DOM 顺序，页面内容后来居上
    // 就把确认框盖住了。确认框必须是最高层。
    <div className="modal-backdrop confirm-backdrop" onClick={() => finish(false)}>
      <div
        ref={cardRef}
        className="modal-card confirm-card"
        role="alertdialog"
        aria-modal="true"
        aria-label={req.title || '确认操作'}
        tabIndex={-1}
        onClick={(e) => e.stopPropagation()}
      >
        <h3 className="modal-title">{req.title || '确认操作'}</h3>
        <div className="confirm-message">{req.message}</div>
        <div className="row confirm-actions">
          <button
            ref={confirmBtnRef}
            className={req.danger ? 'btn danger' : 'btn'}
            onClick={() => finish(true)}
          >
            {req.confirmText || '确认'}
          </button>
          <button className="btn secondary" onClick={() => finish(false)}>{req.cancelText || '取消'}</button>
        </div>
      </div>
    </div>
  );
}
