# 网关近期报错审查报告

- 审查日期：2026-11-12
- 仓库分支：`feat/gateway-observability-clean`
- 运行实例：`~/.local/share/llm-local-gateway`，监听 `17888`
- 日志证据：`~/Library/Logs/llm-local/gateway.stderr.log`；运行副本 `~/.local/share/llm-local-gateway/logs/`
- 约束：仅分析，不修改源码/运行配置；报告中不写入密钥、请求正文或个人凭据。

## 证据范围与初步发现

- 仓库启动日志显示重复 `EPERM`，Node 无法读取仓库内 `server/src/index.js`；这类错误发生在模块加载阶段，和上游模型请求失败不是同一类问题。
- 当前 launchd 进程实际从 `~/.local/share/llm-local-gateway` 启动，监听 `17888`；所以仓库目录被拒绝访问不等于当前已部署实例离线。
- 当前 `/api/diagnostics` 与 Agent2API 诊断接口未经管理密钥均返回 HTTP 401；未读取或展示密钥，因此暂不能断言 live 诊断台账内容。
- 运行副本存在 `gateway.jsonl` 请求明细、`gateway-launchd.log` 启动日志、`mgw-proxy.out.log` sidecar 日志及 health log；详细归类待各独立审查完成后补入。

## 子代理审查结果

<!-- 子代理各自仅追加唯一小节；不要覆盖本文件已有内容。 -->

### 子审查：启动部署与诊断链路

审查方式：只读。读取仓库脚本与 launchd 现场、对比仓库副本与运行副本、对 17888 做无凭据探测、跑既有 diagnostics 测试。未修改源码/服务/plist，未调用管理写接口，未读取任何密钥值。

#### 1. 结论速览：旧错误与现运行副本是两回事

| 维度 | 仓库路径（旧） | 运行副本（现） |
| --- | --- | --- |
| 入口 | `/Users/xiaoxu/Documents/WorkSpace/llm-local/server/src/index.js` | `/Users/xiaoxu/.local/share/llm-local-gateway/server/src/index.js` |
| job label | `com.local-llm-gateway`（模板） | `com.xiaoxu.llm-local.gateway`（实际） |
| 是否加载 | 否（`launchctl list` 匹配数 0） | 是（PID 1535，state running） |
| 启动包装 | `/bin/bash scripts/gateway-foreground.sh` | 直接 `~/.local/devtools/bin/node <index.js>` |
| 日志落点 | `<repo>/logs/gateway-launchd.log` | `~/Library/Logs/llm-local/gateway.{stdout,stderr}.log` |
| 最近写入 | 2026-10-30 14:49（13.4 MB，120196 行 `Operation not permitted`） | stdout 2026-11-12 08:59:52；stderr 停在 2026-11-10 09:40:01 |

关键判据：`~/Library/Logs/llm-local/gateway.stderr.log` 共 16 个 Node 崩溃块、16 次 `EPERM ... open .../WorkSpace/llm-local/server/src/index.js`，但文件 mtime 是 2026-11-10 09:40:01，而已安装 plist 的 mtime 是 2026-11-10 09:39:56——错误写在 plist 被改写的那一刻，之后两天零写入。当前进程 `started_at` 为 2026-11-12T00:59:52Z（`~/.local/share/llm-local-gateway/logs/gateway.runtime.json`，pid 1535 / parent_pid 1），与该进程启动时间吻合，且启动后 stderr 无新增。**因此：EPERM 是历史事件，现运行实例未在报 EPERM。** 把这份 stderr 当实时信号会误判为「网关正在崩溃循环」。

同时 `~/Library/Logs/llm-local/gateway.stdout.log` 记录 3 次 `listening on http://0.0.0.0:17888`、2 次 `shutting down (SIGTERM)`，即当前实例经历过 2 轮「SIGTERM 退出 → 被拉起」。`lsof` 确认 17888 由 node 1535 监听、3065 由 agent2api 1531 监听、8788 由 python 1561（`vendor/mgw_proxy.py`，PPID 1535）监听。

#### 2. 两代 launchd 定义已经分叉

- 仓库模板 `scripts/com.local-llm-gateway.plist`：`Label=com.local-llm-gateway`，`ProgramArguments=[/bin/bash, __ROOT__/scripts/gateway-foreground.sh]`，`WorkingDirectory=__ROOT__`，`KeepAlive={SuccessfulExit:false}`，日志写 `__ROOT__/logs/gateway-launchd.log`。
- 实际安装的 `~/Library/LaunchAgents/com.xiaoxu.llm-local.gateway.plist`：`ProgramArguments=[~/.local/devtools/bin/node, ~/.local/share/llm-local-gateway/server/src/index.js]`，`WorkingDirectory=~/.local/share/llm-local-gateway`，`KeepAlive=true`（无条件），日志写 `~/Library/Logs/llm-local/`。

由此产生三个可验证的后果：

1. `scripts/install-launchd.sh install`（第 17-41 行）今天执行只会新增第二个 job 并再次指向 `~/Documents` 下的仓库，复现同一类 EPERM；且它用 `launchctl load` 后仅 `curl /api/ping` 判断就绪，无法区分「本 job 起来了」和「别的进程占着 17888」。
2. 实际部署绕过了 `scripts/gateway-foreground.sh`，因此该脚本第 21-31 行的「清理 8788 端口残留 mgw_proxy 孤儿」这道保护在现网不存在；仅靠 `index.js` 自身的 sidecar 逻辑兜底。
3. 仓库 `scripts/stop.sh` 只发 SIGTERM，不 unload；在 `KeepAlive=true` 下进程会被立刻重新拉起。这与 `~/.local/bin/llm-local-update.sh` 里「重启不走 launchctl」的注释互相印证——但该脚本现在调用的是 `scripts/restart-background.sh`（`stop.sh` + `nohup` 再起一份），与无条件 KeepAlive 叠加时存在 17888 抢占窗口：旧进程被 SIGTERM 后 launchd 抢先重启，`nohup` 那份则可能 EADDRINUSE 退出。

`~/.local/share/llm-local-gateway/logs/update.stdout.log` 第 2976-2995 行仍写着 `Restarted gui/501/com.xiaoxu.llm-local.gateway`（kickstart 措辞），而当前脚本打印的是 `Restarted local-llm-gateway`，说明部署脚本本身也已被改写、且改写后未再跑成功（update 日志 mtime 2026-11-10 09:39）。

