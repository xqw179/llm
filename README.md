# Local LLM Gateway

一个面向本机开发工具的统一 LLM 网关。它把 OpenAI Chat、OpenAI Responses 与
Anthropic Messages 三种客户端协议归一到同一套模型路由，并支持同模型多上游、
优先级、健康冷却、自动故障转移、流式转换、工具调用和用量观测。

## 主要能力

- 对外同时提供三类兼容接口：
  - `POST /v1/chat/completions`
  - `POST /v1/responses`
  - `POST /v1/messages`
- `POST /v1/messages/count_tokens`：优先调用 Anthropic 上游精确计数，失败时本地估算。
- 一个网关模型可配置多个 provider，并按优先级和健康状态自动选择、故障转移。
- 支持普通 JSON 与 SSE 流式响应的跨协议转换。
- 支持基础工具调用、思考内容、图片输入与缓存 token 统计。
- 内置 React 管理面板，用于管理 provider、路由、探活、测试和观测。
- 首页区分已注册、上游声明和已实际验证健康的模型；扫描结果跨重启保留。
- 用量总账会写入 `logs/usage-ledger.json`，按 UTC 日聚合 token/cost；请求日志可按大小轮转落盘。
- 默认保持优先级路由，也可启用按均衡、可靠性、延迟或成本优化的自适应路由；首页会展示当前选择及原因，provider 与单路由均可设置并发上限。
- 首页「稳定性体检」按 (provider, model) 汇总失败率，并单独列出没有兜底的单候选模型；
  `GET /api/diagnostics` 可导出一份脱敏诊断包（运行时、健康快照、告警、路由冗余、最近日志）。
- provider 可单独声明出站网络策略（`inherit` / `direct` / `proxy`）：标为 `direct` 的主机在启动时写入 `NO_PROXY`，用于「代理节点对某个上游直接 RST、但本机直连正常」的场景。
- 模型目录支持安全持久化、手动/定时扫描及新增、移除、失败、恢复历史；定时扫描默认关闭。
- 内置模型指纹检测：让模型随手写几百个整数，用数字分布指纹核对接口背后真正是哪个模型。
  支持定点检测单个 provider（经 `/v1/pin/:providerId/*` 只走该上游），结果与报告落盘、可离线重算。

## 环境要求

- Node.js 22 的 `22.21.0` 或更高补丁版本，或 Node.js `24.5.0` 及以上。
- npm。
- 只有使用项目内置 Merge 本地反代时才需要 Python 3；其他 provider 不依赖 Python。
- 模型指纹检测需要可选依赖 `lmfpd`（随 `npm install` 一起装，约 40MB）；缺失时只有该功能不可用。

## 快速开始

安装依赖并构建面板（macOS / Linux / Windows 通用）：

```bash
npm install
npm --prefix ui install
npm run ui:build
```

首次启动时，如果 `config/providers.json` 不存在，程序会从
`config/providers.example.json` 复制一份。推荐把凭据放在进程环境变量中，并在配置中
使用完整的 `${ENV_VAR}` 引用；程序只在发请求或鉴权时临时解析，不会把真实值写回
配置或管理 API：

```json
{
  "gateway": {
    "host": "127.0.0.1",
    "port": 17888,
    "local_api_key": "${LLGW_LOCAL_API_KEY}",
    "admin_api_key": "${LLGW_ADMIN_API_KEY}"
  }
}
```

macOS / Linux（当前终端有效，写进 `~/.zshrc` 或 `~/.bashrc` 可持久化）：

```bash
export LLGW_LOCAL_API_KEY='生成一个随机长 key'
export LLGW_ADMIN_API_KEY='生成另一个随机长 key'
export MERGE_API_KEY='你的上游 key'
```

PowerShell（当前进程有效）：

```powershell
$env:LLGW_LOCAL_API_KEY = '生成一个随机长 key'
$env:LLGW_ADMIN_API_KEY = '生成另一个随机长 key'
$env:MERGE_API_KEY = '你的上游 key'
```

支持环境变量引用的字段是 `gateway.local_api_key`、`gateway.admin_api_key`、
provider 的 `api_key` 和自定义 header 值。引用必须是整个值，格式严格为
`${ENV_VAR}`，变量名只能包含字母、数字和下划线且不能以数字开头。环境变量缺失或
为空时，请求会返回不泄密的 `SECRET_ENV_MISSING` 配置错误。原有明文 key 仍兼容。

