#requires -Version 5.1
<#
.SYNOPSIS
    admission_scores 修正包执行器（Windows / PowerShell 5.1+）
.DESCRIPTION
    顺序执行：备份(CSV) -> 02_verify.sql(基线) -> 01_fix.sql(事务) -> 02_verify.sql(复核)，
    任一步 rc<>0 立即停止，不自动回滚，并提示执行 03_rollback.sql。
    连接串只从 $env:PGURL 读取，不写死、不落盘、不写入日志。
.EXAMPLE
    $env:PGURL = 'postgresql://postgres.<ref>:<password>@<host>:5432/postgres?sslmode=require'
    pwsh -File .\run.ps1
#>
[CmdletBinding()]
param(
    # psql 可执行文件路径；默认从 PATH 查找
    [string]$Psql = 'psql'
)

$ErrorActionPreference = 'Continue'
$scriptDir = $PSScriptRoot
Set-Location -Path $scriptDir

$stamp   = Get-Date -Format 'HHmmss'
$logFile = Join-Path $scriptDir ("fix-run-{0}.log" -f $stamp)
function Write-Log {
    param([string]$Text)
    $line = "[{0}] {1}" -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $Text
    Add-Content -Path $logFile -Value $line -Encoding UTF8
    Write-Host $line
}

function Stop-WithRollbackHint {
    param([string]$Message)
    Write-Log "FAILED: $Message"
    Write-Host ''
    Write-Host "!! 已停止，未自动回滚。$Message" -ForegroundColor Red
    Write-Host "!! 如需回滚，执行：" -ForegroundColor Yellow
    Write-Host '   psql $env:PGURL -v ON_ERROR_STOP=1 -f 03_rollback.sql' -ForegroundColor Yellow
    Write-Host "!! 日志：$logFile" -ForegroundColor Yellow
    exit 1
}

function Invoke-Step {
    param(
        [string]$Label,
        [string[]]$PsqlArgs
    )
    Write-Log ("===== STEP: {0} =====" -f $Label)
    $out = & $Psql $env:PGURL @PsqlArgs 2>&1 | Out-String
    $rc  = $LASTEXITCODE
    if ($out -and $out.Trim().Length -gt 0) { Write-Log $out.TrimEnd() }
    Write-Log ("RC[{0}]={1}" -f $Label, $rc)
    if ($rc -ne 0) { Stop-WithRollbackHint ("步骤 {0} 返回 rc={1}" -f $Label, $rc) }
    return $out
}

function Get-Scalar {
    param([string]$Label, [string]$Sql)
    $v = & $Psql $env:PGURL -X -q -t -A -v ON_ERROR_STOP=1 -c $Sql 2>&1 | Out-String
    $rc = $LASTEXITCODE
    if ($rc -ne 0) { Stop-WithRollbackHint ("查询 {0} 失败 rc={1}" -f $Label, $rc) }
    $val = $v.Trim()
    Write-Log ("QUERY[{0}]={1}" -f $Label, $val)
    return $val
}

function Assert-Equal {
    param([string]$Name, [string]$Actual, [string]$Expected)
    if ("$Actual" -ne "$Expected") {
        Stop-WithRollbackHint ("校验失败 {0}: 实际={1} 期望={2}" -f $Name, $Actual, $Expected)
    }
    Write-Log ("ASSERT_OK {0}={1}" -f $Name, $Actual)
}

# ---------------------------------------------------------------- 前置检查
Write-Log "===== PREFLIGHT ====="
Write-Log ("PSVersion={0}" -f $PSVersionTable.PSVersion)
Write-Log ("WorkDir={0}" -f $scriptDir)
if (-not $env:PGURL -or $env:PGURL.Trim().Length -eq 0) {
    Write-Host '缺少环境变量 PGURL。示例：$env:PGURL = ''postgresql://postgres.<ref>:<password>@<host>:5432/postgres?sslmode=require''' -ForegroundColor Red
    exit 1
}
Write-Log "PGURL: 已设置（内容不记录、不落盘）"
$psqlCmd = Get-Command $Psql -ErrorAction SilentlyContinue
if (-not $psqlCmd) {
    Write-Host "未找到 psql（$Psql），请先安装 PostgreSQL 客户端或加 -Psql 'C:\...\psql.exe'" -ForegroundColor Red
    exit 1
}
Write-Log ("psql={0}" -f $psqlCmd.Source)

