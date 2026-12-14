# 带代理的开发 watch 入口：服务端文件变更后由 node --watch 自动重启 gateway。
# 不安装依赖、不构建 UI；缺依赖时请先运行 scripts\start.ps1。
#
# 用法：
#   powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\start-dev-with-proxy.ps1
#   powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\start-dev-with-proxy.ps1 -Proxy http://127.0.0.1:10808
#   powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\start-dev-with-proxy.ps1 -DirectUpstreams
#
# Ctrl+C 会停止 watch 和本次新拉起的 CLIProxyAPI。服务端自动重启期间，正在进行的
# 请求会短暂中断；它解决的是免手动重启，并非零停机交接。
param(
    [string]$Proxy = 'http://127.0.0.1:10808',
    [switch]$DirectUpstreams
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$cliproxyScript = Join-Path $PSScriptRoot 'cliproxy.ps1'
$healthScript = Join-Path $PSScriptRoot 'health-check.ps1'
$originalProxyEnv = @{
    HTTP_PROXY = $env:HTTP_PROXY
    HTTPS_PROXY = $env:HTTPS_PROXY
    NO_PROXY = $env:NO_PROXY
    NODE_USE_ENV_PROXY = $env:NODE_USE_ENV_PROXY
    LOCAL_LLM_GATEWAY_EGRESS_PROXY = $env:LOCAL_LLM_GATEWAY_EGRESS_PROXY
    LOCAL_LLM_GATEWAY_NETWORK_MODE = $env:LOCAL_LLM_GATEWAY_NETWORK_MODE
}
$mutex = $null
$ownsLock = $false

function Assert-Node24 {
    $versionText = (& node --version 2>$null).Trim()
    if (-not $versionText) { throw '找不到 node.exe；请先安装 Node.js 24.5+（或 22.21+）' }
    if ($versionText -notmatch '^v(\d+)\.(\d+)\.') { throw "无法识别 Node 版本: $versionText" }
    $major = [int]$Matches[1]
    $minor = [int]$Matches[2]
    if (($major -eq 24 -and $minor -lt 5) -or ($major -eq 22 -and $minor -lt 21) -or ($major -lt 22)) {
        throw "当前 Node.js 为 $versionText；请使用 Node.js 24.5+（或 22.21+），以确保 NODE_USE_ENV_PROXY 生效"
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

Push-Location $root
try {
    if (-not $DirectUpstreams) { Assert-Node24 }
    if (-not (Test-Path (Join-Path $root 'node_modules') -PathType Container)) {
        throw '后端依赖未安装；请先运行 scripts\start.ps1'
    }
    if (-not (Test-Path (Join-Path $root 'server\src\index.js') -PathType Leaf)) {
        throw '找不到 server/src/index.js'
    }
    if (-not (Test-Path $cliproxyScript -PathType Leaf)) { throw "找不到 $cliproxyScript" }
    if (-not (Test-Path $healthScript -PathType Leaf)) { throw "找不到 $healthScript" }

    # 变量只存在于本脚本的 PowerShell 进程和它的子进程：PowerShell 脚本退出后，
    # 调用者 shell 不会残留 HTTP(S)_PROXY/NODE_USE_ENV_PROXY。
    $env:LOCAL_LLM_GATEWAY_EGRESS_PROXY = $Proxy
    $env:NO_PROXY = Merge-NoProxy $env:NO_PROXY
    if ($DirectUpstreams) {
        foreach ($name in @('HTTP_PROXY', 'HTTPS_PROXY')) {
            Remove-Item "Env:$name" -ErrorAction SilentlyContinue
        }
        Remove-Item Env:NODE_USE_ENV_PROXY -ErrorAction SilentlyContinue
        $env:LOCAL_LLM_GATEWAY_NETWORK_MODE = 'split'
        Write-Host "[dev] 分流模式: Node providers 直连; Python 出口代理=$Proxy; CPA 使用自身配置"
    } else {
        $env:HTTP_PROXY = $Proxy
        $env:HTTPS_PROXY = $Proxy
        $env:LOCAL_LLM_GATEWAY_EGRESS_PROXY = $null
        $env:NODE_USE_ENV_PROXY = '1'
        $env:LOCAL_LLM_GATEWAY_NETWORK_MODE = 'proxy-all'
        Write-Host "[dev] 全代理模式: HTTP(S)_PROXY=$Proxy NO_PROXY=$env:NO_PROXY NODE_USE_ENV_PROXY=1"
    }

    $mutex = New-Object Threading.Mutex($false, 'Local\local-llm-gateway-lifecycle')
    try { $ownsLock = $mutex.WaitOne(30000) } catch [Threading.AbandonedMutexException] { $ownsLock = $true }
    if (-not $ownsLock) { throw '等待 local-llm-gateway 生命周期锁超时（30s）' }

    Write-Host '[dev] 启动 CLIProxyAPI ...'
    $cliproxyStarted = & $cliproxyScript -Action start
    try {
        # 先启动 sidecar，再异步健康检查；网关启动后 Python 出口(8788) 会由 index.js 拉起，
        # 默认 30s 轮询窗口足够覆盖三项就绪。结果写 logs/health.log。
        Start-Process -FilePath 'powershell.exe' `
            -ArgumentList @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-File', "`"$healthScript`"") `
            -WorkingDirectory $root -WindowStyle Hidden | Out-Null

        if ($ownsLock -and $mutex) { $mutex.ReleaseMutex() | Out-Null; $ownsLock = $false }
        Write-Host '[dev] 启动 node --watch server/src/index.js（Ctrl+C 停止）...'
        & node --watch server/src/index.js
        if ($LASTEXITCODE -ne 0) { throw "node --watch 已退出 (exit $LASTEXITCODE)" }
    }
    finally {
        if ($cliproxyStarted -eq $true) {
            & $cliproxyScript -Action stop
        }
    }
}
finally {
    if ($ownsLock -and $mutex) { $mutex.ReleaseMutex() | Out-Null }
    if ($mutex) { $mutex.Dispose() }
    foreach ($name in @('HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'NODE_USE_ENV_PROXY', 'LOCAL_LLM_GATEWAY_EGRESS_PROXY', 'LOCAL_LLM_GATEWAY_NETWORK_MODE')) {
        $value = $originalProxyEnv[$name]
        if ($null -eq $value) { Remove-Item "Env:$name" -ErrorAction SilentlyContinue }
        else { Set-Item "Env:$name" $value }
    }
    Pop-Location
}
