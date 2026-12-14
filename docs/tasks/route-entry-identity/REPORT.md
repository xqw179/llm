# 路由条目身份与默认思考强度实现调查

## 当前实现状态

- 任务目标：允许虚拟模型分组内挂同一 provider 的多个不同 upstream_model，并为分组配置 OpenAI reasoning effort 默认值。
- 当前工作区已有服务端初步 route identity patch；初始全量测试曾报告 633 项中 631 pass、2 fail，失败都因旧 health snapshot 增加 `upstream_model: null`。
- 前端尚未实现同站点多个上游模型独立选择/操作；新增模型弹窗仅能选 provider。
- 用户已明确选择默认思考强度仅作用于 OpenAI Chat/Responses 上游，不映射 Anthropic thinking。

## 计划阶段子代理调研

代理只读调研；结论完成后追加至本文件对应小节，不得在计划阶段更改源码。

## Reasoning effort implementation

### 范围与分工

服务端默认思考强度（model -> `{ reasoning_effort }`）。**未编辑** `server/src/core/router.js`
与 `server/src/core/handler.js`（由 route identity 整合方负责），
handler 侧只需在 encodeOpts 里传入默认值。

### 存储结构

配置文件新增顶层键 `model_defaults`，与 `routes` 平级、互不影响：

```json
{
  "routes": { "gpt-5": [ { "provider_id": "p", "priority": 1, "enabled": true } ] },
  "model_defaults": { "gpt-5": { "reasoning_effort": "high" } }
}
```

`routes[model]` 仍是候选数组，结构未变（需求明确要求不改）。旧配置没有该键时补 `{}`，零迁移。

### 实现文件

- `server/src/config/loader.js`
  - `REASONING_EFFORTS = ['none','minimal','low','medium','high']`（none/minimal 属兼容面：显式
    `reasoning_effort: 'none'` 必须能原样放行，默认值不得覆盖它；UI 只暴露 low/medium/high + 清除）
  - `normalizeReasoningEffort(value)`：空白/`'default'`/`'auto'`/非法类型 -> `null`
  - `normalizeModelDefaults(raw)`：加载期校验与归一；`__proto__` 模型名用 `defineProperty` 建自有属性
  - `reasoningEffortFor(cfg, model)`：编码期取默认值的唯一入口
  - `loadConfig` 补默认 `model_defaults: {}`；`mergeConfigInPlace` 一并替换（热重载后立刻生效）
- `server/src/adapters/normalize.js`
  - `canonicalToChatRequest(c, { reasoningEffort })` -> 发 `reasoning_effort`
  - `canonicalToResponsesRequest(c, { reasoningEffort })` -> 发 `reasoning: { effort }`
  - `canonicalToMessagesRequest(c, ...)` **忽略** `reasoningEffort`，永不推断 `budget_tokens`
  - 默认值注入点都在 `applyExtra` **之后**：同协议下客户端显式值是通过 extra 展开进 out 的，
    先判断会看不到显式值
  - 新增 `normalizeExplicitReasoningShape`：跨协议时显式值也换形状
    （chat 扁平 `reasoning_effort` -> Responses 的 `reasoning.effort`，反向亦然，
    且不把入口协议的容器对象一起发给上游）
- `server/src/routes/admin.js`
  - `GET /api/routes/:model/defaults` -> `{ model, reasoning_effort }`（无默认时 `null`，字段恒在）
  - `PUT /api/routes/:model/defaults` body `{ reasoning_effort }`；`null`/`''`/`'default'`/`'auto'`
    为清除；非法值 400；路由不存在 404
  - `DELETE /api/routes/:model`、`DELETE /api/providers/:id`（导致路由变空时）一并清理对应默认值
  - `persistConfigMutation` 回滚集合加入 `model_defaults`（落盘失败不污染内存态）
  - 诊断包 `buildDiagnostics` 与脱敏导出 `redactedConfig` 均保留 `model_defaults`
- 新增测试：`tests/reasoning-defaults.test.js`（配置层+编码层）、
  `tests/reasoning-defaults-api.test.js`（管理接口闭环）

### handler 接入（交给整合方）

```js
const encodeOpts = {
  defaultMaxTokens: route?.default_max_tokens ?? cfg.gateway?.default_max_tokens ?? 8192,
  reasoningEffort: reasoningEffortFor(cfg, model), // 或 cfg.model_defaults?.[model]?.reasoning_effort ?? null
};
```

Anthropic encoder 会忽略该字段，所以不需要在这里按 provider.type 分叉。

### 验证

（见下方「验证记录」小节，命令原文 + 退出码）

### 已知阻塞（非本改动引入）

`server/src/core/router.js` 当前把导出改成 `routeUpstream` / `upstreamSuffix` / `routeEntryKey`，
但文件内 6 处仍调用未定义的 `upstreamKey`，且 `server/src/routes/admin.js:18` 仍 import 它。
ESM 链接期直接失败，`import('../server/src/app.js')` 全线报：

```
SyntaxError: The requested module '../core/router.js' does not provide an export named 'upstreamKey'
```

复现：`node --input-type=module -e "import('./server/src/routes/admin.js').then(()=>console.log('ok'))"`，退出码 1。

建议在 `router.js` 补一行：

```js
export function upstreamKey(model, route) {
  return upstreamSuffix(model, routeUpstream(model, route));
}
```

本次改为在临时副本（`/tmp/llgw-verify-<pid>`）里补上这一行来验证接口级测试，
仓库内的 `router.js` 未被修改。整合方修好后，下面两条命令应可直接在仓库内通过。

### 验证记录

```bash
# 1) 配置层 + 编码层（仓库内可直接跑，不依赖 app.js）
node --test tests/reasoning-defaults.test.js
# 退出码 0；tests 16 / pass 16 / fail 0

# 2) 接口级（需 router.js 补上 upstreamKey 导出；本次在临时副本执行）
cd /tmp/llgw-verify-89438 && node --test tests/reasoning-defaults-api.test.js
# 退出码 0；tests 5 / pass 5 / fail 0
#   ✔ GET/PUT /api/routes/:model/defaults 往返并落盘，且不改变 routes 数组结构
#   ✔ PUT defaults：非法档位 400、缺字段 400、无此路由 404，失败不改内存态
#   ✔ DELETE /api/routes/:model 与删除 provider 都会清理对应 model_defaults
#   ✔ 诊断包与脱敏配置导出保留 model_defaults
#   ✔ 模型名 __proto__：defaults 能存能读能清，且不污染对象原型

# 3) 相邻模块回归（同一临时副本）
cd /tmp/llgw-verify-89438 && node --test tests/reasoning-defaults.test.js \
  tests/provider-delete.test.js tests/routing-settings.test.js tests/diagnostics.test.js
# 退出码 0；tests 27 / pass 27 / fail 0

cd /tmp/llgw-verify-89438 && node --test tests/gateway.test.js \
  tests/security-config-regressions.test.js tests/provider-update.test.js
# 退出码 0；tests 134 / pass 134 / fail 0

# 4) 全量（同一临时副本，ui/node_modules 已软链）
cd /tmp/llgw-verify-89438 && node --test tests/*.test.js
# 退出码 1；tests 663 / pass 661 / fail 2
# 两条失败均在 router.js 的 previewRoute（route identity 侧，非本次改动）：
#   ✖ previewRoute：候选顺序、selected 标记与 pickCandidates 一致
#   ✖ previewRoute 的 candidates 覆盖全部候选（含不可用项）
# 原因：previewRoute 里 availableIds 已改成按 routeEntryKey 建集合，
# 但下游仍以 x.provider.id 查（server/src/core/router.js:285、300 附近），
# 期望 [true,false,true] 实得 [false,false,false]。本改动不涉及 previewRoute。
```

