# HNGK2026 数据资产盘点与一致性核查报告

> 版本：v1（对应仓库 `main` @ `ca4b714` / v1.1.0）
> 范围：`scripts/`、`data/`、`src/data/`、根目录建表与导入 SQL
> 约束：本轮只分析与报告，**不改业务代码、不改 RLS 策略、不改志愿算法权重与阈值**
> 复现命令：`python3 scripts/audit/data_audit.py`（只读，无凭据依赖）

---

## 0. 方法、边界与结论可信度

| 项 | 说明 |
| --- | --- |
| 核查方式 | **静态核查**：解析仓库内源数据 JSON、导入 SQL、建表 SQL 与 `src/` 前端读取逻辑，交叉比对 |
| 数据库 | **无法直连验证**：本环境无 `SUPABASE_DB_URL` / `SUPABASE_SERVICE_ROLE_KEY`。凡标注「库内」的结论均由建表/导入 SQL 推断，需有凭据后执行 `python3 scripts/audit/data_audit.py --db` 复核 |
| 可复现性 | 新增 `scripts/audit/data_audit.py`，把 6 组核查固化为一条命令；退出码 1 可作 CI 门禁 |
| 溯源限制 | 仓库 git 历史被压缩为 **1 个 commit**，无法回溯数据何时、由哪个脚本写入，因此脚本归属只能靠文件内容与命名推断 |
| 排除项 | 根目录 26 个 `*.py`、30 个 `*.sql`、`debug_*.png`、`edge_profile/`、`test_page.html`、`api_response_full.json` 等一次性采集/调试产物，按既定边界不纳入改造评估（仅在清单中标注数量） |

**判定口径**：`P0` = 会导致功能错误或结论失真；`P1` = 数据明显失真但影响可控；`P2` = 治理债，暂不影响功能。

---

## 1. 数据资产盘点

### 1.1 目录总览

| 目录 | 规模 | 性质 |
| --- | --- | --- |
| `scripts/` | 163 个条目（154 个脚本文件） | 采集/导入/校验/迁移混杂，**12 类重复实现** |
| `data/hainan_scores/` | 1,967 个 JSON / 689 所院校 / 17,575 条 | 专业分数源数据（2023–2025） |
| `data/hainan_scores_bak_20260709_034252/` | 544 个 JSON（501 个与现目录同名） | 全量备份副本 |
| `data/hainan_major_scores_all.json` | 9,241 条 / 182 所院校 | 另一版本的合并快照（与分目录不同源） |
| `data/hainan_schools.json` | 799 个院校名 | 采集过程中的院校名录 |
| `data/` 根目录 | 23 个 JS + 3 个 HTML + 3 个 PNG + 1 个孤立 JSON | 抓取调试残留 |
| `admission_scores_data.json` | 7,313 条专业组记录（2023–2025） | 投档线源数据，6 位 `group_code` 口径 |
| 根目录 `hainan_data_batch_*.sql` | 12 个文件 / 5,504 条 | 投档线导入物，**3–6 位 `group_code` 混合口径** |
| 根目录 `import_hainan_major_scores.sql` | 9,555 条 / 191 所院校 | 专业分数导入物（2023–2025） |
| `src/data/schoolData.ts` | 5,262 行 / 959 所院校 / 3,238 个唯一专业组 | 前端静态兜底明细 |

### 1.2 脚本 → 数据源 → 目标表 → 年份

采集类（43 个，实际只需要 1 条链路）：

| 家族 | 代表脚本 | 数据源 | 目标表 | 年份 | 判定 |
| --- | --- | --- | --- | --- | --- |
| Playwright + 夸克 | `playwright_scraper.js`、`scrape_major_scores_playwright.js`、`browser_auto_scraper.js`、`auto_scraper_major_scores.ts`、`quark_scraper_v4.js`、`quark_scraper_cdp.js`、`quark_api_scraper.ts`、`hainan_auto_scraper.py` | 夸克高考 | `major_scores` | 2023–2025 | **重复 8 版**，停用 |
| Selenium + 夸克 | `scrape_with_selenium.py` / `_v2` / `_v3`、`hainan_selenium_scraper.py` | 夸克高考 | `major_scores` | 2023–2025 | **重复 4 版**，停用 |
| Edge CDP | `scrape_with_edge.py`、`scrape_with_edge_cdp.py`、`playwright_edge_direct.js`、`playwright_edge_remote.js`、`playwright_edge_scraper.js`、`cdp_extract.js`、`quark_cdp_connect.py`、`edge_cdp_connect.py` | 夸克高考 | `major_scores` | 2023–2025 | **重复 7 版**，停用 |
| 省考试局官网 | `scrape_bjzyy.js`、`test_bjzyy.js`、`test_bjzyy_fix.js`、`diag_bjzyy.js`、`full_scrape_province.js`、`hainan_international_scraper.py` | 海南省考试局 | `admission_scores`、`major_scores` | 2023–2026 | 部分有效，**2026 未产出可用文件** |
| 页面探查/诊断 | `diag_2023.js`～`v5`、`diag_containers.js`、`diag_dropdown.js`、`debug_*.js`（12）、`test_*.js`（约 20）、`probe_quark_api.py`、`monitor_scraper.py` | — | 无 | — | **一次性** |

