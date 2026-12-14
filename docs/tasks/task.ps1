<#
.SYNOPSIS
    生成「任务书」（任务合同）：一个任务一个文件，任务状态落盘，不依赖对话历史。

.DESCRIPTION
    在脚本所在目录（_tasks）下生成 yyyyMMdd-HHmm-<清洗后的任务名>.md。
    自动识别仓库类型（maven / node / generic / unknown）并预填建议验收命令；
    当 -Repo 是 git 仓库时，自动读取当前分支与未提交文件数。

.PARAMETER Name
    任务名（必填）。文件名中的 \ / : * ? " < > | 和换行会被替换为 -，超过 60 字截断。

.PARAMETER Repo
    目标仓库绝对路径（可选）。默认取工作区根（_tasks 的上一级目录）。

.PARAMETER Goal
    任务目标（可选）。直接写入第 1 节，不填则留占位符。

.PARAMETER Force
    同名任务书已存在时覆盖。不传时只提示已有路径，不覆盖。

.EXAMPLE
    pwsh -NoProfile -File ./_tasks/task.ps1 -Name "修复登录超时" -Repo /path/to/repo

.EXAMPLE
    pwsh -NoProfile -File ./_tasks/task.ps1 -Name "网关路由改造" -Repo ~/work/llm-local -Goal "路由链可视化可编辑" -Force
#>
[CmdletBinding()]
param(
    [Parameter(Position = 0)]
    [string]$Name,

    [Parameter(Position = 1)]
    [string]$Repo,

    [Parameter(Position = 2)]
    [string]$Goal,

    [switch]$Force
)

$ErrorActionPreference = 'Stop'

function Fail {
    param([string]$Message)
    Write-Host $Message -ForegroundColor Red
    exit 1
}

# ---------- 参数校验 ----------
if ([string]::IsNullOrWhiteSpace($Name)) {
    Fail '错误：必须提供 -Name（任务名）。示例：task.ps1 -Name "修复登录超时" -Repo /path/to/repo'
}

$TasksDir = $PSScriptRoot
if ([string]::IsNullOrWhiteSpace($TasksDir)) {
    $TasksDir = Join-Path (Get-Location).Path '_tasks'
}
if (-not (Test-Path -LiteralPath $TasksDir -PathType Container)) {
    New-Item -ItemType Directory -Path $TasksDir -Force | Out-Null
}
$TasksDir = (Resolve-Path -LiteralPath $TasksDir).Path
$WorkspaceRoot = Split-Path -Parent $TasksDir

# ---------- 解析仓库路径 ----------
if ([string]::IsNullOrWhiteSpace($Repo)) {
    $RepoPath = $WorkspaceRoot
    $RepoGiven = $false
}
else {
    $RepoGiven = $true
    $r = $Repo.Trim()
    if ($r -eq '~') { $r = $HOME }
    elseif ($r -like '~/*' -or $r -like '~\*') { $r = Join-Path $HOME $r.Substring(2) }
    if (-not [System.IO.Path]::IsPathRooted($r)) { $r = Join-Path (Get-Location).Path $r }
    $RepoPath = $r
}

$RepoExists = Test-Path -LiteralPath $RepoPath -PathType Container
if ($RepoGiven -and -not $RepoExists) {
    Fail ("错误：-Repo 指向的目录不存在：{0}" -f $RepoPath)
}
if ($RepoExists) {
    $RepoPath = (Resolve-Path -LiteralPath $RepoPath).Path
}

# ---------- 文件名 ----------
$SafeName = $Name -replace '[\\/:*?"<>|\r\n]', '-'
$SafeName = $SafeName.Trim()
if ($SafeName.Length -gt 60) { $SafeName = $SafeName.Substring(0, 60) }
$SafeName = $SafeName.TrimEnd(' ', '-', '.')
if ([string]::IsNullOrWhiteSpace($SafeName)) { $SafeName = 'task' }

$Stamp = Get-Date -Format 'yyyyMMdd-HHmm'
$FileName = '{0}-{1}.md' -f $Stamp, $SafeName
$FilePath = Join-Path $TasksDir $FileName

# ---------- 幂等：按「任务名」判重，不受分钟变化影响 ----------
# 判重键只有「任务名」，与分钟戳无关：同名任务永远复用同一个文件
$namePattern = '^\d{8}-\d{4}-' + [System.Text.RegularExpressions.Regex]::Escape($SafeName) + '\.md$'
$existing = @(Get-ChildItem -LiteralPath $TasksDir -Filter '*.md' -File -ErrorAction SilentlyContinue |
    Where-Object { [System.Text.RegularExpressions.Regex]::IsMatch($_.Name, $namePattern) } |
    Sort-Object LastWriteTime -Descending)

