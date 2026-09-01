# 停止占用 gateway 端口的进程（默认从 config/providers.json 读端口，读不到则用 17888）。
# 只停止确认是 node 且监听该端口的进程，避免误杀。
$ErrorActionPreference = 'SilentlyContinue'
$root = Split-Path -Parent $PSScriptRoot
$cfgPath = Join-Path $root 'config\providers.json'

$port = 17888
if (Test-Path $cfgPath) {
    try {
        $cfg = Get-Content $cfgPath -Raw | ConvertFrom-Json
        if ($cfg.gateway.port) { $port = $cfg.gateway.port }
    } catch {}
}

$conns = Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue
if (-not $conns) {
    Write-Host "[stop] 端口 $port 上没有监听进程"
} else {
    foreach ($c in $conns) {
        $proc = Get-CimInstance Win32_Process -Filter "ProcessId=$($c.OwningProcess)" -ErrorAction SilentlyContinue
        if ($proc -and $proc.Name -match 'node') {
            Stop-Process -Id $c.OwningProcess -Force
            Write-Host "[stop] 已停止 pid $($c.OwningProcess) ($($proc.Name))"
        } else {
            Write-Warning "[stop] 端口 $port 被非 node 进程占用 (pid $($c.OwningProcess), $($proc.Name))，未停止"
        }
    }
}

# 一并停掉网关拉起的 Merge 反代（8788）：只匹配 vendor 脚本路径的 python/pythonw 进程，
# 避免误杀其他用途的 Python 实例。
$mgwConns = Get-NetTCPConnection -LocalPort 8788 -State Listen -ErrorAction SilentlyContinue
foreach ($c in $mgwConns) {
    $proc = Get-CimInstance Win32_Process -Filter "ProcessId=$($c.OwningProcess)" -ErrorAction SilentlyContinue
    if (-not $proc) { continue }
    if (($proc.Name -match '^pythonw?\.exe$') -and ("$($proc.CommandLine)" -match 'mgw_proxy\.py')) {
        Stop-Process -Id $c.OwningProcess -Force
        Write-Host "[stop] 已停止 merge 反代 pid $($c.OwningProcess) (8788)"
    } else {
        Write-Host "[stop] 端口 8788 由其他程序占用 (pid $($c.OwningProcess), $($proc.Name))，保留"
    }
}

# 一并停止由本项目启动的 CLIProxyAPI sidecar（8317）。
$cliproxyScript = Join-Path $PSScriptRoot 'cliproxy.ps1'
if (Test-Path $cliproxyScript -PathType Leaf) {
    & $cliproxyScript -Action stop
}