管理 API 提供 `GET /api/config/export/redacted` 安全导出；其中内联凭据显示为掩码，
环境变量凭据仅显示变量名。`GET /api/config/export` 明确拒绝原始配置导出，避免误把
凭据打包带走。

启动（前台运行，终端关闭即停止）：

```bash
npm start
```

打开 `http://127.0.0.1:17888/`，在左侧填写 `admin_api_key`。推理客户端使用
`local_api_key`，两者不要相同。首页「快速接入」卡可以直接复制三种协议的 Base URL
和 API Key 到客户端。

后台运行：

```bash
# macOS / Linux
./scripts/start-background.sh    # 后台启动，日志写 logs/gateway.log
./scripts/health-check.sh        # 检查在线状态
./scripts/stop.sh                # 停止
./scripts/restart-background.sh  # 重启
```

```powershell
# Windows
powershell -ExecutionPolicy Bypass -File scripts/start-background.ps1
powershell -ExecutionPolicy Bypass -File scripts/health-check.ps1
powershell -ExecutionPolicy Bypass -File scripts/stop.ps1
```

Windows 登录自启可把 `scripts/start.vbs` 的快捷方式放入当前用户的“启动”文件夹。
该入口会在本地代理尚未启动时先启动网关；代理就绪前，经代理的上游请求可能失败。
启动入口的记录写在 `logs/startup.log`，启动后的服务状态写在 `logs/health.log`。

## Provider 与路由

支持的 provider 类型：

- `openai-chat`
- `openai-responses`
- `anthropic-messages`

最小示例：

```json
{
  "gateway": {
    "host": "127.0.0.1",
    "port": 17888,
    "local_api_key": "client-secret",
    "admin_api_key": "admin-secret",
    "request_timeout_ms": 120000,
    "body_idle_ms": 120000,
    "cooldown_error_ms": 60000,
    "cooldown_auth_ms": 300000,
    "provider_auth_cooldown_ms": 1800000,
    "provider_auth_max_ms": 21600000,
    "budget": { "daily_usd": 0, "monthly_usd": 0, "enforce": false },
    "max_log_entries": 500,
    "routing_strategy": "priority",
    "routing_profile": "balanced",
    "routing_exploration_interval": 20,
    "health_ewma_alpha": 0.2,
    "catalog_auto_scan_enabled": false,
    "catalog_scan_interval_minutes": 360,
    "persistent_logs": true,
    "max_log_file_bytes": 10485760,
    "log_retention": 5,
    "default_max_tokens": 8192
  },
  "providers": [
    {
      "id": "primary",
      "name": "Primary OpenAI-compatible upstream",
      "type": "openai-chat",
      "base_url": "https://example.com/v1",
      "api_key": "upstream-secret",
      "enabled": true,
      "network": "inherit",
      "group": "default",
      "timeout_ms": 120000,
      "max_concurrency": 4,
      "headers": {}
    }
  ],
  "routes": {
    "my-model": [
      {
        "provider_id": "primary",
        "upstream_model": "upstream-model-name",
        "priority": 1,
        "enabled": true,
        "max_concurrency": 2
      }
    ]
  }
}
```

`upstream_model` 可省略；省略时，上游收到的模型名与网关模型名相同。配置文件在
运行中被外部修改后会自动热重载，也可调用 `POST /api/reload` 立即重载。`host`
与 `port` 的修改需要重启进程。

**上下文与输出上限的边界**：网关不管理模型的上下文窗口，不会按模型能力裁剪、
截断或拒绝超长请求——输入是否超出上下文由上游判定并返回错误。输出长度方面，
`max_tokens` / `max_completion_tokens` / `max_output_tokens` 按协议透传或改名；
唯一例外是 Anthropic Messages 上游强制要求 `max_tokens` 字段，客户端未给出时
网关会补一个兜底值：`gateway.default_max_tokens`（默认 8192），可在路由条目上
用 `default_max_tokens` 为某个模型单独覆盖。该值是上限而非保底，设大不会多计费。
当上游因输出达到上限而提前收尾（`finish_reason` 为 `length` / `max_tokens`）时，
网关会在请求日志中写入 `finish_reason` 并标记 `truncated: true`，观测页请求日志
行首会显示「已截断」徽标——截断意味着回复不完整，而非请求失败。

