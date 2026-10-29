// 浮层定位的纯函数部分：给「触发按钮的矩形 + 浮层尺寸 + 视口尺寸」算 top/left
// 与 maxHeight。抽出来是为了能脱离 DOM 直接测——这段逻辑曾经因为拿 offsetHeight
// 判断翻转，在临界点上反复跳，纯靠肉眼很难发现。

export const POPOVER_EDGE = 8; // 与视口边缘的最小留白
export const POPOVER_GAP = 4; // 与触发按钮的间距
export const POPOVER_MIN_HEIGHT = 80; // 上方/下方都极窄时至少留这么高，超出靠内部滚动

/**
 * @param {{top:number,bottom:number,right:number}} anchor 触发按钮的 getBoundingClientRect
 * @param {{width:number,height:number}} size 浮层的自然尺寸（width=offsetWidth, height=scrollHeight）
 * @param {{width:number,height:number}} viewport 视口尺寸
 * @returns {{top:number,left:number,maxHeight:number,maxWidth:number|null}}
 *   maxWidth 为 null 表示不需要夹窄。
 */
export function computePopoverPosition(anchor, size, viewport) {
  const { width: vw, height: vh } = viewport;
  const { width: w, height: h } = size;

  const availBelow = vh - anchor.bottom - POPOVER_GAP - POPOVER_EDGE;
  const availAbove = anchor.top - POPOVER_GAP - POPOVER_EDGE;
  // 下方放不下且上方更宽裕才翻上去：否则在屏幕中部的短菜单会莫名跑到按钮上面。
  const placeUp = h > availBelow && availAbove > availBelow;
  const avail = Math.max(POPOVER_MIN_HEIGHT, placeUp ? availAbove : availBelow);
  const maxHeight = Math.min(h, avail);
  // 翻转时用 maxHeight（实际渲染高度）反推 top，而不是用自然高度：否则菜单
  // 被 maxHeight 夹短之后会悬在离按钮很远的地方。
  const top = placeUp
    ? Math.max(POPOVER_EDGE, anchor.top - POPOVER_GAP - maxHeight)
    : anchor.bottom + POPOVER_GAP;

  // 右对齐触发按钮，再整体夹进视口。视口比菜单还窄时先贴左边缘，宽度交给
  // maxWidth 处理。
  const maxViewportWidth = vw - POPOVER_EDGE * 2;
  const maxWidth = w > maxViewportWidth ? Math.max(POPOVER_MIN_HEIGHT, maxViewportWidth) : null;
  const effectiveWidth = maxWidth ?? w;
  const left = Math.min(
    Math.max(POPOVER_EDGE, anchor.right - effectiveWidth),
    Math.max(POPOVER_EDGE, vw - effectiveWidth - POPOVER_EDGE),
  );

  return { top, left, maxHeight, maxWidth };
}
