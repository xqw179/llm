# 启动网关并配置全代理或分流网络模式。全代理模式让 Node provider 走 v2ray；
# -DirectUpstreams 让 Node provider 直连，仅给 Python 出口 sidecar 注入代理。
# CLIProxyAPI 自己的代理在 .zcode/cliproxy/config.yaml 里，不在此处。
#
# 网络模式与 sidecar 代理的取值优先级：CLI 参数 > 环境变量 >
# config/providers.json 的 gateway.network_mode / gateway.egress_proxy（UI 可改）> 默认值。
#
# 用法：
#   powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\start-with-proxy.ps1
#   powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\start-with-proxy.ps1 -Background
#   powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\start-with-proxy.ps1 -Proxy http://127.0.0.1:10808
#   powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\start-with-proxy.ps1 -DirectUpstreams -Background
#   -AllowUnavailableProxy 仅供登录自启：代理稍后启动时，网关仍先监听本地端口。
param(
    [string]$Proxy = 'http://127.0.0.1:10808',
    [switch]$Background,
    [switch]$DirectUpstreams,
    [switch]$AllowUnavailableProxy,
    [switch]$LockHeld
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$originalProxyEnv = @{
    HTTP_PROXY = $env:HTTP_PROXY
    HTTPS_PROXY = $env:HTTPS_PROXY
    NO_PROXY = $env:NO_PROXY
    NODE_USE_ENV_PROXY = $env:NODE_USE_ENV_PROXY
    LOCAL_LLM_GATEWAY_EGRESS_PROXY = $env:LOCAL_LLM_GATEWAY_EGRESS_PROXY
    LOCAL_LLM_GATEWAY_NETWORK_MODE = $env:LOCAL_LLM_GATEWAY_NETWORK_MODE
}
function Assert-ProxyNodeVersion {
    $versionText = (& node --version 2>$null).Trim()
    if ($versionText -notmatch '^v(\d+)\.(\d+)\.') { throw "无法识别 Node 版本: $versionText" }
    $major = [int]$Matches[1]
    $minor = [int]$Matches[2]
    # NODE_USE_ENV_PROXY 从 Node 24.5.0 / 22.21.0 起可用；更早版本会静默直连。
    if (($major -eq 24 -and $minor -lt 5) -or ($major -eq 22 -and $minor -lt 21) -or ($major -lt 22)) {
        throw "当前 Node.js 为 $versionText；本脚本要求 Node.js 24.5+（或 22.21+），以确保 NODE_USE_ENV_PROXY 生效"
    }
}

function Merge-NoProxy {
    param([string]$Existing, [string[]]$Extra = @())
    $items = @($Existing -split ',' | ForEach-Object { $_.Trim() } | Where-Object { $_ })
    # 配置里的直连域名（gateway.proxy_bypass）优先于全代理：代理节点对个别上游
    # 会直接 RST 或返回 Cloudflare 403，但本机直连正常，这类域名必须绕开代理。
    foreach ($entry in @(@($Extra) + @('127.0.0.1', 'localhost', '::1'))) {
        $hostName = ([string]$entry).Trim()
        if (-not $hostName) { continue }
        if ($items -notcontains $hostName) { $items += $hostName }
    }
    return $items -join ','
}

# 直连主机清单，与 server/src/routes/admin.js 的 bypassHosts() 同一套规则：
# 手工白名单 + provider.network="direct" 的主机；provider.network="proxy" 的
# 主机即使出现在白名单里也会被剔除（显式走代理优先）。
function Get-BypassHosts {
    param($Cfg)
    if (-not $Cfg) { return @() }
    $forced = @{}
    $derived = @()
    foreach ($provider in @($Cfg.providers)) {
        if (-not $provider -or -not $provider.base_url) { continue }
        try { $hostName = ([Uri]([string]$provider.base_url)).Host } catch { continue }
        if (-not $hostName) { continue }
        if ($provider.network -eq 'proxy') { $forced[$hostName] = $true }
        elseif ($provider.network -eq 'direct') { $derived += $hostName }
    }
    $manual = @($Cfg.gateway.proxy_bypass | ForEach-Object { ([string]$_).Trim() } | Where-Object { $_ })
    return @((@($manual) + @($derived)) |
        Where-Object { $_ -and -not $forced.ContainsKey($_) } |
        Select-Object -Unique)
}

# 读 UI 持久化的网络设置；文件缺失/损坏时按"无配置"处理，走默认值。
function Get-ConfigNetworkDefaults {
    $configPath = Join-Path (Join-Path $root 'config') 'providers.json'
    if (-not (Test-Path $configPath)) { return @{} }
    try {
        $cfg = Get-Content $configPath -Raw -Encoding UTF8 | ConvertFrom-Json
        return @{
            Mode   = [string]$cfg.gateway.network_mode
            Proxy  = [string]$cfg.gateway.egress_proxy
            Bypass = Get-BypassHosts -Cfg $cfg
        }
    } catch {
        Write-Host "[start-with-proxy] 读取 config/providers.json 网络配置失败，按默认值处理: $($_.Exception.Message)"
        return @{}
    }
}

function Assert-ProxyEndpoint {
    param([string]$ProxyUrl, [switch]$AllowUnavailable)
    try {
        $uri = [Uri]$ProxyUrl
    } catch {
        throw "代理地址不是合法 URI: $ProxyUrl"
    }
    if ($uri.Scheme -ne 'http' -or -not $uri.Host -or $uri.Port -le 0) {
        throw "代理地址必须是可用的 http://host:port URI（当前为 $ProxyUrl）"
    }
    if ($AllowUnavailable) { return }

    $client = New-Object System.Net.Sockets.TcpClient
    try {
        $task = $client.ConnectAsync($uri.Host, $uri.Port)
        if (-not $task.Wait(3000)) {
            throw "连接代理超时（$($uri.Host):$($uri.Port)）"
        }
        if (-not $client.Connected) {
            throw "无法连接代理（$($uri.Host):$($uri.Port)）"
        }
    } catch {
        throw "代理不可用（$ProxyUrl）：$($_.Exception.Message)"
    } finally {
        $client.Dispose()
    }
}

try {
    # 模式与代理地址：CLI 参数 > 环境变量 > 配置文件（UI 保存）> 默认值
    $configNet = Get-ConfigNetworkDefaults
    $mode = if ($DirectUpstreams) {
        'split'
    } elseif ($env:LOCAL_LLM_GATEWAY_NETWORK_MODE) {
        [string]$env:LOCAL_LLM_GATEWAY_NETWORK_MODE
    } elseif ($configNet.Mode) {
        $configNet.Mode
    } else {
        'proxy-all'
    }
    if ($mode -notin @('split', 'proxy-all')) {
        Write-Host "[start-with-proxy] 未知的网络模式 '$mode'，按全代理处理"
        $mode = 'proxy-all'
    }
    $effectiveProxy = if ($PSBoundParameters.ContainsKey('Proxy')) {
        $Proxy
    } elseif ($env:LOCAL_LLM_GATEWAY_EGRESS_PROXY) {
        [string]$env:LOCAL_LLM_GATEWAY_EGRESS_PROXY
    } elseif ($configNet.Proxy) {
        $configNet.Proxy
    } else {
        'http://127.0.0.1:10808'
    }

    Assert-ProxyEndpoint $effectiveProxy -AllowUnavailable:$AllowUnavailableProxy
    # sidecar 的远程请求独立受控，避免依赖父进程代理是否开启。
    $env:LOCAL_LLM_GATEWAY_EGRESS_PROXY = $effectiveProxy
    if ($mode -eq 'split') {
        foreach ($name in @('HTTP_PROXY', 'HTTPS_PROXY')) {
            Remove-Item "Env:$name" -ErrorAction SilentlyContinue
        }
        Remove-Item Env:NODE_USE_ENV_PROXY -ErrorAction SilentlyContinue
        $env:NO_PROXY = Merge-NoProxy $env:NO_PROXY -Extra $configNet.Bypass
        $env:LOCAL_LLM_GATEWAY_NETWORK_MODE = 'split'
        Write-Host "[start-with-proxy] 分流模式: Node providers 直连; Python 出口代理=$effectiveProxy; CPA 使用自身配置"
    } else {
        Assert-ProxyNodeVersion
        $env:HTTP_PROXY = $effectiveProxy
        $env:HTTPS_PROXY = $effectiveProxy
        $env:LOCAL_LLM_GATEWAY_EGRESS_PROXY = $null
        $env:NO_PROXY = Merge-NoProxy $env:NO_PROXY -Extra $configNet.Bypass
        $env:NODE_USE_ENV_PROXY = '1'
        $env:LOCAL_LLM_GATEWAY_NETWORK_MODE = 'proxy-all'
        Write-Host "[start-with-proxy] 全代理模式: HTTP(S)_PROXY=$effectiveProxy NO_PROXY=$env:NO_PROXY NODE_USE_ENV_PROXY=1"
    }

    $childScript = if ($Background) { Join-Path $PSScriptRoot 'start-background.ps1' } else { Join-Path $PSScriptRoot 'start.ps1' }
    if ($LockHeld) {
        & $childScript -LockHeld:$true
    } else {
        & $childScript
    }
}
finally {
    foreach ($name in @('HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'NODE_USE_ENV_PROXY', 'LOCAL_LLM_GATEWAY_EGRESS_PROXY', 'LOCAL_LLM_GATEWAY_NETWORK_MODE')) {
        $value = $originalProxyEnv[$name]
        if ($null -eq $value) { Remove-Item "Env:$name" -ErrorAction SilentlyContinue }
        else { Set-Item "Env:$name" $value }
    }
}
