# 变更记录

## 未发布 — Agent2API 的 Anthropic 端点接入

### 新增

- **`agent2api-anthropic` provider**（`type: anthropic-messages`，同一个
  `http://127.0.0.1:3065/v1`）。Agent2API 3.x 起同时提供 `/v1/messages` 与
  `/v1/messages/count_tokens`，此前网关只用了它的 OpenAI Chat 端点。
  - 挂在 `glm-5.3` / `deepseek-v4.1-flash` / `kimi-k3.1-pro` 上，priority 排在
    原有条目之后 —— 主流量不变，chat 路径故障时才兜底过来。
  - `hy3` / `hy4free` **没有**接：上游 `/v1/models` 里不存在这两个 id，
    `/v1/chat/completions` 与 `/v1/messages` 都回 404，属于既有配置腐化。
  - 副作用：`POST /v1/messages/count_tokens` 现在优先转发给这个 provider 做
    精确计数（原来该模型的路由里没有 anthropic 上游，只能本地按字符估算，
    `hi` 估算 4 tokens，上游实际 28）。
- **Agent2API 页新增「协议端点」区块**，分三列回答三个不同的问题：
  1. **上游端点**：`/v1/chat/completions`、`/v1/responses`、`/v1/messages`、
     `/v1/messages/count_tokens` 各自在不在。探测方式是发**空 body** 再看状态码
     —— 400/401 表示路由存在（只是请求不合法），404 才是没有。零 token 成本，
    TTL 60s，`?refresh=1` 可强制重探。
  2. **网关接线**：指向同一 origin 的 provider 各是什么协议、启用与否。
     「上游有端点」和「网关配了 provider」是两件事，分开列才不会互相掩盖。
  3. **路由占用**：每个 provider 被哪些模型用到、优先级多少。加了 provider
     却忘了接进路由，在这里是一眼可见的「未接进任何路由」。
  - 上游支持 Anthropic 而网关没配对应 provider 时，直接给出补配建议。

### 修复

- 协议探测把 401 判成「不支持」会误导人去升级 Agent2API。现在 401/403 单独
  标为「端点存在，但探测用的 key 被拒」。

### 测试

`tests/agent2api-protocols.test.js` 9 例（400/404/401 判定、探测 body 必为空、
TTL 缓存与 refresh、按 origin 认亲、禁用 provider 不算接线、跨 origin 不混入）；
全量 609/609。

## 0.2.3 — 2026-10-21

本版主题：**扫描结果按「要不要动手」重排**。

### 改动

- **全站扫描结果改走弹窗**。原来是一个可展开的内联面板：展开后是一整面等权重
  的模型标签墙，116 个「可添加」里 112 个只有单站支持（nvidia 一家就列了 83
  个公开目录模型），真正的路由价值只有 4 个；而「11 站扫不通」这个最该处理的
  信号藏在两级折叠后面。现在入口条只留一行结论，明细进弹窗。
- 弹窗内的信息层级按「要不要动手」排：
  1. 四个数字瓦片，扫不通用红色置顶；
  2. 站点表，失败置顶并带原因（`auth_failed (HTTP 401)` → `鉴权失败 401`）、
     单站重扫、「重扫全部失败」；
  3. 已注册但有站点没挂上的，点标签补挂；
  4. 建议添加只保留**多站支持**的模型，直接把支持的站点摊开（原来只在 `title`
     里，必须悬停才看得见）；
  5. 单站目录折叠成一行，标注 `nvidia 83 · xc 23 · 书生 6`，按来源站点分组浏览。
- **同 key 的多个失败端点合并成一行**（`zerocode ×3`）。同一把 key 挂在
  chat / anthropic / responses 三个端点上一起 401，基本是 key 失效而不是三处
  都配错了；三行重复同一句提示既占高度，也让人误以为是三个独立问题。
  反过来「同 key 有其他端点正常」才是本端点的配置问题，这两种结论分开给。
- 正常站点默认收起：11 行失败已经很长，7 行正常的再铺开会把建议添加压到
  折叠线以下；全绿时才默认展开。

### 修复