`routing_strategy` 默认为 `priority`，设为 `adaptive` 后会综合优先级、成功/失败、
EWMA 延迟、已观测成本和选择次数排序。`routing_profile` 可选 `balanced`、
`reliability`、`latency`、`cost`；`routing_exploration_interval` 控制确定性探索频率，
设为 `0` 可关闭探索。成本 profile 在尚无成本样本时仍会结合可靠性和优先级安全回退。
`catalog_auto_scan_enabled` 控制定时目录扫描，默认关闭；开启后按
`catalog_scan_interval_minutes`（5–10080 分钟）运行，扫描互斥且不会保存 URL、header
或凭据。`max_concurrency` 可分别写在 provider 或 route 条目上；
达到上限的候选会立即跳过并尝试下一条路由，全部繁忙时返回 429。日志默认写入
`logs/gateway.jsonl`，达到 `max_log_file_bytes` 后轮转并保留 `log_retention` 份；
首页会显示当前文件、轮转数量与磁盘余量告警。配置热重载可更新这些运行参数。
从旧版 UsageLedger 迁移时无法还原逐日历史，旧累计会标为估算；迁移后的新请求按
完整 UTC 日期精确记入日桶。

### 出站网络策略

`network` 是 provider 级出站策略，默认 `inherit`（跟随 `gateway.network_mode`）：

| 取值 | 行为 |
|---|---|
| `inherit` | 跟随全局模式；`proxy-all` 下走代理，`split` 下直连 |
| `direct` | 该 provider 的主机写入 `NO_PROXY`，始终直连 |
| `proxy` | 即使主机出现在 `gateway.proxy_bypass` 里也强制走代理 |

直连名单 = `gateway.proxy_bypass`（手工维护的主机名）∪ 所有 `network: "direct"` 的
provider 主机，再减去 `network: "proxy"` 的主机。它由启动脚本在进程启动时计算并
注入 `NO_PROXY`，**改动后需要重启网关**。`GET /api/network/settings` 同时返回：

- `derived_bypass`：按当前磁盘配置推导出的名单（下次启动生效）
- `applied_no_proxy`：本进程真实生效的 `NO_PROXY`（可能是重启前的旧值）

两者不一致说明有未重启的改动。典型用法：代理节点对某个上游直接 RST 或返回
Cloudflare 403，而本机直连正常——把那个 provider 设为 `direct` 即可。

### 站点与站内分组

网关的实体粒度是 **provider = 一个站点 × 一个分组 × 一种协议**。面板会按
`base_url` 把条目归到同一站点，再按 API Key 指纹拆成不同的「凭据组」——所以
同一站点挂多把 key 不需要额外配置，它们本来就是独立候选（独立健康度、冷却、
并发与用量）。

`group` 是给这组 key 起的人话名字（`default` / `vip` / `Claude 专线`……），只影响
展示，不参与路由：

```json
{ "id": "pie-claude", "group": "Claude 专线", "type": "anthropic-messages", "base_url": "https://api.pie-xian.com", "api_key": "${PIE_CLAUDE_KEY}" }
```

想在模型上按分组分流，把不同分组的 provider 挂到同一条 route，用 `priority`
或 `weight` 控制：同 priority 且 `weight` **有差异**时按权重随机，`weight` 全相同
则固定按 id 字母序（确定性优先，便于排障）。

### 鉴权熔断

普通失败（5xx、超时、网络错误）按 `(provider, model)` 记冷却，连续
`failure_threshold` 次才进入，给上游自愈的机会。**401/403 不一样**：一把 key 作废
时，该 provider 下所有模型会同时失败，只在模型级冷却等于让每个模型各踩一次坑。
所以鉴权失败单独记到 **provider 级**：

| 连续鉴权失败 | 行为 |
|---|---|
| 第 1 次 | 只计数，仍可路由（403 也可能来自 WAF / 权限策略，不是 key 失效） |
| 第 2 次 | 确认失效，整条渠道停摆 `cooldown_auth_ms`（默认 5 分钟） |
| 第 3 次起 | 按 `provider_auth_cooldown_ms` 起步指数翻倍（30m → 1h → 2h …） |
| 上限 | `provider_auth_max_ms`（默认 6 小时） |

熔断期间请求会直接跳过该 provider；**所有候选都被熔断时返回 503
`provider_auth_blocked`**，而不是 404「没有配置 provider」——后者会把人引向配置排查，
而真正要做的是换 key。