#### 3. 两份日志是两个不同故障阶段

- `<repo>/logs/gateway-launchd.log`：120196 行 `Operation not permitted`，**0 个 Node 崩溃块**，内容是 `/bin/bash: .../gateway-foreground.sh: Operation not permitted` 与 `shell-init: error retrieving current directory: getcwd: ...: Operation not permitted`。故障发生在 bash 执行脚本之前，连 `WorkingDirectory` 都取不到。
- `~/Library/Logs/llm-local/gateway.stderr.log`：**16 个 Node 崩溃块**，全部是 `readFileUtf8`/`open` 读不到 `index.js`。故障发生在 Node 已启动、模块加载阶段。

两者边界不同（exec/getcwd vs open），但都只在「launchd 拉起、目标是 `~/Documents` 下的仓库」时出现；同一文件在本会话（交互终端上下文）`head` 与 `statSync` 均成功（6667 字节，退出码 0），POSIX 权限为 `-rw-r--r-- xiaoxu:wheel`、父目录 700/755 均属本人，`~/Documents` 上只有 `group:everyone deny delete`（不拦读）。

#### 4. 推断原因与证据强度

| # | 推断 | 证据强度 | 依据 / 缺口 |
| --- | --- | --- | --- |
| 1 | macOS TCC 的「文件与文件夹」保护拒绝后台 launchd job 访问 `~/Documents`，表现为 `EPERM(errno -1)` 而非 `EACCES` | 强（未取证） | 同用户交互上下文可读、权限位与 ACL 均允许、两代 job 仅在被指到该目录时失败；`errno -1 + syscall open` 是 TCC 的典型签名。缺口：未查 TCC 日志（`log stream --predicate 'subsystem == "com.apple.TCC"'`），未以 launchd 身份复现。 |
| 2 | 现网是「为绕开该边界」而刻意迁到 `~/.local/share`：label 改为 `com.xiaoxu.*`、node 用绝对路径、日志改到 `~/Library/Logs` | 强 | 结构与时间线自洽（plist 09:39:56 改写，旧 stderr 09:40:01 停止写入）；迁出后运行两日无 EPERM。 |
| 3 | 仓库 `install-launchd.sh` / plist 模板已失效且危险（会新建第二 job、重踩同一坑、无 17888 冲突保护） | 强（分叉为实锤，冲突为推断） | 模板与实际 plist 字段逐项不同；`launchctl list` 中 `com.local-llm-gateway` 匹配数为 0。 |
| 4 | `KeepAlive=true` 与 `stop.sh` 的 SIGTERM 语义冲突，导致「停不下、重启有抢占窗口」 | 中 | stdout 3 次 listening / 2 次 SIGTERM 的配比吻合；缺口：stdout 无时间戳，无法逐次对齐。 |
| 5 | 运行副本源码 = 仓库工作区（含未提交改动），不是某个 commit | 强 | 两者 HEAD 同为 `f334d75`、分支同为 `feat/gateway-observability-clean`，`diff -rq` 两侧 `server/` 树为空，`git status --porcelain` 两侧同为那 7 条（含 `M server/src/core/agent2api.js`、`M server/src/core/handler.js`）；两者 inode 不同（非软链）。含义：现网代码无法用 SHA 回溯，也无法用 SHA 回滚。 |

#### 5. 诊断链路：401 是设计，但信息缺口在别处

401 不是缺陷。`server/src/app.js:209-212` 对 `/api` 整体挂 `adminAuth`，`/api/ping` 故意前置免鉴权（`app.js:199-202`）；`server/src/middleware/auth.js:147-152` 在配置了 `admin_api_key` 时返回 `admin_auth_failed`。实测（本机 host 为 `0.0.0.0`）：

- `GET /api/ping` → 200，`{"ok":true,"boot_id":"e9587c7a-..."}`
- `GET /api/diagnostics` → 401 `admin_auth_failed`
- `GET /api/agent2api/diagnostics` → 401 `admin_auth_failed`
- `GET /api/agent2api/base` → 401 `admin_auth_failed`

即：**唯一免鉴权的可用信号只有 `boot_id`**，它只能证明「进程活着」，无法回答「活的是哪一份代码、从哪个路径、被哪个 job 拉起」。

具体缺口（均有定位）：

1. `buildDiagnostics`（`server/src/routes/admin.js:1073-1128`）的 `runtime` 段只给 node/platform/pid/uptime/host/port/network_mode 与代理环境变量；`grep -c 'execPath\|process.argv\|process.cwd()' server/src/routes/admin.js` = **0**。诊断包无法自证入口路径——而这正是本次必须靠 `ps` + `runtime.json` 才能回答的问题。
2. `server/src/index.js:46-65` 已经把 `entry`、`parent_pid`、`pid` 写进 `logs/gateway.runtime.json`，但诊断包从不读这个文件；现成的溯源数据没有被串起来。
3. 诊断包不含 launchd label、plist 路径，也不含任何日志文件路径；而本服务实际有**两套日志根**（`<ROOT>/logs` 与 `~/Library/Logs/llm-local`），诊断包里没有任何字段能指出该看哪一份。
4. `collectDiagnostics`（`server/src/core/agent2api.js:347-445`）的降级语义是对的：四份各自失败、逐项写 `errors`，全挂才 `available:false`（`agent2api.js:369-375`），并有测试覆盖（`tests/agent2api-diagnostics.test.js:267-291`）；`describeAuthFailure`（`agent2api.js:116-121`）把 401/403 说成「凭据不一致」而不是空数组。但它描述的是**上游 Agent2API**，对网关自身的部署状态零覆盖——本次故障恰好落在它视野之外。
5. 测试覆盖缺口：`tests/agent2api-diagnostics.test.js:409-424` 只断言匿名 401 与筛选参数透传；`tests/diagnostics.test.js:38-56` 只断言包内字段与不泄露密钥。`grep -rn launchd tests/*.test.js` = **0** ——没有任何测试约束「已安装 job 指向哪里」「诊断包能否自证入口」。

本次实跑：`node --test tests/agent2api-diagnostics.test.js tests/diagnostics.test.js` → 退出码 0，17 pass / 0 fail。

