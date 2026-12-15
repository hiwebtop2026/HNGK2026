# 分页收编改造前基线（#3 admission_scores / #5 major_scores）

> 本轮状态：9 段 `while(true)` 分页**尚未收编**，仓库内没有 `fetchAllPages`。
> 本目录只采「改造前基线」，不写库、不使用 `service_role`、不打印凭据；
> 凭据只从环境变量读取。改造后按同一脚本复采即可 diff。

## 0. 结论摘要（先看）

### 0.1 ③ 合并门禁（评审确认）

| 项 | 判据 |
| --- | --- |
| 代码一致性 | `main` 与改造分支结果等价（同一输入、同一数据快照） |
| 分页/排序/计数 | 与 DB 的 Q1/Q3/Q6/Q7/Q9 一致：页数、末页行数、累计、id 序列、code 序列 md5 |
| 416 | `total > 0` 且 `total % 500 == 0` 时：`dataPages=N`、`requests=N+1`、`terminalStatus=416` **属成功终止**；**error 日志数量不作为失败判据** |
| 指标恒等式 | `M = A`、`G = M + D`、`K ≤ M`、`F ≤ M` |
| **不在 ③** | 2026/2024 数据完整性 → **D0**；`clearCache()` 漏清、部分结果缓存 30 分钟 → **P1** |

`admission.2026_raw_but_no_valid` 保留为 `DATA_DEFECT` / `WARN` 检查，供 D0 使用，不参与 ③ 硬失败。

已落地的可执行资产：

| 文件 | 作用 | 本轮是否执行 |
| --- | --- | --- |
| `baseline_metrics.sql` | 只读 SQL：逐年原始数、聚合组数、D/A、major 唯一键/漏行/排序稳定性 | **未执行**（无数据库凭据） |
| `baseline_fetch.mjs` | 只读 REST 采集：#3 code 列表、#5 每页日志、D/A 复算、边界自检、脱敏 manifest | 自检/静态模式已执行；真实采集**未执行**（无凭据） |
| `baseline_major_cache.test.ts` | mock 计数验证 #5「第二次调用零请求」与部分结果缓存缺陷 | **已执行 4/4 PASS**（`npm ci --ignore-scripts` 后） |
| `baseline/static/static-summary.json` | `src/data/schoolData.ts` 静态数据摘要 | 已执行 |

按严重程度排序的基线发现（仅记录，不改 RLS/算法/权重；标注归属）：

1. **[D0 / DATA_DEFECT]** **2026 静默清空风险**：`supabaseDataLoader.ts:201-224` 用「原始记录数 > 0」判定最近招生年。若 2026 有记录但没有一条「本科普通批 + 有效分数」，`latestAdmissionYear` 仍是 2026，随后所有专业组因 `score2026 = null` 被剔除，`A = 0`；而 178-193 的告警只看 `result.size`（G），G 由 2023-2025 撑起时不会告警，页面可能静默回退静态数据。该检查在脚本中为 `DATA_DEFECT` / `WARN`，**不作为 ③ 硬失败**。
2. **[P1]** **部分分页结果会被缓存 30 分钟**：两个服务出错都是 `break` 返回部分数组。
   - #5：非空部分数组被 `cacheService` 当成正常结果写入（`cacheService.ts:53-57, 133-136`），TTL 30 分钟（`:6`）。
   - #3：`loadSchoolData` 把聚合结果整体缓存（`supabaseDataLoader.ts:40-47`），某年请求中途失败时缓存的是部分专业组。
3. **[P1]** **`majorScoreService.clearCache()` 漏清 `getByProvince` / `getBySchoolAndProvince`**（`majorScoreService.ts:365-375`）。数据导入后即使调用 clearCache，海南全省专业数据仍可能旧缓存 30 分钟。
4. **[③ 契约]** **末页 416 是成功终止**：当 `total` 恰为 500 的整数倍，应用会多请求一页越界 Range；PostgREST 常返回 416，服务走 `error` 分支 `break`，因此会打 error(156/119) 后再打结束日志(173/137)，但数据是完整的。manifest 输出 `expectedTerminal416` / `terminal416Matched` / `terminalStatus`，字段名与 dev B5 对齐；**error 日志数量不作为失败判据**。
5. **[③ 指标]** **M = A**：`M` 取自 `loadFromAdmissionScores` 的返回值（`activeGroups.length`），因此 `M=A`、`G=M+D`、`K≤M`、`F≤M`；SQL 与脚本均按此校验。
6. **[数据对比]** **静态数据不可直接比**：`schoolData.ts` 共 5262 条，2024 非空仅 432 条，且没有 `score2026` 字段；`province` 是院校所在地、`region` 才是招生省份，与数据库 `province` 语义不同。

## 1. 范围、代码依据与口径

### 1.1 本轮两个采集对象

