# 观测页「日用量」设计

日期：2026-09-07
状态：已获用户确认（呈现形态：日用量表格）

## 背景

观测页用量页签现有的「Token 用量」卡把逐日 UTC 日桶表格藏在「近 7 天 / 近 30 天」窗口
切换后面，「全部」模式下完全看不到日维度数据。服务端 `/api/usage` 本就返回完整
日桶数组 `days`（字段：date/calls/input_tokens/output_tokens/cache_read_tokens/
cache_write_tokens/cost_usd，按日期倒序），本次只做前端呈现。

## 目标

在观测页「用量」页签顶部新增一个「日用量」卡片：

1. 置顶一行**今日用量**大数字（调用 / 输入 / 输出 / 缓存命中 / 估算花费），
   日期直接显示在标题中；今天还没有调用时显示提示并照常给出日表。
2. 下方是**逐日表格**（日期 / 调用 / 输入 / 输出 / 缓存命中 / 花费 USD），
   新日期在前，今天的行置顶并高亮；默认显示最近 14 行，更多行收敛在
   「显示全部 N 天」按钮后面。
3. 数据源：`GET /api/usage`（不带 since_days，返回全部日桶），跟随观测页
   3 秒可见轮询；`period_estimated` 为真时（旧版账本迁移）在表头提示
   「含旧账估算」。

## 非目标

- 不改后端：日桶粒度、口径（只计成功请求、cost 为估算）完全沿用现有账本。
- 不做图表（条形图等）——用户已明确选择表格形态。
- 不动现有 TokenUsageCard / SpendCard 的任何口径。

## 实现方案

在 `ui/src/pages/ObservePage.jsx` 内新增 `DailyUsageCard` 组件，放在
`TokenUsageCard` 之前：

- `api.usage()`（无参 → 全量）取数；`useVisiblePolling(load, 3000)` 轮询，
  与 TokenUsageCard 同节奏（多一次同端点小请求，本地网关可忽略）。
- 今日行：`days.find(d => d.date === todayUtc)`，`todayUtc` 用
  `new Date().toISOString().slice(0, 10)`（与服务端日桶 UTC 口径一致）。
- 表格数字格式化复用 `tokenUsage.js` 的 `formatTokens`（缓存命中列沿用
  纯数量，命中率口径留在 Token 用量卡，不在此重复）。
- 空数据（账本还没有任何成功请求）时：整卡显示一行灰色提示，不渲染表格。
- 样式沿用现有 `.card` / `table` / `.meta` 约定；今日高亮用现有
  `var(--panel-2)` 背景或加粗，不引入新 token。

## 测试

- 构建：`npm run ui:build` 必须通过。
- 页面级：用 Playwright 现有 e2e 风格补一条断言（观测页出现「日用量」标题，
  有账本数据时出现今日行）；若现有 e2e 没有覆盖观测页用量区，则以
  浏览器实测（管理面板真实页面）为准。
- 回归：`npm test` 全绿（本次不改服务端，预期无影响）。

## 风险

- UTC 日界：用户本地是 CST，日界在早 8 点；卡片标题与提示文案中写明
  「按 UTC 日期」，与现有日桶表保持一致。
- 天长日久 days 很多：表格默认截断 14 行，数据量本身（每天 6 个数字）
  不是性能问题。
