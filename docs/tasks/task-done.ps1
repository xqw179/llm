<#
.SYNOPSIS
    任务收尾：用 git 实读回填任务书的第 3 节现场状态、第 6 节交付、第 7 节交接。

.DESCRIPTION
    只回填机械可确定的部分：仓库 / 分支 / dirty / 改动文件清单 / 验收命令与退出码。
    语义部分（目标、取舍、未覆盖项）仍由人写，脚本不猜。

    默认只处理「第 7 节还是空模板」的任务书；已有人工内容的第 7 节不覆盖，需加 -Force。

.PARAMETER File
    任务书 .md 路径（必填）。

.PARAMETER Run
    执行第 2 节「快速验证」代码块里的命令，把命令原文、退出码、输出末尾写进第 6 节。

.PARAMETER Force
    第 7 节已有人工内容时仍用自动结果覆盖。

.PARAMETER DryRun
    只打印将要做什么，不写文件。

.EXAMPLE
    pwsh -NoProfile -File ./_tasks/task-done.ps1 -File ./_tasks/20261026-1508-xxx.md -Run
#>
[CmdletBinding()]
param(
    [Parameter(Position = 0)]
    [string]$File,

    [switch]$Run,

    [switch]$Force,

    [switch]$DryRun
)

$ErrorActionPreference = 'Stop'

function Fail {
    param([string]$Message)
    Write-Host $Message -ForegroundColor Red
    exit 1
}

function Get-FirstGroup {
    param([string]$Text, [string]$Pattern)
    $m = [regex]::Match($Text, $Pattern)
    if ($m.Success) { return $m.Groups[1].Value.Trim() }
    return $null
}

# ---------- 参数与文件校验 ----------
if ([string]::IsNullOrWhiteSpace($File)) {
    Fail '错误：必须提供 -File（任务书路径）。示例：task-done.ps1 -File ./_tasks/20261026-1508-xxx.md'
}

$Path = $File.Trim()
if ($Path -eq '~') { $Path = $HOME }
elseif ($Path.StartsWith('~/')) { $Path = Join-Path $HOME $Path.Substring(2) }
if (-not [System.IO.Path]::IsPathRooted($Path)) { $Path = Join-Path (Get-Location).Path $Path }
if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) { Fail ("错误：任务书不存在：{0}" -f $Path) }
$Path = (Resolve-Path -LiteralPath $Path).Path
if ([System.IO.Path]::GetExtension($Path) -ne '.md') { Fail '错误：-File 必须指向 .md 任务书' }

$text = [System.IO.File]::ReadAllText($Path)

if ($text -notmatch '(?m)^## 6\. 交付') { Fail '错误：这份文件缺少「## 6. 交付」，不像任务书，已停止' }
if ($text -notmatch '(?m)^## 7\. 交接') { Fail '错误：这份文件缺少「## 7. 交接」，不像任务书，已停止' }

# 结构体检：重复章节会让下面的定位/替换全部错位，直接拒写
$n6 = ([regex]::Matches($text, '(?m)^## 6\. 交付')).Count
$n7 = ([regex]::Matches($text, '(?m)^## 7\. 交接')).Count
if ($n6 -gt 1) { Fail ("错误：这份文件有 {0} 个「## 6. 交付」，结构已损坏。请先手工删掉重复章节再跑：{1}" -f $n6, $Path) }
if ($n7 -gt 1) { Fail ("错误：这份文件有 {0} 个「## 7. 交接」，结构已损坏。请先手工删掉重复章节再跑：{1}" -f $n7, $Path) }

# ---------- 从第 3 节读仓库 ----------
$repo = Get-FirstGroup $text '(?m)^- 仓库：(.+)$'
if ([string]::IsNullOrWhiteSpace($repo)) { Fail '错误：第 3 节里没有「- 仓库：」这一行，无法定位仓库' }
$repo = $repo -replace '（目录不存在）$', ''
$repo = $repo.Trim()

$repoExists = Test-Path -LiteralPath $repo -PathType Container

# ---------- git 实读 ----------
$branch = '（非 git 仓库）'
$dirty = 0
$isGit = $false
$changed = @()