导入类（`scripts/` 12 个 + 根目录 26 个一次性脚本）：

| 脚本 | 数据源 | 目标表 | 年份 | 状态 |
| --- | --- | --- | --- | --- |
| `scripts/importAdmissionScores2026.mjs` | 官方 CSV/Excel | `admission_scores` | 2026（可传参） | **唯一合格入口**：有表头识别、区间校验、重复行拦截、dry-run、`--replace` 幂等 |
| `scripts/import_hainan_score_distribution.py` | 内置 `KEY_POINTS`（**估算值**） | `score_distribution` | 2026 | 可运行但**数据不可信**，且脚本内 `DISABLE ROW LEVEL SECURITY` |
| `scripts/import_major_scores_from_files.js` | `data/hainan_scores/*.json` | `major_scores` | 2023–2025 | **失效**：目录硬编码 `C:\Users\lhp\Downloads` |
| `scripts/import_hainan_data.py` | `src/data/schoolData.ts` | `admission_scores` | 2023–2025 | **失效**：仍在找 `export const SCHOOL_DATA:`（现为 `=`），且 `SUPABASE_SERVICE_KEY = ''`；同时是**反向依赖**（静态文件当上游） |
| `scripts/import_major_scores.js`、`import_major_scores_db.py`、`import_to_supabase.py`、`merge_hainan_data.py`、`reimport_hainan_full.py` | 内联数组/夸克 | `major_scores` | 2023–2025 | **重复实现**，一次性 |
| `scripts/import_hainan_tianjin.js` | 天津数据 | `major_scores` | — | 一次性（非海南口径） |
| `scripts/generate_sql_import.py` | `admission_scores_data.json` | 生成 `hainan_data_batch_*.sql` | 2023–2025 | 一次性，**生成的 SQL 丢失了 school_code/group_number/plan_count** |
| 根目录 `import_*.py`（10）、`fast_*`、`simple_import.py`、`smart_import.py`、`fix_and_import.py`、`import_complete.py`、`import_final.py`、`import_fixed.py`、`import_with_service_role.py`、`clear_and_import.py` | 多种 | 多种 | 2023–2025 | **一次性**，按边界排除 |

校验/诊断类（46 个）：

| 脚本 | 问题 |
| --- | --- |
| `scripts/check_data_quality.py` | 用 `supabase-py` 逐表 `select()`，**受 PostgREST 默认 1000 行上限截断**；2023（2681 行）、2025（2391 行）的统计结果必然偏低，结论不可信 |
| `scripts/clean_duplicates.py` | 去重键 `(province, year, school_name, score, subject_requirement)` **不安全**：同一院校两个不同专业组同分同选科属正常情况，会被误删；且用 anon key 执行 DELETE（RLS 收敛后必然失败） |
| `scripts/verify_*.py/js`、`analyze_duplicates.py`、`check_hainan_records.py`、`diagnose_hainan_data.ts` | 一次性，结论未留档、无断言、无退出码 |
| `scripts/check_and_update_rls.py`、`check_rls.js/.mjs`、`disable_rls*.py`（3 个）、`fix_rls.py` | RLS 运维，与「RLS 单一入口」冲突（本轮不修改） |
| **`scripts/audit/data_audit.py`（本轮新增）** | 唯一保留的可复现只读校验入口 |

### 1.3 重复 / 失效 / 一次性结论

- **重复**：同一件事（抓夸克专业分数）有 **19 个实现**；同一件事（把 JSON 灌进 `major_scores`）有 **6 个实现**；投档线入库有 **4 条互不一致的路径**（批次 SQL / `import_hainan_data.py` / `importAdmissionScores2026.mjs` / 根目录脚本）。
- **失效**：`import_hainan_data.py`（解析规则过期）、`import_major_scores_from_files.js`（Windows 路径）、`check_data_quality.py`（行数截断）、`gaokao_scraper.py`（10 字节占位）、`playwright_scraper_optimized.js`（773 字节占位）。
- **一次性产物**：`debug_*`、`test_*`、`diag_*`、`probe_*`、`inspect_page.py`、`monitor_*` 约 **45 个**，加上根目录 56 个脚本，合计约 **100 个文件不承载生产语义**。
- **依赖未锁定**：无 `requirements.txt`，Python 侧依赖版本不可复现；13 个脚本含硬编码 Windows 路径；3 个脚本硬编码 anon key（`role=anon`，项目 ref 硬编码）。