| 编号 | 服务方法 | 表 | 过滤 | 排序 | 页大小 | 出错行为 | 日志位置 | 调用链 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| #3 | `admissionScoreService.getByProvinceAndYear`（`admissionScoreService.ts:136-176`） | `admission_scores` | `province` + `year` | `id` 升序 | 500 | `break` 返回已收集部分 | error `:156`、结束 `:173`，**无每页日志** | `supabaseDataLoader.ts:57 → loadFromAdmissionScores:87` |
| #5 | `majorScoreService.getByProvince('海南')`（`majorScoreService.ts:99-141`） | `major_scores` | `province` | `id` 升序 | 500 | `break` 返回已收集部分 | error `:119`、每页 `:128`、结束 `:137` | `volunteerUtils.ts:774`（过滤逻辑内 `:798` 是 excluded 分支）、`HomePage.tsx:257`（`:237` 是 subject 分支） |

> 注：任务描述里的 `supabaseDataLoader:57`、`volunteerUtils:798`、`HomePage:237` 分别是调用链入口/分支所在行；真正发起服务调用的行是 `87`、`774`、`257`。本目录按真实调用行标注，避免改造后 grep 错位。

### 1.2 9 段 `while(true)` 清单（页大小顺序 500/500/500/500/500/1000/1000/500/500）

| # | 位置 | 方法 | 表 | 页大小 | 本轮 |
| --- | --- | --- | --- | --- | --- |
| 1 | `admissionScoreService.ts:62` | `getByYear` | `admission_scores` | 500 | 不采（非本轮 #3 入口） |
| 2 | `admissionScoreService.ts:101` | `getByProvince` | `admission_scores` | 500 | 不采 |
| 3 | `admissionScoreService.ts:143` | `getByProvinceAndYear` | `admission_scores` | 500 | **采** |
| 4 | `admissionScoreService.ts:204` | `getByScoreRange` | `admission_scores` | 500 | 不采 |
| 5 | `majorScoreService.ts:107` | `getByProvince` | `major_scores` | 500 | **采** |
| 6 | `majorScoreService.ts:172` | `getByScoreRange` | `major_scores` | 1000 | 不采 |
| 7 | `majorScoreService.ts:205` | `getByScoreRangeAndYear` | `major_scores` | 1000 | 不采 |
| 8 | `MajorScorePage.tsx:79` | `fetchData` | `major_scores` | 500 | 只做页面手工回归 |
| 9 | `MajorScorePage.tsx:143` | `fetchAllData` | `major_scores` | 500 | 只做页面手工回归 |

「每页 500」是 `.range(start, end)` 的页大小，末页可不满；`total` 恰为 500 整数倍时会多一次空页/416 请求。

### 1.3 聚合日志与精确公式（`src/utils/supabaseDataLoader.ts:72-225`）

| 符号 | 日志原文 | 代码含义 | 精确公式 | dev smoke B5 字段 |
| --- | --- | --- | --- | --- |
| M | `admission_scores表加载了 M 个院校专业组`（`:58`） | `admissionData.length`，即 `loadFromAdmissionScores` 的返回值 | **M = A**（返回的是 `activeGroups`） | `groups_active` |
| K | `合并后共有 K 个院校专业组`（`:66`） | 二次键去重后的 Map size | `normalizeSchoolName(item.name) + '#' + (item.groupNumber || item.code)` 去重 | `groups_rekeyed`（smoke 需补充；无则从明细复算） |
| G | `admission_scores聚合后专业组数`（`:195`） | 跨年合并 Map size | 有效行按 `normalizeSchoolName(school_name)#组号` 去重 | `groups_total` |
| D | `剔除X年未招生专业组: D 个`（`:217`） | 最近招生年无分数的组 | **D = G − A** | `groups_dropped`（= `groups_total - groups_active`） |
| A | `保留在招专业组: A 个`（`:217`） | 最近招生年有分数的组 | **A = M** | `groups_active` |
| F | `最近三年数据齐全的在招专业组`（`:222`） | 最近三年（≤latest 的最后 3 年）都有分数 | `recentYears.every(score !== null)` | `groups_full3y`（smoke 需补充；无则从明细复算） |

**对齐版本**：dev smoke **B5**（`item3-smoke` 交付包；改造后分支 HEAD `ffc3ef9f7c35e1496104d08ffa86bdaa64f599f7`）。B5 包内未单独写 B5 SQL 的 commit，本表按该包版本记录；本基线为 `60a5c85` + 本轮未提交的基线脚本修改，改造前 main 基线为 `3b35852`。

**B5 对齐注意**：B5 `baseline.sql` 已采用「组号不 trim」的新口径；但同包 `smoke.mjs::aggregateGroups`（约 `:362`）仍是 `String(r.group_number ?? '').trim() || ...`。若真实数据存在纯空白 `group_number`，`groups_total` 会与 B5 SQL 不一致，开发侧需同步修正后再作为 ③ 证据。本次只读基线以 B5 `baseline.sql` 为准。

**B5 416 字段**：当前 B5 包 `smoke.mjs` 未实现 `expectedTerminal416`，整数倍末页的 416 会被 `resp.error` 记为 `stoppedBy=error` 并可能判 FAIL；本基线 manifest 已输出 `expectedTerminal416` / `terminal416Matched` / `terminalStatus`，开发 smoke 需按这三个字段名补齐后再对齐。