if ($repoExists) {
    $insideRaw = @(& git -C $repo rev-parse --is-inside-work-tree 2>$null)
    $insideCode = $LASTEXITCODE
    $inside = ''
    if ($insideRaw.Count -gt 0) { $inside = ([string]$insideRaw[0]).Trim() }

    if ($insideCode -eq 0 -and $inside -eq 'true') {
        $isGit = $true
        $branchRaw = @(& git -C $repo rev-parse --abbrev-ref HEAD 2>$null)
        $branchCode = $LASTEXITCODE
        if ($branchCode -eq 0 -and $branchRaw.Count -gt 0) { $branch = ([string]$branchRaw[0]).Trim() }
        else { $branch = '（读取失败）' }

        $statusLines = @(& git -C $repo status --porcelain -uall 2>$null)
        $changed = @($statusLines | Where-Object { -not [string]::IsNullOrWhiteSpace([string]$_) })
        $dirty = $changed.Count
    }
}

$sceneText = '（非 git 仓库，未读取）'
if ($dirty -gt 0) { $sceneText = ('{0} 个文件有未提交改动，属于现场状态，不得 stash/reset' -f $dirty) }
elseif ($isGit) { $sceneText = '0 个文件有未提交改动（工作区干净）' }

# ---------- 改动文件清单 ----------
function Get-StatusLabel {
    param([string]$Code)
    switch ($Code) {
        '??' { return '新增未跟踪' }
        'A' { return '新增' }
        'M' { return '改' }
        'D' { return '删' }
        'R' { return '重命名' }
        'MM' { return '改（暂存+工作区）' }
        default { return $Code }
    }
}

$rows = @()
foreach ($line in $changed) {
    $code = ''
    $p = ''
    if ($line.Length -le 2) { $p = $line.Trim() }
    else {
        $code = $line.Substring(0, 2).Trim()
        $p = $line.Substring(2).Trim()
    }
    $rows += ('| {0} | `{1}` |' -f (Get-StatusLabel $code), $p)
}

# ---------- 第 2 节快速验证命令 ----------
$quickCmd = Get-FirstGroup $text '(?ms)^快速验证：\s*\r?\n```[A-Za-z]*\r?\n(.*?)\r?\n```'

# ---------- 执行验收 ----------
$now = Get-Date -Format 'yyyy-MM-dd HH:mm:ss'
$runExit = $null
$runTail = @()
$runBlock = ''

if ($Run) {
    if ([string]::IsNullOrWhiteSpace($quickCmd)) {
        $runExit = -1
        $runTail = @('快速验证命令解析失败：第 2 节未找到 ``` 代码块')
    }
    else {
        Write-Host ("执行快速验证：{0}" -f $quickCmd) -ForegroundColor DarkCyan
        $shell = '/bin/bash'
        if (-not (Test-Path -LiteralPath $shell)) { $shell = $env:COMSPEC }
        Push-Location -LiteralPath $repo
        try {
            $outRaw = @(& $shell -lc $quickCmd 2>&1)
            $runExit = $LASTEXITCODE
        }
        finally {
            Pop-Location
        }
        $all = @($outRaw | ForEach-Object { [string]$_ })
        if ($all.Count -gt 20) { $runTail = $all[($all.Count - 20)..($all.Count - 1)] }
        else { $runTail = $all }
    }

    $verdict = '❌ 失败'
    if ($runExit -eq 0) { $verdict = '✅ 通过' }

    $sb = New-Object System.Text.StringBuilder
    [void]$sb.AppendLine(('### 验收命令输出（自动回填 {0}）' -f $now))
    [void]$sb.AppendLine()
    [void]$sb.AppendLine(('- 命令：`{0}`' -f ($quickCmd -replace '\r?\n', ' ; ')))
    [void]$sb.AppendLine(('- 退出码：{0}' -f $runExit))
    [void]$sb.AppendLine(('- 结论：{0}' -f $verdict))
    [void]$sb.AppendLine('- 输出末尾（最多 20 行）：')
    [void]$sb.AppendLine()
    [void]$sb.AppendLine('```')
    foreach ($l in $runTail) { [void]$sb.AppendLine($l) }
    [void]$sb.AppendLine('```')
    $runBlock = $sb.ToString()
}

# ---------- 第 7 节：判断是否还是空模板 ----------
# 只在「第 7 节正文」范围内判断，不能用全文 -match（否则文件别处残留的模板字样会误判，
# 把前面手写好的第 7 节整个覆盖掉）。
$s7Block = ''
$mS7 = [regex]::Match($text, '(?ms)^## 7\. 交接.*?(?=^## |\z)')
if ($mS7.Success) { $s7Block = $mS7.Value }

