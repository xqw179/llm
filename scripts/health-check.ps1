# local-llm-gateway 启动后健康检查：探测网关 /api/ping、按配置检查 Merge 本机反代端口、CLIProxyAPI 端口。
# 仅当配置存在启用且 egress="python" 的 provider 时检查 Python 出口端口
# 直连模式不检查固定的本机 8788。由 start.ps1 / start-background.ps1 在启动网关前以隐藏窗口拉起（跑完自退），
# 也可手动单独运行。结果追加写入 logs/health.log。
#
# 用法：
#   powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\health-check.ps1                # 轮询最长 30s
#   powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\health-check.ps1 -WaitSeconds 0 # 单次快照（诊断用）
#
# 说明：
#   - HTTP 探测强制绕过系统代理（UseProxy=$false）：本机 v2ray 全局代理若不排除回环，
#     会把 127.0.0.1 的探测截走——与 start-with-proxy.ps1 里 NO_PROXY 是同一类坑。
#   - 退出码：全部健康=0，任一失败=1。
param([int]$WaitSeconds = 30)

$ErrorActionPreference = 'Continue'   # 单项探测失败要继续跑其余项
Add-Type -AssemblyName System.Net.Http -ErrorAction SilentlyContinue

$root = Split-Path -Parent $PSScriptRoot
$logDir = Join-Path $root 'logs'
$logFile = Join-Path $logDir 'health.log'
$cfgPath = Join-Path $root 'config\providers.json'

$cliproxyPort = 8317   # 与 cliproxy.ps1 保持一致
$egressRequired = $false

# 只从 config/providers.json 读取网关端口，以及是否存在启用的 loopback:8788
# provider；不输出配置内容（尤其是 header、key、token 或完整 URL）。读不到回退 17888。
$gatewayPort = 17888
if (Test-Path $cfgPath) {
    try {
        $cfgText = [System.IO.File]::ReadAllText($cfgPath, [System.Text.Encoding]::UTF8)
        $cfg = $cfgText | ConvertFrom-Json
        if ($cfg.gateway.port) { $gatewayPort = [int]$cfg.gateway.port }

        foreach ($provider in @($cfg.providers)) {
            if (-not $provider -or $provider.enabled -eq $false) { continue }
            $baseUrl = [string]$provider.base_url
            if (-not $baseUrl) { continue }
            try {
                $providerUri = [System.Uri]$baseUrl
                $providerHost = $providerUri.Host.Trim('[', ']')
                $isLoopback = $providerHost -in @('127.0.0.1', 'localhost', '::1')
                if ($providerUri.Port -eq 8788 -and $isLoopback) {
                    $egressRequired = $true
                    break
                }
            } catch {
                # 无法解析的 provider URL 不触发本机 8788 探测。
            }
        }
    } catch {}
}

if (-not (Test-Path $logDir -PathType Container)) {
    New-Item -ItemType Directory -Path $logDir -Force | Out-Null
}

# 回环 HTTP 探测：HttpClient + UseProxy=false，绕开系统代理
function Invoke-LoopbackProbe {
    param([string]$Uri, [int]$TimeoutSec = 3)
    $handler = $null; $client = $null
    try {
        $handler = New-Object System.Net.Http.HttpClientHandler
        $handler.UseProxy = $false
        $client = New-Object System.Net.Http.HttpClient($handler)
        $client.Timeout = [TimeSpan]::FromSeconds($TimeoutSec)
        $resp = $client.GetAsync($Uri).GetAwaiter().GetResult()
        $body = $resp.Content.ReadAsStringAsync().GetAwaiter().GetResult()
        $status = [int]$resp.StatusCode
        $resp.Dispose()
        return @{ Ok = ($status -ge 200 -and $status -lt 300); Status = $status; Body = $body; Error = '' }
    } catch {
        # .GetAwaiter().GetResult() 会包一层 AggregateException/ MethodInvocationException，
        # 取最内层才是真实原因（如 connection refused）
        $msg = $_.Exception.Message
        $inner = $_.Exception.InnerException
        while ($inner) { $msg = $inner.Message; $inner = $inner.InnerException }
        return @{ Ok = $false; Status = $null; Body = ''; Error = $msg }
    } finally {
        if ($client) { $client.Dispose() }
        if ($handler) { $handler.Dispose() }
    }
}