if ($existing.Count -gt 0) {
    $FilePath = $existing[0].FullName
    if (-not $Force) {
        Write-Host '任务书已存在，未覆盖：' -ForegroundColor Yellow
        Write-Host ("  {0}" -f $FilePath)
        Write-Host '如需覆盖，请加 -Force 重跑。' -ForegroundColor Yellow
        Write-Host '下一步：开新对话时把这个路径发给 AI'
        exit 0
    }
    Write-Host ("同名任务书已存在，-Force 覆盖：{0}" -f $FilePath) -ForegroundColor DarkYellow
}

# ---------- 仓库类型识别 ----------
function Test-NodeTestFiles {
    param([string]$Root)
    $dir = Join-Path $Root 'tests'
    if (-not (Test-Path -LiteralPath $dir -PathType Container)) { return $false }
    return (@(Get-ChildItem -LiteralPath $dir -Filter '*.test.js' -File -ErrorAction SilentlyContinue).Count -gt 0)
}

function Get-PackageJson {
    param([string]$Path)
    if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) { return $null }
    try { return (Get-Content -LiteralPath $Path -Raw -Encoding UTF8 | ConvertFrom-Json) }
    catch { return $null }
}

$IsWindowsHost = $true
try {
    if ([System.Environment]::OSVersion.Platform.ToString() -eq 'Unix') { $IsWindowsHost = $false }
}
catch { }

$RepoType = 'unknown'
$QuickCmd = '<待补充：快速验证命令>'
$FullCmd = '<待补充：完整验证命令>'
$PassMark = '<待补充：关键标志，如 BUILD SUCCESS / pass 12>'
$TypeNote = '无法识别仓库类型'
$VerifyNote = ''

$hasPom = $RepoExists -and (Test-Path -LiteralPath (Join-Path $RepoPath 'pom.xml') -PathType Leaf)
$hasPkg = $RepoExists -and (Test-Path -LiteralPath (Join-Path $RepoPath 'package.json') -PathType Leaf)
$hasGitDir = $RepoExists -and (Test-Path -LiteralPath (Join-Path $RepoPath '.git'))  # 目录或 worktree 的 .git 文件都算