---

## 2. 数据完整性与口径核查（2023–2026）

### 2.1 投档线 `admission_scores`

| 年份 | 源数据（`admission_scores_data.json`） | 已导入（批次 SQL） | 覆盖率 | 状态 |
| --- | --- | --- | --- | --- |
| 2023 | 2,681 条 / 872 校 | 2,681 | **100%** | 正常 |
| 2024 | 2,241 条 / 883 校 | 432 | **19.3%** | **P0 缺口** |
| 2025 | 2,391 条 / 905 校 | 2,391 | **100%** | 正常 |
| 2026 | **0** | **0** | **0%** | **P0 缺口** |

> 注：2025 年 2,391 行按「完整校名（含校区）+ 组号」是 2,379 个唯一专业组——12 处碰撞源于 `school_name` 丢失校区后缀（见 P0-7）。

**上游已联网核实（2026-12-16）**：`ea.hainan.gov.cn/ywdt/ptgkyjszsb/` 下 2023–2026 四年均可公开访问，无需登录。逐条比对后，仓库 `admission_scores_data.json` 与官方页面**完全一致（0 差异）**：

| 年份 | 官方页面 | 形态 | 行数 | 与仓库源数据比对 |
| --- | --- | --- | --- | --- |
| 2023 | `202307/t20230722_3460014.html` | 内嵌 HTML 表格（6 列，含计划/投档数） | 2,681 | 一致（0/0） |
| 2024 | `202407/t20240722_3701972.html` | 内嵌 HTML 表格（4 列） | 2,241 | 一致（0/0） |
| 2025 | `202507/t20250722_3901088.html` | 内嵌 HTML 表格（4 列） | 2,391 | 一致（0/0） |
| 2026 | `202607/t20260723_4116268.html` | **XLS 附件** `P020260723552145578469.xls` | **2,958 组 / 937 校** | 仓库内无此数据 |

2024 缺口的结构（按院校粒度）：

- 完整导入：**59 所**；部分导入：**356 所**；完全缺失：**468 所**。
- 分数区间覆盖完整（483–831），不是「只抓到高分」的截断，而是逐校丢行（例：清华大学 1/4 组、华北电力大学 1/5 组）。
- **结论（已修正）**：官方 2024 页面本身就只发布 2,241 组，仓库源数据与之逐条一致 → **2024 的 1,809 组缺口 100% 发生在「导入物生成/执行」环节**，源数据是完整的。用仓库既有 JSON 重建导入物即可补齐，**不需要重新抓取**。
- 2026 则是另一类问题：官方已发布（2026-07-23，XLS 附件，2,958 组），但**从未入库**，且现有 `fetch_admission_scores.py` 只解析 HTML 表格，读不了 XLS。

2024 数据另有一处需人工确认：**187 个专业组投档线恰为批次线 483**（2023 为 33 个、2025 为 152 个），属官方原表的真实分布，非解析伪影；解读时按「压线投档」处理即可。

### 2.2 专业分数 `major_scores`

| 维度 | 数值 | 判定 |
| --- | --- | --- |
| 源目录规模 | 1,967 文件 / 689 校 / 17,575 条（2023: 5,687；2024: 5,770；2025: 6,118） | — |
| 2026 | **完全缺失** | P0（与投档线同源缺口） |
| `import_hainan_major_scores.sql` | 9,555 条 / **191 校** | P1：只覆盖 28% 院校；且 2025 仅 2,828 条，**少于** 2023/2024，与源数据「2025 行数最多」矛盾 → 该 SQL 是早期残缺快照 |
| 列与建表不一致 | SQL 写入 `major_description`，`supabase_major_scores.sql` **无此列** | P1：直接执行报 `column does not exist` |
| 专业级重复 | 1,173 组 `(年份,院校,专业)` 重复，冗余 **1,312 行** | P1：例「上海交通大学·电子信息类 2023」出现 832 与 826 两条 |
| 分数-位次自洽 | **125 行**出现「同一位次对应不同分数」 | P1 |
| `min_score` 空值 | 101 条（0.6%） | 可接受 |
| 分数量纲 | 以官方 2026 一分一段反查：中位偏差 −2.6～−6.9 分，**异常（>60 分）仅 21 条**（0.12%），集中在清华、北大、国科大 | 量纲整体正确，但**头部院校数据破损**：`data/hainan_scores/北京大学_2025_专业分数线.json` 记为 数学类 420 分 / 位次 900，而 `data/北京大学_2025_专业分数线.json` 同一行记为 **900 分 / 位次 105** → 两次抓取字段错位，仓库内两份同名文件互相矛盾 |

