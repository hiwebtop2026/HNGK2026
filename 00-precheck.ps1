# =====================================================================
# L1 窗口 · 00 段独立预检（Windows PowerShell 5.1 / 7 兼容）
# 作用：只做「0 段」的环境与签字包检查，不含 1 段及以后任何步骤。
#        本脚本对数据库零连接、零 SQL、零 DDL。
# 用法（推荐按文件运行，失败返回退出码 2）：
#     powershell -ExecutionPolicy Bypass -File .\00-precheck.ps1
# 前置：已设置 $env:L1_PKT、$env:L1_CSV、$env:PGURL
# 输出：逐项 [OK]/[WARN]/[FAIL]，末行 PRE-CHECK PASSED / FAILED
# =====================================================================

$ErrorActionPreference = 'Continue'
$script:failed = 0
$script:warned = 0

function Say([string]$level, [string]$msg) {
    switch ($level) {
        'OK'   { Write-Host ('[OK]   ' + $msg) -ForegroundColor Green }
        'WARN' { Write-Host ('[WARN] ' + $msg) -ForegroundColor Yellow; $script:warned++ }
        'FAIL' { Write-Host ('[FAIL] ' + $msg) -ForegroundColor Red;    $script:failed++ }
        'INFO' { Write-Host ('       ' + $msg) }
    }
}
function Stop-Precheck([string]$msg) {
    Write-Host ''
    Write-Host ('FAIL-CLOSED: ' + $msg) -ForegroundColor Red
    Write-Host 'PRE-CHECK FAILED（未连接数据库、未执行任何 SQL）' -ForegroundColor Red
    exit 2
}

Write-Host '====================================================================='
Write-Host ' L1 窗口 0 段预检（签字包 + 环境 + psql），零数据库连接'
Write-Host '====================================================================='

# ---------------------------------------------------------------
# 1. 环境变量
# ---------------------------------------------------------------
Write-Host ''
Write-Host '--- 1. 环境变量 ---'

if (-not $env:L1_PKT) { Stop-Precheck '$env:L1_PKT 未设置（应指向含 SHA256SUMS 与 repro 的签字包目录）' }
if (-not (Test-Path -LiteralPath $env:L1_PKT)) { Stop-Precheck ('$env:L1_PKT 指向的路径不存在: ' + $env:L1_PKT) }
Say 'OK' ('L1_PKT = ' + $env:L1_PKT)

if (-not $env:L1_CSV) { Stop-Precheck '$env:L1_CSV 未设置（应指向 group-uid-map-v5.csv 的完整路径）' }
if (-not (Test-Path -LiteralPath $env:L1_CSV)) { Stop-Precheck ('$env:L1_CSV 指向的文件不存在: ' + $env:L1_CSV) }
$csvItem = Get-Item -LiteralPath $env:L1_CSV
if ($csvItem.Length -le 0) { Stop-Precheck ('CSV 文件为空: ' + $env:L1_CSV) }
Say 'OK' ('L1_CSV = ' + $csvItem.FullName + '  (' + $csvItem.Length + ' 字节)')

if (-not $env:PGURL) {
    Stop-Precheck '$env:PGURL 未设置（Supabase 连接串，须带 sslmode=require）'
} else {
    if ($env:PGURL -match '^postgres(ql)?://') { Say 'OK' ('PGURL 已设置，长度 ' + $env:PGURL.Length + '（不回显值）') }
    else { Stop-Precheck 'PGURL 形式不是 postgres:// 或 postgresql://' }
    if ($env:PGURL -match 'sslmode=require') { Say 'OK' 'PGURL 含 sslmode=require' }
    else { Say 'WARN' 'PGURL 未显式带 sslmode=require（Supabase 必须，建议补上）' }
}

if ($env:SUPABASE_URL -and $env:SUPABASE_ANON_KEY) {
    Say 'OK' ('SUPABASE_URL 已设置: ' + $env:SUPABASE_URL)
    if ($env:SUPABASE_URL -match '/$') { Say 'WARN' 'SUPABASE_URL 结尾带 /，P4 与步 6 会拼出 //rest，建议去掉' }
    Say 'OK' ('SUPABASE_ANON_KEY 已设置，长度 ' + $env:SUPABASE_ANON_KEY.Length + '（不回显值）')
} else {
    Say 'WARN' 'SUPABASE_URL / SUPABASE_ANON_KEY 未设置：不影响 0 段，但 2 段 P4、步 6 轮询、收尾 403 检查需要它们'
}

# ---------------------------------------------------------------
# 2. psql 存在性与版本
# ---------------------------------------------------------------
Write-Host ''
Write-Host '--- 2. psql ---'
$psqlCmd = Get-Command psql -ErrorAction SilentlyContinue
if (-not $psqlCmd) {
    Stop-Precheck '未找到 psql：需先安装 PostgreSQL 客户端（>= 15），并在 PATH 中可用'
}
Say 'OK' ('psql 路径: ' + $psqlCmd.Source)
$verOut = (& psql --version 2>&1 | Out-String).Trim()
Say 'INFO' ('psql --version -> ' + $verOut)
if ($verOut -match '(\d+)\.') {
    $major = [int]$Matches[1]
    if ($major -ge 15) { Say 'OK' ('psql 主版本 ' + $major + '（>= 15，支持 \copy）') }
    else { Say 'FAIL' ('psql 主版本 ' + $major + ' < 15，步 3 的 \copy 与步 10 的 -f 不可靠，需升级') }
} else {
    Say 'WARN' 'psql 版本号无法解析，请人工确认 >= 15'
}

