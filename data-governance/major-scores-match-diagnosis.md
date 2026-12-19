# 专业分数线 / 专业推荐「匹配不到数据」只读排查报告

> 范围：`major_scores`、`admission_scores` 的数据形态，前端 service / loader 的查询条件，院校与专业组匹配键。
> 方式：**只读**。使用前端构建产物中公开的 anon(publishable) key 直连 PostgREST 做 GET 查询，未使用 `service_role`，未做任何写操作、未改代码、未改数据结构。
> 关联证据：用户提供的两张结果页截图（电子科技大学 / 合肥工业大学，2026 有分、2025/2024 为 `-`、专业推荐 0 个）。
> 可复现：`data-governance/sql/diag_major_scores_match.sql`（单条只读 SELECT，SQL Editor 直接跑）。

---

## 0. 结论（TL;DR）

两张截图里的现象**不是**「库里没有 2023–2025 数据」，也**不是**年份字段格式或 `batch`/选科条件把历史过滤掉了：

- 库里数据齐全：`major_scores` 17,575 行（2023=5,687 / 2024=5,770 / 2025=6,118）；`admission_scores` 10,911 行（2023=2,966 / 2024=2,422 / 2025=2,565 / 2026=2,958）；年份为 `integer 2023..2026`，无空值、无字符串年份。
- 真正原因有两条，且**都能 100% 复现两张截图**：