### 回归确认

- `tests/reasoning-defaults.test.js`（16 项）、`tests/reasoning-defaults-api.test.js`（5 项）全绿。
- 相邻模块 `provider-delete` / `routing-settings` / `diagnostics` / `gateway` /
  `security-config-regressions` / `provider-update` 共 161 项，全绿，无回归。
- 未验证项：仓库内直接跑 `tests/reasoning-defaults-api.test.js` 仍会因上述 `upstreamKey`
  断链在加载阶段失败；`router.js` 补上导出后即可原地通过（已在临时副本证明）。




## Health, catalog, fingerprint notes

范围：`server/src/core/healthReport.js`、`server/src/routes/catalog.js`、
`server/src/routes/fingerprint.js`、`server/src/core/fingerprint.js`、`server/src/routes/v1.js`
与 `tests/fleet-health.test.js`、`tests/fingerprint.test.js`。
未修改 `router.js` / `health.js` / `handler.js` / `admin.js` / UI / `tests/gateway.test.js`。

### 1. 健康告警按「站点 + 上游模型」精确匹配

`server/src/core/healthReport.js`

- 新增导出 `healthUpstream(entry, model)`：健康条目对应的上游模型名；
  没有 `upstream_model`（旧快照 / 未配置映射）时回落到 `entry.model`，与
  `HealthStore.key()` 的 base key 语义一致。
- 新增导出 `healthEntryMatchesRoute(entry, routeList, model)`：条目必须与某条现役
  路由**同 provider 且同上游模型**才算命中。
- `healthAlerts()` 改为调用它。三种情形现在被区分开：
  1. 条目上游仍挂在路由上 → 报警，告警里带 `upstream_model`；
  2. 条目上游已被改掉/移除 → 孤儿，不报警（旧代码只看 `provider_id`，会一直报）；
  3. 遗留 base key（无 `upstream_model`）→ 只有当该站点仍有一条「上游名 == 网关
     模型 ID」的条目时才算现役。同站点条目都配了 `upstream_model` 时，base key
     记录是孤儿。
- 同 provider 的另一条上游健康、本上游失败时，告警只落在失败那条上（不再被
  provider 级匹配带偏）。

### 2. 路由冗余按 distinct provider 计，而不是路由条数

`routeRedundancy()` 先对 usable 条目取 `provider_id` 去重再判定单/零候选。
同站点挂两个 `upstream_model` 只是两条上游映射，key 与站点相同，站点故障时
一起不可用，不构成故障转移。

`single_candidate_models[]` 保留旧字段，新增三个诊断字段：
`provider_ids`（去重后的站点列表）、`route_count`（该站点上的路由条目数）、
`upstream_models`（去重后的上游模型名）。所以旧的
`single_candidate_models.map(x => x.model)` 断言与 UI 都不受影响。

### 3. 目录健康判定按上游身份

`server/src/routes/catalog.js` 的 `overviewFrom()`：

- 先算 `activeRoutes(model)`（enabled 且 provider 存在并启用），再用
  `healthEntryMatchesRoute` 过滤出 `liveHealth`。孤儿条目不再参与任何判定。
- `healthy` / `healthy_models` 只从 `liveHealth` 取：同站点另一个上游的成功记录
  不能替这一条背书（旧代码按 `provider_id` 匹配，双上游时两条会一起变 verified）。
- `model_trust[].recent_failure` 同样只看 `liveHealth`：被改掉的上游留下的失败
  记录不会长期把模型标成 recent_failure。
- 新增 `healthy_routes: [{ model, targets: [{ provider_id, upstream_model, last_success_at }] }]`：
  模型级 `healthy_models` 只回答"至少一条上游可用"，回答不了"是哪一条"。路由页要
  标出「这一条上游被验证过」时用它，避免把同站点的另一条上游一起标绿。
- `health_alerts` / `redundancy` 仍来自 `healthReport.js`，与 `/api/overview`、
  `/api/diagnostics` 共用同一份口径。

### 4. 指纹检测：target 带 upstream_model，同 provider 多 target 独立可选

`server/src/routes/fingerprint.js`

- `describeTargets()` 每个**路由条目**输出一个 target（以前是每个 provider 一个），
  新增字段：`upstream_model`（实际发往上游的名字）、`upstream_mapped`（是否做了
  映射）、`target_id`（`<provider_id>::<upstream_model>`，面板用它区分下拉项）。
  完全重复的条目（同 provider 同上游）去重，避免下拉框里出现两个相同 `target_id`。
- `POST /api/fingerprint/run` 接受 `upstream_model`：指定时必须能在该 provider 的
  target 里精确找到，否则 `400 invalid_upstream`（不会悄悄退回第一条，那会让结论
  指向错误链路）。不指定时沿用旧行为取该站点在路由里的第一条，但会把实际钉住的
  上游写进运行记录。
- `app.logs.add({ type: 'fingerprint_run', ... })` 增加 `upstream_model`。

`server/src/core/fingerprint.js`

- `run()` 新增 `upstreamModel` 参数并透传给 `resolveTarget({ model, providerId, upstreamModel })`。
- 运行记录新增 `upstream_model` 与 `target_id`；身份以目标解析器实际选中的那条为准
  （它读当前配置，比调用方传参更接近真实命中的上游）。
- `status().running` 也带 `upstream_model`，面板显示「运行中」时能看出是哪条上游。

### 5. 定点入口：路径段选上游，兼容旧 query

`server/src/routes/v1.js` 的 pin 路由形状（**给 UI/指纹对齐用**）：

```
POST /v1/pin/:providerId/chat/completions
POST /v1/pin/:providerId/responses
POST /v1/pin/:providerId/messages
POST /v1/pin/:providerId/u/:upstreamModel/chat/completions
POST /v1/pin/:providerId/u/:upstreamModel/responses
POST /v1/pin/:providerId/u/:upstreamModel/messages
```