#### 6. 安全限制与未做项

- 未读取、未复述任何 `api_key` / `admin_api_key` / provider 凭据值；配置只取非敏感字段（`host`、`port`、两个 key 是否已配置的布尔值）。
- 未调用任何写接口（含 `POST /api/agent2api/checkin`，见 `admin.js:539-546` 与 `agent2api.js` 模块头第 12-15 行的写操作约定）。
- 未执行 `launchctl load/unload/kickstart`、未重启或停止服务、未改 plist、未改仓库源码、未清日志。
- 只读探测均带 `--noproxy '*' --max-time 3`，避免经 8788 sidecar 影响观测。
- 未核验 TCC 授权状态本身（需 `tccutil`/系统设置或 TCC 日志），故第 4 节第 1 条标注为「强但未取证」。

#### 7. 按优先级计划

- **P0｜把「哪一份、从哪起」变成自证信息。** 在 `buildDiagnostics` 的 `runtime` 段补 `entry`（`process.argv[1]`）、`execPath`、`cwd`、`ppid`、`launchd_label`，入口直接复用 `logs/gateway.runtime.json` 已有字段。验收：扩展 `tests/diagnostics.test.js:38-56` 断言这些字段存在且 `entry` 指向非 `~/Documents` 路径；`node --test tests/diagnostics.test.js` 退出码 0。
- **P0｜收敛两代 launchd 定义，避免事故重演。** 二选一：删除仓库内失效模板 + 在 `install-launchd.sh` 里显式拒绝安装到 TCC 保护目录；或把实际 plist 纳管进仓库（label、绝对 node 路径、`~/Library/Logs` 落点、是否保留 `gateway-foreground.sh` 包装）。验收：`bash scripts/install-launchd.sh status` 输出与实际 `launchctl list` 一致；脚本对 `~/Documents` 目标给出明确拒绝并退出非 0。
- **P1｜统一日志根并让诊断包指明它。** 现网写 `~/Library/Logs/llm-local`，仓库脚本写 `<ROOT>/logs`，`gateway.stderr.log` 因此成了「两天前的幽灵错误」。验收：诊断包新增 `logs.paths`（stdout/stderr/launchd），并有一处文档或脚本注释说明唯一权威路径。
- **P1｜部署溯源可复现。** 运行副本含未提交改动，无法按 SHA 回滚。验收：把 dirty 改动落成 commit 并在运行副本 `git status --porcelain` 为空；诊断包输出该 commit。
- **P2｜厘清 KeepAlive 与重启入口。** `KeepAlive=true` + `stop.sh` SIGTERM + `restart-background.sh` 再 `nohup` 三者在 17888 上存在抢占窗口；要么重启只走 `launchctl kickstart -k`，要么把 `KeepAlive` 改回 `{SuccessfulExit:false}` 并让 `stop.sh` 先行 `launchctl` 抑制。验收：连续两次 `bash scripts/restart-background.sh` 后 `lsof -iTCP:17888` 仅一个监听者，`gateway.stdout.log` 不出现 `EADDRINUSE`。
- **P3｜补部署维度的测试。** 至少加一条断言「plist 的 `ProgramArguments` 目标不在 TCC 保护目录内」，把第 4 节第 1 条从推断变成回归可挡。当前 `tests/` 对 launchd 覆盖为 0。

## 汇总结论与处理计划

### 汇总结论

**近期请求面总体稳定，但有若干集中、可复现的故障类型；旧启动 EPERM 已不是当前运行状态。** 按请求日志审查口径，覆盖 2026-09-28 至 2026-11-12 的真实请求失败率为 2.39%，近 7 天 2.57%，近 24 小时 1.37%；失败主要来自上游/路由的 400、候选耗尽 502、限流 429 和客户端主动取消 499。不要把 499 当成网关服务端故障；配置热加载失败事件的 `final_status=500` 也不得当请求 500 计数。

**最需优先处理的是根因证据不足与部署可复现性。** `400 bad_request` 突发集中在 Agent2API / DeepSeek 模型，错误正文被统一脱敏，当前只能确认“快速拒绝模式”，不能定责；请求失败的 `provider_id`、`attempts` 字段不完整，妨碍 provider SLO 和回溯。部署方面，历史仓库路径 `EPERM` 共 16 次，但 11 月 10 日后无新增；当前 launchd 实例使用 `~/.local/share/llm-local-gateway` 并正常监听 17888。模板与实际安装定义分叉，重复运行仓库安装脚本可能增加第二个 job。运行副本与工作区源码相同但含未提交改动，无法以干净 commit 追踪和回滚。

**另有一个独立的配置问题值得纳入修复。** 请求日志中有 98 次 `config_reload_failed`，其中可核验的失败信息指向 JSON 解析错误且明确保留旧配置；显示配置文件写入与监听重载存在半写竞争的证据，但其具体写入者尚未确认。sidecar 日志里的大量 `ConnectionResetError` 与 `BrokenPipeError` 不能单独证明上游故障，应与 499/trace 关联后再归因。

**流式工具名与 `developer` 角色的当前工作区改动属于待审修复，不等于问题从未存在或已具备回归保护。** 独立探针发现新增流式路径仍有两个边界：非字符串 name 会使工具调用消失；Anthropic `tool_use` 名字在首帧缺失时被占位名锁定。另外，非首位的 system/developer 消息归一后仍可能作为 Anthropic `messages` 的非法 system role 发出。应优先补对应协议级回归，再判定是否可安全部署；详见“子审查：未提交核心链路”。

### 处理计划（不在本次执行）

