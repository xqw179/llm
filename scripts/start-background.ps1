# 后台无窗口启动（供 start.vbs 调用），日志写入 logs/gateway.out.log。
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$cliproxyScript = Join-Path $PSScriptRoot 'cliproxy.ps1'
$logDir = Join-Path $root 'logs'
if (-not (Test-Path $logDir)) { New-Item -ItemType Directory -Path $logDir | Out-Null }

Set-Location $root
$logFile = Join-Path $logDir 'gateway.out.log'
try {
    $cliproxyStarted = & $cliproxyScript -Action start
    node server/src/index.js *>> $logFile
}
finally {
    if ($cliproxyStarted -eq $true) {
        & $cliproxyScript -Action stop
    }
}
