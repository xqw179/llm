# 后台无窗口启动（供 start.vbs / restart-background.ps1 调用），日志写入 logs/gateway.out.log。
# 生命周期锁只覆盖“检查端口 + 启动 sidecar + 启动 gateway”临界区，Node 常驻后释放；
# 否则正常运行时 stop.ps1 会一直等锁，无法停止服务。
param([switch]$LockHeld)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$cliproxyScript = Join-Path $PSScriptRoot 'cliproxy.ps1'
$healthScript = Join-Path $PSScriptRoot 'health-check.ps1'
$logDir = Join-Path $root 'logs'
$cfgPath = Join-Path $root 'config\providers.json'
$runtimePath = Join-Path $logDir 'gateway.runtime.json'
$mutex = $null
$ownsLock = $false
if (-not (Test-Path $logDir -PathType Container)) { New-Item -ItemType Directory -Path $logDir -Force | Out-Null }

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

function Read-GatewayPort {
    $port = 17888
    if (Test-Path $runtimePath -PathType Leaf) {
        try {
            $runtime = [IO.File]::ReadAllText($runtimePath, [Text.Encoding]::UTF8) | ConvertFrom-Json
            $candidate = [int]$runtime.port
            if ($candidate -gt 0 -and $candidate -le 65535) { return $candidate }
        } catch {}
    }
    if (Test-Path $cfgPath -PathType Leaf) {
        $cfg = [IO.File]::ReadAllText($cfgPath, [Text.Encoding]::UTF8) | ConvertFrom-Json
        $candidate = [int]$cfg.gateway.port
        if ($candidate -gt 0 -and $candidate -le 65535) { return $candidate }
    }
    return $port
}

function Test-TcpListening([int]$Port) {
    $client = New-Object System.Net.Sockets.TcpClient
    try {
        $task = $client.ConnectAsync('127.0.0.1', $Port)
        return $task.Wait(1500) -and $client.Connected
    } catch {
        return $false
    } finally {
        $client.Dispose()
    }
}

function Assert-GatewayPortFree([int]$Port) {
    if (Test-TcpListening $Port) {
        throw "gateway 端口 $Port 已被占用；未启动第二个实例"
    }
}

Set-Location $root
$logFile = Join-Path $logDir 'gateway.out.log'
try {
    if (-not $LockHeld) {
        $mutex = New-Object Threading.Mutex($false, 'Local\local-llm-gateway-lifecycle')
        try { $ownsLock = $mutex.WaitOne(30000) } catch [Threading.AbandonedMutexException] { $ownsLock = $true }
        if (-not $ownsLock) { throw '等待 local-llm-gateway 生命周期锁超时（30s）' }
    }

    $gatewayPort = Read-GatewayPort
    Assert-GatewayPortFree $gatewayPort
    Write-Host "[start-background] gateway port $gatewayPort is free"

    Write-Host '[start-background] 启动 CLIProxyAPI ...'
    $cliproxyStarted = & $cliproxyScript -Action start

    # 在锁内拉起 Node，确认它已经开始监听，再释放锁；否则另一个启动入口可能
    # 在“sidecar 已起、gateway 尚未 bind”的空窗中抢先启动第二个实例。
    $gatewayErrorLog = Join-Path $logDir 'gateway.err.log'
    Write-Host '[start-background] 启动 local-llm-gateway ...'
    $nodeProcess = Start-Process -FilePath 'node' `
        -ArgumentList @('server/src/index.js') `
        -WorkingDirectory $root `
        -RedirectStandardOutput $logFile `
        -RedirectStandardError $gatewayErrorLog `
        -WindowStyle Hidden -PassThru
    $readyDeadline = [DateTime]::UtcNow.AddSeconds(15)
    do {
        if ($nodeProcess.HasExited) { throw "local-llm-gateway 启动失败 (exit $($nodeProcess.ExitCode)); see $gatewayErrorLog" }
        if (Test-TcpListening $gatewayPort) { break }
        Start-Sleep -Milliseconds 250
    } while ([DateTime]::UtcNow -lt $readyDeadline)
    if (-not (Test-TcpListening $gatewayPort)) { throw "gateway 端口 $gatewayPort 在 15s 内未开始监听; see $gatewayErrorLog" }

    # 临界区到此结束；Node 常驻本身不持锁，stop/restart 可以正常获取锁。
    if ($ownsLock -and $mutex) { $mutex.ReleaseMutex() | Out-Null; $ownsLock = $false }
    if (Test-Path $healthScript -PathType Leaf) {
        Start-Process -FilePath 'powershell.exe' `
            -ArgumentList @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-File', "`"$healthScript`"") `
            -WorkingDirectory $root -WindowStyle Hidden | Out-Null
    }
    Wait-Process -Id $nodeProcess.Id
    if ($nodeProcess.ExitCode -ne 0) { throw "local-llm-gateway 已退出 (exit $($nodeProcess.ExitCode)); see $gatewayErrorLog" }
}
finally {
    if ($ownsLock -and $mutex) { $mutex.ReleaseMutex() | Out-Null }
    if ($mutex) { $mutex.Dispose() }
    if ($cliproxyStarted -eq $true) {
        & $cliproxyScript -Action stop
    }
}