### 2.3 一分一段 `score_distribution`（最严重的口径问题）

仓库内存在**三套互不一致**的一分一段数据：

| 分数 | 官方 2026（`src/utils/dataUtils.ts` `ALL_RANK_REFERENCE`） | `hainan_2025_score_distribution.sql`（脚本自注「参考估算值」） | `scripts/import_hainan_score_distribution.py` `KEY_POINTS` |
| --- | --- | --- | --- |
| 800 | 111 | 111 | **2** |
| 750 | 500 | 500 | **192** |
| 700 | 1,835 | 1,835 | **1,095** |
| 680 | 2,893 | 2,893 | **1,799** |
| 650 | 5,351 | **3,951** | **3,309** |
| 600 | 12,630 | 11,230 | **7,254** |
| 500 | 38,953 | 38,559 | **22,105** |
| 400 | 62,105 | **76,371** | **46,955** |
| 300 | 69,781 | **116,768** | **81,805** |
| 末位总量 | 254 分 → **70,398 人** | 200 分 → **149,958 人（2.13×）** | 300 分 → **81,805 人** |

问题链条：

1. `hainan_2025_score_distribution.sql` 只插入 **2025 一年**、10 分粒度共 52 行，并在注释中承认是**估算值**；
2. `hainan_update_year_2026.sql` 把这张「标签为 2025 的估算表」**整体 UPDATE 成 2026**；
3. 结果：库内**没有 2025**、**没有真实的 2026**（真实 2026 只存在于 `dataUtils.ts` 的静态常量里）、**没有 2023/2024**；而 `examYearConfig.SCORE_DISTRIBUTION_YEARS = [2026, 2025, 2024]` 三者全空或错标；
4. `import_hainan_score_distribution.py` 又会往 2026 写另一套插值（501 行），与 SQL 那套直接冲突（同表同年被两次覆盖）；
5. 前端 `scoreDistributionService.getRankByScore` 有合理性守卫 `maxRank > 70398 × 1.5`，SQL 那套表在低分段 maxRank 达 149,958 → **命中即被静默丢弃**，并回退到 `dataUtils` 静态表。也就是说：这份 149,958 人的数据即使入库也**不会生效**，只会让日志里不断出现「数据异常」。

**结论**：一分一段的真实可用数据目前只有 `dataUtils.ts` 里的 2026 官方 56 个关键点；库内数据不可用于生产。

### 2.4 科目要求码表 `subject_requirements`

- 数据中实际使用 **45 种**取值，码表只定义 **18 种**，**28 种未定义（348 行）**，如 `654`（107 行）、`459`（58）、`789`（35）、`64`（31）、`94`（24）。
- 前端 `admissionScoreService.getSubjectRequirement(code)` 命中未定义码时返回 `null`，选科要求说明会显示为空。
- 另存在同义重复：`'0'` 与 `'000'` 都表示「不限」。

### 2.5 可重复执行的校验方法

```bash
# 静态核查（默认，无需凭据；退出码 1 = 存在 FAIL）
python3 scripts/audit/data_audit.py

# 机器可读，便于留档与差异对比
python3 scripts/audit/data_audit.py --json /tmp/data_audit_$(date +%F).json

# 有服务端凭据时追加库内核查（年度行数、batch_type 分布、码长分布、重复键、
# 一分一段年度覆盖、两表院校交集、视图年份列）
DATABASE_URL='postgresql://...' python3 scripts/audit/data_audit.py --db
```

| 检查项 | 断言 | 当前结果 |
| --- | --- | --- |
| A2 | 四个招生年都必须有投档线 | ❌ 缺 2026 |
| A8 | `school_name` 必须保留校区 | ❌ 96 行丢失，33 处碰撞 |
| B2 | 导入物必须覆盖源数据 | ❌ 2024 仅 19% |
| B3 | `group_code` 长度统一 | ❌ 3/4/5/6 位混存 |
| B4 | `batch_type` 与前端过滤一致 | ❌ `本科批` vs `本科普通批` |
| B5 | `school_code`/`group_number`/`plan_count` 有值 | ❌ 全空/全 0 |
| C1–C4 | 专业分数覆盖、列存在、无重复、分数位次自洽 | ❌ 全部不通过 |
| D2–D6 | 一分一段多源一致、总量一致、年份标注正确、不被守卫丢弃 | ❌ 全部不通过 |
| E1b–E6 | 静态数据 2026 覆盖、无重复组、无垃圾行、province 语义、层次口径 | ❌ 5 项不通过 |
| F1 | 科目要求码表全覆盖 | ⚠️ 28/45 未定义 |

