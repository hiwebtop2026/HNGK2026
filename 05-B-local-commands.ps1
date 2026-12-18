# =====================================================================
# L1 窗口 B 套 · Windows PowerShell 版命令清单
# 窗口：2026-12-18（周五）22:00-23:30（北京）
# 兼容：Windows PowerShell 5.1 与 PowerShell 7（pwsh）
# 用法：按 0 -> 1 -> 2 -> 3 -> 4 -> 5 -> 6 分段粘贴执行；
#       每段结束只看 PASS / 红字 STOP。出现 STOP 立即停，后续段一律不要粘。
# 签字包：FINAL-RUNBOOK.md 34508921...2eea + SHA256SUMS d6d76c42...94ee5（5/5）
# SQL 文本以签字执行单为唯一来源；本清单只提供驱动、门禁与落盘命名。
#
# 铁律
#  1) 只跑本清单列出的命令；每条我念、你执行、你回传输出；不确定就停。
#  2) 不回显、不截图、不粘贴连接串/口令/key；输出含值用 <redacted> 替换后回传。
#  3) 任何 STOP / 42501 / 预期不符 -> 立即停，按第 6 节回滚，报架构师。
#  4) 22:00 前不执行任何 DDL；第 1、2 段全部只读。
#  5) 证据一律落 $Evid，按本文命名；窗口结束整目录回传。
#  6) 本文件不含任何真实凭据，只有 $env:PGURL / $env:SUPABASE_* 占位。
# =====================================================================


# =====================================================================
# 0. 环境准备（21:35，只读）
# =====================================================================

# 0.1 辅助函数（整段粘贴；fail-closed）
function Fail([string]$msg) {
    Write-Host ''
    Write-Host ('STOP >>> ' + $msg) -ForegroundColor Red
    Write-Host '后续命令一律不要执行；按第 6 节回滚并报架构师。' -ForegroundColor Red
    throw ('L1-STOP: ' + $msg)
}
function Guard {
    if (-not $env:PGURL) {
        Write-Host 'FAIL-CLOSED: $env:PGURL 未设置，停止（未执行任何 SQL）' -ForegroundColor Red
        throw 'L1-STOP: PGURL 未设置'
    }
    if (-not (Get-Command psql -ErrorAction SilentlyContinue)) {
        Write-Host 'FAIL-CLOSED: 未找到 psql（需 >= 15），停止' -ForegroundColor Red
        throw 'L1-STOP: psql 缺失'
    }
}
# 断言：证据文件里必须出现指定片段，否则 STOP（防止「行数对但身份没切过去」的假通过）
function Assert-Log([string]$logPath, [string]$needle, [string]$desc) {
    if (-not $logPath) { Fail ('断言失败：' + $desc + '（无证据文件路径）') }
    if (-not (Test-Path -LiteralPath $logPath)) { Fail ('断言失败：' + $desc + '（证据文件缺失 ' + $logPath + '）') }
    $t = Get-Content -LiteralPath $logPath -Raw
    if ($t -notmatch [regex]::Escape($needle)) {
        Write-Host ('  期望片段: ' + $needle) -ForegroundColor Red
        Fail ('断言失败：' + $desc + '，不得继续后续步骤')
    }
    Write-Host ('ASSERT OK: ' + $desc) -ForegroundColor Green
}
# 执行 SQL 文本（经 stdin，等价 psql -f -）；只执行一次，输出同时落证据与屏幕
# 调用规范（PowerShell 专用，务必遵守）：选项在前，连接串一律用 -d 传入——
#   psql -X -v ON_ERROR_STOP=1 [-At] -d $env:PGURL -c "<SQL>" / -f <文件>
# 严禁写成 "psql $env:PGURL -X ..."：PowerShell 会把连接串当第一个位置参数，psql 随即
# 停止解析后续选项，-X/-c 被忽略并进入交互模式（表现为挂住等输入，或把 SQL 当多余参数丢弃）。
function Run-Sql([string]$sql, [string]$tag) {
    Guard
    $out = Join-Path $Evid ('{0}-{1}.txt' -f $tag, (Get-Date -Format 'HHmmss'))
    $text = ($sql | & psql -X -v ON_ERROR_STOP=1 -d $env:PGURL -f - 2>&1 | Out-String)
    $rc = $LASTEXITCODE
    $text | Out-File -FilePath $out -Encoding utf8
    Write-Host $text
    if ($rc -ne 0) { Fail ('psql 退出码 {0}（{1}），按 R 处理' -f $rc, $tag) }
    Write-Host ('PASS: ' + $tag + ' -> ' + $out) -ForegroundColor Green
    return $out
}
# 执行 SQL 文件（只执行一次，输出同时落证据与屏幕）
function Run-SqlFile([string]$path, [string]$tag) {
    Guard
    if (-not (Test-Path $path)) { Fail ('SQL 文件不存在: ' + $path) }
    $out = Join-Path $Evid ('{0}-{1}.txt' -f $tag, (Get-Date -Format 'HHmmss'))
    $text = (& psql -X -v ON_ERROR_STOP=1 -d $env:PGURL -f $path 2>&1 | Out-String)
    $rc = $LASTEXITCODE
    $text | Out-File -FilePath $out -Encoding utf8
    Write-Host $text
    if ($rc -ne 0) { Fail ('psql 退出码 {0}（{1}），按 R 处理' -f $rc, $tag) }
    Write-Host ('PASS: ' + $tag + ' -> ' + $out) -ForegroundColor Green
    return $out
}
# 写 SQL 文件（UTF-8 无 BOM，避免 psql 读到 BOM）
function Write-SqlFile([string]$path, [string]$text) {
    [IO.File]::WriteAllText($path, $text, (New-Object System.Text.UTF8Encoding($false)))
}
# 取 HTTP 状态码（5.1/7 通用；非 2xx 返回码而非抛错）
function Get-HttpCode([string]$url, [hashtable]$headers) {
    try {
        $r = Invoke-WebRequest -Uri $url -Headers $headers -UseBasicParsing -TimeoutSec 10
        return [int]$r.StatusCode
    } catch {
        if ($_.Exception.Response) { return [int]$_.Exception.Response.StatusCode }
        return -1
    }
}
Write-Host '已加载：Fail / Guard / Assert-Log / Run-Sql / Run-SqlFile / Write-SqlFile / Get-HttpCode' -ForegroundColor Cyan

