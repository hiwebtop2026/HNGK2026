# `admission_scores` 数据修正包（2023–2026，只读核验 + psql 执行）

> 生成时间：2026-12-20
> 依据：[admission-scores-match-optimization-plan.md](../admission-scores-match-optimization-plan.md)、[verify_admission_scores_quality.sql](../sql/verify_admission_scores_quality.sql)
> 范围：**只改 `public.admission_scores` 数据**。不改 schema/RLS/权限，不动 `admission_group_map`、`v_admission_scores_with_uid`、`agm_reader`，不动 `major_scores`。

---

## 0. 结论（TL;DR）

| 项 | 结果 |
| --- | --- |
| 本环境写权限 | **无**。anon key 对 `admission_scores` 的 INSERT 被 RLS 拒绝（`42501 new row violates row-level security policy`），因此**未执行任何写操作**（实际修正行数 = 0） |
| 确认的数据错误 | **1 类 / 115 行**：旧码 `本科批` 重复行，`subject_requirement` 与同年官方值全部不一致（0/115 相符），其中 80 行可证明等于 **2024 年**的选科值 → 系统性跨年串列 |
| 确认的字段缺失 | **2,958 行**：2026 年 `school_code` 全为空，且 100% 可由 `left(group_code,4)` 回填（全库 7,301 行 0 冲突） |
| 两条用户线索 | 均为**展示口径问题，不是库内分数错误**（详见 §2） |
| 现有分数准确性 | 抽样外部核对 **100 条一致 / 0 条不一致**（12 所院校 × 2025/2026）；官方 2023/2025 页面抽查全部一致 |
| 交付 | 可本机执行的 `备份 → 事务修正 → 校验 → 回滚` 四件套（本目录） |

**实际修正行数：0**（无写权限）。本包在具备 `DATABASE_URL` 的机器上执行后，将删除 115 行、回填 2,958 行、总行数 10,911 → 10,796。

---

## 1. 写权限事实（为什么没有直接改）

| 探测 | 请求 | 结果 | 判读 |
| --- | --- | --- | --- |
| 读 | `GET /rest/v1/admission_scores`（anon） | 200，10,911 行 | 可读 |
| 改（0 行匹配） | `PATCH ...?year=eq.1900` | 200 `[]` | **不可判读**（RLS 过滤与“无匹配”同形） |
| 增（主键冲突探测，必然失败） | `POST` 已存在的 `(2026,'042402')` | **401 / `42501` RLS 拒绝** | **无写权限**，探测本身未写入任何行 |

→ 按任务要求「没有写权限不要伪造执行结果」，本包交用户以 `psql` 执行。未安装任何 MCP/Skill、未使用 `service_role`、未写入任何密钥。

---

## 2. 两条用户线索复核（均非数据错误）

| 线索 | 库内事实 | 结论 |
| --- | --- | --- |
| 大连理工(02) 2025 疑似取到盘锦 673，主校应为 745 | 2025 存在两行：`043502 大连理工大学(02)=745`、`054902 大连理工大学(盘锦校区)(02)=673`；官方 2025 页面同值 | **库内正确**。二者是不同院校专业组，前端按「校区+组号」聚合后键不同；若看到 673 挂在主校区，是修复前的 `school_name` 直连键或旧构建所致 |
| 华北电力大学(北京)(04) 2023–2025 历史丢失 | 库内 4 年齐全：`2023=660 / 2024=664 / 2025=671 / 2026=730`；2023 行选科官方为 `5`（化学） | **历史未丢**。2023 年同时存在一行旧码重复（`004904` vs `4904`，选科 `5` vs `8`），旧行会覆盖官方行的选科 → 表现为“该组选科/历史异常” |
| 2026 共 2,958 行，来源与完整性 | 全部 `本科普通批`、全部 6 位 `group_code`、全部有组号与选科；来源为 `scripts/importAdmissionScores2026.mjs`（官方投档表）；抽样 8 校中 6 校与掌上高考逐组一致、0 分差 | **数量与分数可信**；2 校存在口径差异（见 §6 待确认） |

复现（只读）：

```sql
SELECT year, group_code, group_name, subject_requirement, score, batch_type
FROM admission_scores
WHERE group_code IN ('043502','054902') OR group_name = '华北电力大学(北京)(04)'
ORDER BY group_name, year;
```

---

## 3. 错误分类与计数（含样例与主键）

