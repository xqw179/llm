# 安全停止 local-llm-gateway：只停止可确认属于本项目的 gateway / Python 出口 / 受管 CLIProxyAPI。
# 不要在当前唯一依赖本网关的 Agent 会话里单独运行本脚本；请改用 restart-background.ps1，
# 它会在独立后台 Worker 中完成停启，避免停掉模型出口后无法继续执行启动步骤。
#
# -LockHeld 仅供 restart-background.ps1 的 Worker 内部调用：外部直接调用时本脚本会获取生命周期锁。
param(
    [switch]$LockHeld,
    [switch]$CheckOnly
)

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Net.Http -ErrorAction SilentlyContinue
$root = Split-Path -Parent $PSScriptRoot
$cfgPath = Join-Path $root 'config\providers.json'
$runtimePath = Join-Path $root 'logs\gateway.runtime.json'
$cliproxyScript = Join-Path $PSScriptRoot 'cliproxy.ps1'
$cliproxyPidPath = Join-Path $root 'logs\cliproxy.pid'
$script:runtimePortForFallback = 0
$script:runtimePidForFallback = 0
$script:gatewayRuntime = $null
$mutex = $null
$ownsLock = $false

function Get-ProcessDescriptor {
    param([int]$ProcessId)
    $cim = Get-CimInstance Win32_Process -Filter "ProcessId=$ProcessId" -ErrorAction SilentlyContinue
    if ($cim) { return $cim }
    $process = Get-Process -Id $ProcessId -ErrorAction SilentlyContinue
    if (-not $process) { return $null }
    return [pscustomobject]@{
        ProcessId = [int]$process.Id
        ParentProcessId = 0
        Name = [string]$process.Name
        CommandLine = ''
    }
}

function Get-GatewayPingBootId {
    param([int]$Port)
    $handler = $null; $client = $null
    try {
        $handler = New-Object System.Net.Http.HttpClientHandler
        $handler.UseProxy = $false
        $client = New-Object System.Net.Http.HttpClient($handler)
        $client.Timeout = [TimeSpan]::FromSeconds(2)
        $response = $client.GetAsync("http://127.0.0.1:$Port/api/ping").GetAwaiter().GetResult()
        $text = $response.Content.ReadAsStringAsync().GetAwaiter().GetResult()
        $response.Dispose()
        $body = $text | ConvertFrom-Json
        if ($body.ok -eq $true -and $body.name -eq 'local-llm-gateway' -and $body.boot_id) {
            return [string]$body.boot_id
        }
    } catch {} finally {
        if ($client) { $client.Dispose() }
        if ($handler) { $handler.Dispose() }
    }
    return $null
}

function Test-RuntimeGateway {
    param([object]$Runtime)
    try {
        $runtimePid = [int]$Runtime.pid
        $runtimePort = [int]$Runtime.port
        $expectedEntry = [IO.Path]::GetFullPath((Join-Path $root 'server\src\index.js'))
        $runtimeEntry = [IO.Path]::GetFullPath([string]$Runtime.entry)
        if ($runtimePid -le 0 -or $runtimePort -le 0 -or $runtimePort -gt 65535 -or $runtimeEntry -ine $expectedEntry) { return $false }
        $process = Get-ProcessDescriptor $runtimePid
        if (-not $process -or $process.Name -notmatch '^node(?:\.exe)?$') { return $false }
        $listenerIds = @(Get-ListeningConnections $runtimePort | ForEach-Object { [int]$_.OwningProcess })
        if ($listenerIds -notcontains $runtimePid) { return $false }
        $liveBootId = Get-GatewayPingBootId $runtimePort
        if (-not $liveBootId) { return $false }
        if ($Runtime.boot_id -and [string]$Runtime.boot_id -ne $liveBootId) { return $false }
        return $true
    } catch { return $false }
}

