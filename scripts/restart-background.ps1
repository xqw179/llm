# 安全后台重启 local-llm-gateway。
#
# 默认调用只启动一个脱离当前会话的隐藏 Worker 并立即返回。Worker 独自完成：
# 预检 -> 停旧进程 -> 等端口释放 -> 拉起新进程 -> /api/ping 健康确认。
# 因此即使调用者正通过本网关使用模型、旧连接在停服时断开，重启动作仍能执行到底。
#
# 这不是零停机：17888 是固定单端口，新旧 gateway 无法同时监听；进行中的请求会中断。
# 用法：
#   powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\restart-background.ps1
#   powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\restart-background.ps1 -DirectUpstreams
# 诊断：
#   Get-Content .\logs\restart.log -Tail 50

param(
    [switch]$Worker,
    [int]$TimeoutSeconds = 45,
    [string]$RunId,
    [string]$Proxy = 'http://127.0.0.1:10808',
    [switch]$DirectUpstreams
)

$ErrorActionPreference = 'Stop'
# Windows PowerShell 5.1 默认未加载 HttpClient 所在程序集；不预加载会让 Worker
# 把正常的 /api/ping 误判为离线。health-check.ps1 使用相同处理。
Add-Type -AssemblyName System.Net.Http -ErrorAction SilentlyContinue
$root = Split-Path -Parent $PSScriptRoot
$logDir = Join-Path $root 'logs'
$restartLog = Join-Path $logDir 'restart.log'
$cfgPath = Join-Path $root 'config\providers.json'
$stopScript = Join-Path $PSScriptRoot 'stop.ps1'
$startWithProxyScript = Join-Path $PSScriptRoot 'start-with-proxy.ps1'

function Resolve-PowerShellHost {
    $modern = Get-Command pwsh.exe -ErrorAction SilentlyContinue
    if ($modern) { return [string]$modern.Source }
    return 'powershell.exe'
}

function Write-RestartLog {
    param([string]$Level, [string]$Message)
    if (-not (Test-Path $logDir -PathType Container)) { New-Item -ItemType Directory -Path $logDir -Force | Out-Null }
    $line = '[restart] {0} run={1} {2,-5} {3}' -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $RunId, $Level, $Message
    Add-Content -Path $restartLog -Value $line -Encoding UTF8
    Write-Host $line
}

function Read-ConfiguredGateway {
    if (-not (Test-Path $cfgPath -PathType Leaf)) { throw "配置文件不存在: $cfgPath" }
    $raw = [IO.File]::ReadAllText($cfgPath, [Text.Encoding]::UTF8)
    $cfg = $raw | ConvertFrom-Json
    $port = [int]$cfg.gateway.port
    if ($port -le 0 -or $port -gt 65535) { throw "gateway.port 非法: $($cfg.gateway.port)" }
    $configuredHost = [string]$cfg.gateway.host
    if (-not $configuredHost) { $configuredHost = '127.0.0.1' }
    return @{ Port = $port; Host = $configuredHost.Trim('[', ']') }
}

function Read-RuntimeGateway {
    $runtimePath = Join-Path $root 'logs\gateway.runtime.json'
    if (-not (Test-Path $runtimePath -PathType Leaf)) { return $null }
    try {
        $runtime = [IO.File]::ReadAllText($runtimePath, [Text.Encoding]::UTF8) | ConvertFrom-Json
        $runtimePid = [int]$runtime.pid
        $runtimePort = [int]$runtime.port
        $runtimeProcess = Get-ProcessDescriptor $runtimePid
        $entry = [IO.Path]::GetFullPath((Join-Path $root 'server\src\index.js'))
        $runtimeEntry = [IO.Path]::GetFullPath([string]$runtime.entry)
        $listenerIds = @(Get-ListeningConnections $runtimePort | ForEach-Object { [int]$_.OwningProcess })
        $liveBootId = Test-LoopbackPing $runtimePort ([string]$runtime.host)
        $identityOk = $runtimeProcess -and $runtimeProcess.Name -match '^node(?:\.exe)?$' -and
            $runtimeEntry -ieq $entry -and $listenerIds -contains $runtimePid -and $liveBootId -and
            (-not $runtime.boot_id -or [string]$runtime.boot_id -eq $liveBootId)
        if ($identityOk -and $runtimePort -gt 0 -and $runtimePort -le 65535) {
            $runtimeHost = [string]$runtime.host
            if (-not $runtimeHost) { $runtimeHost = '127.0.0.1' }
            return @{ Port = $runtimePort; Host = $runtimeHost.Trim('[', ']'); Pid = $runtimePid }
        }
    } catch {}
    return $null
}