| 编号 | 错误类型 | 影响行数 | 判定依据 | 主键样例（id） |
| --- | --- | --- | --- | --- |
| **E1** | 旧码重复行 + **选科跨年串列** | **115** | 与官方行同 `(year, 校, 校区, 组号, 分数)`；`subject_requirement` 0/115 与同年官方一致，80/115 等于 2024 年官方值 | `1cbed890…`（2023 北大 103，54 vs 官方 4）；`65858598…`（2023 华电北京 4904，8 vs 官方 5）；`804bee67…`（2023 华电保定 15702，54 vs 官方 5） |
| **E2** | 2026 `school_code` 全空 | **2,958** | 6 位 `group_code` 前 4 位 = 应填 `school_code`；全库 7,301 行比对 0 冲突 | 全部 `year=2026` 行，如 `66633ef7…`（042402 大连理工） |
| E3 | 同键跨批次重复（E1 的父集） | 115 | `(year, 组名, 组号)` 在 `本科批` 与 `本科普通批` 各一行，分数完全相同 | 同 E1 |
| E4 | `HL` 占位行 | 537 | `group_code LIKE 'HL%'`；121/131 校三年同分；无组号 419 | `d773c1cb…`（2023 大连理工 HL0077=640） |
| E5 | 旁证：`plan_count` 2025/2026 全空 | 5,523 | 2025 2,565 + 2026 2,958 | — |
| E6 | 分数不可能值 | **0** | 2026 最低 479 = 本科线 479；2023–2025 各仅 2 行 <470（均为 80+ 特殊组） | 无 |
| E7 | `(year, group_code)` 重复 | **0** | 唯一索引保护 | 无 |
| E8 | 组名组号与 `group_number` 冲突 | **0** | 全表比对 | 无 |

**E1 的完整清单**：[affected_legacy_duplicates.csv](./affected_legacy_duplicates.csv)（115 行全列快照，含 id/时间戳）。

分布：2023 = 110 行，2024 = 5 行，2025 = 0 行。

---

## 4. 权威源与证据

| 源 | 用途 | 结论 |
| --- | --- | --- |
| **海南省考试局 2023 本科普通批投档线** <https://ea.hainan.gov.cn/ywdt/ptgkyjszsb/202307/t20230722_3460014.html>（抓取 2026-12-20，HTTP 200 / 3.1 MB） | 判定 E1 选科错误（**主源**） | `000103 北京大学(03) 4 848`；`004904 华电北京(04) 5 660`；`004902 华电北京(02) 000 664`；`015702 华电保定(02) 5 645`；`000304 清华(04) 4 846` → 官方行全部一致，旧码行全部冲突 |
| **海南省考试局 2025 本科普通批投档线** <https://ea.hainan.gov.cn/ywdt/ptgkyjszsb/202507/t20250722_3901088.html>（抓取 2026-12-20，HTTP 200 / 355 KB） | 复核线索 1、2（**主源**） | `043502 大连理工(02)=745`；`054902 盘锦(02)=673`；`004904 华电北京(04)=671` |
| **掌上高考 专业组分数线 API** `https://api.zjzw.cn/web/api/?local_province_id=46&school_id=<id>&year=<年>&uri=apidata/api/gk/score/province`（抓取 2026-12-20） | 交叉核对（**次源**） | 大连理工 138 / 盘锦 3122 / 华电北京 831 / 华电保定 591 四年逐组一致；抽样 12 校 × 2025/2026 共 100 条一致、0 不一致 |
| 掌上高考网页 `https://www.gaokao.cn/school/search` | 可达性说明 | 页面为 SPA 空壳（12 KB，含 `AliyunCaptcha.js`），**不绕过验证码**；改用其公开数据 API，无需登录 |
| 官方 2026 新闻口径（海南特区报/澎湃转载，2026-07-23） | 2026 抽检 | 北大(03)=827、(04)=837；清华(04)=879、(05)=834；人大(02)=796、(03)=801；海大(82)=631 —— 与库内逐条一致 |

逐条记录见 [00_evidence.csv](./00_evidence.csv)（source / url / fetched_at / school / year / group / subject / score_source / score_db / verdict）。

---

## 5. 修正方案与 before / after

### FIX-1 删除 115 行旧码重复（E1/E3）

- **依据**：同行同分同组，唯一差异是 `subject_requirement` 且已被官方页面证伪；保留只会让前端在同年同键上覆盖官方选科、并让两个统计视图拆行。
- **方式**：`DELETE ... WHERE id IN (115 个主键)`，事务内前后断言。
- **before / after 样例**

| year | group_code | group_name | subject（前） | subject（后） |
| --- | --- | --- | --- | --- |
| 2023 | `103` | 北京大学(03) | `54` | 行删除；保留官方 `000103` = `4` |
| 2023 | `4904` | 华北电力大学(北京)(04) | `8` | 行删除；保留官方 `004904` = `5` |
| 2023 | `15702` | 华北电力大学(保定)(02) | `54` | 行删除；保留官方 `015702` = `5` |