# 0.2 工作目录与证据目录
#   Windows 下请把这两个路径换成你能访问的实际路径（映射盘 / UNC / 复制到本机均可）
$Pkt  = $env:L1_PKT      # 签字包目录：应含 FINAL-RUNBOOK.md、SHA256SUMS、repro\
$Csv  = $env:L1_CSV      # group-uid-map-v5.csv 完整路径
if (-not $Pkt) { Fail 'FAIL-CLOSED: 未设置 $env:L1_PKT（签字包目录）' }
if (-not (Test-Path (Join-Path $Pkt 'SHA256SUMS'))) { Fail ('签字包目录无效（缺 SHA256SUMS）: ' + $Pkt) }
if (-not $Csv) { Fail 'FAIL-CLOSED: 未设置 $env:L1_CSV（CSV 路径）' }
$Evid = Join-Path (Get-Location).Path 'l1-window-2026-12-18'
New-Item -ItemType Directory -Force -Path (Join-Path $Evid 'sql') | Out-Null
Write-Host ('Pkt  = ' + $Pkt)
Write-Host ('Csv  = ' + $Csv)
Write-Host ('Evid = ' + $Evid)

# 0.3 注入（由你操作；不要在本终端外复制；只打印长度，不回显值）
$env:PGURL             = 'postgresql://...?sslmode=require'   # <-- 现场替换
$env:SUPABASE_URL      = 'https://<ref>.supabase.co'          # 结尾不要带 /
$env:SUPABASE_ANON_KEY = '<anon key>'                         # <-- 现场替换
Write-Host ('PGURL len=' + $env:PGURL.Length + '  (只验长度，不回显值)')
try { Set-PSReadLineOption -HistorySaveStyle SaveNothing } catch { Write-Host '提示：未启用 PSReadLine，历史设置跳过' }

# 0.4 守卫 + 版本 + 签字包自检（5/5）
Guard
& psql --version
if ($LASTEXITCODE -ne 0) { Fail 'psql 不可用' }

$sumFile = Join-Path $Pkt 'SHA256SUMS'
$expected = @{}
Get-Content $sumFile | ForEach-Object {
    if ($_ -match '^([0-9a-fA-F]{64})\s+\*?(.+)$') { $expected[$Matches[2].Trim()] = $Matches[1].ToLower() }
}
$bad = 0
foreach ($rel in $expected.Keys) {
    $full = Join-Path $Pkt ($rel -replace '^\./','')
    if (-not (Test-Path $full)) { Write-Host ('MISSING ' + $rel) -ForegroundColor Red; $bad++; continue }
    $actual = (Get-FileHash -Algorithm SHA256 -Path $full).Hash.ToLower()
    if ($actual -eq $expected[$rel]) { Write-Host ('OK      ' + $rel) -ForegroundColor Green }
    else { Write-Host ('FAILED  ' + $rel) -ForegroundColor Red; $bad++ }
}
$hRun = (Get-FileHash -Algorithm SHA256 -Path (Join-Path $Pkt 'FINAL-RUNBOOK.md')).Hash.ToLower()
$hSum = (Get-FileHash -Algorithm SHA256 -Path $sumFile).Hash.ToLower()
Write-Host ('FILE-HASH FINAL-RUNBOOK.md = ' + $hRun)
Write-Host ('FILE-HASH SHA256SUMS       = ' + $hSum)
if ($bad -ne 0) { Fail ('签字包校验未全过（失败 {0} 项），停止' -f $bad) }
if ($hRun -ne '345089210d88b309f5c2405df5d9739c0b82684f9b9b7deeac6f725efec32eea') { Fail 'FINAL-RUNBOOK.md 与签字值不符（拿错版本），停止' }
if ($hSum -ne 'd6d76c424beea9c25ba9a5ef66e56c97f5648b322c887ee53715c07af3294ee5') { Fail 'SHA256SUMS 与签字值不符，停止' }
Write-Host 'PASS: 签字包 5/5 且两枚签字哈希一致' -ForegroundColor Green


# =====================================================================
# 1. 21:40 Q3-lite（只读，DDL 之前）
# =====================================================================
$q3 = "select current_user,
       (select rolsuper from pg_roles where rolname=current_user) as rolsuper,
       to_regrole('agm_reader')::text as agm_reader_exists"
