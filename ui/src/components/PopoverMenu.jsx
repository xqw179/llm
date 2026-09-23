import { useEffect, useState } from 'react';

// ⋯ 操作菜单：包裹 <details> + popover，处理两件纯 CSS 做不到的事：
// 1. 视口空间不足时自动向上翻转（列表末行的菜单会被顶出屏幕）
// 2. 同时只开一个菜单（原生 details 互不感知，叠在一起）
//
// popover 内容按需渲染，effect 首跑时 ref 常常还是 null，这里用 ref
// 回调把挂载时机转成状态，popover 出现后 effect 才会注册 observer。

let lastOpened = null;

export default function PopoverMenu({ summaryAriaLabel, children, className = '' }) {
  const [popEl, setPopEl] = useState(null);
  const [flipUp, setFlipUp] = useState(false);

  useEffect(() => {
    const pop = popEl;
    if (!pop) return;
    const details = pop.closest('details');
    if (!details) return;

    const align = () => {
      // 忽略隐藏中的浮层，测不到真实高度
      if (!details.open) return;
      const b = pop.getBoundingClientRect();
      if (b.height === 0) return;
      setFlipUp(b.bottom > window.innerHeight);
    };

    align();
    const observer = new MutationObserver(align);
    observer.observe(details, { attributes: true, attributeFilter: ['open'] });
    window.addEventListener('resize', align);
    window.addEventListener('scroll', align, true);
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', align);
      window.removeEventListener('scroll', align, true);
    };
  }, [popEl]);

  function onToggle(e) {
    if (e.currentTarget.open) {
      // 关掉上一个打开的菜单，避免两个 popover 叠在一起
      if (lastOpened && lastOpened !== e.currentTarget) lastOpened.removeAttribute('open');
      lastOpened = e.currentTarget;
    } else if (lastOpened === e.currentTarget) {
      lastOpened = null;
    }
  }

  // 外部通过 removeAttribute('open') 关菜单（如 ProvidersPage 的 action 回调）
  // 时不会触发 onToggle，这里监听子树变动同步引用，避免 lastOpened 指向已关闭的菜单
  useEffect(() => {
    const pop = popEl;
    if (!pop) return;
    const details = pop.closest('details');
    if (!details) return;
    const observer = new MutationObserver(() => {
      if (!details.open && lastOpened === details) lastOpened = null;
    });
    observer.observe(details, { attributes: true, attributeFilter: ['open'] });
    return () => observer.disconnect();
  }, [popEl]);

  return (
    <details className="provider-menu" onToggle={onToggle}>
      <summary className="icon-btn" aria-label={summaryAriaLabel}>⋯</summary>
      <div ref={setPopEl} className={`provider-menu-popover${className ? ` ${className}` : ''}${flipUp ? ' flip-up' : ''}`}>
        {children}
      </div>
    </details>
  );
}