恢复有两条路：任一模型成功一次即自动解除（换完 key 后的第一次请求就会通过），
或者 `POST /api/health/unblock {"provider_id": "xxx"}` 立刻解除。
后者只清熔断、保留成功率与延迟统计，比 `POST /api/health/reset` 温和。
面板的 provider 列表会显示「鉴权熔断 · 剩余时间」徽标和对应的操作入口。

### 成本护栏

`gateway.budget` 对「今日」「本月」（都是 UTC 日桶）设花费上限：

| 字段 | 含义 |
| --- | --- |
| `daily_usd` | 每日上限，`0` = 不限（默认） |
| `monthly_usd` | 每月上限，`0` = 不限（默认） |
| `enforce` | `false` = 超限只告警（默认）；`true` = 超限拒绝请求 |

判定读的是用量总账的日桶，和观测页上显示的花费同一个数据源。花到上限即算超限
（`>=`，不是超过才超）。超限且 `enforce: true` 时返回 **402 `budget_exceeded`**
——用 402 不用 429，是因为 429 会让下游 SDK 当成限流自动重试，而这里重试不会变好。

**默认只告警**，因为这个成本是估算值：只有配了 `cost_usd` 的通道才计价，
订阅制/免费通道一律记 0。拿估算值做硬拦截会拦得莫名其妙，所以要不要真拦交给
你自己开。管理面板「测试控制台」的定向测试在超限时仍放行，方便自证配置。

`GET /api/budget` 返回当前口径；观测页「用量」页签顶部有对应的进度卡。

## 调用示例

OpenAI Chat：

```bash
curl http://127.0.0.1:17888/v1/chat/completions \
  -H "Authorization: Bearer client-secret" \
  -H "Content-Type: application/json" \
  -d '{"model":"my-model","messages":[{"role":"user","content":"你好"}]}'
```

```powershell
$headers = @{ Authorization = "Bearer client-secret"; "Content-Type" = "application/json" }
$body = @{ model = "my-model"; messages = @(@{ role = "user"; content = "你好" }) } | ConvertTo-Json -Depth 8
Invoke-RestMethod http://127.0.0.1:17888/v1/chat/completions -Method Post -Headers $headers -Body $body
```

Anthropic SDK/客户端应把 base URL 指向 `http://127.0.0.1:17888`，并把
`local_api_key` 作为 API key。OpenAI SDK/客户端通常把 base URL 指向
`http://127.0.0.1:17888/v1`。

## 鉴权与安全边界

- `/v1/*` 使用 `gateway.local_api_key`，只授予推理权限。
- `/api/*` 使用 `gateway.admin_api_key`，具有读取和修改 provider 凭据的管理权限。
- `/api/ping` 不需要鉴权，只返回进程存活信息。
- 旧配置未提供 `admin_api_key` 时，仅在回环地址监听下临时兼容
  `local_api_key`；非回环监听时管理接口会返回 503，直到配置独立管理 key。
- 非回环监听使用空值或公开示例 `local_api_key` 时，进程拒绝启动；管理 key 为
  公开示例值或与推理 key 相同时也拒绝启动。
- `config/providers.json` 已被 Git 忽略。不要把它、`.env`、日志或 API key 提交到仓库。
- 本项目没有内置 TLS，也不应直接暴露到公网。远程使用时请放在可信反向代理、
  防火墙或 VPN 后，并配置限流。

从旧版本升级后，请在 `config/providers.json` 的 `gateway` 中新增一个与
`local_api_key` 不同的 `admin_api_key`，重启网关，再在面板中保存该管理 key。

## 管理 API 摘要

除 `/api/ping` 外，以下接口都需要管理 key：