$out = Join-Path $Evid ('01-q3lite-{0}.txt' -f (Get-Date -Format 'HHmmss'))
& psql -X -v ON_ERROR_STOP=1 -At -d $env:PGURL -c $q3 2>&1 | Tee-Object -FilePath $out
if ($LASTEXITCODE -ne 0) { Fail 'Q3-lite 执行失败' }
Write-Host '门禁：第三列 agm_reader_exists 必须为空；非空 -> STOP（角色已存在，步 1 会失败），按 R 报，不 DDL' -ForegroundColor Yellow
Write-Host '同时记下 current_user 与 rolsuper（回填 06 第一节 [2][3]）'


# =====================================================================
# 2. 21:45 只读预检 P1-P4 + Q2
# =====================================================================
# P1 行数基线（必须 10911 / 2958；不符 -> 顺延，不 DDL）
Run-Sql "select (select count(*) from public.admission_scores) as adm,
       (select count(*) from public.admission_scores where year=2026) as y2026" "02-P1-rows"

# P2 RLS 开关与属主（只记录，本批不改 admission_scores 开关）
Run-Sql "select c.relname, c.relrowsecurity, c.relforcerowsecurity,
       pg_get_userbyid(c.relowner) as owner from pg_class c
       join pg_namespace n on n.oid=c.relnamespace
       where n.nspname='public' and c.relname='admission_scores'" "03-P2-rls"

# P3 anon 现状（预期 t）
Run-Sql "select has_table_privilege('anon','public.admission_scores','SELECT')" "04-P3-anon"

# Q2 步 2 / 步 4 授权能力
Run-Sql "select pg_get_userbyid(nspowner) from pg_namespace where nspname='public'" "05-Q2-schema-owner"
Run-Sql "select has_schema_privilege(current_user,'public','CREATE WITH GRANT OPTION')" "06-Q2-can-grant"

# P4 PostgREST 可达（预期 200；记 http 与时间）
if (-not $env:SUPABASE_URL -or -not $env:SUPABASE_ANON_KEY) { Fail 'FAIL-CLOSED: SUPABASE_URL / SUPABASE_ANON_KEY 未设置' }
$p4url = ($env:SUPABASE_URL.TrimEnd('/')) + '/rest/v1/admission_scores?select=id&limit=1'
$p4hdr = @{ apikey = $env:SUPABASE_ANON_KEY; Authorization = ('Bearer ' + $env:SUPABASE_ANON_KEY) }
$code  = Get-HttpCode $p4url $p4hdr
('{0} http={1}' -f (Get-Date -Format 'yyyy-MM-ddTHH:mm:ssK'), $code) |
    Tee-Object -FilePath (Join-Path $Evid '07-P4-postgrest.txt')
if ($code -ne 200) { Fail ('P4 PostgREST 非 200（http=' + $code + '），停并报') }
Write-Host 'PASS: P4 http=200'
Write-Host '门禁：P1 必须恰好 10911 / 2958；P2/P3/Q2 只记录；Q2 若属主非执行角色且 CREATE WITH GRANT OPTION=f -> 预警报我' -ForegroundColor Yellow


# =====================================================================
# 3. 22:00 十步
# =====================================================================

# ---------- 步 1 建角色（22:00） ----------
Run-Sql "CREATE ROLE agm_reader NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;" "10-step1-role"
# 硬断言（架构师 2026-12-17）：建完立即验 agm_reader 不得有 BYPASSRLS；为 t 即停
$log1 = Run-Sql "SELECT 'ASSERT_bypassrls=' || rolbypassrls AS chk
FROM pg_roles WHERE rolname = 'agm_reader';" "10b-step1-bypassrls"
Assert-Log $log1 'ASSERT_bypassrls=f' '步1：agm_reader 的 rolbypassrls 必须为 f（t 即停，不得进入 2.3）'

# ---------- 步 2 schema USAGE + 投档表 SELECT；2.1 记录开关；2.2 建策略 ----------
Run-Sql "GRANT USAGE ON SCHEMA public TO agm_reader;
GRANT SELECT ON TABLE public.admission_scores TO agm_reader;" "11-step2-grants"

Run-Sql "SELECT relrowsecurity, relforcerowsecurity
FROM pg_class WHERE oid = 'public.admission_scores'::regclass;" "12-step2.1-rls"

Run-Sql "SELECT policyname, roles, cmd, qual FROM pg_policies
WHERE schemaname='public' AND tablename='admission_scores'
  AND policyname='agm_reader_select';" "13-step2.2-precheck"
Write-Host '门禁：上一查询必须 0 行；非 0 -> STOP 并报架构师（不得覆盖/删除）' -ForegroundColor Yellow

Run-Sql "CREATE POLICY agm_reader_select ON public.admission_scores
  FOR SELECT TO agm_reader USING (true);" "14-step2.2-policy"

# ---------- 2.3 执行身份判定（v11 条件步：建角色后、步 4 前） ----------
$q23 = "SELECT current_user,
       (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) AS rolsuper,
       pg_has_role(current_user,'agm_reader','SET') AS can_set;"
Run-Sql $q23 "15-step2.3-q3"
Write-Host '门禁：rolsuper=t 或 can_set=t -> 直接跳到步 3；都 f -> 执行下面补授权，再重跑本查询' -ForegroundColor Yellow