恒等式：`G = M + D`，`A = M`，`K ≤ M`，`F ≤ M`。

dev smoke 最小契约：`groups_total` 必须是**剔除前**的 G，`groups_active` 必须是 A=M；D 由 `groups_total - groups_active` 派生。若 smoke 的 `groups_total` 实际是二次键后的值，应改名为 `groups_rekeyed`（对应 K），并新增 `groups_before_rekey` 对应 G。K/F 暂未输出时，③ 只强制 `groups_total` / `groups_active`，K/F 从明细复算并在报告中标注。

精确语义（按代码顺序）：

1. 逐年调用 `getByProvinceAndYear(province, year)`，年份顺序 `2023 → 2024 → 2025 → 2026`（`ADMISSION_YEARS`，`examYearConfig.ts:29`）。
2. 丢弃 `!school_name || !score`（含 `score = 0`）、`province` 不匹配的行。
3. 批次只放行 `本科普通批` 与别名 `本科批`（trim 后精确匹配）；其余计入 unknown 并忽略。
4. 组号 `group_number || group_name.match(/\(\d+\)/)?.[0] || ''`（只认半角括号；**不 trim**，空白组号原样保留）。
5. 合并键 `normalizeSchoolName(school_name) + '#' + 组号`；`normalizeSchoolName` 删除所有半角/全角数字括号并 trim（`src/lib/schoolName.ts`）。
6. 同键跨年：分数按年写入；元数据（code/name/groupNumber）只在「年份更大」时更新。**同一年内后行覆盖分数、但不覆盖元数据**（首行保留 code/name）。
7. `latestYear` = 2023-2026 中 `scores.length > 0` 的最大年；全 0 回退 2025。
8. `A` = 在 `latestYear` 有分数的组；`D` = 其余。
9. K 的元数据取 `latestYear` 内**按 id 升序的第一行**（因为同年后续行不再更新元数据）。

SQL Q4 与脚本复算的差异（必须在报告中标注）：

* SQL 假定「全量加载无错误」；应用分页中途出错会返回部分数据，SQL 看不到。
* SQL 不能感知 30 分钟缓存；`baseline_fetch.mjs` 每次都是未缓存的真实全量请求。
* SQL 用 `DISTINCT ON (app_key) ... ORDER BY app_key, id` 复现「latest 年第一行」；若线上 `id` 非唯一/非稳定排序，K 只能是近似。
* `group_number` 半角/全角、`group_code` 跨年漂移会改变 G/D；Q11/Q12 专门量化。

## 2. 交付物

```
data-governance/p5-pagination/
├── baseline_metrics.sql                 # Q0-Q12 只读 SQL
├── baseline_fetch.mjs                   # 只读 REST 采集 + 自检 + 脱敏 manifest
├── baseline_major_cache.test.ts         # #5 缓存闭包 mock 计数（改造前行为锁定）
├── README.md                            # 本文件
└── baseline/static/static-summary.json  # 已生成的静态数据摘要
```

脚本产物（真实采集时生成）：

> 采集产物默认写到 `runs/` 或 `baseline/pre|post/`，体积较大且是数据快照，**不要提交**；仅 `baseline/static/static-summary.json` 作为无凭据可复现的参考保留。

| 文件 | 内容 | 对应需求 |
| --- | --- | --- |
| `codes-<year>.txt` | #3 每年按 id 升序的全量 `group_code`（含重复，逐行） | 2）code 列表基线 |
| `admission-<year>.jsonl` | #3 每年原始行（用于复算 D/A 与事后核查） | 1）2） |
| `admission-pagination.json` | #3 每年 rows/pages/requests/terminalStatus/校验 | 1）6） |
| `admission-console-log-preview.txt` | 与 loader 日志逐行对应的预期日志（M/K/G/D/A/F） | 1） |
| `active-codes.txt` / `active-codes-sorted.txt` | 聚合后在招组的 code（结果页展示口径） | 2） |
| `dropped-groups.jsonl` | D 的明细（键、code、name、各年分数） | 1） |
| `major-page-log.json` | #5 每页 page/rows/cumulative/firstId/lastId | 3） |
| `major-console-log-preview.txt` | #5 每页(128)+结束(137) 的预期日志序列 | 3） |
| `major-summary.json` | #5 总行数、逐年、候选键重复、字段缺失 | 1） |
| `manifest.json` / `summary.md` | 脱敏结果与校验状态 | 7） |
| `sha256sums.txt` | 产物校验和 | 7） |

## 3. 执行步骤

### 3.1 无凭据即可执行（本轮已跑）

```bash
cd /workspace/HNGK2026-gshdbuh6

# 1) 分页边界自检（内存 fixture，不触网、不改库）
node data-governance/p5-pagination/baseline_fetch.mjs --self-test

# 2) 静态数据摘要（已生成 baseline/static/static-summary.json）
node data-governance/p5-pagination/baseline_fetch.mjs \
  --static-only \
  --out data-governance/p5-pagination/baseline/static
```