| 优先级 | 下一步 | 完成/验收标准 |
|---|---|---|
| P0 | 收敛 launchd 唯一权威定义；安装脚本检测目标位于 `~/Documents` 等 TCC 保护目录时明确拒绝，防止重复 job 和错误重现。明确 restart/stop 与 `KeepAlive` 的配套语义。 | 检查安装脚本不会加载第二个 job；在受保护路径拒绝时退出非 0；按 launchd 启停两次后 17888 仅一个监听者、无 `EADDRINUSE`。须先制定迁移/回滚步骤再动正在运行实例。 |
| P1 | 对配置热加载增加原子写入与完整文件校验；对 `config_reload_failed` 计数和告警。 | 并发写入/监听测试中不读到半截 JSON；无效文件保留旧配置并产生一条可检索事件；连续失败触发告警。 |
| P1 | 为 400/402/404 增加受控的上游错误解释：仅保留白名单字段、截断长度、脱敏认证信息与用户内容，按 `trace_id` 关联。 | 增加脱敏测试（key/token/prompt 不出现），并能解释 11-04/05 的 Agent2API 400 模式；拿不到可安全保留的文本时明确显示根因未知。 |
| P1 | 改进请求明细的失败归因字段：顶层显式记录最终失败 provider，`attempts` 记录有序尝试及胜出者，事件行与请求行分开计数。 | 对 fallback 成功、all candidates exhausted、499/599 编写 schema 回归测试；按 provider 聚合结果与逐行 trace 样例相符。 |
| P1 | 让诊断包自证运行入口、cwd、Node 路径、启动器/job label 和实际日志根；为安装包/运行副本记录可追踪构建版本与 dirty 状态。 | 诊断接口仍需鉴权；测试仅验证安全元数据、不泄露任何密钥；live 诊断可分辨仓库模板与运行副本。 |
| P2 | 为长尾请求设置有总预算的候选超时，并分别看 upstream timeout、stream timeout、client abort。 | 复现候选耗尽时不超过明确总预算（建议先对齐现行 120 秒上限）；499 不计入服务端错误率。 |
| P2 | 请求日志与测试夹具隔离；按时间/大小混合轮转并保证至少覆盖一次事故复盘周期。 | 合成测试请求不污染生产 SLO；峰值请求速率下仍保留约定天数的日志且轮转边界可校验。 |
| P2 | 完成当前 `normalizeRole` 与流式工具名改动的协议级验收，确认没有 name 重发、空名字或静默丢弃调用。 | 扩充/运行 Chat、Responses、Anthropic 的真实形状 fixture 与 SDK 消费测试；`developer` 仅在 canonical 入口归一，不影响合法 provider 语义；全量测试与 UI 构建通过。 |

排序原则：先阻止部署路径再次故障并保护现场，再补齐安全可用的证据和请求归因，随后调长尾与日志保留。完成每项前先为当前运行副本建立可恢复快照与版本标识；本报告不授权停止、重启、迁移或修改任何线上配置。


## 未覆盖项

- 因不读取/暴露本机管理密钥，未调用需鉴权的管理诊断接口；不能直接核验 Agent2API 失败请求、事件台账、签到记录。
- 历史请求日志覆盖窗口、记录轮转和进程运行期间持续写入造成的边界需要在统计时注明。
- 本次是只读审查，不执行日志清理、服务重启、配置修改或修复代码。

- **已确认的历史机制**：`ensureToolNameDelta` 旧实现会把流式空字符串兜底成 `unknown_tool`；而上游 xqapi 后续帧持续传 `function.name: ""`，会让兼容客户端聚合时以最后帧覆盖首帧真名。旧 handler 汇总还用 `filter(x => x.name)`，完全无名但有 id/参数的畸形工具调用可能被静默丢弃。变更在 `server/src/adapters/normalize.js:64-76` 将空串视为缺失，在 `server/src/adapters/stream.js:265-280` 仅第一次缺名时兜底、已有名字后忽略空串，并在 `server/src/core/handler.js:858-863` 以 id/参数保留调用再兜底名称。
- **回归测试**：`tests/stream-tool-name.test.js` 覆盖空名后续帧、全程无名兜底；`tests/role-normalize.test.js:15-21` 覆盖 `developer → system` 及其它角色保持。具体协议编码分支在 `stream.js:310-345`（Chat）、`stream.js:514-521`（Anthropic）、`stream.js:707-760`（Responses）。
- **角色兼容变更**：`normalize.js:193-204` 将 OpenAI `developer` 角色等价归一为 `system`，Chat 和 Responses 请求都走该归一化；目标是绕过部分上游不接受 `developer` 的 400。但现有新增单测主要验证映射函数，仍需确保 `chatRequestToCanonical`、`responsesRequestToCanonical` 实际编码链路都保持系统提示语义并避免重复/丢失内容。
- **风险与建议**：P1，在隔离实例运行 `node --test tests/stream-tool-name.test.js tests/role-normalize.test.js tests/gateway.test.js`，并确认 Chat/Responses/Anthropic 客户端最终只看到真实工具名一次；P2，对“首帧无名、后帧补真名”以及 Responses 收尾帧才有名字的路径增加端到端断言（尤其 `output_item.added` 已发出后名称不可变）；P2，针对 OpenAI、Responses 的 developer/system 混合消息添加 canonical 请求体测试。现有磁盘运行副本源码不同步与 dirty 状态问题由部署审查小节覆盖。

### 子审查：请求明细

范围：只读 `~/.local/share/llm-local-gateway/logs/gateway.jsonl` 及 `.1`/`.2`。未触碰仓库源码、配置、服务与凭据；未调用需鉴权接口；小节内不含 API key、授权头、prompt/completion 或个人信息（已确认 `body_summary` 全部为固定的 `[redacted] upstream error body omitted` 哨兵值，2 个取值，无正文泄漏）。

#### 1. 事实：文件与时间窗口

统计前把三个文件复制到临时目录冻结，避免边写边读导致数字漂移。行数、首尾时间戳与 sha256 前缀如下（可复核）：

| 文件 | 行数 | 首条 `at` (UTC) | 末条 `at` (UTC) | 字节 | sha256 前 16 位 |
|---|---|---|---|---|---|
| gateway.jsonl.2 | 17,539 | 2026-09-28T04:00:54.178Z | 2026-10-27T10:40:28.662Z | 10,485,527 | 16d478730adf1e47 |
| gateway.jsonl.1 | 17,199 | 2026-10-27T10:40:37.572Z | 2026-11-05T07:37:13.124Z | 10,485,234 | cccf1a815eaa679b |
| gateway.jsonl (当前) | 4,719 | 2026-11-05T07:37:27.352Z | 2026-11-12T09:43:25.480Z | 2,884,306 | 8d0d6a6edbfc47be |