- 为什么是路径段：lmfpd 的 `--baseurl` 校验拒绝带 query/fragment 的 URL
  （`Base URL must use HTTP or HTTPS without credentials, a query, or a fragment.`），
  但它会保留 base URL 的路径再追加 `/chat/completions` 等端点。旧实现的
  `?upstream_model=` 在指纹检测里根本发不出去。
- 解析顺序：路径段优先，其次 `?upstream_model=`；两者同时给且不一致 → `400 invalid_upstream`。
  只给路径段时行为与只给 query 等价，旧调用方（手工 curl、老脚本）零改动。
- 校验拆成两级，错误码更准：
  - provider 不在该模型路由里 → `400 invalid_provider`（原语义）
  - provider 在，但指定上游不在该 provider 下 → `400 invalid_upstream`
- 路径参数由 Express 解码，`zai%2Fglm-5.3-flash` → `zai/glm-5.3-flash`，
  上游名里的 `/` 不会破坏路径匹配（已用 Express 实测确认）。
- 正常 `chat/completions` / `responses` / `messages` 入口**未改动**。

`createTargetResolver()` 的 base URL 形状：

| 情形 | base URL |
| --- | --- |
| 自动（不指定 provider） | `http://<host>:<port>/v1` |
| 指定 provider，该站点在该模型下只有一条且上游名 == 网关 ID | `http://<host>:<port>/v1/pin/<providerId>` |
| 指定 provider，该站点有多条或做了上游映射 | `http://<host>:<port>/v1/pin/<providerId>/u/<encodeURIComponent(upstream)>` |

最后一种里 `/` 编码成 `%2F`：实测 lmfpd 的 `URL.pathname` setter 不会二次编码，
最终请求路径仍是 `.../u/zai%2Fglm-5.3-flash/chat/completions`，Express 解回
`zai/glm-5.3-flash`。指定 provider 但该站点有多条且调用方没指定上游时，
`resolveTarget` 返回 `null`（无法确定身份）——但 API 层已经先选中第一条并显式
传 `upstreamModel`，所以正常路径不会走到这个 `null`。

### 6. 新增/更新测试

`tests/fleet-health.test.js`

- `healthAlerts：同 provider 不同 upstream 精确匹配，孤儿条目被过滤`
  - 上游仍在路由 → 报警且带 `upstream_model`
  - 上游已改掉 → 孤儿，0 条告警
  - 遗留 base key 在「同站点全配了 upstream_model」时 → 孤儿；在「有一条上游 ==
    网关 ID」时 → 现役
  - 同 provider 另一条上游健康 → 告警只落在失败那条
- `routeRedundancy：同 provider 多上游仍算单候选，不冒充故障转移`
  - `dual`（p1 两条上游）→ single，`provider_ids=['p1']`、`route_count=2`、
    `upstream_models` 两条
  - `mixed`（p1 两条 + p2 一条）→ 不算 single
- `overview：同 provider 双上游的健康、告警、冗余都按上游身份区分`
  - healthy / broken 双上游：`healthy_models` 含 `dual`，`health_alerts` 只有一条
    且 `upstream_model === 'zai/broken-model'`；`redundancy.single_candidate_models`
    只有 `dual`
  - `healthy_routes` 里 `dual` 只列出成功过的 `zai/healthy-model`，失败上游不冒充健康
- `overview：另一个上游的成功不能替孤儿记录背书`
  - 旧上游失败 20 次 → 0 告警、`healthy_models=[]`、`recent_failure=false`
  - 现役上游成功一次 → `verified`

`tests/fingerprint.test.js`

- 测试配置新增 `dual-model` 路由（`alpha` 下 `zai/glm-5.3-flash` + `zai/deepseek-v3`）
- `定点入口用路径段选上游：同 provider 双上游可各自钉住`
  - 两次定点分别让上游收到各自模型名（含 `%2F` 还原）
  - 配置里不存在的上游 → `400 invalid_upstream`
- `定点入口兼容旧 query 形式，并在与路径冲突时拒绝`
- `targets 接口列出模型下的 provider 及其可检测性`
  - 补断言：未映射时 `upstream_model == 网关模型 ID`、`upstream_mapped=false`
- `targets 接口：同 provider 多上游各成一条可选目标`
  - 2 条 target、各自 `target_id === 'alpha::<upstream>'`、`supported=true`
- `同 provider 双上游：base URL 带 /u/<upstream> 路径段，运行记录写明上游身份`
  - base URL 精确等于 `.../v1/pin/alpha/u/zai%2Fglm-5.3-flash`
  - 记录带 `upstream_model` / `target_id`；CLI 收到的 `--baseurl` 一致
  - 两条上游各自独立入队、独立 id、索引里都在
  - 不存在的上游 → `400 invalid_upstream`
- `未指定上游时按该站点在路由里的第一条入队，并记录实际钉住的上游`

### 7. 验证记录（命令原文 / 退出码 / 关键输出）

在仓库内直接执行（`router.js` 的 `upstreamKey` 断链已由整合方修好，无需临时副本）：

```bash
cd /Users/xiaoxu/Documents/WorkSpace/llm-local
node --test tests/fleet-health.test.js tests/fingerprint.test.js
# 退出码 0
# ℹ tests 34 / pass 34 / fail 0
```

定向覆盖到的用例（原文摘录）：

```
✔ healthAlerts：同 provider 不同 upstream 精确匹配，孤儿条目被过滤
✔ routeRedundancy：同 provider 多上游仍算单候选，不冒充故障转移
✔ overview：同 provider 双上游的健康、告警、冗余都按上游身份区分
✔ overview：另一个上游的成功不能替孤儿记录背书
✔ 定点入口用路径段选上游：同 provider 双上游可各自钉住
✔ 定点入口兼容旧 query 形式，并在与路径冲突时拒绝
✔ targets 接口：同 provider 多上游各成一条可选目标
✔ 同 provider 双上游：base URL 带 /u/<upstream> 路径段，运行记录写明上游身份
✔ 未指定上游时按该站点在路由里的第一条入队，并记录实际钉住的上游
```

相邻回归（同一仓库，排除会被其他代理并行改动的 `gateway.test.js` 之外的组合）：

```bash
node --test tests/gateway.test.js tests/fleet-health.test.js tests/fingerprint.test.js \
  tests/model-catalog.test.js tests/diagnostics.test.js tests/router.test.js \
  tests/health.test.js tests/health-persistence.test.js tests/routeChain.test.js
# 退出码 0
# ℹ tests 247 / pass 247 / fail 0
```

全量：

```bash
node --test tests/*.test.js
# 退出码 0
# ℹ tests 663 / pass 663 / fail 0
```

### 8. 已知边界 / 未覆盖

- `single_candidate_models[]` 的 `provider_ids` / `route_count` / `upstream_models`
  是新增字段，UI 未消费（本任务不改 UI）。旧字段保持兼容。