$s7Template = $false
if ($s7Block -ne '') {
    $m7 = [regex]::Match($s7Block, '(?ms)^### 当前状态\s*\r?\n(.*?)(?=^### |^---\s*$|\z)')
    if ($m7.Success) {
        $b7 = $m7.Groups[1].Value
        if ($b7 -match '(?m)^- 改到哪个文件：\s*$') { $s7Template = $true }
        if ($b7 -match '(?m)^- 现场 dirty：\s*$') { $s7Template = $true }
    }
    if ($s7Block -match '<结果，附验证命令和退出码>') { $s7Template = $true }
}

# ---------- 第 6 节：判断是否已有人工内容 ----------
$m6 = [regex]::Match($text, '(?ms)^## 6\. 交付\s*\r?\n(.*?)(?=^## 7\.)')
$s6Rich = $false
if ($m6.Success -and $m6.Groups[1].Value -match '(?m)^### ') { $s6Rich = $true }
$s6HasExit = $false
if ($m6.Success -and $m6.Groups[1].Value -match '退出码|EXIT \d') { $s6HasExit = $true }

# ---------- 组装新内容 ----------
$new = $text

# 第 3 节现场状态
$new = [regex]::Replace($new, '(?m)^- 现场状态：.*$', ('- 现场状态：' + $sceneText), 1)

# 第 6 节
if (-not $s6Rich) {
    $s6 = New-Object System.Text.StringBuilder
    [void]$s6.AppendLine('## 6. 交付')
    [void]$s6.AppendLine()
    if ($isGit) { [void]$s6.AppendLine('- [x] 改动文件清单') }
    else { [void]$s6.AppendLine('- [ ] 改动文件清单（非 git 仓库，无法自动列出）') }
    if ($null -ne $runExit -and $runExit -eq 0) { [void]$s6.AppendLine('- [x] 验收命令输出（命令原文 + 退出码 + 关键输出）') }
    elseif ($null -ne $runExit) { [void]$s6.AppendLine('- [ ] 验收命令输出（已跑但未通过，见 6.2）') }
    else { [void]$s6.AppendLine('- [ ] 验收命令输出（未运行：加 -Run 自动执行第 2 节快速验证）') }
    [void]$s6.AppendLine('- [ ] 未覆盖项说明')
    [void]$s6.AppendLine()
    [void]$s6.AppendLine(('### 6.1 改动文件清单（自动回填 {0}）' -f $now))
    [void]$s6.AppendLine()
    if ($rows.Count -eq 0) {
        if ($isGit) { [void]$s6.AppendLine('本次无改动（工作区干净）。') }
        else { [void]$s6.AppendLine('（非 git 仓库，无法自动列出，需人工填写）') }
    }
    else {
        [void]$s6.AppendLine('| 状态 | 文件 |')
        [void]$s6.AppendLine('| --- | --- |')
        foreach ($r in $rows) { [void]$s6.AppendLine($r) }
    }
    [void]$s6.AppendLine()
    if ($runBlock -ne '') { [void]$s6.AppendLine($runBlock.TrimEnd()); [void]$s6.AppendLine() }
    $s6Text = $s6.ToString()
    $new = [regex]::Replace($new, '(?ms)^## 6\. 交付\s*\r?\n.*?(?=^## 7\.)', [System.Text.RegularExpressions.MatchEvaluator] { param($m) $s6Text }, 1)
}
elseif ($Run -and -not $s6HasExit -and $runBlock -ne '') {
    # 已有人工内容：只在末尾追加验收输出，不动原文
    $new = [regex]::Replace($new, '(?ms)(^## 6\. 交付\s*\r?\n.*?)(?=^## 7\.)', [System.Text.RegularExpressions.MatchEvaluator] { param($m) $m.Groups[1].Value.TrimEnd() + "`n`n" + $runBlock.TrimEnd() + "`n`n" }, 1)
}