# ---------------------------------------------------------------
# 3. 签字包自检（SHA256SUMS 5/5）
# ---------------------------------------------------------------
Write-Host ''
Write-Host '--- 3. 签字包 SHA256SUMS 5/5 ---'
$pkt   = $env:L1_PKT.TrimEnd('\','/')
$sumF  = Join-Path $pkt 'SHA256SUMS'
if (-not (Test-Path -LiteralPath $sumF)) { Stop-Precheck ('签字包缺 SHA256SUMS: ' + $sumF) }

$expected = @{}
Get-Content -LiteralPath $sumF | ForEach-Object {
    if ($_ -match '^([0-9a-fA-F]{64})\s+\*?(.+)$') { $expected[$Matches[2].Trim()] = $Matches[1].ToLower() }
}
if ($expected.Count -eq 0) { Stop-Precheck 'SHA256SUMS 解析为空（格式异常）' }

$checked = 0
foreach ($rel in ($expected.Keys | Sort-Object)) {
    $full = Join-Path $pkt ($rel -replace '^\./','')
    if (-not (Test-Path -LiteralPath $full)) { Say 'FAIL' ('MISSING  ' + $rel); continue }
    $actual = (Get-FileHash -Algorithm SHA256 -LiteralPath $full).Hash.ToLower()
    if ($actual -eq $expected[$rel]) { Say 'OK' ('OK       ' + $rel); $checked++ }
    else { Say 'FAIL' ('FAILED   ' + $rel); Say 'INFO' ('  期望 ' + $expected[$rel]); Say 'INFO' ('  实际 ' + $actual) }
}
if ($checked -ne $expected.Count) { Say 'FAIL' ('签字包未全过：' + $checked + '/' + $expected.Count) } else { Say 'OK' ('签字包 ' + $checked + '/' + $expected.Count + ' 全部通过') }

$hRun = (Get-FileHash -Algorithm SHA256 -LiteralPath (Join-Path $pkt 'FINAL-RUNBOOK.md')).Hash.ToLower()
$hSum = (Get-FileHash -Algorithm SHA256 -LiteralPath $sumF).Hash.ToLower()
Say 'INFO' ('FINAL-RUNBOOK.md = ' + $hRun)
Say 'INFO' ('SHA256SUMS       = ' + $hSum)
if ($hRun -eq '345089210d88b309f5c2405df5d9739c0b82684f9b9b7deeac6f725efec32eea') {
    Say 'OK' 'FINAL-RUNBOOK.md 与 v11 补签值一致'
} else { Say 'FAIL' 'FINAL-RUNBOOK.md 与补签值 34508921…2eea 不符（拿错版本，停止）' }
if ($hSum -eq 'd6d76c424beea9c25ba9a5ef66e56c97f5648b322c887ee53715c07af3294ee5') {
    Say 'OK' 'SHA256SUMS 与 v11 补签值一致'
} else { Say 'FAIL' 'SHA256SUMS 与补签值 d6d76c42…94ee5 不符（停止）' }

# ---------------------------------------------------------------
# 4. 配套文件存在性（repro 四脚本 + 执行清单）
# ---------------------------------------------------------------
Write-Host ''
Write-Host '--- 4. 配套文件 ---'
$need = @(
    'repro\gen_restore.sql',
    'repro\step6-onsite-poll.sh',
    'repro\step7.sql',
    '05-B-local-commands.ps1'
)
foreach ($n in $need) {
    $p = Join-Path $pkt $n
    if (Test-Path -LiteralPath $p) { Say 'OK' ('存在 ' + $n) } else { Say 'WARN' ('缺少 ' + $n + '（不影响 0 段，后续步骤会用到）') }
}

# ---------------------------------------------------------------
# 5. 结论
# ---------------------------------------------------------------
Write-Host ''
Write-Host '====================================================================='
if ($script:failed -gt 0) {
    Write-Host ('PRE-CHECK FAILED：' + $script:failed + ' 项失败，' + $script:warned + ' 项告警') -ForegroundColor Red
    Write-Host '请先修正再进入 1 段；未连接数据库，未执行任何 SQL。' -ForegroundColor Red
    exit 2
} else {
    Write-Host ('PRE-CHECK PASSED：致命项全部通过，告警 ' + $script:warned + ' 项') -ForegroundColor Green
    Write-Host '可以进入 1 段（21:40 Q3-lite，只读）。下一步手动执行：' -ForegroundColor Green
    Write-Host '  psql -X -At -d $env:PGURL -c "select current_user, (select rolsuper from pg_roles where rolname=current_user) as rolsuper, to_regrole(''agm_reader'')::text"'
    Write-Host '本脚本未执行任何 SQL/DDL。' -ForegroundColor Green
    exit 0
}
