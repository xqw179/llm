# CLIProxyAPI 集成

local-llm-gateway 可以把 CLIProxyAPI 作为本机 sidecar 一起启动。网关仍监听
`127.0.0.1:17888`，CLIProxyAPI 监听 `127.0.0.1:8317`；`config/providers.json`
里的 `codex-local` provider 指向后者。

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

## 一起启动和停止

前台启动：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\start.ps1
```

无窗口启动：双击 `scripts\start.vbs`。这两个入口都会先启动 CLIProxyAPI，
再启动 local-llm-gateway；网关退出时会停止本次由项目启动的 CLIProxyAPI。

手动停止：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\stop.ps1
```

联动脚本会用项目专属 PID 文件和完整可执行文件路径、`--config` 参数确认进程
身份，不会因为 8317 被其他程序占用而误杀其他进程。CLIProxyAPI 日志位于
`.zcode/cliproxy/logs/cliproxy.out.log` 和 `cliproxy.err.log`。

## 账号和模型

新增 Codex OAuth 账号后，把 CLIProxyAPI 生成的 auth 文件放入 `auth` 目录即可；
CLIProxyAPI 自己负责多账号选择，网关不需要新增 provider。客户端继续请求
`gpt-5.6-luna`、`gpt-5.6-sol` 或 `gpt-5.6-terra`，网关会优先使用
`codex-local`，其他 provider 作为故障转移。