- `confirmAction()` 的确认框在弹窗内被唤起时会被弹窗盖住（两者都是
  `z-index: 100`，比的是 DOM 顺序）。确认框改为 `z-index: 300`，并让扫描弹窗
  的 Esc 在确认框存在时不响应——否则一次 Esc 会把两层一起关掉。
- `health-count` 系列类名此前只有类名没有样式，计数是裸文字，看不出轻重。

### 测试

`tests/scanSummary.test.js` 10 例（错误文案映射、站点排序、同 key 聚类、
多站/单站拆分、来源分组、搜索过滤）；全量 439/439。

## 0.2.2 — 2026-10-20

本版主题：**看得见的钱，拦得住的账**。

### 新增

- **成本护栏**：`gateway.budget` 支持 `daily_usd` / `monthly_usd` / `enforce`
  三项。判定读总账的 UTC 日桶（`logs/usage-ledger.json` 的 `days`），与面板上
  显示的花费同源——面板说还剩多少、请求会不会被拦，永远一致。
  - 限额 `0` = 不限，默认全 0：装好之后什么都不拦。
  - **默认 `enforce: false`，只告警不拦截**。成本本身是估算值（没配 `cost_usd`
    的通道记 0、订阅制渠道恒为 0），拿估算值做硬性拦截必须由用户显式开启。
  - 超限判定用 `>=`：花到限额就算到顶，不留「再花一点」的缝。
  - 开启拦截后返回 **402 `budget_exceeded`**，附口径（日/月）、已花、限额与
    被拦的模型。用 402 而不是 429：429 会让下游客户端当成限流自动重试，
    而这里重试没有意义。
  - 判定放在挑候选之前，被拦的请求一次上游调用都不会发生（否则钱已经花了）。
  - 管理面板的定向测试（`POST /api/test` 带 `provider_id`）在超限时**仍放行**——
    预算打满后还要能用控制台自证配置是好的，否则只能去手改文件。
- `GET /api/budget`：返回今日/本月已花、限额、剩余、是否超限，供面板画进度条。
- 设置页新增「成本护栏」分组（每日预算 / 每月预算 / 超限拦截），走
  `PUT /api/config/gateway` 的部分更新——只传改动的子字段，不会把没传的兄弟
  字段抹成 `undefined`。
- 观测页「用量」页签顶部新增预算进度卡：未设预算时说明去哪设；正常时绿条；
  超限拦截中红色徽标「已超限 · 请求被拦截」；超限仅告警黄色徽标。

### 界面

- **观测页调用趋势图补 Y 轴**：柱子此前只有相对高度，读不出量级。现在有三档
  刻度与横向网格线，基准取 `1/2/5×10ⁿ` 的整数；刻度是「调用次数」，万级以下
  直接印整数。窄屏自动隐藏轴保住柱宽。tooltip 从「日期·次数·花费」扩到
  输入/输出/缓存命中。
- **费用不再一律六位小数**：新增 `formatCost`，精度跟量级走（≥1 两位、
  <1 四位、<0.01 六位，去尾零）；四舍五入到 0 时显示 `<最小值` 而不是 `$0`。
  全站 7 处费用显示统一走它。
- **token 后缀改大写**：`formatTokens` 此前用小写 `k/m/b`，`21m` 在中文界面里
  会被读成「21 分钟」，而它其实是两千万 token。
- **表格数值列右对齐**：金额从 `$0` 到 `$11.44` 宽度差很大，左对齐时小数点
  对不上、逐行扫读要比右边沿。新增 `.num` 类，应用于日用量表、模型明细表与
  健康表。

### 测试

- `tests/budget.test.js`（11 例）：判定边界——0 表示不限、`>=` 触发、日/月
  口径互不污染、跨月零点切换、脏日桶不参与累加、`enforce` 开关语义。
- `tests/budget-enforce.test.js`（8 例）：端到端——超限时返回 402 且**自建上游
  一次都没被调用**、`enforce:false` 放行、定向测试放行、`GET /api/budget`、
  部分字段更新与非法值拒绝。
- 全量 **429/429**。