预期：自检 9 个用例全部 `PASS`；静态摘要 `entries=5262`、`uniqueNormalizedSchools=959`、非空年份计数 `2023=2681 / 2024=432 / 2025=2391 / 2026=0`。

### 3.2 只读 SQL

1. 打开 Supabase Dashboard → SQL Editor（或 `psql`，只读角色优先）。
2. 粘贴 `baseline_metrics.sql` 整段执行；若编辑器只回显最后一个结果，按 Q0-Q12 逐段执行（每段都是 `SELECT`）。
3. 每个结果集导出 CSV，文件名带 Q 编号（如 `q1_admission_raw_by_year.csv`）。
4. 不要用 `service_role` 执行；不需要写权限。

> `BEGIN TRANSACTION READ ONLY; ... ROLLBACK;` 若被编辑器拒绝，删除首尾两行即可，所有查询本身只读。

### 3.3 真实基线采集（需要 anon 凭据）

凭据只从环境变量读取（三种前缀任一组；脚本**不会**读取 `SUPABASE_SERVICE_ROLE_KEY`）：

```bash
export VITE_SUPABASE_URL='https://<ref>.supabase.co'
export VITE_SUPABASE_ANON_KEY='<anon-key>'

node data-governance/p5-pagination/baseline_fetch.mjs \
  --target both \
  --province 海南 \
  --page-size 500 \
  --years 2023,2024,2025,2026 \
  --out data-governance/p5-pagination/baseline/pre
```

只想复采其中一个：

```bash
node .../baseline_fetch.mjs --target admission --out .../baseline/pre-admission
node .../baseline_fetch.mjs --target major     --out .../baseline/pre-major
```

检查 `manifest.json`：

* `status = PASS` 才能作为 diff 基线；`WARN` 需人工确认（常见原因：2026 未入库、`Content-Range` 缺 total）；`FAIL` 不得使用。
* `endpoint` 只记录 `***.supabase.co`、`keyRole=anon`、`keyFingerprintSha256_12`，不含 URL/密钥原文。
* `writesPerformed = 0`，脚本只发 `GET /rest/v1`。
* 脚本遇到 4xx/5xx/网络错误会中止并写 `run-failed.json`，**不会**落一份“部分数据当基线”；应用侧 `break` 返回部分的行为用 3.5 的阻断请求观测。
* 416 契约：`total > 0` 且 `total % 500 == 0` 时，`dataPages=N`、`requests=N+1`、`terminalStatus=416` 属**成功终止**。manifest 提供 `expectedTerminal416` / `terminalStatus` / `terminal416Matched`；**error 日志数量不作为失败判据**。
* 数据完整性（2026/2024）不在 ③ 判定：相关检查标为 `DATA_DEFECT` / `WARN`，归 D0。

### 3.4 #5 缓存闭包与部分失败（mock 计数）

```bash
npm ci
npx vitest run data-governance/p5-pagination/baseline_major_cache.test.ts
```

4 条用例覆盖：

1. 501 行 = 500 + 1，两次 `.range` 调用；第二次调用零新增请求。
2. 空结果不缓存，两次调用各发一次请求。
3. 第 2 页出错返回 500 行部分数据，且部分结果被缓存、不重试（改造前缺陷，P1）。
4. `clearCache()` 后仍命中 `getByProvince` 旧缓存（改造前缺口，P1）。

> **本轮已执行**：`npm ci --ignore-scripts --no-audit --no-fund` 后 `npx vitest run data-governance/p5-pagination/baseline_major_cache.test.ts`，4/4 PASS。第 3/4 条断言记录的是改造前 P1 缺陷，不进入 ③ 门禁；改造后应更新断言。

#3 的同类缓存闭包已有测试：`src/utils/supabaseDataLoader.test.ts:66-74`（首次 4 次调用，二次不再增加）。

### 3.5 运行时日志观测（不写代码）

1. 在 `.env.local` 配置 `VITE_SUPABASE_URL` / `VITE_SUPABASE_ANON_KEY`（anon，勿用 service_role），`npm run dev`。
2. DevTools Console 过滤 `[DEBUG][majorScoreService]` 与 `[DEBUG][admissionScoreService]`，Network 过滤 `major_scores` / `admission_scores`。
3. 首次触发（首页选择“专业偏好”后生成方案，走 `volunteerUtils.ts:773-774`）：
   - #5 预期：页面 1..N 的 `:128` 行 + 最后 `:137` 行；N = `ceil(total/500)`；Network 请求数 = N（`total % 500 != 0`）或 N+1（整数倍，末页 416/空页）。
   - #3 预期：4 条 `获取海南<year>年投档分数线完成`（`:173`）+ `admission_scores <year>年原始记录数`（`:94`）+ M/K/G/D/A/F。