本轮实测：**FAIL 19 项、WARN 7 项、INFO 6 项**。

---

## 3. `src/data` 静态数据 vs 数据库口径差异

| 口径 | 数据库/导入链路 | 静态 `schoolData.ts` | 差异与影响 |
| --- | --- | --- | --- |
| **院校数** | 2025 年 905 个 `school_name`（**完整校区口径为 920**；全量 942） | **959 所**（含 6 行垃圾） | 同时仓库还有 `hainan_schools.json` = **799**、分目录 = **689** → **六种院校数口径**（689 / 799 / 905 / 920 / 942 / 959），任何「共 N 所院校」文案都不可直接采信 |
| **专业组数** | `loadFromAdmissionScores` 按「校名+组号」聚合后 = **2,379**（2025 在招，校区被合并） | 唯一组 **3,238**，但因各年 `group_code` 不同被拆成 **5,262 行** | 静态兜底多出约 **850 个**非 2025 在招专业组，且同一专业组重复出现 |
| **专业组唯一性** | 用 `校名#组号` 聚合（跨年正确，但**校区会被合并**，见 P0-7） | 按 `code` 分行 → **1,668 个键重复、2,024 行冗余** | 同一组（如 上海交通大学(02)）在静态里出现 3 行，每行只有一年的分数，跨年趋势直接断点 |
| **批次线** | `src/config/batchLines.ts`（2023/2024 = 483、2025 = 480、2026 = 479） | 数据下沿与之一致（min = 483/483/480，无低于批次线的记录） | ✅ **批次线单一真源成立**，本轮未发现第二份硬编码批次线 |
| **院校层次** | `getUniversityLevel()`（`universityLevels.ts`） | 每行自带 `level` 字段 | **174 行判定不一致**：`普通本科→985` 33 行（厦门大学嘉庚学院、四川大学锦江学院等独立学院被**前缀匹配**误判为 985）、`211→双一流` 26 行、`普通本科→211` 65 行 → 同一院校的层次会随数据来源变化，筛选「985」时结果不同 |
| **办学性质** | 同上，`getUniversityNature()` 关键词推断 | 每行自带 `nature` | 未发现系统性冲突，但两份规则并存 |
| **`province` 语义** | 恒为考生省份（`province = '海南'`，前端 `score.province !== province` 直接过滤） | **126 行**填的是院校所在地（陕西 33、河南 23、江苏 19…），而 `region` 恒为「海南」 | 语义混用；若静态数据走同样过滤逻辑会误删 |
| **`batch_type`** | 前端只接受 `本科普通批` | 静态无此字段 | 批次 SQL 写的是 `本科批` → **库内数据会被前端整批过滤**，这是「云端有数据但页面显示空」的高概率成因 |
| **`score2026`** | 字段存在，库内 0 行 | 字段存在，**0 行填充** | 算法 `HISTORY_YEARS[0] = 2026`，且 `volunteerUtils.ts:1086` 在 `score2026 === null` 时给每条方案打「数据不完整」风险标记 → **当前所有推荐都会带该标记** |

---

## 4. 问题清单（按严重程度）

### P0 —— 会导致功能错误或结论失真