- `describeTargets` 现在按路由条目出 target，同一 provider 会在
  `/api/fingerprint/targets` 里出现多行。**前端 `FingerprintPage.jsx` 仍以
  `provider_id` 作为下拉 value/key**，双上游时会渲染出两个 value 相同的
  `<option>`，选中态与 `runFingerprint` 的 `provider_id` 都无法区分上游。
  需要 UI 侧改用 `target_id` 作为 value，并在 `runFingerprint` 里一并传
  `upstream_model`（后端已支持）。这条留给 UI 子任务。
- `admin.js` 的 `POST /api/test`（面板一键测试）已接受 `upstream_model` 并通过
  `pinUpstream` 透传，但它走的是 `handleCanonicalRequest` 而非 `/v1/pin`，
  与本改动的路径段机制独立；本任务未改 `admin.js`。
- 未验证：真实 `lmfpd` CLI 端到端跑一次双上游检测（需要真实上游 key 与几分钟
  配额）。已验证的是 CLI 契约层面——假 CLI 回显的 `--baseurl` 与 base URL 形状，
  以及 lmfpd 源码里 `requestEndpoint()` 对该形状的处理（路径保留 + 追加端点 +
  拒绝 query）。

## Frontend implementation notes

范围：只改 `ui/src` 与 `docs/tasks/**`。未改 `server/**`、`tests/**`。

### 新增文件

- `ui/src/routeIdentity.js` — 条目身份的单一来源，纯函数、无 DOM：
  - `normalizeUpstreamModel(model, v)`：trim；空串或等于网关模型 ID 时归一为 `''`，
    与后端 `upstreamSuffix` 口径一致（这类条目不写 `upstream_model`）。
  - `routeEntryKey(model, entry)` = `provider::upstream`；`routeRowKey` 额外带模型前缀，
    供跨模型共享的 UI 状态（行内编辑草稿）使用。
  - `healthKeyOf(providerId, model, upstream)` / `entryHealthKey(model, entry)`：与
    `server/src/core/health.js` 的 `HealthStore.key` 同构（`provider::model[::upstream]`）。
  - `sameRouteEntry` / `dedupeRouteEntries` / `uniqueRouteEntries` / `buildRouteEntry`
    / `buildRouteList` / `describeRouteEntry`。
  - `buildRouteList` 就是「新增模型弹窗提交体」：同一 provider 的不同上游各占一条，
    按勾选顺序编号 priority，重复身份只留第一条。

### 身份相关改动（按文件）

- `RoutesPage.jsx`
  - 所有行操作（启用/禁用、权重、并发、成本、豁免冷却、置顶、上下移、移除、改上游模型）
    由 `provider_id` 改为 `routeRowKey(model, entry)` 定位，只改目标行。改完后
    `grep` 确认 `ui/src` 内不存在「按 provider_id 批量改多行」的写法。
  - `move` / `moveToTop` 在「按 priority 排序后的视图」里按身份找 index 再交换、整体重编号；
    原来直接用渲染下标索引 `routes[model]`，手改过 priority 的配置会移错行。
  - 追加条目 priority 改为 `max(priority)+1`，不再 `list.length + 1`（历史配置有跳号会撞号）。
  - `saveUpstreamModel`：按旧身份定位 → 改 upstream → 新身份与其它条目撞车则拒绝并提示。
  - health map 改用 `entryHealthKey` 索引；`healthInfo(model, providerId, upstream)`。
  - 挂载选择器 `picker` 改为 `{ providerId, upstream }`；上游候选来自 catalog。
    「站点已挂过就排除」取消 —— 同一站点可以再挂不同上游。
  - `patchable`（扫描建议补挂）仍按 provider 判断：补挂的是默认身份条目。
  - 新增 `defaults` 状态与 `loadDefaults` / `saveDefaults`：展开模型卡时读
    `GET /api/routes/:model/defaults`，控件写 `PUT`（body `{reasoning_effort}`，清除传 `null`）；
    404 时静默隐藏控件。
- `ModelCard.jsx`
  - 行 key = `routeRowKey`；行内健康、datalist、菜单、PopoverMenu aria 全按身份。
  - 收起态胶囊带 `→upstream`（`.model-pill-upstream`），同站点多条不再看起来一样。
  - 行内编辑上游的 datalist 候选取该行 provider 自己的 catalog（不是选择器里选中的站点）。
  - 新增「默认思考强度」下拉；服务端返回 none/minimal 时补只读 option 原样展示，
    不会被显示成「不设置」。
- `CreateModelDialog.jsx`
  - 候选来自 `catalogById`（`GET /api/catalog` 的 `by_provider[].models`），按站点分组、
    可折叠、可按关键字过滤；每个 provider 下多一个「同网关模型 ID」勾选项。
  - 勾选按 `provider::upstream` 去重，同一站点可勾多个不同上游；底部提示
    「将创建并挂载 N 条路由」。
  - 不再按勾选自动改写模型 ID（与上游同名会让该条被当成「同网关 ID」而丢掉 upstream_model）。
- `routeChain.js`：`summarizeRouteChain(list, providers, healthOf, model?)` 增加可选 `model`；
  item 增加 `upstream_model` / `key`，新增 `activeKey`（`active` 保留 provider_id 兼容）。
  不传 model 时行为与之前完全一致（`tests/routeChain.test.js` 19 项全绿）。
- `modelOrder.js`：`rankModels` 把 `(providerId, upstreamModel)` 透传给 healthInfo。
- `TestConsolePage.jsx`
  - 条目枚举改用 `uniqueRouteEntries(model, routes[model])`：同站点多上游各一条。
  - 「Provider」下拉改为「路由条目」，value = `provider::upstream`；
    定向请求带 `provider_id` + 该条目 `upstream_model`（为空则不传）。
  - 批量测试逐条跑，结果 key 也是 `provider::upstream`，两条同站点结果不再互相覆盖。
- `ObservePage.jsx`：健康表行 key = `entryHealthKey`（含上游），模型列显示 `→upstream`，
  「重置」调 `api.resetHealth(provider_id, model, upstream_model)` 只清那一条；
  「模型」列排序把上游当次要键。
- `FingerprintPage.jsx`（补上协调者报告第 8 节点出的 UI 缺口）：检测目标下拉改用
  `target_id`（`provider::upstream`）作 value/key，`runFingerprint` 一并传
  `upstream_model`（仅 `upstream_mapped` 时传）；运行中卡片与历史记录都显示钉住的上游。
- `api.js`：`resetHealth(provider_id, model, upstream_model)`（空则不带字段）；
  新增 `routeDefaults(model)` / `setRouteDefaults(model, { reasoning_effort })`。
- `OverviewPage.jsx`：失败率告警行 key 与展示带 `upstream_model`；路由预览候选 key 带上游，
  与网关 ID 不同时显示 `→upstream`。
- `FreeRadarPage.jsx`：「已写入路由」判定改为「该站点以这个免费模型本身作为上游」，
  同站点挂的其它上游不会被误标成已加。