foreach ($f in @('01_fix.sql', '02_verify.sql', '03_rollback.sql')) {
    if (-not (Test-Path -Path (Join-Path $scriptDir $f))) {
        Write-Host "缺少必需文件：$f" -ForegroundColor Red
        exit 1
    }
}
Write-Log "01_fix.sql 内含前置/后置断言，但不含备份语句；本次由 run.ps1 先行备份 CSV，不创建任何数据库对象。"

$hashFix = (Get-FileHash -Algorithm SHA256 -Path (Join-Path $scriptDir '01_fix.sql')).Hash
$hashRb  = (Get-FileHash -Algorithm SHA256 -Path (Join-Path $scriptDir '03_rollback.sql')).Hash
Write-Log ("FILE_HASH 01_fix.sql={0}" -f $hashFix)
Write-Log ("FILE_HASH 03_rollback.sql={0}" -f $hashRb)

# ---------------------------------------------------------------- 1. 备份
$bakLegacy = "backup_legacy_115_$stamp.csv"
$bakSc     = "backup_2026_school_code_$stamp.csv"

Write-Log ("BACKUP_TARGET legacy_115={0}" -f $bakLegacy)
Write-Log ("BACKUP_TARGET 2026_school_code={0}" -f $bakSc)

Invoke-Step -Label 'BACKUP legacy 115' -PsqlArgs @(
    '-c',
    "\copy (SELECT * FROM public.admission_scores WHERE batch_type = '本科批' AND btrim(coalesce(group_number,'')) = '' AND group_code ~ '^[0-9]{3,5}$') TO '$bakLegacy' CSV HEADER"
) | Out-Null

Invoke-Step -Label 'BACKUP 2026 school_code' -PsqlArgs @(
    '-c',
    "\copy (SELECT id, year, group_code, school_code FROM public.admission_scores WHERE year = 2026 AND btrim(coalesce(school_code,'')) = '') TO '$bakSc' CSV HEADER"
) | Out-Null

foreach ($bf in @($bakLegacy, $bakSc)) {
    $p = Join-Path $scriptDir $bf
    if (-not (Test-Path -Path $p)) { Stop-WithRollbackHint ("备份文件未生成：{0}" -f $bf) }
    $h = (Get-FileHash -Algorithm SHA256 -Path $p).Hash
    $sz = (Get-Item -Path $p).Length
    Write-Log ("BACKUP_FILE={0} SIZE={1} SHA256={2}" -f $bf, $sz, $h)
}

# ---------------------------------------------------------------- 2. 基线
Invoke-Step -Label 'VERIFY BEFORE' -PsqlArgs @('-f', '02_verify.sql') | Out-Null

$totalBefore = Get-Scalar -Label 'total_before' -Sql 'SELECT count(*) FROM public.admission_scores;'
$e1Before    = Get-Scalar -Label 'e1_before' -Sql "SELECT count(*) FROM public.admission_scores WHERE batch_type = '本科批' AND btrim(coalesce(group_number,'')) = '' AND group_code ~ '^[0-9]{3,5}$';"
$e2Before    = Get-Scalar -Label 'e2_before' -Sql "SELECT count(*) FROM public.admission_scores WHERE year = 2026 AND btrim(coalesce(school_code,'')) = '';"
Write-Log ("BEFORE total={0} E1={1} E2={2}" -f $totalBefore, $e1Before, $e2Before)

