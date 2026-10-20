# 变更记录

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
- **设置页补齐熔断参数**并改用人类单位：熔断起始时长默认 30 分钟、熔断封顶 6 小时、
  超时按秒、日志大小按 MB。此前这两个熔断参数只有后端白名单，界面上改不了。

### 测试

- 新增 `tests/provider-breaker.test.js`（12 例）：熔断升级、provider 级扩散、
  到期试探、退避封顶、成功自愈、reset 语义、持久化、路由兜底行为。
- 新增 `tests/provider-delete.test.js`（4 例）：删 provider 后路由清理、
  `/v1/models` 不再列出死模型、健康与目录记录清理、占位模型不被误删。
- `tests/providerGroups.test.js` 增补 10 例：健康摘要合成（熔断/冷却优先级、
  累计样本不误报）与分节规则（分组优先、停用区默认收起、节内启用优先）。
- 全量 401 例通过。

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