- `styles.css`：`.model-pill-upstream`、`.route-health-upstream`、`.route-defaults*`、
  `.add-upstream-select` / `.add-upstream-input`、新增弹窗站点折叠与候选行样式。

### 验证记录（命令原文 + 退出码）

```bash
cd /Users/xiaoxu/Documents/WorkSpace/llm-local

# 1) 构建（完成标准）
npm --prefix ui run build
# 退出码 0；✓ 80 modules transformed. dist/assets/index-*.js 358.89 kB

# 2) 现有前端纯逻辑回归
node --test tests/routeChain.test.js tests/modelOrder.test.js tests/providerGroups.test.js
# 退出码 0；tests 41 / pass 41 / fail 0

# 3) 条目身份 / 健康 key / 排序（临时脚本，未入库）
node /tmp/verify-route-identity.mjs
# 退出码 0；OK: route identity / chain / ordering verified

# 4) 行级写操作只改目标行
node /tmp/verify-row-scoped.mjs
# 退出码 0；OK: row-scoped mutations touch exactly one entry

# 5) 测试控制台条目枚举与请求体
node /tmp/verify-test-console.mjs
# 退出码 0；OK: test console enumerates every route entry by provider+upstream

# 6) 新增弹窗提交体：同站点两条 -> 两条 route
node /tmp/verify-create-body.mjs
# 退出码 0；OK: create dialog submit body yields two routes for one provider

# 7) 指纹检测目标按 provider+upstream
node /tmp/verify-fingerprint.mjs
# 退出码 0；OK: fingerprint targets are keyed by provider+upstream

# 8) 渲染冒烟（esbuild + react-dom/server）
cd /tmp && NODE_PATH=.../ui/node_modules .../ui/node_modules/.bin/esbuild /tmp/smoke-route-ui.jsx \
  --bundle --platform=node --format=cjs --jsx=automatic --define:process.env.NODE_ENV='"development"' \
  --outfile=/tmp/smoke-route-ui.bundle.cjs && node /tmp/smoke-route-ui.bundle.cjs
# 退出码 0；OK: create dialog + model card render two independent entries for one provider
# 同 provider 两条 upstream：弹窗 2 个 checkbox 勾选态、模型卡 2 行、健康各自独立

# 9) 端点契约（真实 gateway + stub 上游 + 临时配置目录）
node /tmp/verify-ui-contract.mjs
# 退出码 0；OK: catalog / two-entry PUT / targeted test / health reset / defaults contract
#   catalog.by_provider[].models = [up-one, up-two]
#   PUT /api/routes 两条同 provider 不同 upstream 原样落盘
#   POST /api/test 带 upstream_model 时上游收到该模型；不带时用第一条
#   POST /api/health/reset 带 upstream_model 返回 200
#   GET/PUT /api/routes/:model/defaults 往返 high -> null

# 10) 浏览器端到端（临时 Playwright spec，跑完删除，未入库）
npx playwright test --config=.tmp-e2e-route/playwright.config.mjs
# 退出码 0；1 passed
# 真实 UI 路径：扫描拿到 2 个候选 -> 新增弹窗同站点勾两条 -> 生成 2 行 ->
# 只禁用第二行（第一行仍启用）-> 刷新后仍 2 行 ->
# 测试控制台条目下拉 3 项（自动 + 2 条）-> 批量测试 2 条各自成功
```

### 未覆盖 / 风险

- `tests/e2e/management-flow.spec.js` 的 `.route-limit-input` 定位器是 strict violation
  （该文件原本就有 3 个 `.route-limit-input`，全在常驻 popover 内），与本改动无关；
  按分工未改 `tests/**`，因此该 e2e 仍红。
- 默认思考强度后端接口在本分支已存在（`server/src/routes/admin.js:604` 起）。前端对 404
  静默降级，但「PUT 成功而后端未把默认值接到编码器」这种情况前端无法感知。
- 扫描发现「同站点已有其它上游」的模型时不再提示补挂默认身份条目；这是有意取舍
  （避免改变既有路由行为），代价是想加默认条目要手动挂。

### 关键位置索引

- `ui/src/routeIdentity.js:17` `normalizeUpstreamModel`、`:28` `routeEntryKey`、
  `:34` `routeRowKey`、`:43` `healthKeyOf`、`:95` `buildRouteList`
- `ui/src/pages/RoutesPage.jsx:237` `addProviderToModel`（按身份去重 + max(priority)+1）、
  `:259` `removeRouteEntry`、`:294` `move`、`:312` `moveToTop`、`:343` `saveUpstreamModel`、
  `:556` healthMap（`entryHealthKey` 索引）、`:157` `saveDefaults`
- `ui/src/components/routes/ModelCard.jsx:134` `routeRowKey` 行 key、`:110` 默认思考强度控件、
  `:309` 上游模型选择器
- `ui/src/components/routes/CreateModelDialog.jsx:33` `pickedSet`（provider::upstream）、
  `:45` catalog 候选
- `ui/src/pages/TestConsolePage.jsx:83` `uniqueRouteEntries(model, routes[model])`、
  `:138` `targetParams`（provider_id + upstream_model）
- `ui/src/pages/FingerprintPage.jsx` 检测目标改用 `target_id`，run 传 `upstream_model`

## Handler 编码接线（createApp 集成测试）

范围：只新增 `tests/reasoning-defaults-integration.test.js`，未改任何源码/既有测试。
本节的目的是补齐前两节都不覆盖的那一段：`handler.js` 是否真的把
`reasoningEffortFor(cfg, model)` 传给编码器，以及经过 `createApp` + 真实 `/v1`
入口 + 网络这一跳之后，上游实际收到的字段形状。

### 为什么需要这类测试

- `tests/reasoning-defaults.test.js` 直接调 `canonicalToChatRequest` 等编码函数，
  证明编码器会补字段，但**绕过 handler**。handler 忘记传 `reasoningEffort`
  时那 16 项仍然全绿，功能却完全不生效。
- `tests/reasoning-defaults-api.test.js` 只验证管理接口读写与清理，不经过推理链路。
- 本文件同时覆盖：加载期（真实 `loadConfig`）、管理接口写入的热生效、三种协议入口、
  三种上游协议、同协议/跨协议显式值优先级。

### 测试环境（隔离方式）

- 假上游：`node:http` 服务器，`listen(0, '127.0.0.1')` 随机端口，按
  `/chat/completions`、`/responses`、`/v1/messages` 返回该协议的最小合法非流式响应，
  并把每次收到的 `{ path, method, body }` 记进数组供断言。
- 网关：`createApp(null, {...})` —— 第一个参数显式传 `null`，强制走真实
  `loadConfig(configPath)`，从而把 `model_defaults` 的加载期归一也纳入覆盖；
  `configPath`/`healthPath`/`ledgerPath`/`catalogPath`/`logPath`/指纹目录/助手目录
  全部指向 `fs.mkdtempSync` 出来的临时目录。