## 0.2.1 — 2026-10-20

本版主题：**鉴权失效不再反复打穿**。

### 修复

- **删除 provider 不再留下空壳模型**：此前只清掉路由里的引用，`routes[model]`
  会留成 `[]`。这个空壳仍被 `/v1/models` 列出（接口直接返回 `Object.keys(routes)`），
  客户端拉到之后每次调用必然 404。现在「因这次删除而变空」的模型整条移除；
  用户主动注册的空占位模型（原本就是 `[]`）保持不动。同时清掉该 provider 的
  健康记录与模型目录条目，健康页不再出现查不到主体的幽灵行。用量总账保留。
- **provider 级鉴权熔断**：`401/403` 此前只按 `(provider, model)` 冷却 5 分钟，
  key 作废后会无限循环「冷却→重试→再失败」，且同 provider 下每个模型都要各踩一遍。
  实测 31 天 988 次「路由未命中」（占全部失败的 78.7%）里，639 次来自同一个
  鉴权失效的渠道。现在鉴权失败单独记到 provider 级：首次只计数（403 可能来自 WAF，
  不该一棒子打死），连续第二次起整条渠道停摆，之后按
  `provider_auth_cooldown_ms`（默认 30 分钟）指数翻倍，封顶 `provider_auth_max_ms`
  （默认 6 小时）。
- 全候选都被熔断时返回 **503 `provider_auth_blocked`**（附被熔断的 provider 与解冻
  时间），不再误报 404「没有配置 provider」。
- 熔断状态随健康快照落盘，重启不会重新踩坑；已过期的熔断在恢复时归零。

### 新增

- `GET /api/health/providers`：provider 级熔断视图（含剩余时间）。
- `POST /api/health/unblock`：只解熔断、保留成功率与延迟统计，用于换 key 后立刻恢复。
- `gateway.provider_auth_cooldown_ms` / `provider_auth_max_ms`：熔断退避起点与上限，
  面板设置接口与热重载均支持。
- provider 列表新增 `auth_blocked` / `auth_failures` / `remaining_ms` 字段；面板显示
  「鉴权熔断 · 剩余时间」徽标、行首红色标记，以及「解除鉴权熔断」操作。

### 界面

- **Providers 页改为摘要行 + 折叠明细**：折叠态每张卡只留健康点、站名、协议色点、
  成功/失败/平均延迟与协议数，点开才出现协议明细与操作。整页可点元素从 214 个降到
  17 个，25 个渠道从 1.8 屏收进一屏。健康点只表达「现在能不能用」（熔断 / 冷却），
  成功率放进文字当质量参考——健康样本是累计值，拿它变红会让所有跑过一阵的渠道
  都标红，警示就失效了。
- **站点视图分节**：配了 `group` 就按分组分节（未分组排最后），一个都没配时退化成
  「启用中 / 已停用」，停用区默认收起，节内一律启用优先。同一站点可一次展开一张卡。
- **侧栏 Key 状态可见**：未配置 / 未保存 / 待清除 / 已保存四态徽标 + 明文开关。
  输入框为空时点保存改为「清除」并二次确认，不再静默清掉 localStorage 里的凭据
  ——换 origin（localhost ↔ 127.0.0.1）读不到 Key 时也能一眼看出是「未配置」。
- **Models / Routing 页压成单屏**：扫描面板此前默认全展开，468px 里塞着 25 个站点
  徽标（三行）和 249 个「可添加」chip，首张模型卡被推到 624px 以下。现在面板默认
  收起成一行（可补挂 / 可添加 / 失败站数 + 重新扫描），站点状态压成一行计数、明细
  按需展开，「可添加」默认 24 个并可继续加载。整页 1713px → 979px。
- **模型卡两行合一行**：原来「2 路由 · 2 启用」+ 健康计数 + 「首选 X」＋ 一行 provider
  圆点，四处表达同一件事。现在一行里是模型名 + 路由链胶囊（含健康点、禁用删除线、
  首选标记），单卡 63px → 42px。全部路由都禁用或冷却时补一个「无可路由」红标。