4. 30 分钟内再次触发同一调用：Console 不再出现对应 `[DEBUG]` 行，Network 无新增请求 → 缓存闭包成立。
5. `localStorage.clear()`（或 `cacheService.clear()`）后再触发：请求恢复。
6. 验证部分失败：Network 右键 `major_scores` 请求 → Block request URL，清缓存后再触发：
   - 预期：`:119` error + `:137` 结束（总记录数为 0 或部分）；表格显示空态/部分数据，不白屏；
   - 注意随后 30 分钟内可能一直读部分缓存（发现 2）。
7. 验证末页 416：找 `total` 恰为 500 整数倍的省份/年份；预期 `dataPages=N`、`requests=N+1`、`terminalStatus=416`，总记录数完整，**error 日志数量不计入失败判据**。开发侧 smoke 按 manifest 的 `expectedTerminal416` 对齐，不要求“零 error 日志”。

### 3.6 方案专业推荐一致性

1. 固定输入（海南、同一分数/选科/专业偏好）生成方案，记录 ResultPage 的 `code/name/tier/refScore/admissionProbability/matchedMajors` 数量与 tier 分布。
2. 同一输入再生成一次：列表应逐项一致（顺序、tier、概率、匹配专业数）。
3. 清缓存后再生成：应与第 1 次一致，证明缓存不改变结果。
4. 导出 Excel 两次，比较行数与关键列；预期一致。
5. 未选择/未排除专业时，`volunteerUtils.ts:773` 不应调用 `getByProvince`；Network 不应出现 `major_scores` 全省分页请求。

### 3.7 #8/#9（MajorScorePage 两处分页）手工回归清单

> #8 = `fetchData`（`MajorScorePage.tsx:69-131`），#9 = `fetchAllData`（`:133-181`）。不是独立数据检查项，按页面行为回归。

| 场景 | 操作 | 预期 | 失败判据 |
| --- | --- | --- | --- |
| 空筛选总行数 | 省份/批次/选科/院校名都留空，年份默认 2025 | 表格“共 N 条记录”与 SQL Q7（year=2025, 海南？见下）一致 | N=0 但 SQL>0；或表格行数与 N 不一致 |
| 年份切换 | 2023 / 2024 / 2025 | 每次 N 与 Q7 对应年一致 | 切换后仍显示旧年份/旧行数 |
| 批次切换 | 全部 / 本科批 / 本科提前批 | 行数按 `batch =` 精确匹配 SQL | 批次筛选无效或行数不符 |
| 选科切换 | 全部 / 不限 / 物理必选 / 物+化(2科必选) / 必选物理 | 行数按 `subject_requirement ilike '%值%'` 匹配 | 选科条件未生效 |
| 省份切换 | 全部 / 海南 / 天津 / 宁夏 / 其他 | 行数按 `province =` 匹配 SQL | 省份串数据 |
| 加载全部 | 点击“查看全部” | 总行数 = `major_scores` 全表（不按年份）；排序 `school_name asc, year desc, min_score desc`；无重复/漏行 | 行数少于 SQL 总数；排序错乱 |
| 断网/错 URL | DevTools Offline，或把 `VITE_SUPABASE_URL` 改成错误地址后重启 | 表格空态“未找到相关数据”，不白屏、不卡加载 | 白屏/未捕获异常/一直转圈 |
| 分页边界 | 选 `total % 500 == 0` 的筛选组合 | 多一次空页/416 请求但行数完整 | 行数少 500 的整数倍 |
| 输入特殊字符 | 院校名输入 `%`、`_`、空格、中文括号 | 不报错，按转义后的 LIKE 查询 | 500 错误/通配符注入 |
| 加载状态 | 任一查询 | 结束后 spinner 消失 | loading 卡死 |

> 注意：`MajorScorePage` 默认 `selectedYear=2025` 且 `useEffect` 在挂载时自动查询；省份留空表示**全部省份**，而 SQL Q7 只统计 `province='海南'`。做“空筛选总行数”时应把省份选为海南，或改用全表 SQL 口径并在报告中注明。

### 3.8 改造后复采与 diff

数据可能每天变化，先区分「代码差异」和「数据差异」：

* **同一数据快照对比（推荐）**：改造前先跑本目录采集；改造后用同一 URL/key 复采。若两次采集之间数据未变，直接 diff；若数据变了，用 `git worktree` 在改造前 commit 上再跑一次当前数据，形成同数据对比：

```bash
git worktree add -b baseline-pre /tmp/hngk-pre <改造前commit>
(cd /tmp/hngk-pre && node data-governance/p5-pagination/baseline_fetch.mjs \
  --target both --out /tmp/baseline-pre)
git worktree remove /tmp/hngk-pre
git branch -D baseline-pre
```

* **逐字节对比**：

```bash
# #3 每年 code 序列（顺序敏感）
diff -u pre/codes-2023.txt post/codes-2023.txt
diff -u pre/codes-2024.txt post/codes-2024.txt
diff -u pre/codes-2025.txt post/codes-2025.txt
diff -u pre/codes-2026.txt post/codes-2026.txt

# #5 每页日志序列（页数、每页行数、累计）
diff -u pre/major-console-log-preview.txt post/major-console-log-preview.txt

# 指标与校验
diff -u pre/summary.md post/summary.md
```