Assert-Equal -Name 'before_total'   -Actual $totalBefore -Expected '10911'
Assert-Equal -Name 'before_E1'      -Actual $e1Before    -Expected '115'
Assert-Equal -Name 'before_E2'      -Actual $e2Before    -Expected '2958'

# ---------------------------------------------------------------- 3. 修正
Invoke-Step -Label 'FIX 01_fix.sql' -PsqlArgs @('-f', '01_fix.sql') | Out-Null

# ---------------------------------------------------------------- 4. 复核
Invoke-Step -Label 'VERIFY AFTER' -PsqlArgs @('-f', '02_verify.sql') | Out-Null

$totalAfter = Get-Scalar -Label 'total_after' -Sql 'SELECT count(*) FROM public.admission_scores;'
$e1After    = Get-Scalar -Label 'e1_after' -Sql "SELECT count(*) FROM public.admission_scores WHERE batch_type = '本科批' AND btrim(coalesce(group_number,'')) = '' AND group_code ~ '^[0-9]{3,5}$';"
$e2After    = Get-Scalar -Label 'e2_after' -Sql "SELECT count(*) FROM public.admission_scores WHERE year = 2026 AND btrim(coalesce(school_code,'')) = '';"
$mismatch   = Get-Scalar -Label 'sc_prefix_mismatch_after' -Sql "SELECT count(*) FROM public.admission_scores WHERE group_code ~ '^[0-9]{6}$' AND btrim(coalesce(school_code,'')) <> '' AND school_code <> left(group_code,4);"
$byYear     = Get-Scalar -Label 'rows_by_year_after' -Sql 'SELECT string_agg(year::text || ''='' || c::text, ''|'' ORDER BY year) FROM (SELECT year, count(*) AS c FROM public.admission_scores GROUP BY year) t;'

Write-Log ("AFTER total={0} E1={1} E2={2} prefix_mismatch={3} byYear={4}" -f $totalAfter, $e1After, $e2After, $mismatch, $byYear)

Assert-Equal -Name 'after_total'          -Actual $totalAfter -Expected '10796'
Assert-Equal -Name 'after_E1'             -Actual $e1After    -Expected '0'
Assert-Equal -Name 'after_E2'             -Actual $e2After    -Expected '0'
Assert-Equal -Name 'after_prefix_mismatch' -Actual $mismatch  -Expected '0'
Assert-Equal -Name 'after_rows_2023'      -Actual $byYear     -Expected '2023=2856|2024=2417|2025=2565|2026=2958'

# 抽样：双校区与华电四年（口径与 02_verify.sql 的 C/D/E 段一致）
$campus = Get-Scalar -Label 'sample_campus' -Sql 'SELECT string_agg(group_code || ''='' || score::text, ''|'' ORDER BY group_code) FROM public.admission_scores WHERE year = 2025 AND group_code IN (''043502'',''054902'');' 
Assert-Equal -Name 'sample_campus_745_673' -Actual $campus -Expected '043502=745|054902=673'

$hdu = Get-Scalar -Label 'sample_huadian_04' -Sql 'SELECT string_agg(year::text || ''='' || score::text, ''|'' ORDER BY year) FROM public.admission_scores WHERE group_name = ''华北电力大学(北京)(04)'';' 
Assert-Equal -Name 'sample_huadian_04' -Actual $hdu -Expected '2023=660|2024=664|2025=671|2026=730'

Write-Log "===== DONE ====="
Write-Log ("BACKUP_FILES {0} ; {1}" -f $bakLegacy, $bakSc)
Write-Host ''
Write-Host '修正完成，全部断言通过。' -ForegroundColor Green
Write-Host ("日志：{0}" -f $logFile)
Write-Host ("备份：{0} ; {1}" -f $bakLegacy, $bakSc)
Write-Host '回滚：psql $env:PGURL -v ON_ERROR_STOP=1 -f 03_rollback.sql'
exit 0