- 合计 39,457 行，时间跨度 45.24 天；JSON 解析失败 0 行；`id` 全局唯一 39,457 个（无重复行）。
- 行类型：请求明细 38,997 行；事件行 460 行（`type` = `config_reloaded` 306、`config_reload_failed` 98、`assistant_task` 21、`catalog_scan` 19、`fingerprint_run` 15、`config_imported` 1）。
- 轮转边界连续：`.2 → .1` 断 8.9 秒且 `seq` 442→443 接续；`.1 → 当前` 断 14.2 秒且 `seq` 810→811 接续。**结论：轮转未丢记录。**
- 时间戳全部为 `...Z` UTC，`at` 在全序列严格非降序（0 处逆序）。

#### 2. 事实：状态码与失败类型分布

原始 38,997 条请求中有 3,118 条（8.0%）是测试夹具流量：`model` 名为 `stream-model`、`anth-model`、`html-200-model`、`stream-err-model`、`key-echo-model` 等 26 个 `*-model` 假模型，`client_agent` 全为 `node`。它们贡献了 147 条失败（502/599/401 各 49）。下面把真实流量（35,879 条）单列，否则错误率被高估：

| final_status | 真实流量条数 | 占比 |
|---|---|---|
| 200 | 35,023 | 97.614% |
| 400 | 218 | 0.608% |
| 502 | 169 | 0.471% |
| 429 | 135 | 0.376% |
| 499 | 121 | 0.337% |
| 599（自定义码） | 57 | 0.159% |
| 402 | 55 | 0.153% |
| 403 / 404 / 503 / 410 / 401 / 500 | 33 / 28 / 25 / 8 / 4 / 3 | 合计 0.286% |

真实流量失败 856 条，错误率 2.39%；近 7 天（≥2026-11-05）6,179 条 / 159 条失败（2.57%）；近 24 小时 1,678 条 / 23 条（1.37%）。**当前并不处于高错误期**，历史峰值在 2026-10-23（9.08%）、10-22（7.82%）、10-21（6.72%）、11-04（5.42%）、11-05（5.09%）。

失败类型（真实流量，`error` 字段 20 种取值）：

| error | 条数 | 占真实请求 |
|---|---|---|
| bad_request | 215 | 0.599% |
| all_candidates_exhausted | 127 | 0.354% |
| rate_limit | 122 | 0.340% |
| client_aborted | 121 | 0.337% |
| upstream_error | 63 | 0.176% |
| upstream_5xx | 44 | 0.123% |
| not_found | 28 | 0.078% |
| auth_failed | 25 | 0.070% |
| upstream_stream_error / network / content_check_error | 19 / 18 / 15 | ≤0.053% |
| concurrency_limit / cloudflare_block | 13 / 12 | ≤0.036% |
| stream_interrupted / idle_timeout / timeout | 9 / 9 / 8 | ≤0.025% |
| probe_incompatible / upstream_response_failed / service_unavailable / upstream_response_incomplete | 3 / 3 / 1 / 1 | ≤0.008% |

按“最后一次失败尝试的 provider”归因（`attempts[-1].provider_id`；`attempts` 为空时回退到顶层 `provider_id`，真实失败 856 条）：`agent2api` 336（其中 72 条来自回退，全为 499/599）、`merge` 94、`xc` 79、`书生` 62、`xc-anthropic-anthropic` 53、`hao` 37、`ip` 30、`书生ds` 29、`x` 26、`codex-local` 24、`atria-responses` 17、`step` 15。若只用 `attempts` 不回退，`agent2api` 为 264 条。近 7 天按 provider 的成功率：`agent2api` 5,118 条 / 1.84% 失败，`kyds` 520 条 / 0%，`merge` 348 条 / 8.91%，`hao` 96 条 / 9.38%，`书生` 25 条 / 44%，`atria-responses` 7 条 / 100%（样本极小）。

#### 3. 可归因的主要模式

**P1 — 400 突发集中在 agent2api + deepseek-v4.1-flash（215 条，占真实请求 0.60%）**
时间上高度聚束：2026-11-04T03:14:52Z 至 2026-11-05T03:47:45Z 两天内 147 条（11-04 72 条、11-05 75 条），其中 141 条最后一次尝试是 `agent2api`、140 条模型为 `deepseek-v4.1-flash`；分钟级峰值 11-05T01:13Z 22 条、01:17Z 16 条、11-04T05:35Z 13 条。特征：`duration_ms` 中位数 220 ms（最小 137 ms），即上游在生成前就快速拒绝；`client_kind` 覆盖 chat/responses/messages 三种（72/51/24），`client_agent` 覆盖 curl/browser/claude-code/codex/zcode，**不是单一客户端导致**。另有 2026-10-12 起零星 400（`xc` 14、`hao` 14、`atria-responses` 8）。
根因置信度：**模式高、根因低**。`body_summary` 恒为脱敏哨兵，日志中没有任何上游响应体，无法区分是请求结构、参数、超长上下文还是上游侧模型下线。附带事实：真实请求 94.7% 的 `input_tokens ≥ 1000`，18,192 条 ≥ 100k，属于长上下文为主的工作负载，但这只是相关性，不能据此断言因果。
影响：两天内约 5.1%–5.4% 的请求被拒，属用户可见失败；非持续性。

**P2 — 429 限流集中在两个 provider（122 条，0.34%）**
`kimi-k3.1-pro` + `agent2api` 75 条；`书生` 38 条（`glm-5.3` 22、`deepseek-v4-flash-vision` 16）。分钟峰值 2026-10-27T02:04Z 单分钟 27 条、02:05Z 9 条、02:06Z 7 条，10-30T03:33Z 7 条。突发形态（单分钟几十条、随后归零）更像并发瞬时打满配额，而非持续超限。
根因置信度：**中**。日志只记录上游 429 状态，没有配额余量/并发数字段。
影响：可被路由重试吸收一部分；未吸收的直接返回 429,客户端需重试。

**P3 — 502 all_candidates_exhausted：候选全灭（127 条，0.47%）**
按最后尝试的失败类型拆分：network 37、upstream_5xx 24、rate_limit 23、not_found 21、cloudflare_block 10、timeout 7、auth_failed 5。provider 分布 `merge` 38、`agent2api` 21、`ip` 17、`xc` 15、`书生ds` 14、`codex-local` 13。其中 7 条携带 120,003–120,012 ms 的 timeout 尝试，意味着客户端要等满 120 秒才拿到 502。
根因置信度：**高**（确实是候选耗尽），但“每个候选为什么失败”是异质的，不应归并成单一根因。影响：长尾延迟（p99 成功请求 69 s，最大 600 s）+ 明确失败。