$grant23 = @'
DO $$ BEGIN EXECUTE format('GRANT agm_reader TO %I', current_user); END $$;
'@
# 仅在上一查询为 rolsuper=f 且 can_set=f 时执行：
Run-Sql $grant23 "16-step2.3-grant"
Run-Sql $q23 "17-step2.3-recheck"
Write-Host '门禁：重跑后 can_set 必须 t；仍 f -> STOP，按 §2 回滚并报，不硬闯' -ForegroundColor Yellow
Write-Host '兜底：若上面报 22023（库不认 SET）-> 改实测 BEGIN; SET LOCAL ROLE agm_reader; RESET ROLE; ROLLBACK; 成功即通过；42501 先补授权再重测'

# ---------- 步 3 新建映射表 + RLS + 装载 10,374 行 + 补授权 ----------
Run-Sql "SELECT to_regclass('public.admission_group_map') AS existing;" "18-step3.0-precheck"
Write-Host '门禁：必须 NULL；非 NULL -> STOP（同名表已存在，不得 TRUNCATE 覆盖）' -ForegroundColor Yellow

$ddl3 = @'
CREATE TABLE public.admission_group_map (
  year smallint NOT NULL,
  group_code text NOT NULL,
  school_name text,
  school_base text,
  campus text,
  group_no text,
  subject_rule_raw text,
  subject_code text,
  group_uid text,
  uid_status text,
  anchor_group_no text,
  anchor_year smallint,
  name_jaccard numeric,
  score_diff smallint,
  evidence text,
  plan_count integer,
  plan_count_source text,
  PRIMARY KEY (year, group_code)
);
'@
Run-Sql $ddl3 "19-step3.1-ddl"

Run-Sql "ALTER TABLE public.admission_group_map ENABLE ROW LEVEL SECURITY;" "20-step3.2-enable-rls"
Run-Sql "SELECT policyname FROM pg_policies
WHERE schemaname='public' AND tablename='admission_group_map'
  AND policyname='agm_reader_select';" "21-step3.2-precheck"
Write-Host '门禁：必须 0 行' -ForegroundColor Yellow
Run-Sql "CREATE POLICY agm_reader_select ON public.admission_group_map
  FOR SELECT TO agm_reader USING (true);" "22-step3.2-policy"

# 3.3 CSV 校验和（必须 5648045...4cc52d；不符即 R1，停）
$csvHash = (Get-FileHash -Algorithm SHA256 -Path $Csv).Hash.ToLower()
$csvHash | Tee-Object -FilePath (Join-Path $Evid '23-step3.3-csv-sha.txt')
if ($csvHash -ne '564804565b8cea2fa519292744ce3d296644c3009e6892b477b28fb0184cc52d') {
    Fail 'CSV sha256 不符（R1 范畴），停止，不入库'
}
Write-Host 'PASS: CSV sha256 与签字值一致' -ForegroundColor Green

# 3.4 事务内装载（必须 psql 的 \copy，不能用 SQL Editor）
$step3 = @"
\set ON_ERROR_STOP on
BEGIN;
\copy public.admission_group_map (year, group_code, school_name, school_base, campus, group_no, subject_rule_raw, subject_code, group_uid, uid_status, anchor_group_no, anchor_year, name_jaccard, score_diff, evidence, plan_count, plan_count_source) FROM '$Csv' CSV HEADER
COMMIT;
"@
Write-SqlFile (Join-Path $Evid 'sql\step3.sql') $step3
Run-SqlFile (Join-Path $Evid 'sql\step3.sql') "24-step3.4-copy"
Write-Host '门禁：必须 COPY 10374；否则按 R1 -> DROP TABLE public.admission_group_map 后停' -ForegroundColor Yellow

Run-Sql "GRANT SELECT ON TABLE public.admission_group_map TO agm_reader;" "25-step3.5-grant"

Run-Sql "SELECT count(*) AS map_rows,
       count(*) FILTER (WHERE uid_status = 'unresolved') AS unresolved
FROM public.admission_group_map;
SELECT has_table_privilege('agm_reader','public.admission_group_map','SELECT') AS reader_map;
SELECT relrowsecurity FROM pg_class WHERE oid='public.admission_group_map'::regclass;
SELECT policyname, cmd, roles FROM pg_policies
WHERE schemaname='public' AND tablename='admission_group_map';" "26-step3.6-verify"

# ---------- 正文外硬前置：基表两列（必须在步 4 的 BEGIN 之前） ----------
Run-Sql "SELECT attname, attnotnull FROM pg_attribute
WHERE attrelid='public.admission_scores'::regclass
  AND attnum > 0 AND NOT attisdropped
  AND attname IN ('created_at','updated_at');" "27-premap-columns"
Write-Host '门禁：必须 2 行；0/1 行 -> STOP，按 R 报，不建视图（变更单标注：v11 正文外前置检查）' -ForegroundColor Yellow

# ---------- 步 4 单事务建两个视图 ----------
$step4 = @'
BEGIN;
GRANT CREATE ON SCHEMA public TO agm_reader;

SET LOCAL ROLE agm_reader;
CREATE VIEW public.v_admission_scores_with_uid
WITH (security_barrier = true, security_invoker = false) AS
SELECT a.id, a.year, a.group_code, a.group_name, a.school_name, a.school_code,
       a.group_number, a.subject_requirement, a.score, a.plan_count, a.admission_count,
       a.batch_type, a.province, a.created_at, a.updated_at,
       m.group_uid, m.uid_status