预期：`codes-*.txt` 完全一致；`major-console-log-preview.txt` 完全一致；`summary.md` 仅 `runId/startedAt/finishedAt` 不同。若出现行数差异，先看 `manifest.checks` 与 Q1/Q3/Q7，再判断是数据变化还是分页收编回归。

## 4. 预期结果与失败判据（SQL 逐条）

> 下表 Q1/Q3/Q4/Q5/Q7/Q10 的“失败判据”属于 **D0 数据完整性**；③ 合并门禁不以行数/存在性判失败，只看 Q6/Q7/Q9 与脚本的分页、排序、计数一致性。

| Q | 目的 | 预期 | 失败判据 |
| --- | --- | --- | --- |
| Q0 | 列/索引/省份取值存在性 | 依赖列齐全；admission 有 `(year, group_code)` 唯一索引；`province` 取值只有 `海南` | 缺 `province`/`id`/`group_number`/`batch_type`；或出现 `海南省`/空白/NULL → 停止，先核对 schema 与省份口径 |
| Q1 | admission 逐年原始数 | 2023-2025 > 0；2026 允许 0 | **[D0]** 2023-2025 为 0；或有大量 null/0 分/空校名未解释 |
| Q2 | 批次分布 | canonical 占绝大多数；unknown 为 0 或有明确来源 | canonical=0 且 rows>0；unknown 跨年大量存在 |
| Q3 | 逐年应用键组数 | groups ≤ valid_rows ≤ raw_rows；dup_key_rows 可解释 | groups > valid_rows；dup_key_rows 大量且未记录；**[D0]** 2026 raw>0 但 valid=0 |
| Q4 | G/M/D/A/K/F | `G=M+D`、`A=M`、`K≤M`、`F≤M` | `K>M`；D<0；**[D0]** `2026 raw>0 且 A=0` |
| Q5 | latestYear 判定 | latest = 有记录最大年；全 0 回退 2025 | **[D0]** 2026 有记录但 Q3 2026 valid=0（静默清空风险） |
| Q6 | #3 code 序列 md5 | code_rows=Q1.raw_rows；md5=脚本 `codeSeqMd5` | 行数/md5 不一致 → 排序/过滤/分页口径不同（③） |
| Q7 | major 逐年总览 | id 唯一；年份覆盖 2023-2025（或 2026） | distinct_ids<raw_rows（③）；**[D0]** 某年 0；必填字段大量缺失 |
| Q8 | major 候选唯一键 | duplicate_rows 记录基线；top 50 可解释 | 候选键不成立；同键 min_score 冲突无法解释（D0） |
| Q9 | admission id 唯一性 | total=distinct_ids；null_ids=0 | 任一不满足 → order by id 分页不可用（③） |
| Q10 | 院校覆盖缺口 | 缺口可解释（当年无专业数据等） | **[D0]** 主流本科院校大面积缺失 → major 导入不完整 |
| Q11 | group_number 格式 | 各年主格式稳定；other=0 | 相邻年份格式漂移 → 跨年键不可比，D 可能是假停招（D0） |
| Q12 | group_code 跨年漂移 | 少量可解释 | 大面积漂移 → 不能用 code 做跨年合并（D0） |

脚本侧全局判据（③）：

* 缺 URL/anon key → 退出码 3，不产生基线。
* HTTP 401/403 → RLS/密钥问题；404 → 表不存在；退出码 2。
* 分页过程中 `Content-Range` 总行数变化 → 并发写入，基线不成立（退出码 2）。
* 跨页 id 重复或 null → `no_duplicate_ids` / `no_null_ids` FAIL。
* `dataPages != ceil(total/500)`、`last_page_rows` 越界、`cumulative != total`、`request_count` 不符 → FAIL。
* `total > 0 && total % 500 == 0`：`expectedTerminal416=true`，`requests=expectedPages+1`，`terminalStatus=416` 属成功终止；**error 日志数量不作为失败判据**。
* `order_monotonic_by_id` 失败是 WARN（文本 id 大小写/排序规则可能不同），需人工确认。
* `K>M`、`G≠M+D` → FAIL。

数据缺陷（D0，仅 WARN，不进入 ③）：

* 2023/2024/2025 任一年 `rawRows = 0`；2026 为 0 或 `2026 raw>0 且 valid=0`。
* `major_scores` 总行数为 0。
* 上述检查均带 `category=DATA_DEFECT`、`level=warn`，在 `manifest.checks` 中保留给 D0 汇总。

### 4.1 PGlite 口径复核（已执行）