- `gateway.port` 写 17899 只为通过 `validateGateway`（要求 1-65535 整数），实际监听
  用 `app.listen(0)` 的动态端口，不占固定端口、不与开发者本机网关冲突。
- `fingerprint_enabled` / `assistant_enabled` / `catalog_auto_scan_enabled` 全关，
  避免测试环境拉起外部进程或后台扫描。
- 清理：`fs.unwatchFile(configPath)`（app.js 有 2s mtime 轮询）、
  `catalogScheduler.stop()`、`health.flush()`、`ledger.flush()`、关两个 server、
  `fs.rmSync(tempDir)`。跑完 `ls /tmp | grep llgw-reasoning-integration` 无残留。

### 用例与覆盖的断言

1. `默认值经真实 /v1 入口到达 OpenAI Chat 上游：reasoning_effort（扁平字段）`
   - `/v1/chat/completions` -> 上游收到 `reasoning_effort === 'high'`
   - 且**没有** `reasoning` 容器；`messages` 内容未被改动
2. `默认值经真实 /v1/responses 入口到达 OpenAI Responses 上游：reasoning.effort（对象）`
   - `deepEqual(reasoning, { effort: 'high' })`；且没有扁平的 `reasoning_effort`
3. `Anthropic 上游：有默认值的模型也不注入 thinking / budget_tokens`
   - 无 `thinking`、序列化后不含 `budget_tokens`、无任何 reasoning 字段
   - `max_tokens` 等其它字段保持原样（默认值不改动无关字段）
4. `Anthropic 上游：跨协议（chat 入口）同样不推断 thinking`
   - chat 入口转 Anthropic 上游时同样零推断
5. `显式请求值压过 model_defaults（同协议：chat / responses）`
   - chat 显式 `low` / `none` 均胜出（`none` 属兼容面，默认值不得覆盖）
   - Responses 显式 `reasoning: { effort: 'minimal', summary: 'auto' }` 原样保留，
     `effort` 之外的成员不丢
6. `显式请求值跨协议换形状：chat 扁平 -> responses 对象，responses 对象 -> chat 扁平`
   - chat 显式 `medium` 到 Responses 上游变成 `reasoning.effort`，扁平字段被摘掉
   - Responses 显式 `reasoning.effort: 'low'` 到 Chat 上游变成 `reasoning_effort`，
     容器对象不发给 Chat 上游
7. `没有默认值的模型：网关卡不添加任何 reasoning 字段（对照组）`
   - 证明字段来自 `model_defaults`，不是网关无条件添加
8. `管理接口写入的默认值立即影响 /v1 编码，清除后字段消失`
   - `PUT /api/routes/chat-admin/defaults {medium}` -> 下一次 `/v1` 请求上游收到 `medium`
     （无需重启，覆盖内存态而非仅落盘）
   - `PUT {null}` 后同一模型的上游请求不再带 `reasoning_effort`

### 验证记录（命令原文 / 退出码 / 关键输出）

```bash
cd /Users/xiaoxu/Documents/WorkSpace/llm-local
node --test tests/reasoning-defaults-integration.test.js
# 退出码 0
# ℹ tests 8 / suites 0 / pass 8 / fail 0 / cancelled 0 / skipped 0
# ℹ duration_ms 97.6
#   ✔ 默认值经真实 /v1 入口到达 OpenAI Chat 上游：reasoning_effort（扁平字段）
#   ✔ 默认值经真实 /v1/responses 入口到达 OpenAI Responses 上游：reasoning.effort（对象）
#   ✔ Anthropic 上游：有默认值的模型也不注入 thinking / budget_tokens
#   ✔ Anthropic 上游：跨协议（chat 入口）同样不推断 thinking
#   ✔ 显式请求值压过 model_defaults（同协议：chat / responses）
#   ✔ 显式请求值跨协议换形状：chat 扁平 -> responses 对象，responses 对象 -> chat 扁平
#   ✔ 没有默认值的模型：网关卡不添加任何 reasoning 字段（对照组）
#   ✔ 管理接口写入的默认值立即影响 /v1 编码，清除后字段消失
```

### 反向验证（证明这些断言真的会失败）

只是「跑绿」不足以证明测试有鉴别力，因此在一份临时副本
（`/tmp/llgw-mut`，`rsync` 复制 + 软链 `node_modules`，仓库文件未被修改，
验证后整个目录已删除）里把 `server/src/core/handler.js` 的

```js
reasoningEffort: reasoningEffortFor(cfg, model),
```

改成 `reasoningEffort: null,`（模拟「handler 忘记接线」），其余不变：

```bash
cd /tmp/llgw-mut && node --test tests/reasoning-defaults-integration.test.js
# 退出码 1
# ℹ tests 8 / pass 5 / fail 3
# ✖ 默认值经真实 /v1 入口到达 OpenAI Chat 上游：reasoning_effort（扁平字段）
# ✖ 默认值经真实 /v1/responses 入口到达 OpenAI Responses 上游：reasoning.effort（对象）
# ✖ 管理接口写入的默认值立即影响 /v1 编码，清除后字段消失
#   AssertionError: 面板写入的默认值必须立刻生效  actual: undefined  expected: 'medium'
```

三条「默认值必须生效」的用例如预期变红；Anthropic 相关用例仍绿，符合
「Anthropic 本来就该零注入」的语义 —— 说明断言不是靠全局副作用变绿的。

### 文件 / 覆盖小结

- 新增文件：`tests/reasoning-defaults-integration.test.js`（8 个 test，约 300 行）
- 覆盖的链路节点：`loadConfig`（`model_defaults` 归一）→ `createApp` 装配 →
  `localAuth` → `/v1/{chat/completions,responses,messages}` 入口解码 →
  `handleCanonicalRequest` 的 `encodeOpts.reasoningEffort` → 三种
  `REQUEST_ENCODERS` → `callProvider` 真实 HTTP → 上游收到的字节级字段
- 覆盖的协议组合：chat→chat、responses→responses、messages→messages、
  chat→messages、chat→responses、responses→chat（含跨协议显式值换形状）
- 未覆盖（有意留白）：
  - 流式（`stream: true`）路径：默认值注入发生在请求编码期，与响应是否流式无关；
    流式差异属于响应转换，不在本任务范围。
  - 真实上游行为（例如某中转站拒绝 `reasoning_effort`）：需要真实 key 与配额。
  - 故障转移时第二个候选是否也带默认值：`encodeOpts` 在候选循环内构造，逐候选
    重新取 `reasoningEffortFor`；本文件未单独构造多候选场景（由
    `tests/reasoning-defaults.test.js` 的编码层用例与 gateway 的 upstream_model
    用例分担）。

## 条目身份接口级集成测试（tests/route-entry-identity.test.js）

范围：只新增 `tests/route-entry-identity.test.js` 与本小节；未改 `server/**`、
其它 `tests/**`、UI、`config/**`。全部用 `createApp` + 临时配置/存储目录 +
本文件内假上游，端口一律 `listen(0)`，不读写真实 `config/providers.json`。

