# 带上游代理环境变量启动网关：Node/Go 服务端程序不读 Windows 系统代理，
# 直连型 provider（pie/x/just/go/nvidia 等）的出站必须靠这两个变量走 v2ray。
# CLIProxyAPI 自己的代理在 .zcode/cliproxy/config.yaml 的 proxy-url 里，不在此处。
#
# 用法：
#   powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\start-with-proxy.ps1            # 前台启动
#   powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\start-with-proxy.ps1 -Background # 后台启动（写 logs/gateway.out.log）
#
# 前提：v2ray 已运行，HTTP 入站端口 10808（与 CLIProxyAPI config.yaml 的 proxy-url 一致）。

param(
    [string]$Proxy = 'http://127.0.0.1:10808',
    [switch]$Background
)

$ErrorActionPreference = 'Stop'
$env:HTTP_PROXY = $Proxy
$env:HTTPS_PROXY = $Proxy
# 本地回环绝不能进代理：merge(8788) 与 CLIProxyAPI(8317) 的内网跳转会被截走
$env:NO_PROXY = '127.0.0.1,localhost'
# Node 24 实验开关：让 fetch/undici 读 HTTP(S)_PROXY（只认 http:// 代理地址，不认 socks5://）
$env:NODE_USE_ENV_PROXY = '1'

Write-Host "[start-with-proxy] 代理环境变量: HTTP(S)_PROXY=$Proxy NO_PROXY=$env:NO_PROXY NODE_USE_ENV_PROXY=1"

if ($Background) {
    & (Join-Path $PSScriptRoot 'start-background.ps1')
} else {
    & (Join-Path $PSScriptRoot 'start.ps1')
}