function Resolve-ProbeHost {
    param([string]$ConfiguredHost)
    $probeHost = $ConfiguredHost
    if (-not $probeHost -or $probeHost -in @('0.0.0.0', '::', '*')) { return '127.0.0.1' }
    return $probeHost.Trim('[', ']')
}

function Test-LoopbackPing {
    param([int]$Port, [string]$ConfiguredHost = '127.0.0.1')
    $handler = $null; $client = $null
    try {
        # 绕开 v2ray/系统代理，始终直接探测当前机器的 gateway。
        # 用完整类型名：Windows PowerShell 5.1 不会把 Net.Http.* 解析成 System.Net.Http.*。
        # health-check.ps1 已在本机验证这一写法能绕开系统代理探测回环。
        $handler = New-Object System.Net.Http.HttpClientHandler
        $handler.UseProxy = $false
        $client = New-Object System.Net.Http.HttpClient($handler)
        $client.Timeout = [TimeSpan]::FromSeconds(2)
        $probeHost = Resolve-ProbeHost $ConfiguredHost
        $urlHost = if ($probeHost -match ':') { "[$probeHost]" } else { $probeHost }
        $response = $client.GetAsync("http://$urlHost`:$Port/api/ping").GetAwaiter().GetResult()
        $text = $response.Content.ReadAsStringAsync().GetAwaiter().GetResult()
        $response.Dispose()
        if (-not $text) { return $null }
        $body = $text | ConvertFrom-Json
        if ($body.ok -eq $true -and $body.boot_id) { return [string]$body.boot_id }
    } catch {
        return $null
    } finally {
        if ($client) { $client.Dispose() }
        if ($handler) { $handler.Dispose() }
    }
    return $null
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

function Get-ProcessDescriptor {
    param([int]$ProcessId)
    $cim = Get-CimInstance Win32_Process -Filter "ProcessId=$ProcessId" -ErrorAction SilentlyContinue
    if ($cim) { return $cim }
    $process = Get-Process -Id $ProcessId -ErrorAction SilentlyContinue
    if (-not $process) { return $null }
    return [pscustomobject]@{ ProcessId = [int]$process.Id; Name = [string]$process.Name; CommandLine = '' }
}

function Get-ListeningConnections {
    param([int]$Port)
    $found = @()
    try { $found = @(Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction Stop) } catch { $found = @() }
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

function Assert-CliProxyPortSafe {
    $listeners = @(Get-ListeningConnections 8317)
    if ($listeners.Count -eq 0) { return }
    $sidecarDir = Join-Path $root '.zcode\cliproxy'
    $config = [IO.Path]::GetFullPath((Join-Path $sidecarDir 'config.yaml')) -replace '/', '\\'
    foreach ($listener in $listeners) {
        $proc = Get-ProcessDescriptor ([int]$listener.OwningProcess)
        $cmd = ([string]$proc.CommandLine) -replace '/', '\\'
        $nameOk = $proc -and $proc.Name -match '^cli-proxy-api(?:\.exe)?$'
        $configOk = -not $cmd -or $cmd -match [regex]::Escape($config)
        if (-not $nameOk -or -not $configOk) {
            throw "CLIProxyAPI 端口 8317 被无法确认的进程占用 (pid $($listener.OwningProcess))；未停止当前网关"
        }
    }
}

function Wait-PortFree {
    param([int]$Port, [int]$Timeout = 15)
    $deadline = [DateTime]::UtcNow.AddSeconds($Timeout)
    do {
        if (Test-PortFree $Port) { return }
        Start-Sleep -Milliseconds 250
    } while ([DateTime]::UtcNow -lt $deadline)
    throw "端口 $Port 未在 ${Timeout}s 内释放"
}

function Assert-Preflight {
    $node = Get-Command node -ErrorAction SilentlyContinue
    if (-not $node) { throw '找不到 node.exe，未停止当前网关' }
    if (-not (Test-Path (Join-Path $root 'server\src\index.js') -PathType Leaf)) { throw 'server/src/index.js 不存在，未停止当前网关' }
    $null = Read-ConfiguredGateway # 验证配置 UTF-8 JSON、host 和端口
    if (-not (Test-Path $startWithProxyScript -PathType Leaf)) { throw "启动脚本不存在: $startWithProxyScript" }
    if (-not (Test-Path $stopScript -PathType Leaf)) { throw "停止脚本不存在: $stopScript" }

    $sidecarDir = Join-Path $root '.zcode\cliproxy'
    Assert-CliProxyPortSafe
    $preferredBinary = Join-Path $sidecarDir 'cli-proxy-api.exe'
    $legacyBinary = Join-Path $root 'cli-proxy-api.exe'
    if (-not (Test-Path $preferredBinary -PathType Leaf) -and -not (Test-Path $legacyBinary -PathType Leaf)) {
        throw '找不到 CLIProxyAPI binary，未停止当前网关'
    }
    if (-not (Test-Path (Join-Path $sidecarDir 'config.yaml') -PathType Leaf)) {
        throw "找不到 CLIProxyAPI config: $(Join-Path $sidecarDir 'config.yaml')，未停止当前网关"
    }
}

if (-not $Worker) {
    if ($TimeoutSeconds -lt 10) { throw 'TimeoutSeconds 至少为 10' }
    if (-not (Test-Path $logDir -PathType Container)) { New-Item -ItemType Directory -Path $logDir -Force | Out-Null }
    # 每次重启一个 run ID：多个 Worker 的日志能准确归属，避免并发排障时误判结果。
    $RunId = [guid]::NewGuid().ToString('N').Substring(0, 8)
    # Start-Process 创建脱离当前 Agent/PowerShell 的独立进程。不要把 start-with-proxy
    # 直接 & 回当前会话：它运行中会停掉本会话的唯一模型出口，后续启动指令会丢失。
    # PowerShell 变量名不区分大小写，不能用 $worker（会与 [switch]$Worker 参数冲突）。
    $workerArgs = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $PSCommandPath, '-Worker', '-TimeoutSeconds', $TimeoutSeconds, '-RunId', $RunId, '-Proxy', $Proxy)
    if ($DirectUpstreams) { $workerArgs += '-DirectUpstreams' }
    $workerProcess = Start-Process -FilePath (Resolve-PowerShellHost) `
        -ArgumentList $workerArgs `
        -WorkingDirectory $root -WindowStyle Hidden -PassThru
    Write-Host "[restart] 后台 Worker 已启动 (pid $($workerProcess.Id), run $RunId)；结果见 logs\restart.log"
    exit 0
}

if (-not $RunId) { $RunId = 'manual-worker' }

$mutex = $null
$ownsLock = $false
try {
    $mutex = New-Object Threading.Mutex($false, 'Local\local-llm-gateway-lifecycle')
    try { $ownsLock = $mutex.WaitOne(30000) } catch [Threading.AbandonedMutexException] { $ownsLock = $true }
    if (-not $ownsLock) { throw '等待 local-llm-gateway 生命周期锁超时（30s）' }

    Assert-Preflight
    $configuredGateway = Read-ConfiguredGateway
    $runtimeGateway = Read-RuntimeGateway
    # 停止旧实例必须使用 runtime 实际绑定的端口；新实例健康确认使用配置目标端口。
    # 若配置端口已改变，旧端口仍会先被 stop.ps1 按 runtime 清单收掉。
    $oldPort = if ($runtimeGateway) { $runtimeGateway.Port } else { $configuredGateway.Port }
    $gatewayPort = $configuredGateway.Port
    $oldHost = if ($runtimeGateway) { $runtimeGateway.Host } else { $configuredGateway.Host }
    $oldBootId = Test-LoopbackPing $oldPort $oldHost
    $oldBootForLog = if ($oldBootId) { $oldBootId } else { '-' }
    Write-RestartLog 'INFO' "begin old_port=$oldPort target_port=$gatewayPort old_boot_id=$oldBootForLog"

    # stop.ps1 在 LockHeld 模式下复用本 Worker 的锁；显式赋 true，避免开关参数
    # 在外部调用/脚本转发时被解析为未提供而二次等待同一把 Mutex。
    # stop.ps1 throws on failure. A successful in-process .ps1 invocation does
    # not reliably populate $LASTEXITCODE, so absence of an exception is the
    # success signal here.
    & $stopScript -LockHeld:$true
    Wait-PortFree $oldPort
    if ($gatewayPort -ne $oldPort) { Wait-PortFree $gatewayPort }
    Wait-PortFree 8788

    # 另起 launcher：它会常驻运行 node，Worker 只负责等健康，不与其生命周期绑定。
    $quotedStart = '"' + $startWithProxyScript + '"'
    $launcherOut = Join-Path $logDir "restart.launch.$RunId.out.log"
    $launcherErr = Join-Path $logDir "restart.launch.$RunId.err.log"
    $launcherArgs = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $quotedStart, '-Proxy', $Proxy, '-Background', '-LockHeld')
    if ($DirectUpstreams) { $launcherArgs += '-DirectUpstreams' }
    $launcher = Start-Process -FilePath (Resolve-PowerShellHost) `
        -ArgumentList $launcherArgs `
        -WorkingDirectory $root -WindowStyle Hidden -PassThru `
        -RedirectStandardOutput $launcherOut -RedirectStandardError $launcherErr
    Write-RestartLog 'INFO' "launcher_started pid=$($launcher.Id)"

    $deadline = [DateTime]::UtcNow.AddSeconds($TimeoutSeconds)
    $newBootId = $null
    do {
        $newBootId = Test-LoopbackPing $gatewayPort
        if ($newBootId -and (-not $oldBootId -or $newBootId -ne $oldBootId)) { break }
        Start-Sleep -Milliseconds 500
    } while ([DateTime]::UtcNow -lt $deadline)

    if (-not $newBootId) {
        $launcherDetail = if (Test-Path $launcherErr -PathType Leaf) {
            ((Get-Content $launcherErr -Tail 4) -join ' ') -replace '\s+', ' '
        } else { '' }
        throw "新 gateway 未在 ${TimeoutSeconds}s 内通过 /api/ping 健康检查；$launcherDetail"
    }
    if ($oldBootId -and $newBootId -eq $oldBootId) { throw '检测到 boot_id 未变化，拒绝把旧进程误报为重启成功' }

    Write-RestartLog 'OK' "ready gateway_port=$gatewayPort new_boot_id=$newBootId launcher_pid=$($launcher.Id)"
    exit 0
} catch {
    Write-RestartLog 'FAIL' $_.Exception.Message
    exit 1
} finally {
    if ($ownsLock -and $mutex) { $mutex.ReleaseMutex() | Out-Null }
    if ($mutex) { $mutex.Dispose() }
}
