import { useEffect, useState } from 'react';
import { computePopoverPosition } from '../popoverPosition.js';

// ⋯ 操作菜单：包裹 <details> + popover，处理三件纯 CSS 做不到的事：
// 1. 不被祖先裁切。站点卡是 `overflow: hidden`（圆角裁切），provider 表格
//    在窄屏是 `overflow-x: auto`，两者都会把 absolute 定位的菜单切掉一截，
//    而「删除」正好在菜单最后一项——于是用户点开菜单看不到删除按钮。改用
//    position: fixed + 按触发按钮矩形写坐标，跳出所有祖先的裁切盒。
// 2. 视口空间不足时自动向上翻转、左右夹进视口，超高时内部滚动。
// 3. 同时只开一个菜单（原生 details 互不感知，叠在一起）。
//
// 几何计算在 popoverPosition.js 里（纯函数，有单测）；这里只负责测量与订阅。
// popover 内容按需渲染，effect 首跑时 ref 常常还是 null，这里用 ref
// 回调把挂载时机转成状态，popover 出现后 effect 才会注册 observer。

let lastOpened = null;

export default function PopoverMenu({ summaryAriaLabel, children, className = '' }) {
  const [popEl, setPopEl] = useState(null);
  const [pos, setPos] = useState(null);

  useEffect(() => {
    const pop = popEl;
    if (!pop) return;
    const details = pop.closest('details');
    if (!details) return;
    const summary = details.querySelector('summary');
    if (!summary) return;

    const align = () => {
      if (!details.open) { setPos(null); return; }
      const b = summary.getBoundingClientRect();
      // 先清掉上次夹窄的 max-width 再量宽：窗口从窄拖宽后，残留的 inline
      // max-width 会让 offsetWidth 一直停在窄值，菜单再也回不到自然宽度。
      pop.style.removeProperty('max-width');
      // scrollHeight = 内容自然高度：设过 maxHeight 之后 offsetHeight 是被
      // 夹过的值，拿它判断上下翻转会在临界点上反复跳。
      const h = pop.scrollHeight || pop.offsetHeight;
      const w = pop.offsetWidth;
      if (!h || !w) return;
      const next = computePopoverPosition(
        { top: b.top, bottom: b.bottom, right: b.right },
        { width: w, height: h },
        { width: window.innerWidth, height: window.innerHeight },
      );
      if (next.maxWidth) pop.style.maxWidth = `${next.maxWidth}px`;
      else pop.style.removeProperty('max-width');
      setPos({ top: next.top, left: next.left, maxHeight: next.maxHeight });
    };

    align();
    const observer = new MutationObserver(align);
    observer.observe(details, { attributes: true, attributeFilter: ['open'] });
    // 菜单自己内部滚动时不该重算位置（否则 maxHeight 一变就抖）。
    const onScroll = (e) => { if (!pop.contains(e.target)) align(); };
    window.addEventListener('resize', align);
    window.addEventListener('scroll', onScroll, true);
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', align);
      window.removeEventListener('scroll', onScroll, true);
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

  // 坐标算出来之前先隐身：fixed 元素在拿到 top/left 前会停在原来的文档流位置，
  // 闪一帧再跳到正确位置比晚一帧出现更难看。
  const style = pos
    ? { top: `${pos.top}px`, left: `${pos.left}px`, maxHeight: `${pos.maxHeight}px` }
    : { top: 0, left: 0, visibility: 'hidden' };

  return (
    <details className="provider-menu" onToggle={onToggle}>
      <summary className="icon-btn" aria-label={summaryAriaLabel}>⋯</summary>
      <div
        ref={setPopEl}
        style={style}
        className={`provider-menu-popover${className ? ` ${className}` : ''}`}
      >
        {children}
      </div>
    </details>
  );
}