function Read-GatewayPort {
    # 优先使用网关启动时写入的实际 runtime 清单；providers.json 可能已被
    # /api/reload 改过 host/port，但旧进程仍绑定原端口。
    if (Test-Path $runtimePath -PathType Leaf) {
        try {
            $runtime = ([IO.File]::ReadAllText($runtimePath, [Text.Encoding]::UTF8) | ConvertFrom-Json)
            $runtimePort = [int]$runtime.port
            $runtimePid = [int]$runtime.pid
            if (Test-RuntimeGateway $runtime) {
                $script:gatewayRuntime = $runtime
                $script:runtimePortForFallback = $runtimePort
                $script:runtimePidForFallback = $runtimePid
                return $runtimePort
            }
        } catch {}
    }
    $port = 17888
    if (-not (Test-Path $cfgPath -PathType Leaf)) { return $port }
    try {
        # Windows PowerShell 5.1 的 Get-Content 默认按 ANSI 解码 UTF-8 无 BOM 文件，
        # provider 中文名会让 ConvertFrom-Json 失败；明确 UTF-8 才与 Node loader 一致。
        $raw = [IO.File]::ReadAllText($cfgPath, [Text.Encoding]::UTF8)
        $cfg = $raw | ConvertFrom-Json
        $candidate = [int]$cfg.gateway.port
        if ($candidate -gt 0 -and $candidate -le 65535) { return $candidate }
    } catch {
        throw "无法读取 gateway.port（$cfgPath）: $($_.Exception.Message)"
    }
    return $port
}

function Get-ListeningConnections {
    param([int]$Port)
    $found = @()
    try { $found = @(Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction Stop) } catch { $found = @() }
    # Get-NetTCPConnection may be unavailable/restricted. netstat -ano is read-only
    # and normally usable without elevation; parse only strict TCP LISTENING rows.
    $netstat = @(Get-Command netstat.exe -ErrorAction SilentlyContinue)
    if ($netstat) {
        try {
            foreach ($line in (& netstat.exe -ano -p tcp 2>$null)) {
                if ($line -match '^\s*TCP\s+\S+:(\d+)\s+\S+\s+LISTENING\s+(\d+)\s*$' -and [int]$Matches[1] -eq $Port) {
                    $found += [pscustomobject]@{ LocalPort = $Port; OwningProcess = [int]$Matches[2]; State = 'Listen' }
                }
            }
        } catch { }
    }
    return @($found | Sort-Object OwningProcess -Unique)
}

function Get-ListenerProcesses {
    param([int]$Port)
    $connections = @(Get-ListeningConnections $Port)
    $pids = @($connections | ForEach-Object { $_.OwningProcess } | Select-Object -Unique)
    # If both enumeration methods are blocked, the runtime PID is still a safe
    # project-scoped fallback. It is later checked again by Assert-SafeToStop.
    if ($pids.Count -eq 0 -and $Port -eq ([int]$script:runtimePortForFallback)) {
        if ($script:runtimePidForFallback -gt 0) { $pids = @($script:runtimePidForFallback) }
    }
    return @($pids | ForEach-Object { Get-ProcessDescriptor ([int]$_) } | Where-Object { $_ })
}

function Test-ProjectCommandLine {
    param([string]$CommandLine)
    $normalized = $CommandLine -replace '/', '\\'
    $projectRoot = [IO.Path]::GetFullPath($root) -replace '/', '\\'
    return $normalized.IndexOf($projectRoot, [StringComparison]::OrdinalIgnoreCase) -ge 0
}

function Get-ProcessAncestors {
    param([object]$Process)
    $current = $Process
    for ($i = 0; $i -lt 8 -and $current; $i++) {
        $current = Get-CimInstance Win32_Process -Filter "ProcessId=$($current.ParentProcessId)" -ErrorAction SilentlyContinue
        if ($current) { $current }
    }
}