| # | 问题 | 证据 | 影响 |
| --- | --- | --- | --- |
| P0-1 | **2026 投档线全链路缺失（仓库侧）** | `admission_scores_data.json` 最大年份 2025；12 个批次 SQL 无 2026；`schoolData.ts` 中 `score2026` 出现 0 次。官方已于 2026-07-23 以 XLS 发布 2,958 组（见 §2.1） | 算法最重的参考年（`HISTORY_YEARS[0]=2026`）为空；`supabaseDataLoader` 只能回退到 2025 作为「最近招生年」；每条推荐都命中「数据不完整」风险标记 |
| P0-2 | **`batch_type` 口径冲突** | 批次 SQL 5504/5504 行为 `'本科批'`；`src/utils/supabaseDataLoader.ts:77` 要求 `'本科普通批'` | 用批次 SQL 导入的库内数据会被**整批判为无效**，页面静默回退静态数据（功能「看起来正常」，实际云端数据从未生效） |
| P0-3 | **2024 投档线仅导入 19%** | 432/2,241 组；59 校完整、356 校部分、468 校全缺。官方页与仓库源数据均含 2,241 组 → 缺口在导入环节 | 2024 是三年权重之一：趋势线断裂、等效分偏差、「稳/保」判定失真。**用现有源 JSON 重建导入物即可修复，无需重抓** |
| P0-4 | **一分一段数据不可信且年份错标** | 三套数据互不一致；总量 149,958 vs 官方 70,398（2.13×）；`hainan_update_year_2026.sql` 把 2025 估算表改名 2026 | 位次/百分位换算失真；守卫会把低分段行静默丢弃；2024/2025 分布实际不存在 |
| P0-5 | **静态数据 2,024 行冗余 + 2024 同样只有 432 行** | `schoolData.ts` 5,262 行 / 3,238 唯一组；1,668 个键重复 | 同一专业组重复展示、跨年趋势断点；静态兜底与 DB 路径给出的院校/专业组数量不同 |
| P0-6 | **6 行 PDF 页脚被当作院校** | `code: 'HL版权所有©海南省教育厅…'`、`name: 'nan'` | 院校列表出现乱码院校，可直接被检索、被推荐 |
| P0-7 | **校区信息在 `school_name` 中被截断** | 96 行 `school_name` 丢失「(威海)/(深圳)/(北京)/(保定)」等后缀，造成 **33 处「同年同校同组号」碰撞**；`supabaseDataLoader.ts:8-11` 用 `school_name + 组号` 作聚合键 | 哈工大本部 772 / 威海 715 / 深圳 758 会被合并成**一条**记录（后写入的覆盖先写入的），冲稳保判定直接失真；校区差异可达 60 分，属高危 |

### P1 —— 数据明显失真

| # | 问题 | 证据 | 影响 |
| --- | --- | --- | --- |
| P1-1 | `group_code` 格式不统一 | 批次 SQL 中 3 位 46 行、4 位 202、5 位 1,561、6 位 3,695 | 唯一索引 `(year, group_code)` 无法拦住「同一组两种写法」；新脚本写 6 位会与旧 3 位并存成重复行 |
| P1-2 | 专业分数导入物残缺且与 DDL 不一致 | 9,555 条 / 191 校（源 689 校）；`major_description` 不在建表脚本；1,312 行重复；125 行同位次不同分 | 直接执行必报错；专业推荐覆盖不足 30% 院校 |
| P1-3 | 静态与 `universityLevels` 层次判定冲突 | 174 行不一致，含独立学院被前缀匹配成 985 | 「985/211」筛选结果随数据来源变化 |
| P1-4 | `province` 字段语义混用 | 126 行填院校所在地，`region` 恒为海南 | 前端按 province 过滤时行为不确定 |
| P1-5 | 科目要求码表覆盖不足 | 45 种取值 / 28 种未定义（348 行） | 选科要求说明缺失；`'0'` 与 `'000'` 同义重复 |
| P1-6 | 多版本快照并存 | 分目录 17,575 条 / `hainan_major_scores_all.json` 9,241 条 / bak 544 文件 / 根目录孤本 8 行且与前两者冲突 | 无法判断哪份是权威源；「北京大学 2025 数学类」同仓内存在 420 分与 900 分两个值 |
| P1-7 | 院校数六种口径 | 689 / 799 / 905 / 920 / 942 / 959 | 任何「覆盖 N 所院校」表述都不可引用 |

### P2 —— 治理债

| # | 问题 | 证据 |
| --- | --- | --- |
| P2-1 | 采集实现重复 19 份、导入实现 6 份 | 见 §1.2 |
| P2-2 | Python 依赖未锁定 | 无 `requirements.txt`；13 个脚本硬编码 `C:\Users\...` |
| P2-3 | 硬编码 anon key | `check_and_update_rls.py`、`test_registration_flow.py`、`verify_database_setup.py`（`role=anon`，含项目 ref） |
| P2-4 | 导入脚本破坏 RLS 单一入口 | `import_hainan_score_distribution.py:54` 执行 `DISABLE ROW LEVEL SECURITY` |
| P2-5 | 危险去重脚本 | `clean_duplicates.py` 以 `(province, year, school_name, score, subject_requirement)` 去重，会误删合法专业组 |
| P2-6 | 校验脚本结论不可信 | `check_data_quality.py` 受 PostgREST 1,000 行上限截断 |
| P2-7 | 统计视图写死年份 | `admission_score_stats` / `group_score_changes` 仅 `score_2023/2024/2025`，2026 入库后不可见 |
| P2-8 | 数据溯源不可审计 | git 历史被压缩为 1 个 commit |

---

## 5. 统一数据管道的分阶段建议

原则：**官方源 → 暂存 → 校验 → 幂等入库 → 后置核验 → 发布版本号**，静态数据由管道产物生成，人工不再手改。