# 第 7 节
$s7Skip = (-not $s7Template) -and (-not $Force)
if (-not $s7Skip) {
    $s7 = New-Object System.Text.StringBuilder
    [void]$s7.AppendLine('### 当前状态')
    [void]$s7.AppendLine(('- 仓库：{0}' -f $repo))
    [void]$s7.AppendLine(('- 分支：{0}' -f $branch))
    if ($isGit) {
        if ($dirty -eq 0) { [void]$s7.AppendLine('- 改到哪个文件：本次无改动（工作区干净）') }
        else {
            $top = @($changed | Select-Object -First 5 | ForEach-Object {
                $s = ([string]$_)
                if ($s.Length -gt 2) { $s.Substring(2).Trim() } else { $s.Trim() }
            })
            $suffix = ''
            if ($dirty -gt 5) { $suffix = (' 等 {0} 个' -f $dirty) }
            [void]$s7.AppendLine(('- 改到哪个文件：{0}{1}' -f ($top -join '、'), $suffix))
        }
        [void]$s7.AppendLine(('- 现场 dirty：{0}' -f $sceneText))
    }
    else {
        [void]$s7.AppendLine('- 改到哪个文件：（非 git 仓库，需人工填写）')
        [void]$s7.AppendLine('- 现场 dirty：（非 git 仓库，未读取）')
    }
    [void]$s7.AppendLine()
    $s7Text = $s7.ToString()
    # 只在「第一个 ## 7. 交接」到这个节结束之间替换，不碰文件其他位置的同名小节
    $mHead = [regex]::Match($new, '(?m)^## 7\. 交接.*$')
    if ($mHead.Success) {
        $s7Start = $mHead.Index
        $mNext = [regex]::Match($new.Substring($s7Start + $mHead.Length), '(?m)^## ')
        if ($mNext.Success) { $s7End = $s7Start + $mHead.Length + $mNext.Index } else { $s7End = $new.Length }
        $seg = $new.Substring($s7Start, $s7End - $s7Start)
        $segNew = [regex]::Replace($seg, '(?ms)^### 当前状态\s*\r?\n.*?(?=^### |^---\s*$|\z)', [System.Text.RegularExpressions.MatchEvaluator] { param($m) $s7Text }, 1)
        $new = $new.Substring(0, $s7Start) + $segNew + $new.Substring($s7End)
    }
}

# 末尾加一行回填时间
if ($new -notmatch '(?m)^收尾回填：') {
    $new = $new.TrimEnd() + "`n" + ('收尾回填：{0}' -f $now) + "`n"
}

# ---------- 写回 ----------
$changedFlag = ($new -ne $text)

if (-not $DryRun -and $changedFlag) {
    $bak = Join-Path ([System.IO.Path]::GetTempPath()) ('taskdone-{0}.md.bak' -f (Get-Date -Format 'yyyyMMdd-HHmmss'))
    Copy-Item -LiteralPath $Path -Destination $bak -Force
    [System.IO.File]::WriteAllText($Path, $new, (New-Object System.Text.UTF8Encoding($false)))
}

# ---------- 控制台 ----------
$line = '=' * 66
Write-Host $line -ForegroundColor DarkCyan
Write-Host '任务收尾回填' -ForegroundColor Green
Write-Host ("  任务书   : {0}" -f $Path)
Write-Host ("  仓库     : {0}" -f $repo)
Write-Host ("  分支     : {0}" -f $branch)
Write-Host ("  dirty 数 : {0}" -f $dirty)
Write-Host ("  改动文件 : {0} 个" -f $rows.Count)
Write-Host ("  第 3 节  : 现场状态已同步")
if (-not $s6Rich) { Write-Host '  第 6 节  : 已重写（原为模板），已填改动文件清单' }
elseif ($Run -and -not $s6HasExit) { Write-Host '  第 6 节  : 已有人工内容，仅追加验收输出' }
else { Write-Host '  第 6 节  : 已有人工内容，未改动' -ForegroundColor DarkYellow }
if ($s7Skip) { Write-Host '  第 7 节  : 已有人工内容，未覆盖（需要覆盖加 -Force）' -ForegroundColor Yellow }
else { Write-Host '  第 7 节  : 已用 git 实读回填「当前状态」' }

if ($Run) {
    Write-Host ("  验收命令 : {0}" -f ($quickCmd -replace '\r?\n', ' ; '))
    Write-Host ("  退出码   : {0}" -f $runExit)
    if ($null -ne $runExit -and $runExit -ne 0) { Write-Host '  结论     : 验收未通过，第 6 节未打勾' -ForegroundColor Red }
}
if ($DryRun) { Write-Host '  模式     : DryRun，未写文件' -ForegroundColor Cyan }
elseif (-not $changedFlag) { Write-Host '  结果     : 内容无变化，未写文件' -ForegroundColor DarkYellow }
else { Write-Host ("  备份     : {0}" -f $bak) }
Write-Host $line -ForegroundColor DarkCyan