- 版本：`@electric-sql/pglite@0.6.3`；仅本地 WASM Postgres，不连 Supabase、不替代 RLS/PostgREST 授权验证。
- 全文件语法/兼容性：在空 schema 上整段执行 `baseline_metrics.sql`（含 `BEGIN ... READ ONLY`/`ROLLBACK`）返回 `SQL_EXEC_OK`；只证明 SQL 可解析执行，不代表真实数据结果。
- Fixture：10 行 admission，覆盖 `group_number` 空串/NULL/纯空白、半角/全角学校括号、`group_name` 多个数字括号、`提前批`、`score=0`、2024/2025 跨年、2026 无效行。
- 结果：`key_check PASS (10/10)`；`js_metrics = sql_metrics = {latestYear:2025, G:5, M:3, D:2, A:3, K:3, F:1}`。
- 旧/新口径差异：对 `group_number=' '`、`group_name='乙大学（02）'` 的行，旧写法 `nullif(btrim(group_number),'')` 得到 `''`，新写法得到 `' '`，与 JS truthy 语义一致；若真实数据存在纯空白组号，旧 SQL 会改变 G/M/D。
- 残差：JS `.trim()` 会去 Unicode 空白（含 U+3000），B5 SQL 的 `btrim(..., E' \t\n\r\f\v')` 不含 U+3000；本基线按 B5 口径，真实数据是否发生用 B5-2 的 `*_padded` 诊断。
- 未覆盖：Supabase 的 anon/RLS、PostgREST 416、`Content-Range` 分页行为；这些仍需 3.3/3.5 的真实凭据执行。

## 5. 边界覆盖（不改库）

| 用例 | 构造方式 | dataPages | requests | 末页行数 |
| --- | --- | --- | --- | --- |
| total=0 | `--self-test` fixture 0；或 `--province __none__`（只读） | 0 | 1 | 0 |
| 刚好一页 | fixture 1/499/500；或选 Q1 中 ≤500 行的年份，页 500 | 1 | 1（<500）或 2（=500，含空页/416） | 1..500 |
| 一页+1 | fixture 501 → 500+1 | 2 | 2 | 1 |
| 末页不满 | fixture 1234 → 500+500+234；或正常采集中 `total%500!=0` | 3 | 3 | 234 |
| 整页整数倍 | fixture 1000 → 500+500+空页/416 | 2 | 3 | 500 |

补充：

* 这些构造只用于验证分页循环，**不作为基线**；`--province __none__` 会让 admission 的年份检查变成 `DATA_DEFECT/WARN`，不会 FAIL，但仍建议加 `--target major` 或只看 major 侧。
* 不要用 `--page-size > 1000` 做“一页装下”实验：Supabase 默认 `db-max-rows=1000` 会静默截断，循环会误判为短页。脚本已限制 `1..1000`。
* 数据库侧构造“一页+1”需要 `pageSize = total - 1` 且 `≤1000`；admission/major 大表通常不满足，因此以 `--self-test` 的 501 fixture 为准。
* 所有构造均为内存 fixture 或只读 `GET`，不执行 `INSERT/UPDATE/DELETE/TRUNCATE`。

## 6. 与 `src/data` 静态数据对比

已生成：`baseline/static/static-summary.json`。复现命令见 3.1。

| 指标 | 数据库基线 | `src/data/schoolData.ts` | 可比性 |
| --- | --- | --- | --- |
| 条目数 | `A`（在招专业组，待采） | 5262（跨年专业组快照，其中 6 条三年分数全空） | **不可直接比**：DB A 过滤了批次与最近年在招；静态含停招组 |
| 院校数 | `distinctSchools`（Q4/脚本） | 959（归一后） | **近似可比**：归一规则一致，但时间快照不同 |
| 年份覆盖 | 2023-2026（行存在） | 2023=2681、2024=432、2025=2391、2026 无字段 | **不可比**：静态 2024 仅 432 条非空，且无 2026 |
| `score2026` | 可能有 | 字段不存在 | **不可比** |
| 批次口径 | 有 `batch_type` | 无 `batch_type` | **不可比** |
| `province` 语义 | 招生省份（海南） | 院校所在地；招生省份看 `region` | **不可比** |
| 记录粒度 | 专业组 × 年 | 专业组合并快照 | **不可比** |

结论：静态数据只能作为「年份覆盖/院校数量级」的旁证，不能用来校验 DB 的 D/A 或分页完整性。

## 7. 脱敏结果模板

真实采集后，`manifest.json` 已经按下列结构落盘；手工填报告时只允许填这些字段，禁止出现 URL、key、project ref、数据库密码。