function Test-GatewayProcess {
    param([object]$Process)
    if (-not $Process -or $Process.Name -notmatch '^node(?:\.exe)?$') { return $false }
    if ($script:gatewayRuntime -and [int]$script:gatewayRuntime.pid -eq [int]$Process.ProcessId) { return $true }
    $commandLine = ([string]$Process.CommandLine) -replace '/', '\\'
    $entry = [IO.Path]::GetFullPath((Join-Path $root 'server\src\index.js')) -replace '/', '\\'

    # 优先用网关自己写的 runtime 清单确认 PID+入口；清单缺失时接受绝对入口，
    # 或接受相对入口但要求进程父链含本项目根路径。这样兼容旧启动链，又不凭
    # 一个通用文件名误杀其他项目。
    if (Test-Path $runtimePath -PathType Leaf) {
        try {
            $runtime = [IO.File]::ReadAllText($runtimePath, [Text.Encoding]::UTF8) | ConvertFrom-Json
            if ([int]$runtime.pid -eq [int]$Process.ProcessId -and
                ([IO.Path]::GetFullPath([string]$runtime.entry) -replace '/', '\\') -ieq $entry -and
                (Test-GatewayEntryInCommandLine $commandLine)) { return $true }
        } catch {}
    }
    if ($commandLine -match [regex]::Escape($entry)) { return $true }
    $relativeEntry = 'server\src\index.js'
    if ($commandLine.IndexOf($relativeEntry, [StringComparison]::OrdinalIgnoreCase) -lt 0) { return $false }
    # 旧启动链可能没有 runtime 清单。直接沿 ParentProcessId 逐级查找
    # 项目根路径，避免 PowerShell 管道把对象/布尔值混在一起导致误拒。
    $parentId = [int]$Process.ParentProcessId
    for ($i = 0; $i -lt 8 -and $parentId -gt 0; $i++) {
        $parent = Get-CimInstance Win32_Process -Filter "ProcessId=$parentId" -ErrorAction SilentlyContinue
        if (-not $parent) { break }
        $parentCommandLine = ([string]$parent.CommandLine) -replace '/', '\\'
        $projectRoot = [IO.Path]::GetFullPath($root) -replace '/', '\\'
        if ($parentCommandLine.IndexOf($projectRoot, [StringComparison]::OrdinalIgnoreCase) -ge 0) { return $true }
        $parentId = [int]$parent.ParentProcessId
    }
    return $false
}

function Test-GatewayEntryInCommandLine {
    param([string]$CommandLine)
    $normalized = ([string]$CommandLine) -replace '/', '\\'
    $entry = [IO.Path]::GetFullPath((Join-Path $root 'server\src\index.js')) -replace '/', '\\'
    if ($normalized -match [regex]::Escape($entry)) { return $true }
    return $normalized -match '(?:^|\s|["''])(?:\.?(?:\\|/))?server\\src\\index\.js(?:\s|$|["''])'
}

function Find-GatewayStopProcess {
    param([object]$Listener)
    $current = $Listener
    # node --watch 的实际监听 worker 是 supervisor 的子进程。向上找属于本项目
    # 且命令行含 --watch 的 node；终止这个根进程，/T 才会连同 worker 一起退出。
    for ($i = 0; $i -lt 8 -and $current; $i++) {
        $parent = Get-CimInstance Win32_Process -Filter "ProcessId=$($current.ParentProcessId)" -ErrorAction SilentlyContinue
        if (-not $parent) { break }
        if ($parent.Name -match '^node(?:\.exe)?$' -and
            (Test-GatewayEntryInCommandLine ([string]$parent.CommandLine)) -and
            ([string]$parent.CommandLine) -match '(?:^|\s)--watch(?:\s|$)') { return $parent }
        $current = $parent
    }
    return $Listener
}

function Test-EgressProcess {
    param([object]$Process)
    if (-not $Process -or $Process.Name -notmatch '^pythonw?(?:\.exe)?$') { return $false }
    if ($script:gatewayRuntime -and $script:gatewayRuntime.egress_pid -and
        [int]$script:gatewayRuntime.egress_pid -eq [int]$Process.ProcessId) { return $true }
    $commandLine = ([string]$Process.CommandLine) -replace '/', '\\'
    $egressEntry = [IO.Path]::GetFullPath((Join-Path $root 'vendor\python_egress.py')) -replace '/', '\\'
    # 只能停止本项目 vendor 脚本；另一个目录里同名 python_egress.py 不属于本项目。
    return $commandLine -match [regex]::Escape($egressEntry)
}

function Stop-ProcessTree {
    param([int]$ProcessId, [string]$Label)
    # /T 对 node --watch 同时杀 supervisor 和监听 worker；Stop-Process 只杀监听 worker
    # 会让 watch supervisor 重新拉起，端口永远等不到释放。
    & taskkill.exe /PID $ProcessId /T /F | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "无法停止 $Label (pid $ProcessId, taskkill exit $LASTEXITCODE)" }
    Write-Host "[stop] 已停止 $Label pid $ProcessId"
}