1. **跨年聚合键口径冲突**：2026 入库时把「校区」写进了 `school_name`（如 `电子科技大学(沙河校区)`），而 2023–2025 同组行 `school_name` 是母体校名、校区只写在 `group_name` 里。前端用 `school_name + group_number` 做跨年聚合键（[supabaseDataLoader.ts#L116-L120](file:///workspace/HNGK2026-q60alo43/src/utils/supabaseDataLoader.ts#L116-L120)），于是 2026 的组和历年分数落在**两把不同的键**上；随后第二轮按 `group_name` 重排键时用 `result.set` **覆盖而非合并**（[#L60-L64](file:///workspace/HNGK2026-q60alo43/src/utils/supabaseDataLoader.ts#L60-L64)），历史分数被丢弃 → 卡片只剩 2026、2025/2024 显示 `-`。2026 这类行共 **49 行 / 18 所学校，49 个组全部拿不到任何历史年份**。
2. **专业推荐按「含校区的组名」精确匹配 `major_scores.school_name`**：`filterSchoolsAsync` 取 `extractSchoolName(result.name)`（`result.name` 是 `电子科技大学(沙河校区)(01)`）→ `ilike '%电子科技大学(沙河校区)%'`，而专业分表只有母体校名 `电子科技大学`（无校区粒度）→ **0 行** → 「暂无分专业录取数据」。实测：`%电子科技大学(沙河校区)%` = **0**，`%电子科技大学%` = 136；`%合肥工业大学(宣城校区)%` = **0**，`%合肥工业大学%` = 41。

另外必须纠正一个匹配键认知：页面展示的 `250301` / `117803` 是 `group_code`，**它每年重新编号、跨年会被别的学校复用**，不能作为任何跨年匹配键。

---

## 1. 只读实测数据（线上，anon 可读）

| 项 | 实测值 |
| --- | --- |
| `major_scores` 总行数 | 17,575（2023=5,687；2024=5,770；2025=6,118；**无 2026**） |
| `major_scores.province` | 100% `海南`（0 行为 `海南省`/`NULL`） |
| `major_scores.batch` | 100% `本科批`（17,575） |
| `admission_scores` 总行数 | 10,911（2023=2,966；2024=2,422；2025=2,565；2026=2,958） |
| `admission_scores.batch_type` | `本科普通批` 10,259；`本科批` 549；`本科批A段` 92；`本科提前批A段` 11 |
| `major_scores` 实际列 | `id, school_name, year, major_name, major_group, min_score, min_rank, person_count, batch, major_description, subject_requirement, province, level, nature, created_at, updated_at` |
| `major_scores` **缺列** | `school_code / avg_score / batch_line / batch_line_diff / source`（显式 select 会报 `42703`） |
| `major_scores.major_group` 为空 | 14,394 行（**81.9%**）；非空值形如 `专业组（01）` |
| `major_scores.subject_requirement` 含「专业组」前缀 | 2,810 行，形如 `专业组（02） - 必选物理` |
| `major_group` 与 `subject_requirement` 组号冲突 | 335 行同时含组号，其中 **149 行（44.5%）互相矛盾** |
| `major_scores.min_score` 为空 | 101 行 |
| `major_scores` 覆盖院校 | 689 家；2026 在招 937 家（按 `group_name` 归并） |
| 2026 在招组（复现前端键） | 2,958 组；同键有 2025 分的仅 **1,925 组（65.1%）**、有 2024 分的 **1,769 组（59.8%）** |
| 同键同年出现多条不同分数（互相覆盖） | 当前 `school_name` 键 **34 次**；改用 `group_name` 键后 **1 次** |
| 2026 组中按校名在 `major_scores` 无任何命中 | **844 组（28.5%）** |
| `MajorScorePage` 默认查询（year=2025, order min_score desc） | 13 页合计 **6,118 行** —— 页面本身能取满数据 |

> 说明：`MajorScorePage` 默认能正常出数据，说明不是「整表不可读 / RLS 拦截 / limit 截断」。故障集中在**跨年键**与**匹配键**。

---

## 2. 根因清单（按可能性 / 影响排序）

### R1（决定性）`admission_scores` 的 `school_name` 口径 2026 与历史不一致，前端跨年聚合键因此断裂

**现象**：2026 有分，2025/2024 为 `-`。

**证据（线上原样数据）**

```
电子科技大学  2026  group_code=236603  group_name=电子科技大学(03)              school_name=电子科技大学
电子科技大学  2025  group_code=236102  group_name=电子科技大学(02)              school_name=电子科技大学          score=745
电子科技大学  2025  group_code=249601  group_name=电子科技大学(沙河校区)(01)   school_name=电子科技大学          score=683
电子科技大学  2024  ...                 group_name=电子科技大学(沙河校区)(01)   school_name=电子科技大学          score=666
电子科技大学  2023  ...                 group_name=电子科技大学(沙河校区)(01)   school_name=电子科技大学          score=653
电子科技大学(沙河校区) 2026 group_code=250301 group_name=电子科技大学(沙河校区)(01) school_name=电子科技大学(沙河校区) score=679
```

- 2026：`school_name` = `电子科技大学(沙河校区)`；2023–2025：`school_name` = `电子科技大学`（校区只在 `group_name`）。
- 前端 `loadFromAdmissionScores` 的键是 `normalizeSchoolName(school_name)#groupNumber`：
  - 2026 → `电子科技大学(沙河校区)#(01)`
  - 2025/2024/2023 → `电子科技大学#(01)`
  → 两个不同的键，历史不落到 2026 组上。
- 聚合完还有第二道：`loadAndAggregateSchoolData` 按 `group_name` 再算一次键并 `result.set(key, item)`（[#L60-L64](file:///workspace/HNGK2026-q60alo43/src/utils/supabaseDataLoader.ts#L60-L64)）。这一轮两个 item 会算到同一把键，但 **`set` 是覆盖**，先到的那份（含历史或含 2026）被丢弃，而不是合并。
- 受影响规模：**2026 有 49 行 `school_name` 含括号（18 所学校），49 个组全部拿不到任何历史年份**。名单：`中国人民大学(苏州校区)、中国地质大学(北京/武汉)、中国石油大学(北京/华东)、中国石油大学(北京)克拉玛依校区、中国矿业大学(北京)、北京交通大学(威海校区)、北京师范大学(珠海校区)、华北电力大学(北京/保定)、厦门大学(马来西亚分校)、合肥工业大学(宣城校区)、哈尔滨工业大学(威海/深圳)、大连理工大学(盘锦校区)、电子科技大学(沙河校区)、西南大学(荣昌校区)`。

**同源副作用（更严重）**：历史行里校区也在 `group_name`，但 `school_name` 是母体，导致**不同校区同组号被压进同一把键**并互相覆盖。例如：

```
合肥工业大学#(02) 2025 → [673（宣城校区02）, 641（本部02）]   # 后写覆盖前写
合肥工业大学#(03) 2023 → [648（宣城03）, 642（本部03）]
```

**位置**：[supabaseDataLoader.ts#L116-L120](file:///workspace/HNGK2026-q60alo43/src/utils/supabaseDataLoader.ts#L116-L120)、[#L60-L64](file:///workspace/HNGK2026-q60alo43/src/utils/supabaseDataLoader.ts#L60-L64)；数据来自 `hainan_data_batch_*.sql`（2026 批次）与更早批次的口径差异。

**最小修复（代码，需与架构师一起评审）**

```diff
- const schoolKey = extractSchoolNameKey(score.school_name);
+ // 校区分校写在 group_name 里（2023–2025），2026 才写进 school_name；
+ // 统一取 group_name 归一后的院校基名，才能跨年接上历史。
+ const schoolKey = extractSchoolNameKey(score.group_name || score.school_name);
```

并把第二轮的覆盖改为合并（保留各年分数，最新年覆盖最新年）：

```diff
  const key = `${extractSchoolNameKey(item.name)}#${item.groupNumber || item.code}`;
- result.set(key, item);
+ const prev = result.get(key);
+ result.set(key, prev ? mergeGroupScore(prev, item) : item);
```

**影响范围**：只影响「哪一年的分数挂到哪个组」，不改 `filterSchoolsAsync`、不改冲稳保权重/阈值（[strategyConfig.ts](file:///workspace/HNGK2026-q60alo43/src/config/strategyConfig.ts) 不动）。但 `refScore` 的输入会变化 → 结果排序/档位可能变化，属于**业务口径变更**，必须与架构师并行结论交叉验证后再落。
**回滚**：纯前端改动，`git revert` 即可；无数据变更、无迁移。
**更稳的替代（推荐）**：走数据侧归一（见 §4），前端零改动。

---

### R2（决定性）专业推荐用「含校区的组名」匹配 `major_scores.school_name`，而专业分表没有校区粒度

**现象**：这两张卡「可报考专业推荐 共 0 个 / 该院校暂无分专业录取数据」。

**证据**

- 调用链：`filterSchoolsAsync` → `extractSchoolName(result.name)` → `getBySchoolAndProvince(schoolName, province)` → `ilike('school_name', '%...%')`
  （[volunteerUtils.ts#L1264-L1265](file:///workspace/HNGK2026-q60alo43/src/utils/volunteerUtils.ts#L1264-L1265)、[majorScoreService.ts#L78-L97](file:///workspace/HNGK2026-q60alo43/src/services/majorScoreService.ts#L78-L97)）
- `result.name` = `group_name` = `电子科技大学(沙河校区)(01)` → `extractSchoolName` 只剥尾部 `(01)` → `电子科技大学(沙河校区)`。
- 线上命中数：`school_name ILIKE '%电子科技大学(沙河校区)%'` = **0**；`'%合肥工业大学(宣城校区)%'` = **0**；母体校名分别有 136 / 41 行。
- 结构性原因：`major_scores` 全校名只有 6 个带括号（`中国地质大学(北京)`、`中国石油大学(北京/华东)`、`中国矿业大学(北京)`、`华北电力大学(北京/保定)`），**没有任何「XX(沙河校区)/(宣城校区)/(威海)」粒度**。

**最小修复（代码，建议放在 service 层，不动 `filterSchoolsAsync` 的判断逻辑）**

```diff
  // majorScoreService.getBySchoolAndProvince
- const { data, error } = await supabase.from('major_scores').select('*')
-   .ilike('school_name', buildSafeLikePattern(schoolName)) ...
+ let rows = await queryBySchool(schoolName);
+ // 校区/分校无专业分数据时，退到母体校名（去掉非数字括号后缀）
+ if (!rows?.length) {
+   const parent = schoolName.replace(/[（(][^）)]*[）)]\s*$/g, '').trim();
+   if (parent && parent !== schoolName) rows = await queryBySchool(parent);
+ }
```

**影响范围**：仅扩大专业列表的召回；不改变分数、不改变档位。建议同时在 `warnings` 里保留「该专业组暂无分专业数据，按母体院校参考」的提示（现有 `majorGroupFallback` 提示可复用）。
**回滚**：`git revert`。
**数据侧根治**：见 §4 的 `school_base` / 校区别名表。

---

### R3（高）`group_code` 跨年复用，不能当匹配键（页面正在展示它）

**证据（线上原样数据）**

```
group_code = 250301 → 2025 贵州中医药大学(01) score=611
                     → 2026 电子科技大学(沙河校区)(01) score=679
group_code = 117803 → 2026 合肥工业大学(宣城校区)(03) score=676
group_code = 105403 → 2023 安徽农业大学(03)  score=594
                     → 2026 合肥工业大学(03) score=614
```

- 表上的唯一约束只有 `(year, group_code)`（[supabase_admission_scores.sql#L23-L24](file:///workspace/HNGK2026-q60alo43/supabase_admission_scores.sql#L23-L24)），导入 SQL 也用 `ON CONFLICT (group_code, year)`（`hainan_data_batch_*.sql`）→ **只在年内唯一**。
- 结果页展示的 `院校专业组代码` 就是 `group_code`（`volunteer.code` = 最新年 `score.group_code`）。用它做任何跨年 join / 去重 / 排障都会被别校别年的组污染。

**结论**：排障与后续数据管道都必须用 `(year, 归一校名, group_number)`；`group_code` 只能作为**当年**的展示码。若要做跨年映射，需要显式映射表（§4）。
**影响范围**：目前仅展示层与排障口径；一旦有人按 code 写 join/回填，会直接写错数据。
**修复**：文档口径 + 后续新增 `admission_group_map(year, group_code, school_base, group_no, ...)` 并加 `UNIQUE(year, group_code)`；不改现有表结构即可先落地文档与校验。

---

### R4（高，口径问题）`group_number` 跨年重排：即使修好 R1，仍有相当比例的组「本来就没有同组历史」

- 2026 在招 2,958 组中，同键有 2025 分的 1,925 组（65.1%）；把 R1 修好后（改用 `group_name` 基名），49 个校区组里能补回 24 个，**仍有 25 个组历史年份确实不存在**（2026 组号扩容/重排，如 `华北电力大学(北京)(05..07)`、`哈尔滨工业大学(威海)(02..05)`、`中国地质大学(北京)(05..10)`）。改键后整体为：2026 组 2,958、有 2025 分 1,943 组（65.7%）、有 2024 分 1,789 组（60.5%），同键同年多值从 34 次降到 1 次。
- 这是**真实的学籍口径变化**，不是 bug：`2026 组号 ≠ 2025 组号`。

**建议**：UI 对「同组无历史」给出明确文案（现文案是「数据不完整」风险因子），并允许按**同一院校其他专业组**做参考线回退；是否回退属业务决策，本报告不擅自改。
**影响范围**：只影响展示与解释文案，不影响已有分数。
**回滚**：文案改动可独立回滚。

---

### R5（中）专业分表覆盖缺口：28.5% 的在招组没有任何专业分数

- `major_scores` 覆盖 689 所院校，2026 在招 937 所；按组算是 **844/2,958（28.5%）** 无专业数据（如 `沈阳农业大学`、`吉林工商学院`、`长春工程学院` 等）。
- 另有 837/2,114 个「有专业数据」的组，因 `major_group` 为空/组号对不上，**退回全校专业池**（`majorGroupFallback`），会出现「专业不在该组招生」的错配。
- **优化方向**：补齐采集；或把 `major_scores` 的组号补全（见 R7）；退回全校时在 UI 明确标注（现有 warning 已具备）。

---

### R6（中）表结构漂移：`MajorScorePage` 展示的列在线上不存在

- 页面表头有「平均分 / 批次线差」，接口 `MajorScore` 也声明了 `school_code/avg_score/batch_line/batch_line_diff`（[MajorScorePage.tsx#L13-L31](file:///workspace/HNGK2026-q60alo43/src/pages/MajorScorePage.tsx#L13-L31)），但线上表**没有这些列**（显式 select 报 `42703 column major_scores.school_code does not exist`）。
- 因为页面用 `select('*')`，不会报错，但「平均分 / 批次线差」永远 `-`、「院校代码」永远空 —— 很容易被误判成「没匹配到数据」。
- **修复**：二选一——数据侧补列并回填（`avg_score/batch_line/batch_line_diff/school_code`），或前端删掉这几列。**不要**做「前端 select 这些列」的改动，否则会直接 42703 报错。

---

### R7（中）专业分表内部质量问题（会持续污染组级匹配）

| 问题 | 规模 | 影响 |
| --- | --- | --- |
| `major_group` 为空 | 14,394 行 / 81.9% | 只能靠 `subject_requirement` 前缀兜底（[volunteerUtils.ts#L33-L39](file:///workspace/HNGK2026-q60alo43/src/utils/volunteerUtils.ts#L33-L39)） |
| `subject_requirement` 混入「专业组（NN） - 」前缀 | 2,810 行 | 选科要求与组号耦合在一个字段，选科匹配与组匹配都变脆 |
| 两者都含组号但互相矛盾 | 149 / 335（44.5%） | 说明采集时**列错位**（如 `四川农业大学 计算机科学与技术`：`major_group=专业组（01）` 但 `subject_requirement=专业组（02） - 必选物理`） |
| `min_score` 为空 | 101 行 | 会被 `if (!major.min_score) return false` 直接丢弃 |

**修复**：入库时拆列 + 正则清洗（`^专业组[（(](\d+)[）)]\s*-\s*` → `major_group_no`，余下为 `subject_rule`），并以 `(year, school_base, major_name, min_score)` 去重；一次性清洗脚本 + 校验（§4）。

---

### R8（低，但可稳定复现 0 行）专业分数线页的筛选项写死，与库内枚举不一致

`MajorScorePage` 的选项是硬编码（[#L59-L61](file:///workspace/HNGK2026-q60alo43/src/pages/MajorScorePage.tsx#L59-L61)），实测命中：

| 页面选项 | 线上命中数 | 结论 |
| --- | --- | --- |
| 省份 `天津` / `宁夏` / `其他` | 0 / 0 / 0 | 库内 100% `海南` |
| 批次 `本科提前批` | 0 | 库内 100% `本科批` |
| 选科 `物理必选` | **0**（库内是 `必选物理`） | 词序不一致，必然空 |
| 选科 `必选物理` | 2,988 | 正常 |

**修复**：选项改为从库里 `distinct` 生成（或至少把 `物理必选` 改成 `必选物理`、去掉无数据省份）。纯 UI，不动查询逻辑。

---

## 3. 查询层复核（未发现问题的部分，避免误判方向）

| 检查项 | 结论 |
| --- | --- |
| `select('*')` | 正常；但**显式 select 不存在的列**（如 `school_code`）会 `42703` |
| 年份条件 | `year` 是 `integer`，`.eq('year', 2025)` 正常；历史年份**在库里**（电子科大 2025=745/683、2024=740/666） |
| `province` | 全部 `海南`，`.eq('province','海南')` 正常；写 `海南省` 会 0 行 |
| `batch_type` 归一 | 前端已把 `本科批`/`本科普通批` 归一，正常；`本科批A段`/`本科提前批A段`（103 行）被有意丢弃，**与本次现象无关** |
| 分页 / limit | `fetchAllPages` 正常：`MajorScorePage` 默认查询 13 页取满 6,118 行；`order('min_score')` 非唯一列只影响翻页稳定性，不会 0 行 |
| RLS / 权限 | anon 可读到全量 17,575 行，排除 RLS 拦截 |
| 静态专业目录匹配 | `ALL_MAJORS` 62 个专业，57 个与库内 `major_name` 精确一致（91.9%），**不是**专业推荐为 0 的原因 |

---

## 4. 数据侧优化方案（按优先级）

1. **院校基名单一真源（解决 R1/R2 的根）**
   - `admission_scores`：新增 `school_base`（母体校名）与 `campus`（校区），由 `group_name` 解析；或提供生成列 + 索引。写入 2026 批次时强制把 `school_name` 统一为母体校名。
   - `major_scores`：新增同名 `school_base`，并建校区别名表 `school_alias(alias, school_base)`（如 `电子科技大学(沙河校区) → 电子科技大学`）。
   - 校验：`SELECT school_base, count(DISTINCT school_name) FROM admission_scores GROUP BY 1 HAVING count(DISTINCT school_name) > 1` 应为合理集（仅当确有同名多校区）。
2. **跨年组映射表**（解决 R3/R4）
   - `admission_group_map(year, group_code, school_base, campus, group_no, subject_requirement)`，`UNIQUE(year, group_code)`；跨年查询用 `(school_base, group_no)`，并以 `subject_requirement` 做二次校验；对不上时显式标记 `history_missing=true`，不要静默 `-`。
3. **专业分表列归一**（解决 R7）
   - `major_scores` 拆出 `group_no`、`subject_rule`；清洗 `专业组（NN） - ` 前缀；以 `(year, school_base, major_name, group_no, min_score)` 建唯一索引并体检重复。
4. **索引**（解决 `ilike '%x%'` 全表扫）
   - `CREATE INDEX ... ON major_scores (province, year)`、`(school_base)`、`(min_score)`；
   - `CREATE EXTENSION pg_trgm;` + `gin (school_name gin_trgm_ops)`、`gin (major_name gin_trgm_ops)`，让前后通配可走索引。
5. **批次/选科枚举单一真源**
   - 前端与导入脚本共用一份枚举（`本科批/本科普通批`、`必选物理/物+化(2科必选)`），禁止再出现 `物理必选`。
6. **导入后校验 + 缓存失效**
   - 每次导入后跑 `data-governance/sql/diag_major_scores_match.sql`，把「2026 组有历史比例」「校名匹配率」「组号冲突数」作为门禁指标；
   - 前端导入后调用 `cacheService.clearByPrefix('getBySchool')` / `invalidate('loadSchoolData', '海南')`（现为空结果不入缓存，但非空旧缓存仍有 30 分钟 TTL）。

---

## 5. 回归验证清单

1. `data-governance/sql/diag_major_scores_match.sql`：`3_key` 段「2026 组有 2025 分」应从 1,925 提升到 1,943；`4_campus` 段「49 组全无历史」应降到 25。
2. 结果页：`电子科技大学(沙河校区)(01)` 2026=679、2025 应出现 683、2024=666、2023=653；`合肥工业大学(宣城校区)(03)` 2026=676、2024 应出现 654（2025 该组确无数据）。
3. 专业推荐：上述两卡应从 0 个变为母体院校专业（并带「按母体院校参考」提示）。
4. 专业分数线页：默认查询仍应返回 6,118 行（2025）；选 `必选物理` 命中 2,988；`物理必选` 不再作为选项。
5. `npm run test -- --run`、`npm run build`、`npm run lint` 全绿；**不触碰** `filterSchoolsAsync` 的分数区间与 `strategyConfig` 权重。

---

## 6. 未做与边界

- 未使用 `service_role`、未做任何写操作、未改 RLS、未改志愿算法权重/阈值、未改 `filterSchoolsAsync` 行为。
- 根目录 `import_*.py`、`hainan_data_batch_*.sql` 仅只读核对，未修改。
- 本文所有「线上事实」由 anon 只读 GET 实测（2026-12-16）；如需在 SQL Editor 复核，请执行配套脚本。
