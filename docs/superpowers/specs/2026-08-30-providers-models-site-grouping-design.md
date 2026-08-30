# Providers / Models 交互改造设计：站点分组 + 按类型批量创建

日期：2026-08-30
状态：已获用户确认（方案 A：纯前端）
范围：仅 `ui/` 前端；后端、`config/providers.json` 结构、后端测试均不变

## 背景与问题

数据模型上「一个 provider 条目 = 一个 type」(`openai-chat` / `openai-responses` / `anthropic-messages` 三选一），`provider.type` 被编解码分发（`server/src/core/handler.js`)、上游 URL 拼接（`server/src/core/router.js:47`）等深度引用，不动它。

由此产生的两个 UI 痛点：

1. **Providers 页**：同一个中转站支持多种协议时，只能建一条 → 用行内「复制」逐条克隆（`ProvidersPage.jsx` 顶部提示语写的就是这个流程）。
2. **Models 页**：展开模型后「+ 添加 provider…」是扁平下拉，罗列全部条目（`名称 (类型)`)；一个站三种协议就占三行，站点多了又长又重复。

用户诉求：Providers 页添加时**可一次选多个类型**;Models 页挂载时**先选站点、再选类型**。

## 总体思路

纯前端引入「站点」概念：站点 = 一组共享 `base_url` 与同一把 `api_key` 的 provider 条目。归组在前端派生，不落盘、不改 schema:

- 分组键：`base_url + '\n' + api_key`（列表接口返回的 `api_key` 已是 `maskKey()` 脱敏输出；`maskKey`(`server/src/config/loader.js:65`）是确定性函数，同 key 必同掩码，可作分组键）。
- 组显示名：组内第一条的 `name`；含多个类型时标注 `· N 类型`。
- 新文件 `ui/src/providerGroups.js` 导出：
  - `groupProviders(providers)` → `[{ key, name, baseUrl, members: [provider...] }]`,成员按 `PROVIDER_TYPES` 顺序排序。
  - `idForType(baseId, type)` 与 `plannedCreates(baseId, selectedTypes)`(id 派生规则，见下，①③ 共用同一规则）。

### id 派生规则（统一，① 与 ② 共用）

`SUFFIX = { 'openai-chat': '', 'openai-responses': '-responses', 'anthropic-messages': '-anthropic' }`，即 `idForType(base, type) = base + SUFFIX[type]`。

- `openai-chat` 永远用裸 id（多数站的主力协议，保持现有 `merge` 这类命名习惯）;
- ① 中若没勾 `openai-chat`，则裸 id 不被使用（例：填 `merge` 只勾 openai-responses → 只建 `merge-responses`)，结果由「将创建」预览如实展示；
- ② 的行内预填也走同一函数（详见 ②)。

## ① Providers 页：多选类型一次创建

`ProvidersPage.jsx` 新增表单的 type 单选下拉改为三个 checkbox:

- 至少勾一个才能提交；默认勾 `openai-chat`（与现状默认值一致）。
- 勾选集按 `PROVIDER_TYPES` 固定顺序排序后，串行 `await api.createProvider(...)` 创建 N 条，每条 id 走统一派生规则：`idForType(用户填的 id, type)`。
  - 例：填 `merge` 且全勾 → `merge`、`merge-responses`、`merge-anthropic`。
- 表单下方实时提示「将创建：merge、merge-responses」(`plannedCreates` 的输出）；与现有 provider id 冲突时标红并禁用提交（id 是路由引用，不做静默改名）。
- 中途失败：已建好的保留；错误条列出成功/失败明细；表单保留已填内容，把已成功的类型从勾选集中移除，用户可直接重试剩余部分。
- 编辑模式不变（编辑本就不能改 type);`api_key` 空串不改 key 的现有语义不动。
- 创建成功后 `reload()`，并清空表单。

## ② Providers 页：行内「添加类型」

每行 `⋯` 菜单在「复制」下方新增「添加类型」:

- 点击后展开与现有「复制」同款的行内小表单，列出本站点**尚无**的类型（按站点分组键计算组内已有 `type` 集合，取 `PROVIDER_TYPES` 差集）。
- 选中某缺失类型 → 调现有 `POST /providers/:id/duplicate`(`api.duplicateProvider`),body = `{ id: 派生 id, type }`;base_url/api_key 由服务端克隆，真实 key 不过浏览器。
- 派生 id 预填规则：先把当前行 id 末尾的已知类型后缀（`-responses` / `-anthropic`）剥掉得到 base，再 `idForType(base, 缺失类型)`。例：行 `merge` 补 anthropic → 预填 `merge-anthropic`；行 `merge-anthropic` 补 openai-chat → 预填 `merge`（裸 id)。预填只是初值，输入框可改；冲突时报错展示、由用户改名。
- 站点已覆盖全部三种类型时，该菜单项禁用并提示「已覆盖全部类型」。
- 原「复制」动作保留（多账号换 key 场景仍需要）。

## ③ Models 页：先选站点，再选类型

`RoutesPage.jsx` 展开模型的挂载区，把单个 `+ 添加 provider…` 下拉换成两个并排 select:

1. **站点 select**：列出「还有类型可挂」的站点组（选项文本：`名称 · N 类型`)。组内全部类型的条目都已在当前模型路由中的组不出现。
2. **类型 select**：选定站点后启用，只列该站内未挂载的条目（选项文本：`type`；同类型多条目时附 id 消歧，例如 `openai-chat (merge-b)`)。

交互：

- 站点只有一种可挂类型时，选定站点即直接挂载、不问类型。
- 挂载动作复用现有 `addProviderToModel(model, providerId)`（追加到优先级末尾、`priority = list.length + 1`)，挂上后两个 select 复位。
- 已挂载行的展示、健康点、排序、启停、移除按钮不变；扫描区（全站可用模型）按条目扫描，逻辑不变。

## 错误处理与边界

- 前端预检 id 冲突；服务端仍可能 409（并发改动时），把后端错误原样展示。
- 批量创建部分失败语义见 ①。
- 空配置 / 无 provider 时：Models 页两个 select 不会出现（无可选项时维持现有占位逻辑）。
- 占位 key(`providers.example.json` 的「填你的…」）脱敏后仍可作为分组键，同站同占位文案会归为一组，可接受。

## 兼容性

- `providers.json` 结构、全部后端接口、路由/健康/扫描逻辑不变；存量配置无需迁移。
- 后端测试(`npm test`）不受影响。前端无测试基建，不新增；验收 = `npm --prefix ui run build` + 面板手动过一遍 ①②③ 流程。
- 无新增 npm 依赖。

## 涉及文件

- 新增 `ui/src/providerGroups.js`
- 修改 `ui/src/pages/ProvidersPage.jsx`
- 修改 `ui/src/pages/RoutesPage.jsx`
- 视样式需要小改 `ui/src/` 内样式（现有内联 style + 全局类，跟随现状）