function Wait-PortFree {
    param([int]$Port, [int]$TimeoutSeconds = 12)
    $deadline = [DateTime]::UtcNow.AddSeconds($TimeoutSeconds)
    do {
        if (Test-PortFree $Port) { return }
        Start-Sleep -Milliseconds 250
    } while ([DateTime]::UtcNow -lt $deadline)
    $owners = (Get-ListeningConnections $Port | ForEach-Object { $_.OwningProcess } | Select-Object -Unique) -join ', '
    throw "端口 $Port 在 ${TimeoutSeconds}s 后仍未释放（pid $owners）"
}

function Test-PortFree {
    param([int]$Port)
    if (Get-Command netstat.exe -ErrorAction SilentlyContinue) {
        return @(Get-ListeningConnections $Port).Count -eq 0
    }
    $listener = New-Object System.Net.Sockets.TcpListener([Net.IPAddress]::Any, $Port)
    try {
        $listener.Server.ExclusiveAddressUse = $true
        $listener.Start()
        return $true
    } catch { return $false }
    finally { try { $listener.Stop() } catch {} }
}

function Test-ManagedCliProxyPidPresent {
    if (-not (Test-Path $cliproxyPidPath -PathType Leaf)) { return $false }
    try {
        $pidValue = [int]([IO.File]::ReadAllText($cliproxyPidPath).Trim())
        $process = Get-Process -Id $pidValue -ErrorAction SilentlyContinue
        return $process -and $process.ProcessName -ieq 'cli-proxy-api'
    } catch {
        return $false
    }
}

function Assert-SafeToStop {
    param([int]$GatewayPort)
    foreach ($process in Get-ListenerProcesses $GatewayPort) {
        if (-not (Test-GatewayProcess $process)) {
            throw "端口 $GatewayPort 被无法确认的进程占用 (pid $($process.ProcessId), $($process.Name))；为避免误杀，未停止任何服务"
        }
    }
    foreach ($process in Get-ListenerProcesses 8788) {
        if (-not (Test-EgressProcess $process)) {
            throw "端口 8788 被无法确认的进程占用 (pid $($process.ProcessId), $($process.Name))；为避免误杀，未停止任何服务"
        }
    }
}

try {
    if (-not $LockHeld) {
        $mutex = New-Object Threading.Mutex($false, 'Local\local-llm-gateway-lifecycle')
        try { $ownsLock = $mutex.WaitOne(30000) } catch [Threading.AbandonedMutexException] { $ownsLock = $true }
        if (-not $ownsLock) { throw '等待 local-llm-gateway 生命周期锁超时（30s），可能已有启动/重启正在执行' }
    }

    $gatewayPort = Read-GatewayPort
    # 先全部预检，再杀任何进程：遇到陌生监听者时维持当前健康状态，而不是半停机。
    Assert-SafeToStop $gatewayPort
    $waitForManagedCliProxy = Test-ManagedCliProxyPidPresent
    if ($CheckOnly) {
        Write-Host "[stop] check-only: gateway port $gatewayPort and python-egress ownership checks passed"
        exit 0
    }

    $gatewayStops = @(Get-ListenerProcesses $gatewayPort | ForEach-Object { Find-GatewayStopProcess $_ } | Sort-Object ProcessId -Unique)
    foreach ($process in $gatewayStops) {
        Stop-ProcessTree $process.ProcessId "gateway (port $gatewayPort)"
    }
    Wait-PortFree $gatewayPort

    foreach ($process in Get-ListenerProcesses 8788) {
        Stop-ProcessTree $process.ProcessId 'Python 出口 (port 8788)'
    }
    Wait-PortFree 8788

    if (Test-Path $cliproxyScript -PathType Leaf) {
        & $cliproxyScript -Action stop
    }
    # 外部常驻的 CLIProxyAPI 没有本项目 PID 文件时应保留并供新网关复用；
    # 只有本次确认过受管 PID 才要求 8317 释放。
    if ($waitForManagedCliProxy) { Wait-PortFree 8317 }
}
finally {
    if ($ownsLock -and $mutex) { $mutex.ReleaseMutex() | Out-Null }
    if ($mutex) { $mutex.Dispose() }
}
