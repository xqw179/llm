# CLIProxyAPI 集成

local-llm-gateway 可以把 CLIProxyAPI 作为本机 sidecar 一起启动。网关仍监听
`127.0.0.1:17888`，CLIProxyAPI 监听 `127.0.0.1:8317`；`config/providers.json`
里的 `codex-local` provider 指向后者。Python 出站出口是另一项可选的 sidecar，
只在存在启用且 `egress: "python"` 的 provider 时自动启动。

### Python 出口的触发条件

网关只为**启用且显式标了 `egress: "python"`** 的 provider 启动本机 Python 出口
（`vendor/python_egress.py`，监听 `127.0.0.1:8788`）。判定不再看 `base_url`：
`base_url` 始终是真实上游地址，出口只是在出站那一跳代发。

未标 `egress` 的 provider 一律由 Node 直接请求，不会启动、也不要求本机 8788
监听。健康检查同样只在确有 `egress: "python"` 的 provider 时才探测该端口。

> 2026-11 起，原先的 Merge Gateway（`https://api-gateway.merge.dev/v1`）已因
> 上游 402 + Cloudflare 强拦而移除；其专用反代已泛化成这套通用出口。

## 目录和首次准备

CLIProxyAPI 的本机运行文件放在：

```text
.zcode/cliproxy/
  cli-proxy-api.exe
  config.yaml
  auth/*.json
```

`auth/*.json` 包含 OAuth access/refresh token，二进制、配置和日志都是本机运行
时文件，均已加入 `.gitignore`，不能提交到 Git。

当前启动脚本还兼容项目根目录下已有的 `cli-proxy-api.exe`，便于沿用旧的本机
部署；新部署建议放到 `.zcode/cliproxy/cli-proxy-api.exe`。

CLIProxyAPI 的 `config.yaml` 应将 `auth-dir` 指向 `.zcode/cliproxy/auth`，并按
网络环境配置 `proxy-url`。当前 Codex OAuth 链路需要先启动本机 `10808` 代理，
否则可能出现地区限制或无法连接 `chatgpt.com`。

## 一起启动、重启和停止

前台启动（默认通过本机美国代理 `127.0.0.1:10808`）：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\start-with-proxy.ps1
```

普通 provider 直连、Python 出口单独走代理、CLIProxyAPI 继续使用自身
`config.yaml` 中 `proxy-url` 的分流模式：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\start-with-proxy.ps1 `
  -DirectUpstreams
```

分流模式会清除 Node 网关的 `HTTP_PROXY`、`HTTPS_PROXY` 与
`NODE_USE_ENV_PROXY`，并把 `-Proxy` 写入专用变量
`LOCAL_LLM_GATEWAY_EGRESS_PROXY`。网关据此为 Python sidecar 单独注入代理，
同时将 sidecar 的 `NO_PROXY` 收口为回环地址。需要走出口的 provider 加
`egress: "python"` 即可，`base_url` 保持真实上游。

网络模式与 sidecar 代理也可以在管理面板「首页总览 → 运行状态 → 网络模式」
里设置：保存会写入 `config/providers.json` 的 `gateway.network_mode` 与
`gateway.egress_proxy`，之后不带 `-DirectUpstreams` 启动也会按配置分流。
取值优先级为 CLI 参数 > 环境变量 > 配置文件；改动完整生效需要重启网关。

无窗口常驻启动：双击 `scripts\start.vbs`。它现在也会调用带代理入口，并把同一个代理地址
传给 local-llm-gateway；只有启用了 loopback:8788 provider 时，网关才会自动拉起
Python 出口并让其继承该代理环境。如果代理端口
未监听，启动会在拉起 CLIProxyAPI 和网关前直接失败。

`start.ps1` 与 `start-background.ps1` 是底层启动脚本，不应直接运行；它们只接受入口脚本
设置的 `proxy-all` 或 `split` 网络模式，并校验对应环境变量。需要切换代理端口时，在入口上
显式传入，例如：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\start-with-proxy.ps1 `
  -Proxy http://127.0.0.1:10808
```

### 安全后台重启（推荐）

若当前 Agent/客户端正在通过该网关调用模型，**不要先单独执行 `stop.ps1`**：关闭
17888 会让当前会话失去模型出口，下一条“启动”指令可能永远发不出来。改用：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\restart-background.ps1
```

保持分流模式重启：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\restart-background.ps1 `
  -DirectUpstreams
```

该命令只负责拉起脱离当前会话的隐藏 Worker 并立即返回；Worker 会在生命周期锁内完成：
配置与运行文件预检 → 安全停止经身份确认的旧 gateway/python-egress → 确认端口释放 → 后台启动
新实例 → 轮询 `/api/ping` 确认新的 `boot_id`。默认使用 `http://127.0.0.1:10808`，并把
该代理地址传给新网关；若配置里有 `egress: "python"` 的 provider，也会传给 Python 出口；
如果代理端口不同，可显式传入 `-Proxy`。结果写入 `logs/restart.log`，健康检查结果写入
`logs/health.log`，其中 `python-egress` 项仅在实际启用本机 8788 配置时出现。

它避免“停掉后无法自救”，但**不是零停机**：17888 为固定端口，正在进行的普通请求或
SSE 流会在切换时短暂中断。需要真正请求无中断的版本交接时，必须另行引入稳定反向代理
或 Supervisor + 双 Worker。

### 服务端开发自动重启

服务端日常修改用下面入口，Node 会监听 `server/src` 依赖变更并自动重启 gateway：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\start-dev-with-proxy.ps1
```

开发分流模式在同一命令后增加 `-DirectUpstreams`。

全代理模式会启动本机 CLIProxyAPI，设置 `HTTP_PROXY`、`HTTPS_PROXY`、`NO_PROXY` 与
`NODE_USE_ENV_PROXY=1`，再运行 `node --watch server/src/index.js`；该模式要求支持环境代理的
Node.js 版本。分流模式会清除 Node 代理环境，只向 Python 出口 sidecar 注入专用代理。按 Ctrl+C
会停止 watch 与本次新启动的 sidecar。自动 reload 同样会中断进行中的请求；它只是免手动
重启，不是零停机。

`POST /api/reload` 只重读 `config/providers.json`，用于 provider/路由/推理 key/管理 key 等配置修改；
它**不能加载服务端 JavaScript 代码**。`gateway.host` 或 `gateway.port` 修改也仍须重启。

### 手动停止

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\stop.ps1
```

仅在不依赖当前网关继续执行后续操作时使用。脚本只会停止命令行可确认属于本项目的
`node server/src/index.js`、`python_egress.py` 和项目受管的 CLIProxyAPI；端口被未知进程占用
时会拒绝操作而不是误杀。CLIProxyAPI 日志位于
`.zcode/cliproxy/logs/cliproxy.out.log` 和 `cliproxy.err.log`。

## 账号和模型

新增 Codex OAuth 账号后，把 CLIProxyAPI 生成的 auth 文件放入 `auth` 目录即可；
CLIProxyAPI 自己负责多账号选择，网关不需要新增 provider。客户端继续请求
`gpt-5.6-luna`、`gpt-5.6-sol` 或 `gpt-5.6-terra`，网关会优先使用
`codex-local`，其他 provider 作为故障转移。