- `/api/providers`：provider 查询与增删改。
- `/api/providers/:id/models`：读取该凭据可见的上游模型。
- `/api/routes`：模型路由管理。
- `/api/overview`、`/api/catalog`、`/api/catalog/scan`：首页状态、模型可信度、持久目录与手动扫描。
- `/api/catalog/settings`、`/api/catalog/history`：定时扫描设置与安全的目录变化历史。
- `/api/routing/settings`、`/api/routing/preview`：路由策略设置与不含凭据的决策预览。
- `/api/health`：provider 健康状态与冷却重置。
- `/api/health/providers`：provider 级鉴权熔断状态（含剩余时间）。
- `/api/health/unblock`：解除某 provider 的鉴权熔断，保留其成功率/延迟统计。
- `/api/logs`：当前进程请求日志环；`/api/logs/status` 返回安全的落盘/磁盘状态。
- `/api/usage`：持久化 token 总账；`since_days` 返回精确日桶窗口总量。
- `/api/config/export/redacted`：只读脱敏配置导出。
- `/api/diagnostics`：脱敏诊断包（运行时、健康快照、失败率告警、路由冗余、最近 100 条请求日志），用于离线排障。
- `/api/spend`：仅统计当前进程日志环中仍保留的 `usage.cost`，不是持久账单。
- `/api/test`：从管理面板发起单次协议测试。
- `/api/fingerprint`、`/api/fingerprint/run`：模型指纹检测的进度查询与发起（入队后异步跑）。
- `/api/fingerprint/targets`：某模型下各 provider 的可检测性，用于定点检测下拉框。
- `/api/fingerprint/runs/:id/cancel`、`DELETE /api/fingerprint/runs`：取消单次检测、清空记录。
- `/api/reload`：从磁盘立即热重载配置。

更完整的结构说明见 `docs/项目索引.md` 与 `docs/接口规范.md`。这两份文档由
`scripts/docs-index.mjs` 静态扫描源码生成；源码改动后运行 `npm run docs:index` 刷新，
不要手工编辑。遇到差异时以 `server/src/routes` 下的实现和测试为准。

## 模型指纹检测

中转站声称提供某个模型、实际接的是另一个，是这类网关最常见的坑，而 `routes`
记录的只是"声明"。指纹检测用 `lmfpd`（lm.ikale.io 的 CLI）核对这一点：让模型
凭第一反应写几百个 1–355 的整数，再把这组数字的分布与参考库比对，给出最接近的
候选模型。面板入口是「指纹检测」页。

- 检测器是 npm **可选依赖** `lmfpd`。没装上时该页会提示，运行 `npm install`
  后重启网关即可；装失败不影响网关其它功能。
- 检测在服务端以子进程方式跑，一次数分钟，所以接口是**入队 + 轮询**：
  `POST /api/fingerprint/run` 立即返回记录，面板轮询 `GET /api/fingerprint`。
- **定点检测**：`/v1/pin/:providerId/chat/completions`（以及 `/responses`、
  `/messages`）把请求强制发给指定 provider，不走优先级、健康度与故障转移，
  因此能回答"这条上游单独看给的是什么"。检测 CLI 保留 base URL 路径的行为
  正是靠这个入口实现的。该入口仍受 `/v1` 的本地鉴权保护，且 provider 必须
  确实在该模型的路由里。
- 报告存 `logs/fingerprint/<run-id>.json`，摘要索引存 `logs/fingerprint-runs.json`。
  报告已剥离凭据，且可用 `fpd --input <报告> --json` 离线重算。
- 结果只是**参考库内的封闭集合排序**，不是身份证明；单轮两样本只给排名不给
  置信度。开关是 `gateway.fingerprint_enabled`，默认开——它会真实调用上游并
  按上游计费规则扣费。

## Merge 本地反代

当某个已启用 provider 的 `base_url` 指向 `http://127.0.0.1:8788` 时，网关会
启动 `vendor/mgw_proxy.py`。未使用这个地址时不会启动 Python sidecar。

如果 8788 已被占用，只有能通过 `/__mgw_ping` 身份校验的本项目 sidecar 才会被
复用；身份未知的进程会导致启动失败，防止真实 provider key 被转发给错误进程。

## 测试与验证

```bash
npm test
npm run ui:build
npm run test:e2e
```

测试使用临时配置和本地 fake upstream，不会写入真实的
`config/providers.json`。Playwright 覆盖首页、Provider 展示、模型扫描、路由注册和
测试控制台成功请求的管理主流程；CI 在 Windows/Linux 跑后端测试与 UI 构建，并在
Linux 跑浏览器 E2E。涉及新交互或可访问性语义的改动仍建议人工检查一次。

## 目录

```text
server/src/          Express 服务、协议适配、路由、健康与用量逻辑
ui/src/              React 管理面板
config/              示例配置；真实 providers.json 被忽略
tests/               Node 集成与回归测试
scripts/             启停、健康检查和代理入口（Windows .ps1 + macOS/Linux .sh）
vendor/mgw_proxy.py  可选的 Merge Python 反代
docs/                项目索引、接口草稿与集成说明
```