### 阶段 0（零风险，可立即做）

1. 冻结写库入口：除 `scripts/importAdmissionScores2026.mjs` 外，其余导入脚本移入 `scripts/archive/`（保留历史，不删）。
2. 把 `scripts/audit/data_audit.py` 接入 `package.json`（如 `npm run audit:data`）与 CI：**只读、失败即红**，先让「数据退化」可见。
3. 在 `scripts/` 增加 `README` 注明唯一入口，避免继续扩散。

### 阶段 1（数据字典与唯一键，1 个 migration）

1. `group_code` 统一为 **6 位**（4 位院校代码 + 2 位组号），并对历史数据回填；
2. `batch_type` 统一为 `本科普通批`，并把前端过滤条件改为常量引用（避免字符串再漂移）；
3. 唯一键改为 **`(year, province, group_name)`** —— `group_name`（如「哈尔滨工业大学(深圳)(01)」）是唯一完整保留校区的字段。已证实：**1,667/3,237 个专业组跨年 `group_code` 不同**，而按 `school_name + 组号` 聚合会因校区截断产生 33 处碰撞；
4. `school_name` 拆为 `school_name` + `campus`（或直接以 `group_name` 派生），保证校区不被合并；
5. `subject_requirements` 补齐 28 个未定义码，合并 `'0'`/`'000'`；
6. 视图改为按年聚合（`jsonb_object_agg` 或逐年列扩展），去掉写死的 2023/2024/2025。

### 阶段 2（补齐缺口，按优先级）

| 优先级 | 数据 | 目标量 | 备注 |
| --- | --- | --- | --- |
| 1 | 2026 投档线 | **2,958 组 / 937 校** | 官方 XLS 已发布（2026-07-23），需先补 XLS 读取，再用 `importAdmissionScores2026.mjs` dry-run |
| 2 | 2024 投档线 | 补 1,809 组 | 源数据已完整（与官方一致），重建导入物即可，无需重抓 |
| 3 | 2024/2025/2026 一分一段 | 各 1 年至分数粒度 | 只接受官方 PDF/Excel；删除两套估算数据 |
| 4 | 专业分数 2026 + 缺失 312 所院校 | — | 源目录 689 校 vs 投档线 942 校 |
| 5 | 科目要求码表 | 28 个码 | — |

### 阶段 3（管道固化）

```
data/raw/<year>/<source>/        # 官方原始文件，只增不改
data/staging/<table>/<year>.json # 归一化中间产物（可重放）
data/archive/                    # 批次 SQL 等历史导入物
sql/import/<table>_<year>.sql    # 由 staging 生成，幂等 upsert
```

- 每条链路固定 `extract.py`（唯一采集入口，替代 19 个 scraper）→ `normalize.py` → `validate.py`（复用 `data_audit.py` 的断言）→ `load.mjs`（`--replace` 幂等）→ `postcheck.py`。
- 补 `requirements.txt`，锁定 `playwright`/`psycopg2-binary`/`openpyxl`；Node 侧用现有 `package-lock.json`。
- 采集脚本改为**读配置**（省份/年份/字段映射外部化），不再硬编码路径与凭据。

### 阶段 4（消除双源）

- `src/data/schoolData.ts` 改为**由管道生成**并在 CI 校验「静态产物 == 数据库快照」，或直接删除静态兜底、改为只读视图 + 明确空态提示。
- 在此之前至少修掉：6 行垃圾数据、1,668 个重复键、`level` 与 `universityLevels` 的 174 行冲突。

---

## 6. 导入后校验与缓存失效建议

### 6.1 导入后必须通过的断言（建议直接进 `validate.py`）

```sql
-- 1) 年度覆盖与规模（不允许任何一年为 0）
SELECT year, count(*), count(DISTINCT school_name)
FROM admission_scores WHERE province='海南' GROUP BY year ORDER BY year;

-- 2) 批次口径唯一
SELECT batch_type, count(*) FROM admission_scores
WHERE province='海南' GROUP BY 1;                      -- 期望只有「本科普通批」

-- 3) 唯一键无重复（含跨年 code 变化）
SELECT year, school_name, group_number, count(*) c
FROM admission_scores WHERE province='海南'
GROUP BY 1,2,3 HAVING count(*)>1;

-- 4) 投档线不得低于当年批次线（批次线来自 src/config/batchLines.ts）
SELECT year, min(score) FROM admission_scores WHERE province='海南' GROUP BY 1;

-- 5) 一分一段单调性与总量（海南 2026 官方 70,398 人）
SELECT year, max(cumulative_count) FROM score_distribution
WHERE province='海南' GROUP BY 1;                      -- 偏差 >10% 即失败

-- 6) 跨表院校交集（专业分数覆盖率）
SELECT count(*) FROM (
  SELECT DISTINCT school_name FROM admission_scores WHERE province='海南' AND year=2025
  EXCEPT SELECT DISTINCT school_name FROM major_scores WHERE province='海南' AND year=2025
) t;                                                   -- 期望 ≤ 5% 院校数
```