function Test-PortListening {
    param([int]$Port)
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

function Get-HealthSnapshot {
    $results = @()

    # 1) 网关本体：/api/ping 免鉴权（app.js），要求 JSON ok=true
    $gw = Invoke-LoopbackProbe -Uri "http://127.0.0.1:$gatewayPort/api/ping"
    $gwOk = $false
    $gwDetail = ''
    if ($gw.Ok) {
        try {
            $json = $gw.Body | ConvertFrom-Json
            $gwOk = ($json.ok -eq $true)
            if ($gwOk -and $json.boot_id) { $gwDetail = "boot_id=$($json.boot_id)" }
        } catch {}
    }
    if (-not $gwOk) {
        if ($gw.Error) { $gwDetail = $gw.Error } else { $gwDetail = "HTTP $($gw.Status) 但响应不是 ok=true" }
    }
    $results += @{ Name = 'gateway'; Target = "127.0.0.1:$gatewayPort /api/ping"; Ok = $gwOk; Detail = $gwDetail }

    # 2) 仅在存在启用且 egress="python" 的 provider 时检查 Python 出口端口；
    #    未标 egress=python 的 provider 由网关直接请求，不应因此探测固定的本机端口。
    if ($egressRequired) {
        # /__python_egress_ping 需要 Node 持有的随机 token，外部脚本不读取或猜测该 token；
        # 网关启动时负责校验身份，这里只报告 TCP 端口是否连通。
        $egressOk = Test-PortListening -Port 8788
        $egressDetail = if ($egressOk) {
            'port listening; identity checked by gateway startup'
        } else {
            'no listener; identity checked by gateway startup'
        }
        $results += @{ Name = 'python-egress'; Target = '127.0.0.1:8788 tcp'; Ok = $egressOk; Detail = $egressDetail }
    }

    # 3) CLIProxyAPI：端口在监听即视为健康（其 HTTP 端点需要鉴权，路由不对外承诺，不猜）
    $cpOk = Test-PortListening -Port $cliproxyPort
    $cpDetail = if ($cpOk) { 'port listening' } else { 'no listener' }
    $results += @{ Name = 'cliproxy'; Target = "127.0.0.1:$cliproxyPort tcp"; Ok = $cpOk; Detail = $cpDetail }

    return $results
}

$deadline = [DateTime]::UtcNow.AddSeconds($WaitSeconds)
$attempt = 0
$snapshot = @()
$allOk = $false
while ($true) {
    $attempt += 1
    $snapshot = Get-HealthSnapshot
    $allOk = @($snapshot | Where-Object { -not $_.Ok }).Count -eq 0
    if ($allOk -or [DateTime]::UtcNow -ge $deadline) { break }
    Start-Sleep -Seconds 1
}

$stamp = (Get-Date).ToString('yyyy-MM-dd HH:mm:ss')
$failed = @($snapshot | Where-Object { -not $_.Ok }).Count
$lines = @("[health] $stamp attempts=$attempt wait=${WaitSeconds}s")
foreach ($r in $snapshot) {
    $mark = if ($r.Ok) { 'OK  ' } else { 'FAIL' }
    $lines += ("[health]   {0}  {1,-10} ({2})  {3}" -f $mark, $r.Name, $r.Target, $r.Detail)
}
$lines += ("[health] RESULT: {0}/{1} healthy" -f ($snapshot.Count - $failed), $snapshot.Count)

$lines | ForEach-Object { Write-Host $_ }
Add-Content -Path $logFile -Value $lines -Encoding UTF8

if ($allOk) { exit 0 } else { exit 1 }
