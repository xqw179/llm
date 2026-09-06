# Manage the CLIProxyAPI sidecar used by local-llm-gateway.
# The CLIProxyAPI binary and OAuth files are local runtime files and are not committed.

param(
    [ValidateSet('start', 'stop')]
    [string]$Action = 'start'
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$sidecarDir = Join-Path $root '.zcode\cliproxy'
$configPath = Join-Path $sidecarDir 'config.yaml'
$preferredBinaryPath = Join-Path $sidecarDir 'cli-proxy-api.exe'
$legacyBinaryPath = Join-Path $root 'cli-proxy-api.exe'
$logDir = Join-Path $sidecarDir 'logs'
$projectLogDir = Join-Path $root 'logs'
$pidPath = Join-Path $projectLogDir 'cliproxy.pid'
$port = 8317

function Resolve-CliProxyBinary {
    if (Test-Path $preferredBinaryPath -PathType Leaf) { return [IO.Path]::GetFullPath($preferredBinaryPath) }
    if (Test-Path $legacyBinaryPath -PathType Leaf) { return [IO.Path]::GetFullPath($legacyBinaryPath) }
    return $null
}

function Test-CliProxyProcess {
    param(
        [object]$Process,
        [string]$BinaryPath
    )

    if (-not $Process -or $Process.Name -ine 'cli-proxy-api.exe') { return $false }
    $commandLine = ([string]$Process.CommandLine) -replace '/', '\'
    $fullConfigPath = [IO.Path]::GetFullPath($configPath)
    $relativeConfigPath = $configPath.Substring($root.Length).TrimStart('\')
    $sameConfig = ($commandLine -match [regex]::Escape($fullConfigPath)) -or
        ($commandLine -match [regex]::Escape($relativeConfigPath))
    if (-not $sameConfig -or -not $BinaryPath -or -not $Process.ExecutablePath) { return $false }
    return [IO.Path]::GetFullPath([string]$Process.ExecutablePath) -ieq $BinaryPath
}

function Get-MatchingCliProxyProcesses {
    param([string]$BinaryPath)

    @(Get-CimInstance Win32_Process -Filter "Name='cli-proxy-api.exe'" -ErrorAction SilentlyContinue |
        Where-Object { Test-CliProxyProcess $_ $BinaryPath })
}

function Read-ManagedPid {
    if (-not (Test-Path $pidPath -PathType Leaf)) { return $null }
    $raw = (Get-Content $pidPath -Raw).Trim()
    $managedPidValue = 0
    if ([int]::TryParse($raw, [ref]$managedPidValue) -and $managedPidValue -gt 0) { return $managedPidValue }
    return $null
}

function Test-TcpPort {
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

function Get-ListeningProcessIds {
    param([int]$Port)
    $ids = @()
    try {
        $ids += @(Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction Stop |
            ForEach-Object { [int]$_.OwningProcess })
    } catch {}
    try {
        foreach ($line in (& netstat.exe -ano -p tcp 2>$null)) {
            if ($line -match '^\s*TCP\s+\S+:(\d+)\s+\S+\s+LISTENING\s+(\d+)\s*$' -and
                [int]$Matches[1] -eq $Port) {
                $ids += [int]$Matches[2]
            }
        }
    } catch {}
    return @($ids | Sort-Object -Unique)
}

function Test-CliProxyListener {
    param([int]$ProcessId)
    if ((Get-ListeningProcessIds $port) -notcontains $ProcessId) { return $false }
    $process = Get-Process -Id $ProcessId -ErrorAction SilentlyContinue
    return $process -and $process.ProcessName -ieq 'cli-proxy-api'
}

function Remove-ManagedPid {
    if (Test-Path $pidPath -PathType Leaf) { Remove-Item $pidPath -Force }
}

function Start-CliProxy {
    $binaryPath = Resolve-CliProxyBinary
    if (-not $binaryPath) {
        throw "CLIProxyAPI binary not found. Put cli-proxy-api.exe in $sidecarDir or the project root."
    }
    if (-not (Test-Path $configPath -PathType Leaf)) {
        throw "CLIProxyAPI config not found: $configPath"
    }
    if (-not (Test-Path $logDir -PathType Container)) {
        New-Item -ItemType Directory -Path $logDir -Force | Out-Null
    }
    if (-not (Test-Path $projectLogDir -PathType Container)) {
        New-Item -ItemType Directory -Path $projectLogDir -Force | Out-Null
    }

    $managedPid = Read-ManagedPid
    if ($managedPid -and (Test-TcpPort $port)) {
        if (Test-CliProxyListener $managedPid) {
            Write-Host "[cliproxy] already running (pid $managedPid, port $port)"
            return $false
        }
    }

    $existing = @(Get-MatchingCliProxyProcesses $binaryPath)
    if ($existing.Count -gt 0) {
        $managedPid = Read-ManagedPid
        if ($managedPid -and -not ($existing.ProcessId -contains $managedPid)) { Remove-ManagedPid }
        Write-Host "[cliproxy] already running (pid $($existing[0].ProcessId), port $port)"
        return $false
    }

    if (Test-TcpPort $port) {
        $listenerIds = @(Get-ListeningProcessIds $port)
        if ($listenerIds.Count -gt 0 -and @($listenerIds | Where-Object { -not (Test-CliProxyListener $_) }).Count -eq 0) {
            Write-Host "[cliproxy] reusing an unowned CLIProxyAPI listener (pid $($listenerIds -join ','), port $port)"
            return $false
        }
        throw "CLIProxyAPI port $port is occupied by an unverified process."
    }

    $stdoutPath = Join-Path $logDir 'cliproxy.out.log'
    $stderrPath = Join-Path $logDir 'cliproxy.err.log'
    $process = Start-Process -FilePath $binaryPath `
        -ArgumentList @('--config', [IO.Path]::GetFullPath($configPath)) `
        -WorkingDirectory $sidecarDir `
        -RedirectStandardOutput $stdoutPath `
        -RedirectStandardError $stderrPath `
        -WindowStyle Hidden `
        -PassThru

    Start-Sleep -Milliseconds 500
    if ($process.HasExited) {
        throw "CLIProxyAPI exited immediately (code $($process.ExitCode)); see $stderrPath"
    }
    Set-Content -Path $pidPath -Value $process.Id -NoNewline
    Write-Host "[cliproxy] started (pid $($process.Id), port $port)"
    return $true
}

function Stop-CliProxy {
    $managedPid = Read-ManagedPid
    if (-not $managedPid) {
        Write-Host '[cliproxy] no CLIProxyAPI started by this project'
        return
    }

    $binaryPath = Resolve-CliProxyBinary
    $process = Get-CimInstance Win32_Process -Filter "ProcessId=$managedPid" -ErrorAction SilentlyContinue
    $verified = Test-CliProxyProcess $process $binaryPath
    if (-not $verified) { $verified = Test-CliProxyListener $managedPid }
    if (-not $verified) {
        Write-Warning "[cliproxy] pid $managedPid is no longer this project's CLIProxyAPI; left it running"
        Remove-ManagedPid
        return
    }

    Stop-Process -Id $managedPid -Force
    Remove-ManagedPid
    Write-Host "[cliproxy] stopped (pid $managedPid)"
}

if ($Action -eq 'start') {
    Start-CliProxy
} else {
    Stop-CliProxy
}
