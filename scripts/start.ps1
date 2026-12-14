# 启动 local-llm-gateway：确保依赖已装、前端已构建，然后前台跑 node server。
# 用法：
#   Set-Location D:\workspace\local-llm-gateway
#   powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\start-with-proxy.ps1
param([switch]$LockHeld)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$cliproxyScript = Join-Path $PSScriptRoot 'cliproxy.ps1'
$mutex = $null
$ownsLock = $false

function Assert-ProxyEnvironment {
    if ($env:LOCAL_LLM_GATEWAY_NETWORK_MODE -eq 'split') {
        if (-not $env:LOCAL_LLM_GATEWAY_EGRESS_PROXY) {
            throw '分流模式缺少 LOCAL_LLM_GATEWAY_EGRESS_PROXY'
        }
        if ($env:HTTP_PROXY -or $env:HTTPS_PROXY -or $env:NODE_USE_ENV_PROXY -eq '1') {
            throw '分流模式要求 Node 网关代理变量为空'
        }
        return
    }
    if ($env:LOCAL_LLM_GATEWAY_NETWORK_MODE -ne 'proxy-all') {
        throw '缺少 LOCAL_LLM_GATEWAY_NETWORK_MODE；请通过 scripts\start-with-proxy.ps1 启动'
    }
    foreach ($name in @('HTTP_PROXY', 'HTTPS_PROXY')) {
        $value = (Get-Item "Env:$name" -ErrorAction SilentlyContinue).Value
        if (-not $value) {
            throw "缺少 $name；请通过 scripts\start-with-proxy.ps1 启动，避免网关直连上游"
        }
    }
    if ($env:NODE_USE_ENV_PROXY -ne '1') {
        throw '缺少 NODE_USE_ENV_PROXY=1；请通过 scripts\start-with-proxy.ps1 启动，避免 Node provider 直连上游'
    }
}

Assert-ProxyEnvironment

Push-Location $root
try {
    if (-not $LockHeld) {
        $mutex = New-Object Threading.Mutex($false, 'Local\local-llm-gateway-lifecycle')
        try { $ownsLock = $mutex.WaitOne(30000) } catch [Threading.AbandonedMutexException] { $ownsLock = $true }
        if (-not $ownsLock) { throw '等待 local-llm-gateway 生命周期锁超时（30s）' }
    }
    if (-not (Test-Path (Join-Path $root 'node_modules'))) {
        Write-Host '[start] 安装后端依赖...'
        npm install
    }
    if (-not (Test-Path (Join-Path $root 'ui\node_modules'))) {
        Write-Host '[start] 安装前端依赖...'
        npm --prefix ui install
    }
    if (-not (Test-Path (Join-Path $root 'ui\dist\index.html'))) {
        Write-Host '[start] 构建前端...'
        npm --prefix ui run build
    }
    if (-not (Test-Path (Join-Path $root 'config\providers.json'))) {
        Write-Host '[start] 首次运行：从 providers.example.json 生成 config/providers.json，请稍后在面板或该文件里填真实 provider'
    }

    Write-Host '[start] 启动 CLIProxyAPI ...'
    $cliproxyStarted = & $cliproxyScript -Action start

    try {
        # 健康检查异步跑：结果写入 logs/health.log，控制台继续留给网关日志。
        # 网关起来后 Python 出口(8788) 才会被拉起，所以给 30s 轮询窗口。
        $healthScript = Join-Path $PSScriptRoot 'health-check.ps1'
        Start-Process -FilePath 'powershell.exe' `
            -ArgumentList @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-File', "`"$healthScript`"") `
            -WorkingDirectory $root -WindowStyle Hidden | Out-Null

        # 启动临界区结束：允许 stop/restart 获取生命周期锁；Node 常驻本身不持锁。
        if ($ownsLock -and $mutex) { $mutex.ReleaseMutex() | Out-Null; $ownsLock = $false }
        Write-Host '[start] 启动 local-llm-gateway ... (健康检查约 30s 后写入 logs\health.log)'
        node server/src/index.js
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
    Pop-Location
}
