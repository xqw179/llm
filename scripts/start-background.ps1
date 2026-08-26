# 后台无窗口启动（供 start.vbs 调用），日志写入 logs/gateway.out.log。
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$logDir = Join-Path $root 'logs'
if (-not (Test-Path $logDir)) { New-Item -ItemType Directory -Path $logDir | Out-Null }

Set-Location $root
$logFile = Join-Path $logDir 'gateway.out.log'
node server/src/index.js *>> $logFile