FROM public.admission_scores a
LEFT JOIN public.admission_group_map m
       ON m.year = a.year AND m.group_code = a.group_code;

CREATE VIEW public.v_admission_group_map AS
SELECT year, group_code, school_base, campus, group_no, subject_code, group_uid, uid_status
FROM public.admission_group_map;
RESET ROLE;

REVOKE CREATE ON SCHEMA public FROM agm_reader;
COMMIT;
'@
Write-SqlFile (Join-Path $Evid 'sql\step4.sql') $step4
Run-SqlFile (Join-Path $Evid 'sql\step4.sql') "28-step4-ddl"

Run-Sql "SELECT c.relname, pg_get_userbyid(c.relowner) AS owner,
       has_schema_privilege('agm_reader','public','CREATE') AS reader_create,
       c.reloptions
FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = 'public'
  AND c.relname IN ('v_admission_scores_with_uid','v_admission_group_map');
SELECT attname FROM pg_attribute
WHERE attrelid = 'public.v_admission_scores_with_uid'::regclass
  AND attnum > 0 AND NOT attisdropped
ORDER BY attnum;" "29-step4-verify"
Write-Host '门禁：owner=agm_reader x2；reader_create=f；reloptions 含 security_barrier=true 且不含 security_invoker=true；视图 17 列' -ForegroundColor Yellow

# ---------- 步 5 授主视图 ----------
Run-Sql "GRANT SELECT ON public.v_admission_scores_with_uid TO anon, authenticated;" "30-step5-grant"

# ---------- 步 6 刷 cache + 生产现场轮询（60s 内必须 200） ----------
Run-Sql "NOTIFY pgrst, 'reload schema';" "31-step6-notify"
Write-Host '硬约束 8：生产现场轮询必须留 HTTP + 时间戳证据；本地 visible=t 不作证据' -ForegroundColor Yellow

# 步 6 备用：PS 等价轮询（架构师 2026-12-17 认可，须同时满足下列 6 条）
#   1) URL 精确、头只带 apikey 与 Authorization: Bearer <anon>；不用 select=*，不打生产页面
#   2) 每轮记录 attempt / ISO 时间 / HTTP 码 / 响应体前 200 字符；5.1 的 4xx-5xx 异常在 catch 取真实码与体
#   3) 1s 间隔、上限 60 次（60s）、首次 200 即停；60 次仍非 200 -> 步 6 失败（R5），不得进步 7
#   4) 200 之外还须校验 JSON 数组且长度 >= 1；HTML/登录页一律失败
#   5) 输出写 06-onsite-<timestamp>.txt；不回显 anon key；脚本不入签字包，作为 06 附件归档
function Invoke-Step6Poll([string]$url, [hashtable]$headers, [string]$logPath) {
    for ($i = 1; $i -le 60; $i++) {
        $code = -1; $body = ''
        try {
            $r = Invoke-WebRequest -Uri $url -Headers $headers -UseBasicParsing -TimeoutSec 10 -Method GET
            $code = [int]$r.StatusCode
            $body = [string]$r.Content
        } catch {
            # PS 5.1 对 4xx/5xx 抛异常：必须取真实状态码与响应体，既不当 0 也不当成功
            if ($_.Exception.Response) {
                $code = [int]$_.Exception.Response.StatusCode
                try {
                    $s = $_.Exception.Response.GetResponseStream()
                    if ($s) { $sr = New-Object System.IO.StreamReader($s); $body = $sr.ReadToEnd(); $sr.Close() }
                } catch { $body = '<body-unreadable>' }
            } else {
                $code = -1   # 网络层失败（DNS/超时）：明确记 -1
            }
        }
        $snip = $(if ($body.Length -gt 200) { $body.Substring(0,200) } else { $body }) -replace "`r?`n", ' '
        $line = ('attempt={0} time={1} http={2} body={3}' -f $i, (Get-Date -Format 'yyyy-MM-ddTHH:mm:ssK'), $code, $snip)
        Add-Content -Path $logPath -Value $line -Encoding utf8
        Write-Host $line
        if ($code -eq 200) {
            $t = $body.Trim()
            if (-not $t.StartsWith('[')) { Write-Host 'FAIL: 200 但响应不是 JSON 数组（疑似 HTML/登录页）' -ForegroundColor Red; return $false }
            try { $obj = $t | ConvertFrom-Json } catch { Write-Host 'FAIL: 200 但响应不是合法 JSON' -ForegroundColor Red; return $false }
            $cnt = $(if ($obj -is [System.Array]) { $obj.Count } else { 1 })   # 5.1 会解包单元素数组
            if ($cnt -lt 1) { Write-Host 'FAIL: JSON 数组长度为 0' -ForegroundColor Red; return $false }
            Write-Host ('PASS: JSON 数组长度=' + $cnt) -ForegroundColor Green
            return $true
        }
        if ($i -lt 60) { Start-Sleep -Seconds 1 }
    }
    return $false
}