```json
{
  "runId": "<UTC 时间戳>",
  "status": "PASS | WARN | FAIL",
  "gitCommit": "<short sha>",
  "endpoint": {
    "hostMasked": "***.supabase.co",
    "keyRole": "anon",
    "keyFingerprintSha256_12": "<12 位十六进制>"
  },
  "readOnly": true,
  "writesPerformed": 0,
  "province": "海南",
  "pageSize": 500,
  "contract": {
    "mergeGate": "main 与分支等价 + 分页/排序/计数与 DB 一致",
    "dataIntegrity": "2026/2024 数据完整性归 D0；③ 标记 DATA_DEFECT/WARN",
    "terminal416": {
      "rule": "total>0 且 total%pageSize==0 时 dataPages=N、requests=N+1、terminalStatus=416 属成功终止",
      "errorLogCountIsFailure": false
    },
    "metrics": "M=A; G=M+D; K<=M; F<=M"
  },
  "admission": {
    "perYear": {
      "2023": {
        "rawRows": "<Q1>",
        "validRows": "<Q3>",
        "groups": "<Q3>",
        "dupKeyRows": "<Q3>",
        "dataPages": "<ceil(raw/500)>",
        "requests": "<dataPages 或 dataPages+1>",
        "terminalStatus": "200 | 206 | 416 | null（末页不满时无额外请求）",
        "expectedTerminal416": "<total>0 且 total%500==0>",
        "terminal416Matched": "<terminalStatus==416>",
        "codeSeqMd5": "<Q6 / 脚本>"
      },
      "2024": {},
      "2025": {},
      "2026": {}
    },
    "aggregation": {
      "latestYear": "<Q5>",
      "groupsTotalG": "<Q4>",
      "activeGroupsM": "<Q4>",
      "droppedGroupsD": "<Q4>",
      "activeGroupsA": "<Q4>",
      "rekeyedGroupsK": "<Q4>",
      "fullHistoryGroupsF": "<Q4>",
      "distinctSchools": "<Q4/脚本>"
    }
  },
  "major": {
    "totalRows": "<Q7 / Q9>",
    "dataPages": "<ceil(total/500)>",
    "requests": "<dataPages 或 dataPages+1>",
    "terminalStatus": "200 | 206 | 416 | null（末页不满时无额外请求）",
    "expectedTerminal416": "<total>0 且 total%500==0>",
    "terminal416Matched": "<terminalStatus==416>",
    "candidateDuplicateRows": "<Q8>",
    "missingSchoolsByYear": "<Q10>"
  },
  "checks": [
    { "id": "admission.G_equals_M_plus_D", "pass": true },
    { "id": "major.cumulative_equals_total", "pass": true },
    { "id": "admission.2026_raw_but_no_valid", "pass": true, "level": "warn", "category": "DATA_DEFECT" }
  ],
  "failures": []
}
```

日志序列模板（#5，`total` 非 500 整数倍）：

```
[DEBUG][majorScoreService] 获取海南数据 - 页面1: 500条, 累计500条
...
[DEBUG][majorScoreService] 获取海南数据 - 页面N: <1..500>条, 累计<total>条
[DEBUG][majorScoreService] 获取海南数据完成，总记录数: <total>
```

若 `total % 500 == 0`，在最后一条每页日志与结束日志之间会出现一次越界 Range 请求；`terminalStatus=416` 属成功终止，`expectedTerminal416=true`。**error 日志数量不作为失败判据**；只有 `cumulative < total` 或结束日志总记录数小于 `total` 才说明真的失败。

## 8. 未执行项清单

| 项 | 状态 | 原因 | 执行方式 |
| --- | --- | --- | --- |
| `baseline_metrics.sql` Q0-Q12 | **未执行** | 环境无数据库凭据、无 `psql` | 3.2 |
| `baseline_fetch.mjs --target both` | **未执行** | `VITE_SUPABASE_URL` / `VITE_SUPABASE_ANON_KEY` 均未设置 | 3.3 |
| `baseline_major_cache.test.ts` | **已执行** | `npm ci` 后 4/4 PASS | 3.4 |
| #8/#9 页面手工回归 | **未执行** | 需要浏览器与 Supabase 配置 | 3.7 |
| 运行时缓存/日志观测 | **未执行** | 同上 | 3.5 |
| `--self-test` | **已执行** | 无依赖 | 3.1，9/9 PASS |
| `--static-only` | **已执行** | 本地文件可读 | 3.1，已产出 static-summary.json |

本轮没有修改任何 `src/`、RLS、志愿算法或权重；没有创建 `fetchAllPages`；没有写库。

## 9. 复现命令速查

```bash
# 语法与自检
node --check data-governance/p5-pagination/baseline_fetch.mjs
node data-governance/p5-pagination/baseline_fetch.mjs --self-test

# 静态摘要
node data-governance/p5-pagination/baseline_fetch.mjs \
  --static-only --out data-governance/p5-pagination/baseline/static

# 缓存闭包（需 npm ci）
npx vitest run data-governance/p5-pagination/baseline_major_cache.test.ts

# 真实基线（需 anon 凭据）
node data-governance/p5-pagination/baseline_fetch.mjs \
  --target both --out data-governance/p5-pagination/baseline/pre

# 改造后复采
node data-governance/p5-pagination/baseline_fetch.mjs \
  --target both --out data-governance/p5-pagination/baseline/post

# diff
diff -u baseline/pre/codes-2025.txt baseline/post/codes-2025.txt
diff -u baseline/pre/major-console-log-preview.txt baseline/post/major-console-log-preview.txt
diff -u baseline/pre/summary.md baseline/post/summary.md
```