if ($hasPom) {
    $RepoType = 'maven'
    $TypeNote = ''
    # 按约定：有 mvnw.cmd 就用 wrapper，否则用系统 mvn
    $hasCmdWrapper = Test-Path -LiteralPath (Join-Path $RepoPath 'mvnw.cmd') -PathType Leaf
    $hasShWrapper = Test-Path -LiteralPath (Join-Path $RepoPath 'mvnw') -PathType Leaf

    if ($hasCmdWrapper) {
        $QuickCmd = '.\mvnw.cmd -o -DskipTests compile'
        $FullCmd = '.\mvnw.cmd -o test'
        if (-not $IsWindowsHost) {
            $VerifyNote = '当前不是 Windows，.\mvnw.cmd 需在 Windows 上执行；本机请改用 sh ./mvnw（若 wrapper 可用）或直接 mvn。'
        }
    }
    elseif ($hasShWrapper) {
        $QuickCmd = './mvnw -o -DskipTests compile'
        $FullCmd = './mvnw -o test'
    }
    else {
        $QuickCmd = 'mvn -o -DskipTests compile'
        $FullCmd = 'mvn -o test'
    }
    $PassMark = 'BUILD SUCCESS'
}
elseif ($hasPkg) {
    $RepoType = 'node'
    $TypeNote = ''
    $hasRootTests = Test-NodeTestFiles -Root $RepoPath
    $uiPkgPath = Join-Path $RepoPath (Join-Path 'ui' 'package.json')
    $hasUi = Test-Path -LiteralPath $uiPkgPath -PathType Leaf

    if ($hasUi) {
        $uiPkg = Get-PackageJson -Path $uiPkgPath
        $uiHasTestScript = ($null -ne $uiPkg -and $null -ne $uiPkg.scripts -and $null -ne $uiPkg.scripts.test)
        $uiHasTestFiles = Test-NodeTestFiles -Root (Join-Path $RepoPath 'ui')
        $uiHasTests = ($uiHasTestScript -or $uiHasTestFiles)

        if ($hasRootTests) {
            $QuickCmd = 'node --test tests/*.test.js'
            $PassMark = 'pass'
        }
        elseif ($uiHasTestScript) {
            $QuickCmd = 'npm --prefix ui test'
            $PassMark = 'pass'
        }
        else {
            $QuickCmd = 'npm --prefix ui run build'
            $PassMark = 'built in'
        }
        $FullCmd = 'npm --prefix ui run build'
        if ($hasRootTests) { $PassMark = 'pass（测试）+ built in（构建）' }
        $VerifyNote = 'UI 工程构建必须成功；根目录测试与服务端测试请一并跑。'
    }
    elseif ($hasRootTests) {
        $QuickCmd = 'node --test tests/*.test.js'
        $FullCmd = 'node --test tests/*.test.js'
        $PassMark = 'pass'
    }
    else {
        # 只有 package.json、没有测试：按约定对 server/src/index.js 做语法检查
        $entry = 'server/src/index.js'
        $checkCmd = 'node --check {0}' -f $entry
        $QuickCmd = $checkCmd
        $FullCmd = $checkCmd
        $PassMark = '无语法错误（退出码 0，且无 SyntaxError）'
        $VerifyNote = '该仓库没有自动化测试，语法检查只能证明可加载，不能证明逻辑正确；验收标准建议另行补充。'
        if (-not (Test-Path -LiteralPath (Join-Path $RepoPath $entry) -PathType Leaf)) {
            $rootPkg = Get-PackageJson -Path (Join-Path $RepoPath 'package.json')
            $hint = '本仓库没有 {0}，上面这条命令会报 Cannot find module，请按实际入口改写' -f $entry
            if ($null -ne $rootPkg -and $null -ne $rootPkg.scripts -and $null -ne $rootPkg.scripts.build) {
                $hint = $hint + '；也可改用 npm run build 作为验收命令'
            }
            $VerifyNote = $VerifyNote + $hint
        }
    }
}
elseif ($hasGitDir) {
    $RepoType = 'generic'
    $TypeNote = ''
    $QuickCmd = 'git status --short'
    $FullCmd = 'git status --short'
    $PassMark = '退出码 = 0'
    $VerifyNote = '非编译型仓库，验收需另行指定。'
}
else {
    $RepoType = 'unknown'
    $TypeNote = '无法识别仓库类型'
}

# ---------- git 现场状态 ----------
$Branch = '（非 git 仓库）'
$Dirty = 0
$IsGit = $false

if ($RepoExists) {
    $insideRaw = @(& git -C $RepoPath rev-parse --is-inside-work-tree 2>$null)
    $insideCode = $LASTEXITCODE
    $inside = ''
    if ($insideRaw.Count -gt 0) { $inside = ([string]$insideRaw[0]).Trim() }

    if ($insideCode -eq 0 -and $inside -eq 'true') {
        $IsGit = $true
        $branchRaw = @(& git -C $RepoPath rev-parse --abbrev-ref HEAD 2>$null)
        $branchCode = $LASTEXITCODE
        $b = ''
        if ($branchRaw.Count -gt 0) { $b = ([string]$branchRaw[0]).Trim() }
        if ($branchCode -ne 0 -or [string]::IsNullOrWhiteSpace($b)) { $b = '（未知）' }
        $Branch = $b

        $statusLines = @(& git -C $RepoPath status --porcelain 2>$null)
        $Dirty = @($statusLines | Where-Object { -not [string]::IsNullOrWhiteSpace([string]$_) }).Count
    }
    elseif ($hasGitDir) {
        # .git 存在但 git 命令不可用/仓库损坏
        $Branch = '（读取失败）'
    }
}
else {
    $Branch = '（仓库路径不存在）'
}

if ($Dirty -gt 0) {
    $SceneState = ('{0} 个文件有未提交改动，属于现场状态，不得 stash/reset' -f $Dirty)
    $DirtyText = ('{0} 个文件有未提交改动，属于现场状态，不得 stash/reset' -f $Dirty)
}
elseif ($IsGit) {
    $SceneState = '0 个文件有未提交改动（工作区干净）'
    $DirtyText = '0'
}
else {
    $SceneState = '（非 git 仓库，未读取）'
    $DirtyText = '（非 git 仓库）'
}

# ---------- 目标 ----------
if ([string]::IsNullOrWhiteSpace($Goal)) {
    $GoalText = '（待补充：一句话说明完成后什么会变得不一样）'
}
else {
    $GoalText = $Goal.Trim()
}

$RepoText = $RepoPath
if (-not $RepoExists) { $RepoText = '{0}（目录不存在）' -f $RepoPath }