### 1. 为什么自带假上游，不复用 `tests/fake-upstream.js`

`tests/fake-upstream.js` 的行为由 provider 级 header（`x-fake-behavior`）决定，
一个 provider 下的两条 `upstream_model` 会拿到同一个行为，表达不了「同一站点
的 up-a 返回 500、up-b 成功」——而这正是本任务要证明的故障转移语义。
因此文件内用 `node:http` 起一个按**请求体里的 model** 决定成败的假上游：
每个请求都记进 `requests[]`（path + model + body），成功时回显 `echo:<model>`，
失败模型回 500 JSON。这样「哪一条上游真的被调用」是可断言的，而不是从响应
内容反推。

### 2. 覆盖的四条链路（4 个 test）

- `PUT /api/routes/:model`（`server/src/routes/admin.js:509`）
  - 同 provider、`up-a` + `up-b` 两条一次写入：都保留，`priority` 原样，响应的
    `default_max_tokens: 1234` 落在第一条且落盘（临时 `configPath`）；
    `GET /api/routes` 回声同一份。
  - 把响应原样再 PUT 一次（面板常见行为）：`default_max_tokens` 仍在
    （防「只在首次写入保留、二次保存丢字段」这种回归）。
  - 完全重复身份（两条 `up-a`）→ 400 `duplicate_route`，且内存态字符串与
    磁盘文件字节都比对过，均未改变。
  - 身份归一：`{provider_id}`（缺省上游）与 `{upstream_model: <网关模型 ID>}`
    被视为同一身份 → 同样 400 `duplicate_route`，内存态仍未被改。
- `POST /api/test`（`admin.js:793`）
  - 指定 `upstream_model: 'up-b'` 时，上游只收到 `up-b`（不会因为 up-a 是
    priority=1 就落到 up-a），客户端看到的 `model` 仍是网关 ID。
  - 不指定时取该站点第一条（`up-a`），与既有行为一致。
  - 不存在的上游 → 400 `invalid_provider`，且上游请求计数不变（证明校验在
    发请求之前）。
- `POST /api/health/reset`（`admin.js:724`）
  - 前置用真实请求造出三条记录：`shared/reset-model/up-a` 失败、
    `shared/reset-model/up-b` 成功、`shared/sibling-model`（无上游后缀）成功。
  - 复位 `{provider_id:'shared', model:'reset-model', upstream_model:'up-a'}`：
    只有该键从 `/api/health` 快照消失；`up-b` 与 `sibling-model` 仍在，
    且 `up-b` 的 `successes=1`、`consecutive_failures=0` 未被清零。
  - 内存态验证复位是删记录（`health.stats` 归零），不是只在快照里过滤。
- 正常请求故障转移（`server/src/core/handler.js` 候选循环）
  - `failure_threshold: 1`（一次失败即冷却）+ 同 provider 两条上游，up-a 固定
    500：单次请求返回 200 且内容为 `echo:up-b`；上游调用序列严格是
    `['up-a','up-b']`。
  - 健康度按上游身份分开：`up-a` failures=1、`consecutive_failures=1`、
    `cooldown_until > now`；`up-b` successes=1、失败计数 0。
  - 请求日志：成功记录的 `upstream_model === 'up-b'`，`attempts` 为
    `[['shared', 500, 'upstream_5xx']]`。
  - 第二次请求上游序列变成 `['up-a','up-b','up-b']`：up-a 已在冷却，
    同 provider 的不同 upstream 条目仍被选中（阈值不拦它）。

### 3. 鉴别力验证（临时副本，仓库文件未改）

「跑绿」不能证明断言有鉴别力，所以在 `/tmp/rei-mutation-*`（`cp -R server/src`
+ 软链仓库 `node_modules`，验证后删除）里逐条注入缺陷，确认对应用例变红：

| 注入的缺陷 | 结果 |
| --- | --- |
| `admin.js` 关闭 `routeKeys.has(key)` 判重（`if (false && ...)`） | PUT 用例红，其余 3 绿 |
| `admin.js` 的 `/api/test` 强制 `wantUpstream = null` | `/api/test` 用例红，其余 3 绿 |
| `admin.js` 的 `health.reset(...)` 第三参固定 `null` | reset 用例红，其余 3 绿 |
| `handler.js` 去掉「同 provider 不同 upstream」豁免（`if (consecutiveFailures >= threshold) break`） | 故障转移用例红，其余 3 绿 |
| `admin.js` 不再写 `entry.default_max_tokens` | PUT 用例红，其余 3 绿 |

每条注入都是单一文件、单一语句，只有目标用例变红 —— 说明四个用例各自守一条
链路，不是靠全局副作用一起变绿。

### 4. 验证记录（命令原文 / 退出码 / 关键输出）

```bash
cd /Users/xiaoxu/Documents/WorkSpace/llm-local
node --test tests/route-entry-identity.test.js
# 退出码 0
# ℹ tests 4 / pass 4 / fail 0 / duration_ms 114.97
```

关键输出（原文摘录）：

```
✔ PUT /api/routes：同 provider 不同 upstream_model 可共存，完全重复身份被拒，default_max_tokens 保留 (23.81ms)
✔ POST /api/test：upstream_model 决定实际打到的上游，非法上游被拒且不发请求 (10.25ms)
✔ POST /api/health/reset：只清所选 provider/model/upstream 的健康记录 (9.37ms)
✔ 正常请求在同一 provider 的两个上游间故障转移：失败阈值不拦不同 upstream 条目 (4.32ms)
```

确定性：同一命令连跑 5 次，5/5 退出码 0，均为 `tests 4 / pass 4 / fail 0`。
耗时约 0.11–0.16 秒（远低于 10 分钟上限）。

覆盖（`node --test --experimental-test-coverage tests/route-entry-identity.test.js`，
退出码 0；只列本次链路涉及的模块，行 / 分支 / 函数 %）：

| 文件 | line % | branch % | funcs % |
| --- | --- | --- | --- |
| `server/src/app.js` | 71.84 | 34.38 | 43.75 |
| `server/src/routes/admin.js` | 31.09 | 56.34 | 22.06 |
| `server/src/core/handler.js` | 40.66 | 43.33 | 40.74 |
| `server/src/core/health.js` | 74.35 | 52.87 | 69.70 |
| `server/src/core/router.js` | 35.01 | 45.61 | 48.78 |
| `server/src/core/logger.js` | 50.26 | 67.74 | 43.75 |
| `server/src/upstreams/request.js` | 50.17 | 61.54 | 31.25 |
| `server/src/routes/v1.js` | 55.26 | 35.48 | 62.50 |

admin.js / handler.js 的行覆盖偏低是因为它们各自有上千行、几十个端点；本文件
只覆盖 PUT routes、/api/test、/api/health/reset 与一条正常 chat 请求。