- **设置页补齐熔断参数**并改用人类单位：熔断起始时长默认 30 分钟、熔断封顶 6 小时、
  超时按秒、日志大小按 MB。此前这两个熔断参数只有后端白名单，界面上改不了。

### 测试

- 新增 `tests/provider-breaker.test.js`（12 例）：熔断升级、provider 级扩散、
  到期试探、退避封顶、成功自愈、reset 语义、持久化、路由兜底行为。
- 新增 `tests/provider-delete.test.js`（4 例）：删 provider 后路由清理、
  `/v1/models` 不再列出死模型、健康与目录记录清理、占位模型不被误删。
- `tests/providerGroups.test.js` 增补 10 例：健康摘要合成（熔断/冷却优先级、
  累计样本不误报）与分节规则（分组优先、停用区默认收起、节内启用优先）。
- 新增 `tests/routeChain.test.js`（8 例）：路由链摘要的首选判定（跳过禁用与
  已删除 provider）、未测试算可用、全部阻塞才提示、空路由不算阻塞。
- 全量 409 例通过。

## 0.2.0 — 2026-10-19

本版主题：**把失败信号接回决策**，并砍掉与网关定位无关的旁支。

### 新增

- **稳定性体检**（首页）：按 `(provider, model)` 汇总失败率，样本 ≥ 10 次且失败率
  ≥ 20% 时提示；同时列出「只有单候选」和「无可用候选」的模型。数据来自真实请求，
  不依赖定时探活。
- **一键诊断包**：`GET /api/diagnostics`，面板「运行状态」卡可直接下载。包含运行时、
  网络设置（含真实生效的 `NO_PROXY`）、健康快照、失败率告警、路由冗余、最近 100 条
  请求日志和脱敏配置。凭据全部走掩码，可直接外发。
- **provider 级出站策略** `network: inherit | direct | proxy`：`direct` 的主机会在启动时
  写入 `NO_PROXY`，`proxy` 会覆盖手工白名单。用于「代理节点对某上游直接 RST / 返回
  Cloudflare 403，但本机直连正常」的场景。改动需重启网关生效。
- **健康与冷却持久化**：落盘到 `config/providers.health.json`，原子写、7 天过期、
  退出前 flush。重启不再把「昨天一直挂的 provider」一笔勾销。
- **首页收敛**：模型目录每组只展示 6 个代表，路由候选明细折叠成一行，
  网络设置收进折叠区。1440×900 下首页从 5274px 降到 1970px，模型 chip 从 217 个降到 18 个。
- **可添加模型限量**：Models / Routing 页的「可添加的新模型」最多渲染 40 个标签
  （共 249 个），配合搜索框按名字筛选，不再铺满五屏。
- **provider.group**：给站内分组（套餐/专线）一个可读名字。Providers 页表格新增
  「分组」列，站点视图里的凭据标签优先显示分组名（此前只有脱敏 key + 指纹，
  而指纹每次重启都会变），复制弹窗可直接填分组。
- **路由权重可在面板编辑**：路由行的「…」里新增「权重」，非默认值会在 P1/P2
  旁显示 `×N` 徽标。注意只有权重不同才会加权随机，全相同则固定按 id 顺序——
  想让同一站点的两把 key 分摊流量，必须给不同的值。
- **停用态更明确**：表格行与站点条目对 `enabled: false` 整体降透明度；站点标题
  优先用站点名（去掉「副本 / anthropic / responses」后缀）而不是主机名；
  「未覆盖协议 +xxx」改成描边按钮。

### 修复

- **`max_output_tokens` 错误分类**：Atria 一类上游返回
  `field max_output_tokens must be at least 16` 时，因为该字符串不含子串
  `max_tokens`，被误判成不可重试的 `bad_request`。现在按 `probe_incompatible`
  处理，可故障转移且不污染健康度；免费探活的 `max_tokens` 也从 8 提到 16。

- **mgw 反代忽略 NO_PROXY**：改用 `http.client` 后丢了 `urllib` 的 `proxy_bypass`，
  回环上游在配了代理时稳定 502。已补主机 / 后缀 / 通配匹配。