**P4 — 402 upstream_error：上游计费/配额信号（55 条，0.15%）**
`xc-anthropic-anthropic` 24、`xc` 17、`x` 7、`merge` 7；模型 `claude-fable-5` 19、`deepseek-v4.1-flash` 12。时间聚束 2026-10-23 单日 26 条（08:34–08:44Z 密集），11-02/11-03/11-11 各 6–8 条。
根因置信度：**中**（402 = Payment Required 的语义是推断，日志无上游文案）。影响：单模型不可用，可被 fallback 吸收。

**P5 — 404 + 403：模型 ID / 前置网关问题（28 + 33 条）**
404 共 28 条，`ip` 12、`xc-anthropic-anthropic` 11；`claude-fable-5-1` 11、`deepseek/deepseek-v4.1-flash-1017` 10；10-21 9 条、10-23 15 条，占 404 总数 86%。403 里 `cloudflare_block` 12 条全部来自 provider `just`（模型 `claude-opus-4-8`）。同期 10-21/10-23 分别有 28/24 次配置热重载，**时间重合**。
根因置信度：**中高**（配置churn 与 404 同窗口，指向模型路由表里存在上游已下线的 model id），但日志不含请求的 model 映射前值，无法证实。影响：特定模型短时不可用。

**P6 — 配置热重载抖动（事件行，不影响请求成败但污染状态码统计）**
`config_reloaded` 306 次、`config_reload_failed` 98 次（`final_status` 500）。2026-10-26 单日 150 次成功 + 50 次失败，10-29 40 次、11-02 48 次。失败 `message` 全部指向同一种 JSON 破损：`Expected property name or '}' in JSON at position 2 (line 1 column 3)`，且文案明确“保留当前配置”。
根因置信度：**高**（错误文本一致、可复现）；推断为 `providers.json` 被外部编辑器/脚本半写状态触发文件监听。影响：配置未生效但不致请求中断；副作用是这 98 条 500 会被“按状态码聚合”误算成请求失败——真实请求 500 只有 3 条。

**P7 — 499 客户端主动断开（121 条，0.34%）**
`duration_ms` p50 8.5 s、p90 65.3 s；`client_agent` 以 `other` 59、`zcode` 44 为主；逐日均匀（11-02 单日 21 条最高）。
判定：**非服务端故障**，属客户端超时/取消，不应计入网关 SLO。注意这 121 条是唯一一批 `provider_id` 有值而 `attempts` 为空的失败。

**P8 — 599 自定义流式错误（57 条）**
拆分为 `upstream_stream_error` 19（`xc`）、`content_check_error` 15（`书生ds`）、`stream_interrupted` 9、`idle_timeout` 9、其余 4。599 不是标准 HTTP 码，是网关对流中断的自造映射，外部监控/告警系统默认不认识。

**P9 — 测试夹具污染聚合口径（必须排除）**
`*-model` 假模型 3,118 行（8.0% 请求量），且刻意构造了失败：`html-200-model` 全部 502、`stream-err-model` 全部 599、`key-echo-model` 全部 401。若不剔除，总失败数从 856 虚增到 1,003（+17%），错误率从 2.39% 虚增到 2.57%，200 占比从 97.61% 降到 97.43%。

#### 4. 日志窗口偏差与字段不一致（会影响任何二次统计）

1. **窗口并非连续 45 天。** 有 14 个日历日零记录：10-01 至 10-07（连续 7 天，对应 `2026-09-30T07:13Z → 2026-10-08T01:11Z` 的 185.97 小时空档）、10-11、10-17、10-18、10-24、10-31、11-07、11-08。除 10-01（周四）外，缺失日均为周六/周日。判断为无流量（假期+周末），**但日志没有心跳/启停记录，无法区分“无流量”与“进程不在”**——这一条为推断，置信度中。
2. **日内分布极偏。** UTC 01–03 时（北京时间 09–11 时）13,426 条请求、393 条失败，占全部失败的 45.9%；UTC 19–23 时零请求。做“近 24 小时”对比必须按 UTC+8 对齐，否则跨日噪声可达数倍。
3. **`seq` 不是全局单调游标。** 全序列出现 131 处回退，66 行 `seq == 1`；请求泳道内有 2,983 个重复 `seq` 值。回退点有两类：一类伴随 13–15 小时空档且回到 1（推断为进程重启，`2026-11-10T01:22:43.845Z` 是最近一次）；另一类不回到 1（如 2026-10-16T06:49:40Z 从 341 跳到 22），是配置事件行走的另一个计数序列。**结论：不能拿 `seq` 做断点续读或去重键，只能用 `at` + `id`。**
4. **`provider_id` 在失败行几乎为空。** 856 条真实失败中 678 条 `provider_id` 为 `null`，其归因信息只在 `attempts[-1].provider_id` 里；而 178 条有 `provider_id` 的失败中有 177 条 `attempts` 为空（499/599 那批，唯一例外见下一条）。直接 `GROUP BY provider_id` 会把 79% 的失败算成“未知”。
5. **`attempts` 只记录失败尝试，永不记录成功尝试。** 124 条最终 200 的请求带 `attempts`（fallback 成功），但没有任何一条 `attempts` 里出现 `status: 200`；胜出的 provider 只在 `provider_id`。仅发现 1 条反例（`2026-10-22T09:34:38.975Z`，`provider_id=书生ds` 同时带一条 `xc` timeout 尝试）。因此“某 provider 救回多少请求”只能从 `provider_id` 读，不能从 `attempts` 读。
6. **`cost` 大量为空。** 真实流量 31,950/35,879（89.0%）`cost` 为 `null`，其中 31,097 条**有** `input_tokens`。不要用这份日志做成本核算。
7. **`routing_reason` 与 `selection_reason` 100% 相同**（35,879/35,879），是重复字段，无额外信息。
8. **`truncated` 语义易误读。** 146 条 `truncated: true` 全部 `final_status=200`，`finish_reason` 为 `length` 138 / `max_tokens` 8——指的是**输出被 token 上限截断**，不是日志截断，不要当作日志丢失。
9. **`stream_mismatch` 不是错误。** 165 条，取值 `upstream_json_client_stream` 98 / `upstream_stream_client_json` 67，全部 200，记录的是上下游格式协商差异。
10. **模型命名同一家族两个 ID 并存**：`deepseek-v4.1-flash`（失败 340）与 `deepseek/deepseek-v4.1-flash-1017`（失败 127）分列，任何“按模型”聚合都会把同一上游拆成两行。
11. **保留窗口随流量塌缩。** 两个轮转文件都是 10 MiB 量级（10,485,527 / 10,485,234 字节；`gateway.jsonl.2` 合 597.8 B/行 ≈ 17.5k 行/文件，当前文件 611.2 B/行 ≈ 17.2k 行），说明轮转按大小而非时间。按全期均值 872 行/天，单文件 ≈ 19.7 天、三文件 ≈ 59 天；按当前速率 666 行/天，单文件 ≈ 25.8 天、三文件 ≈ 77 天；但按 2026-10-26 峰值 5,474 行/天，单文件仅 ≈ 3.1 天、三文件 ≈ 9.4 天。**事故高峰恰是窗口最短的时候**，这是取证盲区。