$pollUrl = ($env:SUPABASE_URL.TrimEnd('/')) + '/rest/v1/v_admission_scores_with_uid?select=id&limit=1'
$hdr6    = @{ apikey = $env:SUPABASE_ANON_KEY; Authorization = ('Bearer ' + $env:SUPABASE_ANON_KEY) }
$pollLog = Join-Path $Evid ('06-onsite-{0}.txt' -f (Get-Date -Format 'yyyyMMdd-HHmmss'))
if (Get-Command bash -ErrorAction SilentlyContinue) {
    # 有 Git Bash：跑官方脚本（严格符合硬约束 8）。
    # SUPABASE_* 已在会话环境变量中，Git Bash 继承，故不出现在命令行参数里（避免泄漏到进程参数）。
    & bash -lc ("timeout 120 '" + ((Join-Path $Pkt 'repro\step6-onsite-poll.sh') -replace '\\','/') + "'") 2>&1 |
        Out-File -FilePath $pollLog -Encoding utf8
    Get-Content $pollLog | Write-Host
    if ($LASTEXITCODE -ne 0) { Fail '步 6 轮询未在 60s 内到 200（R5），按 §2 回滚，不得进步 7' }
} else {
    Write-Host '未检测到 bash：使用 PS 等价轮询（架构师 2026-12-17 已认可，回执与 06 须注明替代关系）' -ForegroundColor Yellow
    if (-not (Invoke-Step6Poll $pollUrl $hdr6 $pollLog)) {
        Fail '步 6 轮询失败（R5）：60 次内未拿到合法 200 JSON 数组，按 §2 回滚，不得进步 7'
    }
}
Write-Host ('PASS: SCHEMA CACHE READY；轮询证据 -> ' + $pollLog) -ForegroundColor Green

# ---------- 步 7 换身份验行数（ROLLBACK） ----------
# 硬断言（架构师 2026-12-17）：执行身份 postgres 且 rolbypassrls=t，
# 若 SET LOCAL ROLE 未真正生效，会话仍是 postgres，会直接读到 10911 造成假通过。
# 故切换后必须回显 current_user 且必须等于 agm_reader，并确认 agm_reader 本身无 BYPASSRLS。
$step7 = @'
SELECT 'ASSERT_bypassrls=' || rolbypassrls AS chk
FROM pg_roles WHERE rolname = 'agm_reader';
BEGIN;
SET LOCAL ROLE agm_reader;
SELECT 'ASSERT_current_user=' || current_user || ' session_user=' || session_user AS ident;
SELECT 'ASSERT_bypassrls_in_tx=' || rolbypassrls AS chk2
FROM pg_roles WHERE rolname = 'agm_reader';
SELECT count(*) FROM public.v_admission_scores_with_uid;
SELECT count(*) FROM public.v_admission_scores_with_uid WHERE year = 2026;
SELECT id, created_at, updated_at
  FROM public.v_admission_scores_with_uid ORDER BY id LIMIT 1;
ROLLBACK;
'@
Write-SqlFile (Join-Path $Evid 'sql\step7.sql') $step7
$log7 = Run-SqlFile (Join-Path $Evid 'sql\step7.sql') "33-step7-counts"
Assert-Log $log7 'ASSERT_current_user=agm_reader' '步7：SET LOCAL ROLE 必须真正生效（current_user=agm_reader）'
Assert-Log $log7 'ASSERT_bypassrls=f' '步7：agm_reader 自身 rolbypassrls 必须为 f'
Write-Host '门禁：10911 / 2958 / 1 行；身份断言未过或 0 行或 42501 -> R2 回滚' -ForegroundColor Yellow

# ---------- 步 8 模拟 loader（只读） ----------
$step8 = @'
BEGIN;
SET LOCAL ROLE anon;
SELECT count(*) FROM public.v_admission_scores_with_uid
 WHERE province = '海南' AND year = 2026;
SELECT id, year, group_code, group_uid, uid_status
  FROM public.v_admission_scores_with_uid ORDER BY id LIMIT 500;
COMMIT;
'@
Write-SqlFile (Join-Path $Evid 'sql\step8.sql') $step8
Run-SqlFile (Join-Path $Evid 'sql\step8.sql') "34-step8-loader-sim"
Write-Host '门禁：两查询成功、第二查询 500 行；400（缺 id 列）/42501 -> R6 回滚' -ForegroundColor Yellow
# 步 8 四条合并前置（逐项勾选后才允许合 loader PR #37）：
#   [ ] 视图已上线：步 6 轮询拿到 200
#   [ ] 步 7 计数：10,911 / 2026 2,958
#   [ ] 视图列：id + 业务列 + created_at/updated_at + group_uid/uid_status（17 列）
#   [ ] 两项 P1：created_at/updated_at 已补、security_barrier=true 已生效
#   任一未成立 -> 本窗口只完成 L1，PR 顺延下窗口。

# ---------- 步 9 预检复核 ----------
# 硬断言（架构师 2026-12-17）：步 9 也要有一次「换身份生效」证据，避免用 postgres 会话的读数冒充
$log9a = Run-Sql "BEGIN;
SET LOCAL ROLE agm_reader;
SELECT 'ASSERT_current_user=' || current_user || ' session_user=' || session_user AS ident;
SELECT 'ASSERT_bypassrls_in_tx=' || rolbypassrls AS chk
FROM pg_roles WHERE rolname = 'agm_reader';
ROLLBACK;" "35-step9-role-assert"
Assert-Log $log9a 'ASSERT_current_user=agm_reader' '步9：换身份必须生效（current_user=agm_reader）'
Assert-Log $log9a 'ASSERT_bypassrls_in_tx=f' '步9：agm_reader 无 BYPASSRLS（为 t 则步 7/9 行数不可作 RLS 证据，按 R 报）'