$TitleName = ($Name -replace '[\r\n]+', ' ').Trim()
$GeneratedAt = Get-Date -Format 'yyyy-MM-dd HH:mm:ss'
$TypeLabel = $RepoType
if ($TypeNote -ne '') { $TypeLabel = '{0}（{1}）' -f $RepoType, $TypeNote }

if ($RepoType -eq 'generic') {
    $PassLine = '通过标准：退出码 = 0（该仓库非编译型，输出内容需人工确认是否符合预期）。'
}
elseif ($RepoType -eq 'unknown') {
    $PassLine = '通过标准：退出码 = 0，且输出中出现 <待补充：关键标志>。'
}
else {
    $PassLine = '通过标准：退出码 = 0，且输出中出现 {0}。' -f $PassMark
}

$verifyNoteBlock = ''
if ($VerifyNote -ne '') { $verifyNoteBlock = "`n说明：{0}" -f $VerifyNote }

# ---------- 7 节模板 ----------
$template = @'
# 任务：{0}

## 1. 目标
{1}

## 2. 验收（必须可执行，改完必须跑）

快速验证：
```
{2}
```

完整验证：
```
{3}
```

{4}
不通过就视为未完成，把完整错误贴回来，不要自行猜测修改。{5}

## 3. 范围

- 仓库：{6}
- 分支：{7}
- 现场状态：{8}
- 允许修改：仅限本次任务直接相关文件
- 禁止：git commit / push / stash / reset / rebase / 切分支 / 改环境配置 / 调外部写接口

## 4. 上次失败原因（如果是重开任务）

无

## 5. 派发子代理时的额外要求（如涉及）

- [ ] 子任务之间无依赖，可并行
- [ ] 每个子代理写明：范围 / 产出物 / 完成标准 / 时间上限 / 失败时如何报告
- [ ] 汇总位置：任务同名目录\REPORT.md（各子代理追加一节）
- [ ] 少于 200 字的任务不许派发，自己做

## 6. 交付

- [ ] 改动文件清单
- [ ] 验收命令输出（命令原文 + 退出码 + 关键输出）
- [ ] 未覆盖项说明

## 7. 交接（会话达 30 轮 / 压缩 2 次 / 第 3 次「继续」时必填）

### 已完成
- <结果，附验证命令和退出码>

### 当前状态
- 仓库：{6}
- 分支：{7}
- 改到哪个文件：
- 现场 dirty：{9}

### 未完成
- <剩余待办，按优先级>

### 下一步第一条命令
- <新会话第一句话该说什么>

---
生成时间：{10}
仓库类型：{11}
'@

$content = $template -f $TitleName, $GoalText, $QuickCmd, $FullCmd, $PassLine, $verifyNoteBlock,
    $RepoText, $Branch, $SceneState, $DirtyText, $GeneratedAt, $TypeLabel

# 任务书 .md 用 UTF-8 无 BOM
$utf8NoBom = New-Object System.Text.UTF8Encoding($false)
[System.IO.File]::WriteAllText($FilePath, $content, $utf8NoBom)

# ---------- 控制台输出 ----------
$line = '=' * 66
Write-Host $line -ForegroundColor DarkCyan
Write-Host '任务书已生成' -ForegroundColor Green
Write-Host ("  文件路径 : {0}" -f $FilePath)
Write-Host ("  任务名   : {0}" -f $TitleName)
Write-Host ("  仓库类型 : {0}" -f $RepoType)
Write-Host ("  仓库     : {0}" -f $RepoText)
Write-Host ("  当前分支 : {0}" -f $Branch)
Write-Host ("  dirty 数 : {0}" -f $Dirty)
Write-Host ("  快速验证 : {0}" -f $QuickCmd)
Write-Host ("  完整验证 : {0}" -f $FullCmd)
Write-Host ("  通过标志 : {0}" -f $PassMark)
if ($TypeNote -ne '') {
    Write-Host ("  提示     : {0}" -f $TypeNote) -ForegroundColor Yellow
}
if ($VerifyNote -ne '') {
    Write-Host ("  说明     : {0}" -f $VerifyNote) -ForegroundColor Yellow
}
if ($Dirty -gt 0) {
    Write-Host ("  现场     : {0} 个文件有未提交改动，属于现场状态，不得 stash/reset" -f $Dirty) -ForegroundColor Yellow
}
Write-Host ('-' * 66) -ForegroundColor DarkCyan
Write-Host '下一步：开新对话时把这个路径发给 AI' -ForegroundColor Cyan
Write-Host $line -ForegroundColor DarkCyan
