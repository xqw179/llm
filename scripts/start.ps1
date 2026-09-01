# 启动 local-llm-gateway：确保依赖已装、前端已构建，然后前台跑 node server。
# 用法：
#   Set-Location D:\workspace\local-llm-gateway
#   powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\start.ps1

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$cliproxyScript = Join-Path $PSScriptRoot 'cliproxy.ps1'

Push-Location $root
try {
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
        Write-Host '[start] 启动 local-llm-gateway ...'
        node server/src/index.js
    }
    finally {
        if ($cliproxyStarted -eq $true) {
            & $cliproxyScript -Action stop
        }
    }
}
finally {
    Pop-Location
}