#### 5. 脱敏证据样例（均为字段原值，无正文/凭据）

样例 A — P1 的 400 突发（`gateway.jsonl.1:15740`）：
`at=2026-11-05T01:13:00.711Z`，`final_status=400`，`error=bad_request`，`model=deepseek-v4.1-flash`，`client_kind=responses`，`client_agent=browser`，`duration_ms=268`，`attempts=[{provider_id:"agent2api", status:400, kind:"bad_request", duration_ms:268}]`，`body_summary="[redacted] upstream error body omitted"`。同一分钟共 22 条同型记录。

样例 B — P3 的 120 秒候选耗尽（`gateway.jsonl.2:313`）：
`at=2026-10-08T01:13:56.960Z`，`final_status=502`，`error=all_candidates_exhausted`，`model=deepseek-v4.1-flash`，`client_agent=zcode`，`duration_ms=120007`，`attempts=[{provider_id:"merge", status:null, kind:"timeout", duration_ms:120007}]`，无 `body_summary`。

样例 C — P6 的配置重载失败（`gateway.jsonl.2:4534`，事件行）：
`at=2026-10-16T06:49:43.783Z`，`type=config_reload_failed`，`final_status=500`，`message="providers.json 修改后加载失败，保留当前配置: Expected property name or '}' in JSON at position 2 (line 1 column 3)"`。

样例 D — P4 的 402（`gateway.jsonl.2:9782`）：
`at=2026-10-23T08:34:10.803Z`，`final_status=402`，`error=upstream_error`，`model=claude-fable-5`，`client_agent=claude-code`，`duration_ms=5144`，`attempts=[{provider_id:"xc-anthropic-anthropic", status:402, kind:"upstream_error", duration_ms:5144}]`。

复核方式（只读，基于冻结副本）：`python3 -I` 顺序读取三个文件，按 `type` 缺失区分请求行/事件行，按 `model` 是否以 `-model` 结尾剔除夹具，再对 `final_status` 与 `error` 做交叉计数。分节数字全部来自同一遍扫描，未在同一小节内混用不同快照。

#### 6. 影响与处理优先级

| 优先级 | 事项 | 依据 | 建议动作 |
|---|---|---|---|
| P1 高 | 上游 400 无法定因 | 215 条 400 的 `body_summary` 全部脱敏，141/147 的 11-04/05 突发指向 agent2api | 让 400/402/404 保留上游 error 文本（脱敏 key 即可），否则每次突发都只能靠猜；先按 trace_id 抓 11-05T01:13Z 那 22 条请求的入参结构 |
| P2 高 | `provider_id` 在失败行缺失、`attempts` 不含成功尝试 | 678/856 失败行 `provider_id=null`；0 条 `attempts` 含 200 | 写入侧统一：失败行也填 `provider_id`，`attempts` 记录全部尝试（含胜出者），否则无法做 provider 级 SLO |
| P3 中 | 日志窗口按大小轮转，高峰期塌缩到约 10 天 | 两文件均 ≈10 MiB；10-26 单日 5,474 行 | 改按时间轮转或提高保留份数，至少覆盖一个完整事故周期 |
| P4 中 | 配置重载抖动 98 次失败，10-26 单日 50 次 | `config_reload_failed` 文案一致指向半写 JSON | 写入侧原子替换 + 重载前校验；对 `config_reload_failed` 频率告警（当前无告警迹象） |
| P5 中 | 502 候选耗尽伴随 120 s 等待 | 7 条 timeout 尝试 120,003–120,012 ms | 降低 per-candidate timeout 或加总预算，避免长尾 120 s |
| P6 低 | 模型表残留失效 ID | 404 集中在 `claude-fable-5-1`/`deepseek-...-1017`，且与 10-21/10-23 重载同窗口；`nvidia` 410 8 条 | 清理下线路由，加模型可用性预检 |
| P7 低 | 夹具流量混入生产日志 | 3,118 行 `*-model`，147 条人为失败 | 夹具走独立日志文件或加 `synthetic: true` 标记，否则 SLO 口径每次都要手工剔除 |
| — | 499（121 条）与 599（57 条） | 499 为客户端取消，599 为自定义流错误码 | 499 排除出 SLO；599 在外部监控侧补映射，否则会被当成未知状态 |

未覆盖：日志无请求正文与上游响应体，P1 的根因（请求结构 / 参数 / 上下文长度 / 上游下线）**无法从本文件判定**，上表 P1 只给到“需要补充什么证据”。P4 的 402 语义、`seq` 回退对应进程重启、缺失日对应假期，均为基于时间模式的推断，已在小节内标注置信度。

### 子审查：未提交核心链路（流式协议 / 角色归一化 / Agent2API 鉴权）

审查方式：只读代码 + 本地探针。工作树 4 个改动文件（`server/src/adapters/normalize.js`、`server/src/adapters/stream.js`、`server/src/core/agent2api.js`、`server/src/core/handler.js`）+ 2 个新增未跟踪测试（`tests/role-normalize.test.js`、`tests/stream-tool-name.test.js`）。运行副本与工作树逐文件 sha256 一致，即当前 17888 实例跑的就是这 4 个未提交改动。未改任何源码、配置或服务，未提交。

