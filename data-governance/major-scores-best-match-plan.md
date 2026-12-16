# 最佳匹配优化方案（投档线 4 年 + 专业分 3 年）

> 前置结论见 [major-scores-match-diagnosis.md](file:///workspace/HNGK2026-q60alo43/data-governance/major-scores-match-diagnosis.md)（R1–R7）。
> 本文只做方案设计：**不写库、不用 `service_role`、不改 RLS、不改志愿算法权重/阈值、不改 `filterSchoolsAsync`**。
> 文中 DDL 均为**草案**，需评审后在迁移中落地；所有数字为 2026-12-16 用 anon 只读实测。

---

## 0. 既定事实（方案的设计前提）

| 数据 | 覆盖 | 实测 |
| --- | --- | --- |
| 各院校最低投档分 `admission_scores` | **2023–2026（4 年）** | 10,911 行：2023=2,966 / 2024=2,422 / 2025=2,565 / 2026=2,958 |
| 专业分数线 `major_scores` | **2023–2025（3 年）**，2026 暂缺 | 17,575 行：2023=5,687 / 2024=5,770 / 2025=6,118；`year=2026` **0 行** |
| 专业分覆盖院校 | 689 家 | A 口径：2026 在招 937（并集 954）→ 缺 **317**；B 口径：四年在招 998 → 缺 **343** |
| 专业分组级数据 | **仅 2023 完整** | 组号可解析：2023=5,631 行 / 2024=0 / 2025=25 行（`major_group` 非空仅 13） |
| 2026 组覆盖专业分 | 分母 2,958 | 校级命中 2,114（71.5%）；**2023 组级 1,289（43.6%）**；2024/2025 组级 0/1；无数据 844 |
| 2026 在招组 | 2,958 组 | 同键有 2025 分 1,925（65.1%）、有 2024 分 1,769（59.8%） |
| 校区行口径漂移 | 2026 独有 | **49 行 / 18 所学校**把校区写进 `school_name`，49 组全部丢失历史 |
| 专业分表脏数据 | — | `major_group` 空 81.9%；组号冲突 149/335；`min_score` 空 101；2026 缺列 5 个 |

**核心设计约束**：产品口径是「用最近 3 年专业分参考 2026 在招专业组」，但**只有 2023 有组级数据**，2024/2025 只能校级。因此 2026 缺专业分**不是异常**，而是**常态**——方案必须在“2026 无专业分”时给出正确语义（参考 2025，并明示年份），且 2026 补入后**无需改前端**即可自动切换。

---

## 1. 目标与验收总览

| 指标 | 现状 | 目标 | 对应阶段 |
| --- | --- | --- | --- |
| 校区组「假 `-`」数（2026 有分、25/24 年空） | 49 组 × 2 年 | **0** | P0 |
| 校区组专业推荐 0 个 | 49 组 | **0** | P0 |
| 专业推荐整体 0 个组 | 844（28.5%） | ≤ 819（27.7%，仅剩真缺口）→ 补采集后 ≤ 3% | P0 / P2 |
| **2025 组号回填（P0）** | 25 / 6,118 行可解析 | 自动唯一 **74.8%**（架构师口径 72.5%）、歧义 17.8% 人工核、无候选 7.4% | **P0** |
| 2026 组有 2025 同键历史 | 1,925（65.1%） | ≥ 1,943（65.7%），且同键同年多值 34 → **1** | P0 |
| 专业分数线页稳定 0 行筛选组合 | 5 组（天津/宁夏/其他/本科提前批/物理必选） | **0** | P0 |
| 表结构漂移列 | 5 个（`school_code/avg_score/batch_line/batch_line_diff/source`） | 0（补列或删展示） | P1 |
| 组号冲突 / 空 `major_group` | 149 / 81.9% | 0 / <20% | P2 |
| 2026 专业分缺失时的“错误展示”（空 `-`、空白年份） | 存在 | **0**，统一显示「参考 2025 年」 | P0 |

---

## 2. 匹配优先级阶梯（三链共用，UI 必须可解释）

统一用 `school_base`（母体校名）+ `campus` + `group_no` + `year` 四个维度，**禁止使用 `group_code` 做跨年键**（R3：`250301` 2025 是贵州中医药大学、2026 是电子科技大学(沙河校区)）。

| 级别 | 规则 | 可用年份 | 现状组数 | UI 文案（必须显示） |
| --- | --- | --- | --- | --- |
| **L1 组级·精确** | `school_base + campus + group_no + year` | **仅 2023** | **1,289（43.6%）** | 无额外提示（默认） |
| **L2 组级·母体** | `school_base + group_no + year`（忽略 campus） | 仅 2023 | 含在 L1 内 | 「按母体院校同名专业组参考」 |
| **L3 校级** | `school_base + year`（忽略组号） | 2024 / 2025 只能到这一级 | **825（27.9%）** | 「2024/2025 专业分无组号，按该校专业池参考」 |
| **L4 母体校回退** | 校区名无数据 → 母体校专业池 | 全部年份 | 25 个校区组 | 「按母体院校 `{school_base}` 专业池参考，可能与本组招生专业不一致」 |
| **L5 无数据** | 无任何命中 | — | **844（28.5%）** | 「该校暂无分专业录取数据（2026 专业分未采集/该校未覆盖）」，**不显示空 `-`** |

**年份语义（2026 专业分缺失时）**：
- 每个专业条目必须带 `reference_year = max(year)`（当前恒为 2023–2025 之一），卡片标题显示「专业分参考年份：2025（2026 暂无）」。
- 2026 补入后 `reference_year` 自动变 2026，**前端零改动**。
- 投档线仍展示 2026/2025/2024 三年（4 年数据中取最近三年），空年显示「—（无该年数据）」而非裸 `-`，并在 tooltip 说明「该年同组未招生/未入库」。
- **2023 是唯一组级完整年**；2024/2025 不得假设有组号（2024 可解析 0 行、2025 仅 25 行）。

**禁止项**：L4 及以下**不得**用字符串相似度自动映射。实测未命中校名做 0.82 阈值模糊匹配会产生大量错配（如 `海南医科大学 → 南方医科大学`、`南阳理工学院 → 闽南理工学院`）。别名只能进人工维护的 `school_alias` 表。

---

## 3. 三条匹配链的方案

### 3.1 跨年投档聚合（R1 / R3）

**现状**：`school_name + group_number` 做键（[supabaseDataLoader.ts#L116-L120](file:///workspace/HNGK2026-q60alo43/src/utils/supabaseDataLoader.ts#L116-L120)），第二轮 `result.set` 覆盖（[#L60-L64](file:///workspace/HNGK2026-q60alo43/src/utils/supabaseDataLoader.ts#L60-L64)）。

| | 方案 | 内容 | 影响面 | 回滚 |
| --- | --- | --- | --- | --- |
| **数据侧根治（推荐）** | P1：`admission_scores` 增 `school_base/campus/group_no` 归一列 + `admission_group_map` 映射表；前端键改读归一列 | 前端不再猜名字，键稳定；2026 补数据只需补映射表 | 只影响“哪年分数挂哪个组”；`refScore` 输入变化需回归 | 迁移回滚 = 删列/删表；前端 revert |
| **前端最小修复（先上）** | P0：键改 `extractSchoolNameKey(score.group_name \|\| score.school_name)`，第二轮由 `set` 改**合并**（保留各年） | 一行键 + 合并函数；实测历史命中 1,925 → 1,943，同键同年多值 34 → 1 | 同上；**会改变部分院校 refScore**，需与架构师口径交叉验证后合并 | `git revert`，无数据变更 |

**推荐顺序**：先 P0 前端最小修复止血（当天可验证），P1 数据归一并行推进；P1 上线后 P0 的“猜名字”逻辑下线。

**验收 SQL**：见 `verify_group_mapping.sql` 的 `map`（同键命中/多值）、`campus`（校区组）、`major_group_cov`（组级/校级）三段（目标见 §1）。

---

### 3.2 专业推荐匹配（R2）

**现状**：`extractSchoolName(group_name)` → `ilike('%含校区全名%')` → 校区组必然 0（[volunteerUtils.ts#L1264-L1265](file:///workspace/HNGK2026-q60alo43/src/utils/volunteerUtils.ts#L1264-L1265)）。

| | 方案 | 内容 | 影响面 | 回滚 |
| --- | --- | --- | --- | --- |
| **数据侧根治（推荐）** | P1：`major_scores` 增 `school_base/campus`（**`school_name` 原列保留不动**），建 `school_alias(alias, school_base, campus)`；新增 `v_major_scores_norm` 视图供前端查询 | 校区 → 母体自动归并，L3 成为常规路径而非补丁；历史行零改写 | 专业召回扩大；不改分数、不改档位 | 删列/删表；`DROP VIEW`；`school_name` 未动，天然可回 |
| **前端最小修复（先上）** | P0：`majorScoreService` 在 0 行时，用“去掉末尾非数字括号”的母体名重查一次，并在返回结果加 `match_level: 'parent_school'` | 仅 service 层，`filterSchoolsAsync` 判断逻辑不动；实测可补 25 组 | 只是把 L5 变 L3；UI 需展示提示 | `git revert` |

**2026 缺失语义**：`majorScoreService` 返回 `{ rows, referenceYear, matchLevel }`；ResultPage 标题渲染「专业分参考年份：{referenceYear}（2026 暂无）」；专业条目只显示其真实年份分数，**不渲染 2026 空值**。

**推荐顺序**：P0 前端补丁 + P0 年份语义一起上；P1 归一后保留 `matchLevel` 字段用于观测，删除母体名猜测。

**验收**：校区组 0 专业 → 0；专业推荐 0 个组 ≤ 819；`matchLevel=parent_school` 的卡片必须带提示（抽样 20 张人工核对）。
**跨年边界（架构师口径）**：R2 的跨年组级映射**只以 2023 组结构为准**（2023 是唯一组级完整年）；2024/2025 组号缺失，一律按 `school_base` 校级匹配。2025 组号回填（P0）完成后才评估纳入组级。

---

### 3.3 专业分数线页（R5 / R7）

| | 方案 | 内容 | 影响面 | 回滚 |
| --- | --- | --- | --- | --- |
| **数据侧根治（推荐）** | P1：`major_scores` 补列 `school_code/avg_score/batch_line/batch_line_diff`（`batch_line` 从 [batchLines.ts](file:///workspace/HNGK2026-q60alo43/src/config/batchLines.ts) 口径回填；`batch_line_diff = min_score - batch_line`）；`source` 补导入批次 | 页面 4 列有真实值；口径可审计 | 数据量 17,575 行，可分批回填；不改前端 | `ALTER TABLE ... DROP COLUMN`；回填有备份批次表 |
| | 备选（若短期不回填） | P0：前端删掉「平均分/批次线差」两列 + `MajorSchoolModal` 的 `school_code`，并把表头改为「最低位次/录取人数/选科要求」 | 纯 UI，最快消除“看起来没数据” | `git revert` |
| **前端最小修复** | P0：筛选枚举数据化——省份/批次/选科从 `v_major_scores_facets`（或一次 `distinct` 查询）取；至少先把 `物理必选` 改 `必选物理`、删掉无数据省份 | 消除 5 个稳定 0 行组合 | 纯 UI + 只读聚合查询 | `git revert` |

**2026 缺失语义**：`MajorScorePage` 年份下拉保持 2023–2025，并在页头注明「专业分覆盖 2023–2025；2026 专业分待补，投档线已到 2026」。2026 数据入库后，年份下拉改为从 `max(year)` 动态生成，**无需改页面**。

---

## 4. 字段 / 迁移草案（评审用，未执行）

### 4.1 归一列与别名表（P1）

> **硬约束（架构师已定）**：只**新增**列并回填，`school_name` 原列**保持不动**（不原地改写、不做 `UPDATE ... SET school_name = ...`）；前端改读视图/新增列，随时可回退。
> `admission_group_map` 主键按 `(year, group_code)`，列包含 `school_base / campus / group_no / subject_rule`；`campus` 只作为映射辅助列，不参与主键（同一 group_code 年内唯一）。

```sql
-- 1) 院校别名（人工维护，禁止自动模糊写入）
CREATE TABLE IF NOT EXISTS public.school_alias (
  alias       text PRIMARY KEY,          -- 如 '电子科技大学(沙河校区)' / '中国地质大学(武汉)'
  school_base text NOT NULL,             -- 如 '电子科技大学' / '中国地质大学'
  campus      text,                      -- 如 '沙河校区' / '武汉'
  note        text,
  updated_at  timestamptz DEFAULT now()
);

-- 2) 投档表归一列（可空，回填后可设 NOT NULL）
ALTER TABLE public.admission_scores
  ADD COLUMN IF NOT EXISTS school_base text,
  ADD COLUMN IF NOT EXISTS campus      text,
  ADD COLUMN IF NOT EXISTS group_no    text;

-- 3) 专业分表归一列
ALTER TABLE public.major_scores
  ADD COLUMN IF NOT EXISTS school_base text,
  ADD COLUMN IF NOT EXISTS group_no    text,
  ADD COLUMN IF NOT EXISTS subject_rule text;   -- 从 subject_requirement 拆出的纯选科要求

-- 4) 跨年映射表（以 group_code 为“当年键”，绝不跨年 join）
CREATE TABLE IF NOT EXISTS public.admission_group_map (
  year             smallint NOT NULL,
  group_code       text     NOT NULL,
  school_base      text     NOT NULL,
  campus           text,
  group_no         text     NOT NULL,
  subject_requirement text,
  PRIMARY KEY (year, group_code)
);
CREATE INDEX IF NOT EXISTS idx_agm_base_no ON public.admission_group_map (school_base, group_no, year);
```

### 4.2 幂等导入契约（为 2026 专业分留入口）

```sql
-- 自然键唯一：同一 (年, 校基名, 专业, 组号, 分数) 只允许一行
CREATE UNIQUE INDEX IF NOT EXISTS ux_major_scores_natural
  ON public.major_scores (year, school_base, major_name, group_no, min_score);

-- 导入脚本统一写法（示例）
-- INSERT ... ON CONFLICT (year, school_base, major_name, group_no, min_score) DO UPDATE
--   SET min_rank = EXCLUDED.min_rank, person_count = EXCLUDED.person_count, updated_at = now();
```

> 注意：线上当前**无任何唯一约束**，直接建唯一索引前必须先跑重复体检（§5 `dup_natural_key`），否则迁移会失败。

### 4.3 索引（P2）

```sql
CREATE INDEX IF NOT EXISTS idx_major_province_year ON public.major_scores (province, year);
CREATE INDEX IF NOT EXISTS idx_major_school_base   ON public.major_scores (school_base);
CREATE INDEX IF NOT EXISTS idx_major_min_score     ON public.major_scores (min_score);
CREATE EXTENSION IF NOT EXISTS pg_trgm;
CREATE INDEX IF NOT EXISTS idx_major_school_trgm ON public.major_scores USING gin (school_name gin_trgm_ops);
CREATE INDEX IF NOT EXISTS idx_major_name_trgm   ON public.major_scores USING gin (major_name gin_trgm_ops);
```

### 4.4 只读视图（前端过渡期可直接用）

```sql
CREATE OR REPLACE VIEW public.v_major_scores_norm AS
SELECT id, year, school_name,
       COALESCE(school_base, regexp_replace(school_name, '\s*[（(][^）)]*[）)]\s*$', '')) AS school_base,
       group_no, subject_rule, major_name, min_score, min_rank, person_count, batch, province
FROM public.major_scores;

CREATE OR REPLACE VIEW public.v_major_latest_year AS
SELECT max(year)::int AS reference_year FROM public.major_scores;
```

---

## 5. 验收 SQL（只读，anon 可跑）

配套文件：[verify_group_mapping.sql](file:///workspace/HNGK2026-q60alo43/data-governance/sql/verify_group_mapping.sql)（单条只读 SELECT，输出 `section / item / value`，与 §5 目标逐项对照）。

| metric | 现状 | 目标 | 判定 |
| --- | --- | --- | --- |
| `hist_2025_ratio`（2026 组有 2025 同键分比例） | 65.1% | ≥ 65.7% | P0 |
| `key_collision`（同键同年多值） | 34 | ≤ 1 | P0 |
| `campus_lost_history`（校区组全无历史） | 49 | 0 | P0 |
| `major_zero_groups`（有专业分的组为 0） | 2,958-2,114=844 | ≤ 819 | P0 |
| `page_zero_filter_combos` | 5 | 0 | P0 |
| `dup_natural_key`（自然键重复组） | 未测 | 0（建唯一索引前必须为 0） | P1 |
| `schema_drift_cols` | 5 | 0 | P1 |
| `group_no_conflict` | 149 | 0 | P2 |
| `major_group_null_ratio` | 81.9% | <20% | P2 |
| `missing_schools`（2026 在招无专业分校数） | 318 | ≤ 50 | P2（补采集） |
| `ref_year`（专业分最新年） | 2025 | 2025 或 2026（自动） | 幂等入口验证 |

---

## 6. 分阶段落地

### P0（止血，1–2 天，纯前端 + 只读校验 + 2025 组号回填）
1. R1 键修复 + 合并（`supabaseDataLoader`）——**需架构师确认 refScore 口径变化**。
2. R2 母体校回退（`majorScoreService`）+ `referenceYear/matchLevel` 字段；**R2 跨年只认 2023 组结构，2024/2025 走校级**。
3. 2026 缺失语义：结果页「专业分参考年份：2025（2026 暂无）」；空年显示「—（无该年数据）」。
4. 专业分数线页枚举修正（`必选物理`、删无数据省份/批次；或数据化）。
5. **2025 组号回填（P0）**：按「校 + 选科」自动唯一匹配 74.8%（架构师口径 72.5%），歧义 17.8% 出人工核清单，无候选 7.4% 标记缺失；**只加列回填，不改 `school_name`**。回填后才允许把 2025 纳入组级；否则 2025 一律校级。
6. **验收**：跑 `verify_group_mapping.sql`；`major_group_cov` 2023 组级 ≥ 1,280、2024/2025 组级不上升（0/1）；`npm run test -- --run`、`build`、`lint` 全绿；抽 20 张卡片人工核对文案。
7. **影响面**：结果页部分院校 `refScore` 变化（校区/同名多校区），排序可能微调；**不改** `filterSchoolsAsync` 区间、不改 `strategyConfig` 权重。

### P1（数据归一，3–5 天）
1. `school_alias` + 归一列 + `admission_group_map` 迁移（先回填、后设 NOT NULL）。
2. `major_scores` 拆 `group_no/subject_rule`，清洗「专业组（NN） - 」前缀。
3. 前端键/查询切到归一列与视图；P0 的“猜名字”与母体回退逻辑下线（保留 `matchLevel` 观测）。
4. 表结构漂移：补 4 列 + `source`，`batch_line` 取 [batchLines.ts](file:///workspace/HNGK2026-q60alo43/src/config/batchLines.ts) 单一真源；或按备选方案删展示。
5. **验收**：`dup_natural_key=0` 后建唯一索引；`hist_2025_ratio` 不回退；`schema_drift_cols=0`；`cacheService` 导入后失效验证。

### P2（补采集与质量，独立阶段，1–2 周，**不阻塞 P0/P1**）
1. 2026 专业分延迟补采（详见 §9：幂等 upsert + 增量 + 覆盖率验收 + 文件模板）。
2. 补无专业分院校：A 口径（2026 在招，并集 954）**317 所**；B 口径（四年在招 998）**343 所**；优先 985/211 与海南本地院校。
3. 清洗 `major_group`（目标 <20% 空）、组号冲突归零、`min_score` 空行标注原因而不是丢弃。
4. `pg_trgm` 索引 + 前后通配查询性能验证。
5. **验收**：`missing_schools ≤ 50`；`ref_year` 自动切 2026；专业推荐 0 个组 ≤ 3%；查询 P95 不劣化。

---

## 7. 风险与不做项

**风险**
1. **R1 改变 `refScore`**：校区组/同名多校区会拿到不同历史分，结果页排序可能变化。必须与架构师的并行结论交叉验证，并跑 87 个单测 + 结果页抽样；异常可 `git revert` 立即回滚。
2. **自动模糊映射危险**：实测 50 个模糊候选里大量是不同学校（`海南医科大学 → 南方医科大学`、`南阳理工学院 → 闽南理工学院`）。别名表只允许人工维护。
3. **`group_number` 跨年重排不可消除**：离线映射实测仅 52.0% 四年连续、23.8% 组三年无对应（见 [离线映射报告](file:///workspace/HNGK2026-q60alo43/data-governance/offline-group-mapping-report-2023-2026.md)），只能降级到 L3/L4 并明示。
4. **唯一索引建立失败**：线上无约束且存在重复，必须先体检再建；2026 缺年可用 `WHERE year >= 2026` 的部分唯一索引先落地。
5. **缓存**：空结果不入缓存，但非空旧值有 30 分钟 TTL；导入后必须显式 `invalidate`，否则“补了数据仍看不到”。

**不做项**
- P0/P1 **不承担** 2026 专业分采集；补采是 P2 独立阶段，触发条件见 §9。
- 不引入后端服务/定时任务；不扩展多省份。
- 不改 RLS、不改 `filterSchoolsAsync` 的分数区间、不改 `strategyConfig` 权重/阈值、不改 `batchLines` 口径（479/480）。
- 不改根目录 `import_*.py` 与 `hainan_data_batch_*.sql`（一次性产物，只读）。

---

## 8. 复现与证据

- 只读探测：anon(publishable) key 直连 PostgREST GET，未用 `service_role`；关键数值见 §0。
- 诊断脚本：[diag_major_scores_match.sql](file:///workspace/HNGK2026-q60alo43/data-governance/sql/diag_major_scores_match.sql)（8 段 40+ 指标）。
- 验收脚本：[verify_group_mapping.sql](file:///workspace/HNGK2026-q60alo43/data-governance/sql/verify_group_mapping.sql)（映射/覆盖/分母/缺列，单条只读）。
- 映射验证脚本：[verify_group_mapping.sql](file:///workspace/HNGK2026-q60alo43/data-governance/sql/verify_group_mapping.sql)（宽松/严格键、校区组明细、覆盖率、缺列核实）。
- 离线映射报告（2023–2026，含 18 所校区校 / 49 组明细 / 703 组无法映射清单）：[offline-group-mapping-report-2023-2026.md](file:///workspace/HNGK2026-q60alo43/data-governance/offline-group-mapping-report-2023-2026.md)。
- 截图对应关系：`250301` = 电子科技大学(沙河校区)(01) 2026=679、2025=683（应显示）、2024=666；`117803` = 合肥工业大学(宣城校区)(03) 2026=676、2024=654（2025 该组确实无数据，应显示「—（无该年数据）」）。

---

## 9. 延迟补采阶段（2026 专业分，P2，可独立执行）

> **用户口径**：2026 各专业分数线后续采集到后再补导入。本阶段**不阻塞 P0/P1**，任何人不得以"等 2026 专业分"为由推迟止血与归一。

### 9.1 触发条件与责任边界

| 项 | 约定 |
| --- | --- |
| 触发条件 | ①2026 专业分采集完成并通过字段模板校验；②P1 的 `group_no/subject_rule` 拆分已上线（否则补入即脏）；③架构师确认迁移窗口 |
| 数据工程师 | 采集、清洗、幂等入库、导入后跑验收 SQL、输出覆盖率与 0 行清单 |
| 开发工程师 | `referenceYear` 展示、缓存失效钩子、年份下拉动态化（均为 P0 已交付，补采时无需改代码） |
| 架构师 | 覆盖率阈值、是否允许 L3/L4 降级展示、迁移窗口审批 |
| 不阻塞 | P0 止血与 P1 归一按原计划推进；本阶段失败不影响线上 |

### 9.2 幂等 upsert 与增量策略

```sql
-- 1) 先给 2026 建部分唯一索引（历史重复不阻塞；2026 当前 0 行，可安全创建）
CREATE UNIQUE INDEX IF NOT EXISTS ux_major_scores_2026
  ON public.major_scores (year, school_base, campus, group_no, major_name, subject_rule)
  WHERE year >= 2026;

-- 2) 人工修正保护位 + 批次溯源
ALTER TABLE public.major_scores
  ADD COLUMN IF NOT EXISTS manual_override boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS import_batch_id uuid,
  ADD COLUMN IF NOT EXISTS source_url text,
  ADD COLUMN IF NOT EXISTS collected_at timestamptz;

-- 3) 导入批次表（可审计、可回滚）
CREATE TABLE IF NOT EXISTS public.data_import_batches (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  dataset text NOT NULL,            -- 'major_scores'
  data_year smallint NOT NULL,      -- 2026
  started_at timestamptz DEFAULT now(),
  finished_at timestamptz,
  row_count integer,
  checksum text,
  note text
);
```

**upsert 语义（保证重复导入不产生重复、不覆盖人工修正）**

```sql
INSERT INTO public.major_scores (year, school_base, campus, group_no, subject_rule, major_name,
                                 min_score, min_rank, person_count, batch, province, source_url, import_batch_id)
VALUES (...)
ON CONFLICT (year, school_base, campus, group_no, major_name, subject_rule)
  WHERE year >= 2026
DO UPDATE SET
  min_score    = EXCLUDED.min_score,
  min_rank     = EXCLUDED.min_rank,
  person_count = EXCLUDED.person_count,
  import_batch_id = EXCLUDED.import_batch_id,
  updated_at   = now()
WHERE public.major_scores.manual_override = false;   -- 人工改过的一律不动
```

- **增量策略**：只处理 `year=2026` 且自然键不存在的行；已存在且 `manual_override=false` 时按“来源批次更新更晚”覆盖；`manual_override=true` 跳过并计数上报。
- **不产生重复**：靠部分唯一索引；导入脚本先 `SELECT` 比对自然键，再分批 upsert（每批 ≤500）。
- **可回滚**：按 `import_batch_id` 删除本批 `manual_override=false` 的行；批次表记录 `checksum` 与 `row_count`。

### 9.3 空表/缺年如何表达（不写占位行）

- **不插入**“2026 专业分未知”的占位行；缺年由查询层表达：
  ```sql
  CREATE OR REPLACE VIEW public.v_major_scores_coverage AS
  SELECT g.year AS admission_year,
         COALESCE(m.year, 0) AS major_year,      -- 0 = 该年无专业分
         g.school_base, g.campus, g.group_no,
         count(m.id) AS major_rows
  FROM public.admission_group_map g
  LEFT JOIN public.major_scores m
    ON m.school_base = g.school_base AND COALESCE(m.campus,'') = COALESCE(g.campus,'')
   AND m.group_no = g.group_no AND m.year = g.year
  GROUP BY 1, 2, 3, 4, 5;
  ```
- 前端只依赖 `reference_year = max(major_scores.year)`，当前为 2025；2026 入库后自动变 2026。
- 展示约定：`2026 专业分待补，参考 2025`；不再出现裸 `-`。

### 9.4 补采验收入口（两个分母口径必须同时标注）

| 指标 | 基线（2026-12-16） | 首期目标（待架构师确认） |
| --- | --- | --- |
| **A 口径分母**：2026 在招院校（并集 954） | 937（并集 954） | 不变 |
| A 口径缺专业分院校 | **317** | ≤ 60 |
| **B 口径分母**：2023–2026 四年在招院校 | 998 | 不变 |
| B 口径缺专业分院校 | **343** | ≤ 80 |
| 分母：2026 在招组 | 2,958 | 2,958 |
| 校级命中（L1+L2+L3） | 2,114（71.5%） | ≥ 85% |
| **2023 组级命中（唯一组级年）** | **1,289（43.6%）** | ≥ 70%（补采后以 2026 组级为主） |
| 2024 / 2025 组级命中 | 0 / 1 | 不要求（2025 靠组号回填，2024 保持校级） |
| 0 行组 | 844（28.5%） | ≤ 12%，且全部有明确文案 |
| `major_group` 缺失率（2026 新数据） | — | < 5% |
| 组号/选科错位 | — | 0（导入前强校验） |
| `min_score` 空值率 | — | < 1%，且标注原因 |
| 重复自然键 | — | 0 |

> 318/317 与 346/343 的差异来源：校名变体（上海体育大学/学院、合肥大学/学院）与校区口径。**以 `verify_group_mapping.sql` 的 `denominator` 段输出为准逐所对账，文档不手写名单。**

**0 行组清单**与**`major_group` 缺失/错位清单**：由 §9.6 的校验 SQL 输出，直接作为补采任务单。

### 9.5 补采文件字段模板（JSON Lines / CSV 二选一）

| 字段 | 必填 | 说明 |
| --- | --- | --- |
| `year` | ✓ | 固定 `2026` |
| `school_name` | ✓ | 原始校名，保留校区（如 `电子科技大学(沙河校区)`） |
| `school_base` | ✓ | 母体校名（由别名表/规则生成，需人工抽检） |
| `campus` | — | 校区，如 `沙河校区`；无则空 |
| `group_name` | ✓ | 原始专业组名（如 `电子科技大学(沙河校区)(01)`） |
| `group_no` | ✓ | 组号，如 `01`（从 `group_name` 解析，**禁止空**） |
| `major_group_raw` | — | 原始 `major_group`（如 `专业组（01）`），用于对账 |
| `subject_requirement_raw` | ✓ | 原始选科串（如 `专业组（02） - 必选物理`） |
| `subject_rule` | ✓ | 清洗后选科（`必选物理` / `物+化(2科必选)` / `不限`） |
| `major_name` | ✓ | 专业名 |
| `min_score` / `min_rank` / `person_count` | ✓ | 数值，禁止空；缺失则不入库并进异常清单 |
| `batch` | ✓ | 固定 `本科批` |
| `province` | ✓ | 固定 `海南` |
| `source_url` / `collected_at` | ✓ | 溯源 |

**入库前强校验（脚本侧）**：`year=2026`、`province=海南`、`group_no` 非空且与 `group_name` 一致、`subject_rule` 不在禁止值（如 `物理必选`）、`min_score` 在 0–900、自然键批内不重复、`school_base` 命中别名表或已人工确认。

### 9.6 入库后校验 SQL（只读）

```sql
-- 1) 覆盖率和 0 行组
WITH g26 AS (
  SELECT DISTINCT school_base, COALESCE(campus,'') campus, group_no
  FROM public.admission_scores
  WHERE year = 2026 AND province = '海南'
    AND btrim(batch_type) IN ('本科批','本科普通批')
)
SELECT count(*) AS groups_2026,
       count(*) FILTER (WHERE EXISTS (
         SELECT 1 FROM public.major_scores m
          WHERE m.year = 2026 AND m.school_base = g26.school_base
            AND COALESCE(m.campus,'') = g26.campus AND m.group_no = g26.group_no
       )) AS covered,
       round(100.0 * count(*) FILTER (WHERE EXISTS (
         SELECT 1 FROM public.major_scores m
          WHERE m.year = 2026 AND m.school_base = g26.school_base
            AND COALESCE(m.campus,'') = g26.campus AND m.group_no = g26.group_no
       )) / count(*), 1) AS coverage_pct
FROM g26;

-- 2) major_group 缺失 / 组号错位
SELECT count(*) FILTER (WHERE group_no IS NULL OR group_no = '') AS missing_group_no,
       count(*) FILTER (WHERE subject_rule IS NULL OR subject_rule = '') AS missing_subject_rule,
       count(*) FILTER (WHERE subject_rule LIKE '%专业组%') AS polluted_subject_rule,
       count(*) AS total
FROM public.major_scores WHERE year = 2026;

-- 3) 重复 / 人工修正保护
SELECT count(*) AS dup_keys FROM (
  SELECT year, school_base, campus, group_no, major_name, subject_rule
  FROM public.major_scores WHERE year = 2026
  GROUP BY 1,2,3,4,5,6 HAVING count(*) > 1
) t;
SELECT count(*) AS manual_rows FROM public.major_scores WHERE year = 2026 AND manual_override;
```

### 9.7 前端语义与缓存/构建数据失效

- **未入库**：结果页专业推荐标题显示「专业分参考年份：2025（2026 专业分待补）」；每个专业只显示真实年份，不渲染 2026 空值；投档线空年显示「—（无该年数据）」并 tooltip 说明。
- **补入后无需改代码**：`referenceYear = max(year)`；`MajorScorePage` 年份下拉从 `max(year)`/`distinct year` 生成；若沿用固定数组，需在 P1 改为动态（一次改动，长期免维护）。
- **缓存失效**：
  1. `cacheService`（localStorage，TTL 30 分钟）：导入完成后由导入脚本或运维触发 `clearByPrefix('getBySchool')`、`clearByPrefix('getByProvince')`、`invalidate('loadSchoolData', '海南')`。
  2. 构建期静态数据：Supabase 模式下不参与；本地回退模式（未配置 env）需重新 `npm run build` 才会更新，需在发布说明中标注。
  3. 版本号：`app_meta.data_version` 或构建常量，发布时自增；前端启动比对版本号后清缓存（P2 可选）。

### 9.8 本阶段验收（独立于 P0/P1）

1. 2026 专业分覆盖组 ≥ 85%（L1/L2），L3 后 ≥ 88%。
2. 0 行组清单、`major_group` 缺失/错位清单均为空或已逐条归因。
3. 重复自然键 = 0；`manual_override` 行数只增不减。
4. `reference_year` 自动变为 2026，页面无需发版；缓存清理后 5 分钟内可见。
5. 抽检 30 组（含 18 所校区校中的 10 组）分数与来源页一致。