- **分数不变**：115 行与官方行分数完全相同，删除不改变任何分数，只消除选科冲突与重复。

### FIX-2 回填 2026 `school_code`（E2）

- **依据**：`left(group_code,4)` 与 `school_code` 在 7,301 条历史行上 **0 处不一致**；2026 的 2,958 行 `group_code` 全为 6 位数字。
- **方式**：`UPDATE ... SET school_code = left(group_code,4) WHERE id IN (2,958 个主键) AND year=2026 AND coalesce(school_code,'')=''`。
- **before / after**：`042402 大连理工大学(02)` → `school_code` `''` ⇒ `'0424'`；`174103 华中科技大学(03)` → `''` ⇒ `'1741'`。
- **影响**：前端 loader 不读 `school_code`，不改分数与匹配；仅修复两个统计视图的一校多行问题（视图本身仍待按方案 P0 重构）。

### 不改（明确排除）

- `E4 HL 占位行 537`：可能是“校级参考”来源，删除属业务决策 → **待确认**。
- 缺失组（如 2026 厦门大学(05)、2025 官方页含而库内无的组）：属**补录**而非改错，且需逐组官方确认 → **待确认**，不在本包内 INSERT。
- `major_scores`：未改、未评估，另行报告。

---

## 6. 文件与执行

| 文件 | 用途 |
| --- | --- |
| `01_fix.sql` | 事务修正：前置断言（115 / 2,958 / 2,958）→ DELETE 115 → UPDATE 2,958 → 后置断言（0 / 0 / 10,796）→ COMMIT |
| `01_fix_alt_update_subject.sql` | **备选（非破坏）**：不删行，只把 115 行选科改为同年官方值；DELETE 被外键阻止时使用 |
| `02_verify.sql` | 7 段只读校验（行数/批次、归零检查、5 组抽样、双校区、四年历史、未改动确认、重复归零） |
| `03_rollback.sql` | 回滚：按原 id/时间戳重插 115 行 + 把 2026 `school_code` 还原为空串 + 总行数断言 10,911 |
| `run.sh` | 一键：CSV 备份 → 修正前基线 → 修正 → 修正后校验（`ON_ERROR_STOP=1`） |
| `affected_legacy_duplicates.csv` | 115 行全列快照（逻辑备份，可人工复核） |
| `00_evidence.csv` | 外部证据逐条记录 |

### 执行步骤

```bash
cd data-governance/fix-2026-12-20
chmod +x run.sh
export DATABASE_URL='postgresql://postgres.<ref>:<password>@<host>:5432/postgres?sslmode=require'
bash run.sh
```

> `DATABASE_URL` 取自 Supabase Dashboard → Settings → Database → Connection string。直连 5432 优先；仅有事务型 pooler 时用 6543（本包全部为单事务 DDL-free SQL，兼容）。

等价的手工步骤：

```bash
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -c "\copy (SELECT * FROM admission_scores WHERE (batch_type='本科批' AND btrim(coalesce(group_number,''))='' AND group_code ~ '^[0-9]{3,5}$') OR (year=2026 AND btrim(coalesce(school_code,''))='')) TO 'backup_before.csv' CSV HEADER"
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f 02_verify.sql   # 基线
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f 01_fix.sql
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f 02_verify.sql   # 复核
```

### 预期输出

**修正前（`02_verify.sql`）**

| 段 | 期望 |
| --- | --- |
| A 行数 | 2023 2,966 / 2024 2,422 / 2025 2,565 / 2026 2,958；合计 10,911 |
| B 归零检查 | `legacy_dup_remaining=115`、`sc2026_empty=2958`、`sc_prefix_mismatch=0` |
| G 重复 | `dup_keys=115` |

**修正后**

| 段 | 期望 |
| --- | --- |
| A 行数 | 2023 **2,856** / 2024 **2,417** / 2025 2,565 / 2026 2,958；合计 **10,796** |
| B 归零检查 | 三项均 **0** |
| C 抽样 | 5 行，选科依次 `4 / 5 / 000 / 5 / 4`，分数 `848 / 660 / 664 / 645 / 846` |
| D 双校区 | 2 行：`043502=745`、`054902=673` |
| E 华电四年 | 4 行：`660 / 664 / 671 / 730` |
| F 未改动 | `hl_rows=537`、`rows_2026=2958`、`hl_2026=0` |
| G 重复 | `dup_keys=0` |