**门槛建议**：任一断言失败 → 导入事务回滚，不发布；校验报告按 `data/audit/<date>.json` 留档（`data_audit.py --json`）。

### 6.2 缓存失效

现状（`src/services/cacheService.ts`）：

- 内存 + `localStorage` 双层，TTL **30 分钟**，key 为 `gaokao_cache:<prefix>:<args>`；
- 空数组不写缓存（设计正确）；
- 唯一手动失效手段是 `cacheService.invalidate('loadSchoolData', province)`，**没有任何地方在数据变更后调用**。

因此导入完成后，用户最长会看到 **30 分钟的旧数据**，且旧数据可能已持久化在 `localStorage`。建议：

1. **引入数据版本号**：新增只读视图 `data_meta(table_name, year, version, updated_at)`，导入流程末端 `UPDATE` 版本号；
2. **版本号进缓存键**：`loadSchoolData` 的 key 追加 `dataVersion`，导入即「逻辑失效」，无需广播；
3. **静态资源指纹**：若保留 `schoolData.ts`，由管道生成时写入 `DATA_VERSION` 常量，构建产物指纹随之变化，浏览器自然拉新；
4. **一次性清理**：导入完成后由运维脚本/发布步骤提示用户或调用 `cacheService.clearCache()`（清 `gaokao_cache:` 前缀），并在发布说明中注明；
5. **分级失效**：只补某一年时，仅失效 `admission_scores:<year>` 相关键，避免整站缓存雪崩。

---

## 7. 复现步骤与待验证项

### 复现

```bash
git clone <repo> && cd HNGK2026
python3 scripts/audit/data_audit.py            # 静态：19 FAIL / 7 WARN / 6 INFO
python3 scripts/audit/data_audit.py --json /tmp/audit.json
# 有凭据时
DATABASE_URL='postgresql://...' python3 scripts/audit/data_audit.py --db
```

### 本轮无法验证、需凭据后确认的项

| 项 | 原因 | 复核方式 |
| --- | --- | --- |
| 库内 `admission_scores` 各年真实行数 | 无 DB 凭据 | `--db` 的 G1 查询 |
| 库内 `batch_type` 实际取值 | 同上；SQL 显示 `本科批`，但实际库可能已被手工修正 | G2 |
| 库内 `score_distribution` 最终状态（SQL 与 py 脚本互相覆盖） | 同上 | G5 |
| 库内是否存在历史遗留的 3 位 `group_code` 行 | 同上 | G3 |
| `school_info` / `score_distribution` 究竟按哪份 DDL 建表 | `CREATE TABLE IF NOT EXISTS` 使先执行者生效；仓库内两份 DDL 字段不同（`school_code` PK vs `id` UUID；`category` 默认 `'全体'` vs `'普通类'`；一份缺 `count`/`min_rank`/`max_rank`） | G 系列 + `information_schema.columns` |
| 2026 原始官方文件 | 未纳入仓库，但已于 2026-12-16 联网核实可取（XLS，2,958 组） | 下载 XLS 后用 `importAdmissionScores2026.mjs --file ... --dry-run` 校验 |

---

## 8. 结论

1. **数据侧的核心风险不是「缺脚本」，而是「同一份数据有多个互相矛盾的版本」**：投档线 4 条入库路径、专业分数 6 份快照、一分一段 3 套数据、院校数 6 种口径、院校层次 2 套判定规则。
2. **最该先补的是 2026 投档线**（算法第一权重年，当前 0 行；官方 XLS 已发布，2,958 组可直接入库），其次是 2024 投档线漏导的 1,809 组（源数据已完整，重建导入物即可）与 2024–2026 的官方一分一段。
3. **批次线口径已经是干净的**（`batchLines.ts` 单一真源，数据下沿一致），本轮未发现第二份硬编码批次线，这一项可以视为已收敛。
4. 建议以「阶段 0 冻结入口 + 新增只读审计脚本进 CI」为最小起步：不碰业务代码与 RLS，就能让上述问题持续可见、可回归。
5. 唯一键与聚合键必须改用 `group_name`（含校区），否则补完 2026 数据后，「哈工大 / 威海 / 深圳」仍会被合并成一条——这是补数据之前就必须先修的口径。