#### 1. 事实：验收已跑通

- `node --test tests/*.test.js` → 退出码 **0**，`tests 579 / pass 579 / fail 0`（新增 9 条：role-normalize 4 + stream-tool-name 5）。
- `npm --prefix ui run build` → 退出码 **0**，`✓ built in 293ms`。
- 反证：把两个新测试拷到 `git archive HEAD` 的干净副本上跑 → 退出码 **1**，6 条里 **5 条失败**。用例确实咬住了 HEAD 的旧行为，不是空转。
- 实机探针（`Agent2API` 3065 端口，不打印 key）：`/api/accounts`、`/api/checkin/status` 无鉴权 **401**、带 provider `api_key` **200**。`agent2api.js:107` 的 `authHeaders` 修复可验证生效。

#### 2. 事实：三处改动解决的实际问题

- **流式工具名空串污染（`stream.js:272` `resolveStreamToolName`，`normalize.js:75` `ensureToolNameDelta`）。** 解析层把空串降级成“缺失”，兜底只在编码出口做，并用 `ctx._toolNames` 区分“首帧”与“后续帧”。仓库内 `docs/tasks/20261102-1430-网关流式工具名被空串污染.md` 有 2026-11-02 xqapi 实测记录：旧实现让 Codex 认不出工具、AtomCode 连续 6 轮重复同一调用。
- **非流式聚合不再静默丢调用（`handler.js:857-862`）。** 旧 `filter((x) => x.name)` 会把“上游全程不给 name”的工具调用整条丢掉，客户端拿到 `finish_reason=tool_calls` 却零 `tool_call`。现改为先 `ensureToolName` 补名、再按 `name || id || arguments` 判定。
- **`developer` 角色归一（`normalize.js:201`）。** OpenAI 的 `developer` 是 `system` 别名，部分上游（注释记录 2026-11-04 WorkBuddy / copilot.tencent.com）对它直接回 400。入口两处（`chatRequestToCanonical`、`responsesRequestToCanonical`）都已归一。

#### 3. 风险：本次改动引入/暴露的 3 个问题（均未修，仅记录）

**R1（低，回归）非字符串 `name` 会让整条工具调用消失。**
`resolveStreamToolName`（`stream.js:274`）直接 `name.trim()`，没有 `typeof` 守卫；`stream.js:712`、`stream.js:758` 同样。对照组：`normalize.js:59` 的 `ensureToolName` 是有 `typeof name === 'string'` 检查的，同一文件里两套写法不一致。实测探针（假上游发 `function: { name: 123 }`）：
- HEAD：`HTTP 200, names=["unknown_tool"]`（虽然 name 是数字，但调用保留）
- 工作树：`HTTP 200, names=[]`（工具调用整条消失，`finish_reason` 仍在）

即脏上游把 name 发成数字时，本次改动把“坏名字”升级成了“丢调用”。建议：`resolveStreamToolName` 内先 `typeof name === 'string'` 再 trim，非字符串按缺失处理，并补一条用例。

**R2（中，行为变化）“首帧无名、后帧补名”的上游，占位名会先发出去。**
实测探针（首帧只给 `id`，第二帧才给 `name: 'read_file'`）：
- HEAD：`names=[null,"read_file"]`
- 工作树：`names=["unknown_tool","read_file"]`

Chat/Responses 出口靠“后到覆盖先到”最终仍是真名，可接受；但 Anthropic 出口（`stream.js:520`）的 `content_block_start` 一旦发出就改不了，这类上游会被永久锁在 `unknown_tool`。这是本次兜底下沉到出口的代价，不是原 bug 的回归。建议：Anthropic 出口在“首帧无 name 且有 id”时延后开块到拿到名字或第一段参数为止，否则记一条 `tool_name_missing` 观测字段。

**R3（中，语义不完整）`developer` 归一成 `system` 后，中段 system 仍会发给上游。**
`normalizeRole` 只改名、不合并。实测（messages 为 `system / user / developer`）：
- canonical：`messages=[user, system]`
- Anthropic 目标：`[{"role":"user"},{"role":"system","content":"s2"}]`

Anthropic 的 `messages` 只允许 `user`/`assistant`，`system` 只能放顶层 `system` 字段；中段 `role:"system"` 属非法请求。本次修复只解决了“`developer` 这个词进上游”，没解决“第二个 system 该去哪”。建议：非首位 `developer`/`system` 并入 `canonical.system`（用换行拼接）或降级成 `user` 前注；至少加一条断言锁住 Anthropic 目标的 role 集合。

#### 4. 影响与建议（按优先级）

| 优先级 | 事项 | 位置 | 建议动作 |
|---|---|---|---|
| P1 | 非字符串 name 丢调用 | `stream.js:274/712/758` | 加 `typeof name === 'string'` 守卫 + 回归用例（探针已可复现） |
| P2 | Anthropic 出口迟到的名字不可恢复 | `stream.js:514-535` | 首帧无名时延后开块，或补 `tool_name_missing` 计数 |
| P3 | 中段 system 进 Anthropic messages | `normalize.js:201`、`normalize.js:430-453` | 非首位 system 并入顶层 `system`，禁止 `role:"system"` 进 `messages` |
| P4 | 未提交改动无法按 SHA 回滚 | 运行副本 | 与上一节 P1「部署溯源」同一件事，dirty 状态需落成 commit |
| — | Agent2API 鉴权修复 | `agent2api.js:107` | 已验证有效（401→200）；`${ENV}` 引用缺失时 `resolveSecret` 抛错会走 catch 变原始错误文本，建议转可读提示 |

#### 5. 未覆盖

- 只跑了本地探针与仓库测试，**未对 17888 做真实上游回归**（需重启网关，超出只读约束）；`docs/tasks/20261102-1430-...md` 里记录的实机证据是 11-02 的，不代表当前进程。
- R1/R2 的探针脚本是临时文件（`/tmp/probe-*.mjs`），未纳入仓库；若要长期守着，应改写成 `tests/` 用例。
- 未审查 `agent2api.js` 之外的写接口（模型启停、签到计划）在鉴权失败时的 UI 降级路径。
- 未核验 `developer` 在 Responses 上游的实际拒收率（日志无该字段，无法反查）。