**幂等性**：`01_fix.sql` 带前置断言，重复执行会在「旧码重复行=0（期望 115）」处 `RAISE EXCEPTION` 并整体回滚，不会二次删除；如需重跑，先执行 `03_rollback.sql`。

**`01_fix.sql` 的正常输出**（`-q` 下）：仅 `DELETE 115`、`UPDATE 2958`、`COMMIT`。任何断言失败都会 `RAISE EXCEPTION` → 事务整体回滚、脚本非 0 退出、数据不变。

---

## 7. 校验结果（本环境只读侧已确认）

- 修正前 7 段校验已按上表基线复现（只读接口等价口径）；
- 外部抽查 100 条分数一致、0 不一致；
- 两条用户线索的键值（`大连理工大学#2` = 717/739/745/753，`华北电力大学(北京)#4` = 660/664/671/730）在库内完整；
- 修正包 SQL 已做 PostgreSQL 语法解析校验（`sqlglot`，单语句/多语句均通过）。

---

## 8. 未确认项（不在本包执行）

| 项 | 规模 | 原因 | 建议 |
| --- | --- | --- | --- |
| `HL` 占位行 | 537（本科批 434 + A段 92 + 提前 11） | 非年度投档线，但可能是校级参考来源；删除影响业务 | 先确认用途，再决定“隔离/删除/改标” |
| 2026 厦门大学(05) | 1 组 | 掌上高考有、库内无；官方 2026 分院校表未取到 | 取官方 2026 表确认后补录 |
| 海南师范大学 2026 组号 44–59 / 80 | 13 组差异 | 掌上高考仅返回 4 组，库内 17 组 | 以官方 2026 表为准 |
| 2024 成片缺口 | 80 校 / 81 个夹逼缺失组 | 采集缺口，非错值 | 重新采集，禁止插值 |
| 2025 官方页含而库内无的组 | 待全量比对 | 本次仅抽样 | 跑一遍官方页 vs 库内全量对账 |
| `major_scores` 同类问题 | 未评估 | 超出本次范围 | 单独报告（含 `专业组（N）` 前缀、`min_score` 空 101 行） |

---

## 9. 回滚

```bash
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f 03_rollback.sql
```

- 重插 115 行（沿用原 `id`、`created_at`、`updated_at`）；
- 2026 `school_code` 还原为空串；
- 断言总行数回到 **10,911**。
- 若已执行 `01_fix_alt_update_subject.sql`（备选方案），回滚只需把 115 行选科改回原值——原值在 `affected_legacy_duplicates.csv` 的 `subject_requirement` 列。

---

## 10. 风险与边界

1. **DELETE 可能被外键阻止**（若 `admission_group_map` 等对 `group_code` 建了 FK）：事务会整体回滚、数据不变；此时改用 `01_fix_alt_update_subject.sql`，或先确认依赖再处理。
2. **行数变化**：任何依赖 `count(*)=10,911` 的看板/断言需同步更新为 10,796。
3. **统计视图仍不正确**：本包只修数据，`admission_score_stats` / `group_score_changes` 的一校多行需按方案 P0 改视图（不在本次范围）。
4. **不触碰**：schema、RLS、权限、`admission_group_map`、`v_admission_scores_with_uid`、`agm_reader`、`major_scores`、志愿算法权重与阈值。
5. **未使用**：`service_role`、任何写入型 MCP/Skill；`DATABASE_URL` 由执行者在本地注入，不落盘、不入库。

---

## 11. Windows PowerShell 执行（`run.ps1`）

脚本：[run.ps1](./run.ps1)。与 `run.sh` 等价，但**备份由脚本内置完成**（`01_fix.sql` 本身不含备份语句），且不写死任何密码。

### 11.1 前提

- PowerShell 5.1+（Windows 10/11 自带）或 PowerShell 7（`pwsh`）；
- `psql` 在 `PATH` 中（随 PostgreSQL 客户端安装）。若不在 PATH，用 `-Psql 'C:\Program Files\PostgreSQL\16\bin\psql.exe'`。

### 11.2 设置连接串（只进进程环境变量，不落盘）

```powershell
# 当前会话有效；不要写进 .ps1 或任何文件
$env:PGURL = 'postgresql://postgres.<ref>:<password>@<host>:5432/postgres?sslmode=require'
```

> `run.ps1` 只把「已设置」这件事写进日志，**不记录连接串内容**；也不会把它作为命令行参数打印。

### 11.3 执行