### 5. 隔离与清理核对

- 端口：假上游与网关都 `listen(0, '127.0.0.1')`，无固定端口冲突。
- 配置：`createApp(cfgOverride, { configPath: <mkdtemp>/providers.json })`，
  全程不触发 `loadConfig` 的「示例配置复制」分支（不传路径直接给 cfg）。
- 存储：`ledgerPath` / `catalogPath` / `logPath` / `fingerprintRunsDir` /
  `fingerprintIndexPath` / `assistantTaskDir` 全部指向临时目录。
- 收尾：每个用例 `finally` 里 `catalogScheduler.stop()` → `fs.unwatchFile`
  → `health.flush()` / `ledger.flush()` → `closeAllConnections()` + `close()`
  → 关假上游 → `fs.rmSync(dir)`。跑完 `/tmp/llgw-route-identity-*` 残留 0 个；
  `git status` 对 `config/providers.json` 与 `logs/` 无新增改动。

### 6. 未覆盖 / 风险

- 未覆盖 `openai-responses` / `anthropic-messages` 上游的条目身份：本条链路的
  身份解析（`routeUpstream` / `upstreamSuffix` / `routeKey`）与协议无关，但
  `default_max_tokens` 的实际生效点只在 Anthropic 编码器里（本用例只断言它
  被保存，不断言它被用于请求体；后者由 `tests/gateway.test.js:346` 覆盖）。
- 未覆盖流式请求的故障转移：`forwardStream` 一旦发出响应头就不能再切候选，
  与本任务的身份语义无关。
- 未覆盖并发上限（`max_concurrency`）跨条目隔离；`routeKey` 带上游后缀这一点
  由 `server/src/core/handler.js:199` 实现，本文件未构造限流场景。
- 变异验证是临时副本里的一次性操作，不可重复执行（副本已删）；表里五条注入
  的结论仅代表「当时仓库快照下的鉴别力」。

### 浏览器端到端：路由条目身份与默认思考强度

新增 `tests/e2e/route-entry-identity.spec.js`。复用 `tests/e2e/start-app.mjs` 的临时
配置目录和本地假上游；不修改 `server/**`、package 配置或既有 e2e。

### 覆盖（4 项）

1. 新增模型弹窗中为同一 provider 选两个 catalog 上游，创建两条独立路由行；验证
   上游标识、P1/P2、启用态与 `/api/routes` 持久化内容。
2. 只禁用第二条后刷新，第一条仍启用；再移除第二条，刷新后剩余条目保持原身份。
3. 在模型卡片设置 `high`，刷新回读，再清除并验证服务端返回 `null`。
4. 通过测试内回声上游验证默认值真的进入 OpenAI Chat 请求体；清除后再次请求不再带
   `reasoning_effort`。

### 验证记录

```bash
cd /Users/xiaoxu/Documents/WorkSpace/llm-local
npm --prefix ui run build
# 退出码 0；✓ 80 modules transformed；✓ built in 793ms

CI=1 npx playwright test tests/e2e/route-entry-identity.spec.js
# 退出码 0；4 passed (2.1s)
```

隔离核对：e2e 使用临时配置、动态回环端口与本地假上游，不读取/改写仓库真实
`config/providers.json` 或部署副本。未覆盖 OpenAI Responses 上游字段形状和 Anthropic
不注入语义（由 reasoning defaults 单元/集成测试覆盖）。

### 既有 e2e 的独立失败

为确认 Playwright 环境，另跑既有 `tests/e2e/management-flow.spec.js`，退出码 1；
失败点是该 spec 原有 `.route-limit-input` locator 在 `.model-card` 内命中 3 个输入，
触发 strict mode violation（不限、权重、继承）。未修改既有 spec；本次新增 spec 独立
通过。该失败应在单独任务中收窄 locator。

## 汇总结论与验证边界

- Route identity 按 `provider_id + routeUpstream(model, entry)` 区分；健康记录、定向
  测试、路由行操作、故障转移和 transfer import 合并均保留同 provider 的不同上游。
- 分组默认 reasoning effort 已接入真实 handler 编码：Chat 写扁平 `reasoning_effort`，
  Responses 写 `reasoning.effort`，显式值优先；Anthropic 不推断 `thinking.budget_tokens`。
- transfer 新增真实 `/api/transfer/import` 隔离覆盖：已有 up-a/up-b 保留，导入重复 up-a
  不重复追加、up-c 只追加一次并延续 priority，model_defaults 一并落盘。

## 最终验收汇总（2026-11-27）

### 通过项

```bash
node --test tests/health.test.js tests/health-persistence.test.js tests/router.test.js tests/routing-v2.test.js tests/reasoning-defaults.test.js tests/reasoning-defaults-api.test.js tests/fleet-health.test.js tests/fingerprint.test.js tests/transfer.test.js tests/transfer-api.test.js
# 退出码 0；tests 166 / pass 166 / fail 0

node --test tests/route-entry-identity.test.js tests/reasoning-defaults-integration.test.js tests/transfer-api.test.js
# 退出码 0；tests 13 / pass 13 / fail 0

node --test tests/*.test.js
# 退出码 0；tests 683 / pass 683 / fail 0

npm --prefix ui run build
# 退出码 0；✓ 80 modules transformed；✓ built in 793ms

CI=1 npx playwright test tests/e2e/route-entry-identity.spec.js
# 退出码 0；4 passed (2.1s)

git diff --check
# 退出码 0；无输出
```

### 验收过程中的回归与处理

全量测试首次执行时 `tests/gateway.test.js` 的
`failure_threshold 热重载后同时控制故障转移停止与健康冷却` 报 `200 !== 502`（670/671）；
原因是 route-identity 修改把阈值例外放得过宽，导致跨 provider 也继续尝试。已收窄为只在
「同 provider、不同 upstream」继续；`node --test --test-name-pattern='failure_threshold 热重载后同时控制故障转移停止与健康冷却|routes 里同一个 provider 配了多条：故障转移仍要能走到下一个' tests/gateway.test.js`
退出码 0（2/2），后续全量 683/683 通过。

既有 `CI=1 npx playwright test tests/e2e/management-flow.spec.js` 退出码 1，重试后仍为
`.route-limit-input` strict-mode violation（一个 card 命中不限/权重/继承 3 个输入）。这是
既有测试定位器问题；本次新增的 route-entry-identity spec 4/4 通过，未修改旧 spec。

### 未覆盖 / 风险

- 未使用真实 provider key / 配额验证上游是否实际接受默认 effort；本次只用本地 HTTP 假上游
  验证 wire shape。
- 未新增 stream=true 下同 provider 多上游故障转移覆盖；响应头已发出后的流式回退语义不在本次范围。
- 未新增 route-level `max_concurrency` 跨同 provider upstream 隔离的并发压力场景。
- 既有 `management-flow.spec.js` strict-mode locator 失败仍待独立修复。
