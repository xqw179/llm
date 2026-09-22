import { useEffect, useRef, useState } from 'react';

// 浮层方向自动翻转：details 打开后测视口剩余空间，下方放不下就翻到上方。
// 纯 CSS 定位无法感知视口高度，固定方向在列表末行会把菜单顶出屏幕。
//
// popover 在「展开的模型」里按需渲染，effect 首次跑时 ref 常常还是 null
// （未展开 → popover 不在 DOM 里）。这里用 ref 回调把挂载时机转成状态，
// popover 出现后 effect 重跑，observer 才注册得上。
export function usePopoverFlip() {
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

  return { ref: setPopEl, flipUp };
}