$log9 = Run-Sql "SELECT year, count(*) FROM public.v_admission_scores_with_uid GROUP BY 1 ORDER BY 1;
SELECT count(*) FILTER (WHERE group_uid IS NOT NULL) AS nonnull,
       count(*) FILTER (WHERE group_uid IS NULL)     AS nulls
FROM public.v_admission_scores_with_uid WHERE year = 2026;
SELECT group_uid, year, count(*) FROM public.admission_group_map
GROUP BY 1,2 HAVING count(*) > 1;
SELECT count(*) AS total,
       count(*) FILTER (WHERE created_at IS NULL) AS ca_nulls,
       count(*) FILTER (WHERE updated_at IS NULL) AS ua_nulls
FROM public.v_admission_scores_with_uid;" "36-step9-verify"
Write-Host '门禁：2966/2422/2565/2958；2958/0；6 行(2023)；total=10911，ca/ua 按步 27 的 attnotnull 口径' -ForegroundColor Yellow

# ---------- 步 10 restore -> REVOKE -> 恢复 -> diff ----------
$restore = Join-Path $Evid ('acl-restore-20261218-{0}.sql' -f (Get-Date -Format 'HHmmss'))
Guard
& psql -X -At -d $env:PGURL -f (Join-Path $Pkt 'repro\gen_restore.sql') 2>&1 | Out-File -FilePath $restore -Encoding ascii
if ($LASTEXITCODE -ne 0) { Fail 'gen_restore 生成失败' }
if ((Get-Item $restore).Length -eq 0) { Write-SqlFile $restore '-- no grants to restore' }
(Get-FileHash -Algorithm SHA256 -Path $restore).Hash.ToLower() |
    Tee-Object -FilePath (Join-Path $Evid '36-acl-restore-sha.txt')
Get-Content $restore | Out-File -FilePath (Join-Path $Evid '36b-acl-restore-content.txt') -Encoding utf8

Run-Sql "REVOKE ALL ON TABLE public.admission_group_map   FROM PUBLIC, anon, authenticated;
REVOKE ALL ON TABLE public.v_admission_group_map FROM PUBLIC, anon, authenticated;" "37-step10-revoke"

Run-SqlFile $restore "38-step10-restore"

$aclQ = "SELECT format('GRANT %s ON %s TO %s%s;',
              a.privilege_type, o.obj,
              CASE WHEN a.grantee = 0 THEN 'PUBLIC'
                   ELSE quote_ident(pg_get_userbyid(a.grantee)) END,
              CASE WHEN a.is_grantable THEN ' WITH GRANT OPTION' ELSE '' END)
FROM (VALUES ('public.admission_group_map'),('public.v_admission_group_map')) AS o(obj)
JOIN pg_class c ON c.oid = to_regclass(o.obj)
CROSS JOIN LATERAL aclexplode(COALESCE(c.relacl, acldefault('r', c.relowner))) AS a
WHERE a.grantee = 0
   OR pg_get_userbyid(a.grantee) IS DISTINCT FROM pg_get_userbyid(c.relowner)
ORDER BY 1;"
$after = Join-Path $Evid '39-acl-after.txt'
Guard
& psql -X -At -d $env:PGURL -c $aclQ 2>&1 | Out-File -FilePath $after -Encoding ascii
$before = @((Get-Content $restore) | Where-Object { $_ -and ($_ -notmatch '^--') })
$now    = @((Get-Content $after)   | Where-Object { $_ -and ($_ -notmatch '^\s*$') })
$d = Compare-Object -ReferenceObject $before -DifferenceObject $now
if ($d) {
    Write-Host 'ACL diff 非空，重跑一次 restore' -ForegroundColor Yellow
    Run-SqlFile $restore "40-step10-restore-retry"
    & psql -X -At -d $env:PGURL -c $aclQ 2>&1 | Out-File -FilePath $after -Encoding ascii
    $now = @((Get-Content $after) | Where-Object { $_ -and ($_ -notmatch '^\s*$') })
    $d = Compare-Object -ReferenceObject $before -DifferenceObject $now
    if ($d) { Fail 'ACL diff 仍非空 -> 按 R 回滚' }
}
Write-Host 'PASS: ACL before/after diff 为空（restore 文件 sha256 已入证据）' -ForegroundColor Green

# ---------- 步 11 三条显式验证 ----------
Run-Sql "SELECT rolname, rolsuper, rolbypassrls FROM pg_roles WHERE rolname='agm_reader';" "41-step11-v1"
Run-Sql "SELECT relacl FROM pg_class WHERE relname='v_admission_scores_with_uid';" "42-step11-v2"
Run-SqlFile (Join-Path $Evid 'sql\step7.sql') "43-step11-v3"
Run-Sql "SELECT c.relname, pg_get_userbyid(c.relowner) AS owner,
       has_schema_privilege('agm_reader','public','CREATE') AS reader_create
FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname='public'
  AND c.relname IN ('v_admission_scores_with_uid','v_admission_group_map');" "44-step11-v3b"
Write-Host '门禁：V1 agm_reader|f|f；V2 含 owner 全权 + anon=r/agm_reader + authenticated=r/agm_reader 且无 =r/(PUBLIC)；V3 10911/2958' -ForegroundColor Yellow


