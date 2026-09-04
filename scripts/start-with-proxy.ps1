# 带上游代理环境变量启动网关：Node/Go 服务端程序不读 Windows 系统代理，
# 直连型 provider（pie/x/just/go/nvidia 等）的出站必须靠这两个变量走 v2ray。
# CLIProxyAPI 自己的代理在 .zcode/cliproxy/config.yaml 里，不在此处。
#
# 用法：
#   powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\start-with-proxy.ps1
#   powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\start-with-proxy.ps1 -Background
#   powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\start-with-proxy.ps1 -Proxy http://127.0.0.1:10808
param(
    [string]$Proxy = 'http://127.0.0.1:10808',
    [switch]$Background,
    [switch]$LockHeld
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$originalProxyEnv = @{
    HTTP_PROXY = $env:HTTP_PROXY
    HTTPS_PROXY = $env:HTTPS_PROXY
    NO_PROXY = $env:NO_PROXY
    NODE_USE_ENV_PROXY = $env:NODE_USE_ENV_PROXY
}
function Assert-ProxyNodeVersion {
    $versionText = (& node --version 2>$null).Trim()
    if ($versionText -notmatch '^v(\d+)\.(\d+)\.') { throw "无法识别 Node 版本: $versionText" }
    $major = [int]$Matches[1]
    $minor = [int]$Matches[2]
    # NODE_USE_ENV_PROXY 从 Node 24.5.0 / 22.21.0 起可用；更早版本会静默直连。
    if (($major -eq 24 -and $minor -lt 5) -or ($major -eq 22 -and $minor -lt 21) -or ($major -lt 22)) {
        throw "当前 Node.js 为 $versionText；本脚本要求 Node.js 24.5+（或 22.21+），以确保 NODE_USE_ENV_PROXY 生效"
    }
}

function Merge-NoProxy {
    param([string]$Existing)
    $items = @($Existing -split ',' | ForEach-Object { $_.Trim() } | Where-Object { $_ })
    foreach ($loopback in @('127.0.0.1', 'localhost', '::1')) {
        if ($items -notcontains $loopback) { $items += $loopback }
    }
    return $items -join ','
}

function Assert-ProxyEndpoint {
    param([string]$ProxyUrl)
    try {
        $uri = [Uri]$ProxyUrl
    } catch {
        throw "代理地址不是合法 URI: $ProxyUrl"
    }
    if ($uri.Scheme -ne 'http' -or -not $uri.Host -or $uri.Port -le 0) {
        throw "代理地址必须是可用的 http://host:port URI（当前为 $ProxyUrl）"
    }

    $client = New-Object System.Net.Sockets.TcpClient
    try {
        $task = $client.ConnectAsync($uri.Host, $uri.Port)
        if (-not $task.Wait(3000)) {
            throw "连接代理超时（$($uri.Host):$($uri.Port)）"
        }
        if (-not $client.Connected) {
            throw "无法连接代理（$($uri.Host):$($uri.Port)）"
        }
    } catch {
        throw "代理不可用（$ProxyUrl）：$($_.Exception.Message)"
    } finally {
        $client.Dispose()
    }
}

try {
    Assert-ProxyNodeVersion
    Assert-ProxyEndpoint $Proxy
    # 变量只存在于该脚本及其子进程，不污染调用者 shell。
    $env:HTTP_PROXY = $Proxy
    $env:HTTPS_PROXY = $Proxy
    $env:NO_PROXY = Merge-NoProxy $env:NO_PROXY
    $env:NODE_USE_ENV_PROXY = '1'
    Write-Host "[start-with-proxy] 代理环境变量: HTTP(S)_PROXY=$Proxy NO_PROXY=$env:NO_PROXY NODE_USE_ENV_PROXY=1"

    $childScript = if ($Background) { Join-Path $PSScriptRoot 'start-background.ps1' } else { Join-Path $PSScriptRoot 'start.ps1' }
    if ($LockHeld) {
        & $childScript -LockHeld:$true
    } else {
        & $childScript
    }
}
finally {
    foreach ($name in @('HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'NODE_USE_ENV_PROXY')) {
        $value = $originalProxyEnv[$name]
        if ($null -eq $value) { Remove-Item "Env:$name" -ErrorAction SilentlyContinue }
        else { Set-Item "Env:$name" $value }
    }
}
