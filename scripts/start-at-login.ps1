# Login launcher: start the gateway even if the local proxy has not started yet.
# The Startup shortcut runs this script in a hidden window; diagnostics go to logs/startup.log.
param(
    [string]$Proxy = 'http://127.0.0.1:10808',
    [string]$LogPath
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
if (-not $LogPath) { $LogPath = Join-Path $root 'logs\startup.log' }
$logDir = Split-Path -Parent $LogPath
if (-not (Test-Path -LiteralPath $logDir -PathType Container)) {
    New-Item -ItemType Directory -Path $logDir -Force | Out-Null
}

function Write-StartupLog([string]$Message) {
    Add-Content -LiteralPath $LogPath -Encoding UTF8 -Value ("[startup] {0} {1}" -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $Message)
}

try {
    Write-StartupLog 'starting gateway; proxy availability check skipped'
    & (Join-Path $PSScriptRoot 'start-with-proxy.ps1') -Background -Proxy $Proxy -AllowUnavailableProxy
    Write-StartupLog 'gateway launcher exited'
} catch {
    Write-StartupLog "FAIL: $($_.Exception.Message)"
    exit 1
}
