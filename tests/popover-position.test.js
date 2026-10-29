// 浮层定位几何：Providers 页的 ⋯ 菜单与路由卡的「路由操作」菜单共用。
// 这里把「不该被祖先裁切」「贴边翻转」「超高内部滚动」三条约束固定成回归测试，
// 免得下次又有人把 position 改回 absolute 或者用 offsetHeight 判翻转。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  computePopoverPosition, POPOVER_EDGE, POPOVER_GAP, POPOVER_MIN_HEIGHT,
} from '../ui/src/popoverPosition.js';

const VIEWPORT = { width: 1280, height: 800 };

test('空间充足：菜单贴在触发按钮下方、右对齐', () => {
  const anchor = { top: 100, bottom: 120, right: 400 };
  const p = computePopoverPosition(anchor, { width: 160, height: 200 }, VIEWPORT);
  assert.equal(p.top, 120 + POPOVER_GAP);
  assert.equal(p.left, 400 - 160, '右边缘对齐触发按钮');
  assert.equal(p.maxHeight, 200, '放得下就不要夹高度');
  assert.equal(p.maxWidth, null);
});

test('底部空间不足：翻到按钮上方，且不与按钮重叠', () => {
  const anchor = { top: 700, bottom: 720, right: 400 };
  const p = computePopoverPosition(anchor, { width: 160, height: 200 }, VIEWPORT);
  assert.equal(p.top, 700 - POPOVER_GAP - 200);
  assert.ok(p.top + p.maxHeight <= anchor.top - POPOVER_GAP, '菜单底边必须在按钮上方');
  assert.equal(p.maxHeight, 200, '上方放得下就不夹');
});

test('上下都放不下：优先下方并夹到可用高度，靠内部滚动', () => {
  const anchor = { top: 300, bottom: 320, right: 400 };
  const p = computePopoverPosition(anchor, { width: 160, height: 5000 }, VIEWPORT);
  const availBelow = VIEWPORT.height - anchor.bottom - POPOVER_GAP - POPOVER_EDGE;
  const availAbove = anchor.top - POPOVER_GAP - POPOVER_EDGE;
  assert.equal(p.maxHeight, Math.max(availBelow, availAbove), '取更宽裕的一侧');
  assert.ok(p.maxHeight < 5000, '必须夹住，否则菜单会顶出屏幕');
});

test('上方空间更大时才翻转：屏幕中部的小菜单不该跑到按钮上面', () => {
  const anchor = { top: 400, bottom: 420, right: 400 };
  const p = computePopoverPosition(anchor, { width: 160, height: 60 }, VIEWPORT);
  assert.equal(p.top, anchor.bottom + POPOVER_GAP, '下方放得下就别翻');
});

test('视口极窄：宽度夹进视口，left 不越界', () => {
  const anchor = { top: 100, bottom: 120, right: 320 };
  const p = computePopoverPosition(anchor, { width: 340, height: 200 }, { width: 320, height: 800 });
  assert.equal(p.maxWidth, 320 - POPOVER_EDGE * 2);
  assert.ok(p.left >= POPOVER_EDGE, 'left 不能为负');
  assert.ok(p.left + p.maxWidth <= 320, '整体不能超出视口');
});

test('菜单比视口高很多时，top 至少留出边距，不出现负值', () => {
  const anchor = { top: 4, bottom: 24, right: 400 };
  const p = computePopoverPosition(anchor, { width: 160, height: 4000 }, VIEWPORT);
  assert.ok(p.top >= POPOVER_EDGE, `top=${p.top} 不能贴到视口外`);
  assert.ok(p.maxHeight >= Math.min(POPOVER_MIN_HEIGHT, VIEWPORT.height), '再窄也要给一个可滚动的高度');
});

test('右对齐后左侧越界时贴左边缘', () => {
  const anchor = { top: 100, bottom: 120, right: 120 };
  const p = computePopoverPosition(anchor, { width: 300, height: 200 }, VIEWPORT);
  assert.equal(p.left, POPOVER_EDGE);
});

test('翻转后 top 用夹过的高度反推，不会悬在离按钮很远的地方', () => {
  const anchor = { top: 700, bottom: 720, right: 400 };
  // 上方可用 688，菜单自然高 5000 → 夹到 688，top 应为 700-4-688
  const p = computePopoverPosition(anchor, { width: 160, height: 5000 }, VIEWPORT);
  assert.equal(p.maxHeight, 700 - POPOVER_GAP - POPOVER_EDGE);
  assert.equal(p.top, POPOVER_EDGE);
  assert.ok(p.top + p.maxHeight <= anchor.top, '夹短之后仍然不能盖住按钮');
});