```powershell
cd .\data-governance\fix-2026-12-20
powershell -NoProfile -ExecutionPolicy Bypass -File .\run.ps1
# 或 PowerShell 7：
pwsh -NoProfile -File .\run.ps1
# psql 不在 PATH 时：
powershell -NoProfile -ExecutionPolicy Bypass -File .\run.ps1 -Psql 'C:\Program Files\PostgreSQL\16\bin\psql.exe'
```

执行顺序：`备份 CSV → 02_verify.sql（基线）→ 01_fix.sql（事务）→ 02_verify.sql（复核）→ 关键指标断言`。
任一步 `rc≠0` 或断言不符 → 立即 `exit 1`，**不自动回滚**，并打印回滚命令。

### 11.4 日志与备份

- 日志：同目录 `fix-run-<HHmmss>.log`（UTF-8），逐行记录：PS 版本、工作目录、`FILE_HASH`、每步 `RC[...]`、`BEFORE/AFTER` 关键值、每条 `ASSERT_OK`；
- 备份（同目录，CSV，不创建数据库对象）：
  - `backup_legacy_115_<HHmmss>.csv`（115 行全列）；
  - `backup_2026_school_code_<HHmmss>.csv`（2026 行 `id, year, group_code, school_code` 原值）；
- 日志中对应两行：`BACKUP_TARGET ...` 与 `BACKUP_FILE=<文件名> SIZE=<字节> SHA256=<哈希>`；
- 复核哈希：

```powershell
Get-FileHash -Algorithm SHA256 .\backup_legacy_115_*.csv
Get-FileHash -Algorithm SHA256 .\backup_2026_school_code_*.csv
```

### 11.5 预期输出（节选）

```text
[..] ===== PREFLIGHT =====
[..] PGURL: 已设置（内容不记录、不落盘）
[..] psql=C:\Program Files\PostgreSQL\16\bin\psql.EXE
[..] FILE_HASH 01_fix.sql=<sha256>
[..] ===== STEP: BACKUP legacy 115 =====
[..] COPY 115
[..] RC[BACKUP legacy 115]=0
[..] ===== STEP: BACKUP 2026 school_code =====
[..] COPY 2958
[..] RC[BACKUP 2026 school_code]=0
[..] BACKUP_FILE=backup_legacy_115_101530.csv SIZE=21803 SHA256=<sha256>
[..] BACKUP_FILE=backup_2026_school_code_101530.csv SIZE=214000 SHA256=<sha256>
[..] QUERY[total_before]=10911
[..] QUERY[e1_before]=115
[..] QUERY[e2_before]=2958
[..] ASSERT_OK before_total=10911
[..] ASSERT_OK before_E1=115
[..] ASSERT_OK before_E2=2958
[..] ===== STEP: FIX 01_fix.sql =====
[..] DELETE 115
[..] UPDATE 2958
[..] RC[FIX 01_fix.sql]=0
[..] QUERY[total_after]=10796
[..] QUERY[e1_after]=0
[..] QUERY[e2_after]=0
[..] QUERY[rows_by_year_after]=2023=2856|2024=2417|2025=2565|2026=2958
[..] ASSERT_OK after_total=10796
[..] ASSERT_OK after_E1=0
[..] ASSERT_OK after_E2=0
[..] ASSERT_OK after_prefix_mismatch=0
[..] ASSERT_OK after_rows_2023=2023=2856|2024=2417|2025=2565|2026=2958
[..] ASSERT_OK sample_campus_745_673=043502=745|054902=673
[..] ASSERT_OK sample_huadian_04=2023=660|2024=664|2025=671|2026=730
[..] ===== DONE =====
修正完成，全部断言通过。
```

- `DELETE 115` / `UPDATE 2958` 由 `psql -q` 输出，可能与 `COMMIT` 交错，属正常；
- 备份文件大小会随数据略有差异，`SHA256` 每台机器每次执行都不同（内容含时间戳列），以日志为准。

### 11.6 失败时

```text
!! 已停止，未自动回滚。步骤 FIX 01_fix.sql 返回 rc=3
!! 如需回滚，执行：
   psql $env:PGURL -v ON_ERROR_STOP=1 -f 03_rollback.sql
```

先看日志里的 `RAISE EXCEPTION` 文本（前置/后置断言），再决定：
1. 若断言失败且**修改前**统计与预期不符 → 只核对、不回滚（事务已整体回滚，数据未变）；
2. 若 `01_fix.sql` 已 `COMMIT` 但后续复核失败 → 执行 `03_rollback.sql`。

### 11.7 幂等与重跑

`01_fix.sql` 的前置断言要求「旧码重复行=115 / 2026 待回填=2958」，重复执行会在断言处中止并整体回滚；需要重跑时先执行 `03_rollback.sql`，回到 10,911 行后再跑一次。