- **http 上游经代理必失败**：原先无条件 `HTTPSConnection + set_tunnel`，对 `http://`
  上游等于在隧道里套 TLS。改为绝对 URI 直接请求代理，并显式设置 `Host`。
- **健康快照文件名冲突**：固定 `health.json` 会让同一临时目录下上一次运行/测试的
  冷却状态泄漏到下一次。改为 `<config>.health.json`。

### 移除

- **CowAgent sidecar（9899）**：删除 `server/src/core/cowagent-proxy.js`、启动/自愈/
  停止逻辑、`gateway.cowagent_enabled` 配置与面板开关，以及 `vendor/cowagent`
  （1410 个文件 / 21MB）。需要 agent 编排时应在网关外运行，通过 `/v1` 复用路由、
  冷却和用量统计。
- 配置加载时丢弃 `cowagent_enabled`，旧配置无需改动即可启动。
- **失效路由**：删除 claude-sonnet-5、space-bunny-free、gemini-3.8-flash、grok-4.6、
  claude-opus-4-8、mimo-v2.5-free（上游已下架或只剩停用的 provider）；
  `moonshotai/kimi-k3` 改为 `kimi-k2.6`（pie 已无 kimi，nvidia 账号访问返回 404）。
- **`agent_model_groups`**：CowAgent 移除后已无消费者，却会因删路由而校验失败，一并去掉。

### 测试

- `npm test` 374 项全绿（此前长期 361/363）。
- 新增：失败率告警与路由冗余、诊断包脱敏、健康快照往返恢复、provider 网络策略推导。

### 升级提示

- `npm run ui:build` 后重启网关；`network` 与 `proxy_bypass` 在启动时转成 `NO_PROXY`。
- 如果面板提示「模型只有单候选」，说明该模型没有故障转移能力，建议补一个备用 provider。

## 未发布 — merge 下线，Python 出口泛化

### 移除

- **merge provider 及其 4 条路由**。上游 `api-gateway.merge.dev` 自 2026-11-11
  起持续返回 402，且即使绕开本地代理、用 Python 栈直连也稳定被 Cloudflare 拦截
  （`403 Attention Required`），Python 反代已失去存在意义。
  受影响路由：`zai/glm-5.3-flash`（仅剩已停用的 pie 后备）、`deepseek/deepseek-v4.1-flash-1017`
  （xc / 书生ds / ip 三个后备接管）、`deepseek-v4.1-flash`（agent2api / xc 接管）、
  `glm-5.3`（agent2api / 书生 接管）。
- `scripts/mgw_proxy_start.vbs.disabled`（早已停用的旧自启脚本）。

### 改动

- **Python 反代泛化成通用出站出口**。`vendor/mgw_proxy.py` → `vendor/python_egress.py`，
  `server/src/core/mgw-proxy.js` → `python-egress.js`。provider 新增
  `egress: "node" | "python"`：标 python 的 provider 由 sidecar 代发出站那一跳，
  `base_url` 保持真实上游，路由/健康/冷却/用量全不变。
- sidecar 不再绑定单一上游：目标 origin 由请求头
  `X-Local-LLM-Gateway-Egress-Upstream` 指定，因此一套进程可服务多个 provider。
- 安全收口：每个请求必须带每进程随机 token；回环目标默认拒绝（仅测试用
  `LOCAL_LLM_GATEWAY_EGRESS_ALLOW_LOOPBACK=1` 放行），避免被当成内网端口转发器。
- 配置键 `gateway.mgw_proxy` → `gateway.egress_proxy`，环境变量
  `LOCAL_LLM_GATEWAY_MGW_PROXY` → `LOCAL_LLM_GATEWAY_EGRESS_PROXY`；旧配置加载时
  自动迁移，不丢已有代理设置。
- 运行时清单字段 `mgw_pid` → `egress_pid`；健康检查项 `merge-mgw` → `python-egress`；
  启停脚本按新名字清理孤儿 sidecar。
- 面板：首页「Merge sidecar」改为「Python 出口」；provider 编辑表单新增「出站实现」
  选项（Node 直发 / Python 出口）。