# =====================================================================
# 4. 收尾（23:25）
# =====================================================================
$mapUrl = ($env:SUPABASE_URL.TrimEnd('/')) + '/rest/v1/admission_group_map?select=year&limit=1'
$c = Get-HttpCode $mapUrl @{ apikey = $env:SUPABASE_ANON_KEY }
('anon_map_http={0} at={1}' -f $c, (Get-Date -Format 'HHmmss')) |
    Out-File -FilePath (Join-Path $Evid '45-anon-map-403.txt') -Encoding utf8
Write-Host ('映射表 anon 返回 http=' + $c + '（预期 403；若 200 -> R7 立即报）')
# 线上 6 页 200（loader 合并后逐页记录，文件名 46-pages-<page>.txt）
# 各页 http 与时间记入 $Evid

Remove-Item Env:PGURL, Env:SUPABASE_URL, Env:SUPABASE_ANON_KEY -ErrorAction SilentlyContinue
Write-Host '已清理会话内凭据变量（Windows 无 shred；如落过临时文件请自行删除）'


# =====================================================================
# 5. 记录与回传
# =====================================================================
# · 每步实际时间（北京）、命令输出、门禁结论 -> 落 $Evid，文件名 NN-xxx-<HHMMSS>.txt
# · 窗口结束回执模板：
#     步N | 实际时间 | 输出摘要 | 门禁 通过/不通过
#     10,911 / 2,958：____ / ____
#     身份断言：步1 bypassrls=f=____；步7 current_user=____（须 agm_reader）+ bypassrls=____（须 f）；
#              步9 current_user=____（须 agm_reader）+ bypassrls=____（须 f）
#     owner=____  CREATE=____  17 列=是/否
#     ACL：diff 为空=是/否；restore sha256=____
#     线上 200 / 6 页：____
#     映射表 anon 403：____
#     R1-R7 触发：均未命中 / 命中 R_
# · 回传方式：整目录 $Evid 打包回传；粘贴前自查无凭据，含值即 <redacted> 重发。


# =====================================================================
# 6. R1-R7 停止与回滚（任一触发 -> 立即停，不继续后续步）
# =====================================================================
# R1 映射表 !=10374 / CSV sha 不符 / PK 冲突 -> DROP TABLE public.admission_group_map（步 3）
# R2 agm_reader 读视图 !=10911 或 2026!=2958（步 7）
# R3 视图 owner != agm_reader（步 4/11）
# R4 has_schema_privilege('agm_reader','public','CREATE')=true（步 4/11）
# R5 步 6 轮询 60s 未 200（持续 404 PGRST205）
# R6 loader 模拟 400 或线上页数 !=6（步 8/上线后）
# R7 REVOKE 后 anon 仍能读 admission_group_map（应 42501）（步 10）
# 另：2.3 补授权后 can_set 仍 f，或步 2 授权 42501 -> 停 + 回滚 + 报。
#
# 回滚（严格按序）：
# 1) 先恢复 ACL：
#      Run-SqlFile $restore "90-rollback-acl-restore"
# 2) 生成并执行回滚脚本（首行 BEGIN; 末行 COMMIT;）：
$rollback = @'
BEGIN;
DROP VIEW IF EXISTS public.v_admission_scores_with_uid;
DROP VIEW IF EXISTS public.v_admission_group_map;
DROP POLICY IF EXISTS agm_reader_select ON public.admission_scores;
REVOKE ALL ON TABLE public.admission_scores FROM agm_reader;
DO $$ BEGIN
  IF to_regclass('public.admission_group_map') IS NOT NULL THEN
    DROP POLICY IF EXISTS agm_reader_select ON public.admission_group_map;
    REVOKE ALL ON TABLE public.admission_group_map FROM agm_reader;
  END IF;
END $$;
DROP OWNED BY agm_reader;
DO $$ BEGIN
  IF to_regrole('agm_reader') IS NULL THEN
    RETURN;
  END IF;
  IF pg_has_role(current_user,'agm_reader','MEMBER') THEN
    EXECUTE format('REVOKE agm_reader FROM %I', current_user);
  END IF;
END $$;
DROP ROLE IF EXISTS agm_reader;
COMMIT;
'@
# 仅在回滚时启用（两行都改好 <HHMMSS> 后再执行）：
#  $rb = Join-Path $Evid ('sql\rollback-20261218-' + (Get-Date -Format 'HHmmss') + '.sql')
#  Write-SqlFile $rb $rollback
#  Run-SqlFile $rb '91-rollback'
#
# 3) 残留检查（预期均为空）：
#      SELECT rolname FROM pg_roles WHERE rolname='agm_reader';
#      SELECT relname FROM pg_class WHERE relname IN ('v_admission_scores_with_uid','v_admission_group_map');
# 4) 记录 R 编号、时间、输出，落 $Evid；报架构师。
#    superuser 场景 4.5 段若提示 membership 不存在属 warning，不中断，记入回执。
# 5) DROP ROLE 若因 CREATEROLE 版本差异失败（如 permission denied / must be able to SET ROLE /
#    must have CREATEROLE privilege），按 R 停并报架构师：不得强删，不得直接改 pg_authid，
#    不得换超级用户兜底；保留现场输出作为证据。
# 6) 回滚后同样验一次身份断言以确认收口：current_user 应回到 postgres，且
#    SELECT rolname FROM pg_roles WHERE rolname='agm_reader'; 应为空。
