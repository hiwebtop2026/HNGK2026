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
| 专业分覆盖院校 | 689 家 | 2026 在招 937 家 → **318 家无任何专业分**，覆盖 844/2,958 组（28.5%） |
| 2026 在招组 | 2,958 组 | 同键有 2025 分 1,925（65.1%）、有 2024 分 1,769（59.8%） |
| 校区行口径漂移 | 2026 独有 | **49 行 / 18 所学校**把校区写进 `school_name`，49 组全部丢失历史 |
| 专业分表脏数据 | — | `major_group` 空 81.9%；组号冲突 149/335；`min_score` 空 101；2026 缺列 5 个 |

**核心设计约束**：产品口径是「用最近 3 年专业分参考 2026 在招专业组」。因此 2026 缺专业分**不是异常**，而是**常态**——方案必须在“2026 无专业分”时给出正确语义（参考 2025，并明示年份），且 2026 补入后**无需改前端**即可自动切换。

---

## 1. 目标与验收总览

| 指标 | 现状 | 目标 | 对应阶段 |
| --- | --- | --- | --- |
| 校区组「假 `-`」数（2026 有分、25/24 年空） | 49 组 × 2 年 | **0** | P0 |
| 校区组专业推荐 0 个 | 49 组 | **0** | P0 |
| 专业推荐整体 0 个组 | 844（28.5%） | ≤ 819（27.7%，仅剩真缺口）→ 补采集后 ≤ 3% | P0 / P2 |
| 2026 组有 2025 同键历史 | 1,925（65.1%） | ≥ 1,943（65.7%），且同键同年多值 34 → **1** | P0 |
| 专业分数线页稳定 0 行筛选组合 | 5 组（天津/宁夏/其他/本科提前批/物理必选） | **0** | P0 |
| 表结构漂移列 | 5 个（`school_code/avg_score/batch_line/batch_line_diff/source`） | 0（补列或删展示） | P1 |
| 组号冲突 / 空 `major_group` | 149 / 81.9% | 0 / <20% | P2 |
| 2026 专业分缺失时的“错误展示”（空 `-`、空白年份） | 存在 | **0**，统一显示「参考 2025 年」 | P0 |

---

## 2. 匹配优先级阶梯（三链共用，UI 必须可解释）

统一用 `school_base`（母体校名）+ `campus` + `group_no` + `year` 四个维度，**禁止使用 `group_code` 做跨年键**（R3：`250301` 2025 是贵州中医药大学、2026 是电子科技大学(沙河校区)）。

| 级别 | 规则 | 命中对象 | 现状组数 | UI 文案（必须显示） |
| --- | --- | --- | --- | --- |
| **L1 精确** | `school_base + campus + group_no + year` 全等 | 该组该年专业分 | 1,277 / 2,114 | 无额外提示（默认） |
| **L2 母体校 + 专业组** | `school_base + group_no + year`（忽略 campus） | 同校同组 | 837 组走此降级 | 「该专业组暂无分专业数据，专业推荐按该校历年数据参考」 |
| **L3 母体校专业池** | `school_base + year`（忽略组号） | 同校全部专业 | 25 个校区组需此级 | 「按母体院校 `{school_base}` 专业池参考，可能与本组招生专业不一致」 |
| **L4 全校/全校名归一并集** | `normalizeSchoolName` 双向 `includes` | 同校（跨年不分组） | 兜底 | 「数据来源为该校其他年份/其他专业组，仅供参考」 |
| **L5 无数据** | 无任何命中 | — | 819 组（27.7%） | 「该校暂无分专业录取数据（2026 专业分未采集/该校未覆盖）」，**不显示空 `-`** |

**年份语义（2026 专业分缺失时）**：
- 每个专业条目必须带 `reference_year = max(year)`（当前恒为 2023–2025 之一），卡片标题显示「专业分参考年份：2025（2026 暂无）」。
- 2026 补入后 `reference_year` 自动变 2026，**前端零改动**。
- 投档线仍展示 2026/2025/2024 三年（4 年数据中取最近三年），空年显示「—（无该年数据）」而非裸 `-`，并在 tooltip 说明「该年同组未招生/未入库」。

**禁止项**：L4 及以下**不得**用字符串相似度自动映射。实测 318 个未命中校名做 0.82 阈值模糊匹配会产生 50 个候选、其中大量错配（如 `海南医科大学 → 南方医科大学`、`南阳理工学院 → 闽南理工学院`）。别名只能进人工维护的 `school_alias` 表。

---

## 3. 三条匹配链的方案

### 3.1 跨年投档聚合（R1 / R3）

**现状**：`school_name + group_number` 做键（[supabaseDataLoader.ts#L116-L120](file:///workspace/HNGK2026-q60alo43/src/utils/supabaseDataLoader.ts#L116-L120)），第二轮 `result.set` 覆盖（[#L60-L64](file:///workspace/HNGK2026-q60alo43/src/utils/supabaseDataLoader.ts#L60-L64)）。

| | 方案 | 内容 | 影响面 | 回滚 |
| --- | --- | --- | --- | --- |
| **数据侧根治（推荐）** | P1：`admission_scores` 增 `school_base/campus/group_no` 归一列 + `admission_group_map` 映射表；前端键改读归一列 | 前端不再猜名字，键稳定；2026 补数据只需补映射表 | 只影响“哪年分数挂哪个组”；`refScore` 输入变化需回归 | 迁移回滚 = 删列/删表；前端 revert |
| **前端最小修复（先上）** | P0：键改 `extractSchoolNameKey(score.group_name \|\| score.school_name)`，第二轮由 `set` 改**合并**（保留各年） | 一行键 + 合并函数；实测历史命中 1,925 → 1,943，同键同年多值 34 → 1 | 同上；**会改变部分院校 refScore**，需与架构师口径交叉验证后合并 | `git revert`，无数据变更 |

**推荐顺序**：先 P0 前端最小修复止血（当天可验证），P1 数据归一并行推进；P1 上线后 P0 的“猜名字”逻辑下线。

**验收 SQL**：见 `accept_major_match.sql` 的 `hist_2025_ratio`、`key_collision`、`campus_lost_history` 三项（目标见 §1）。

---

### 3.2 专业推荐匹配（R2）

**现状**：`extractSchoolName(group_name)` → `ilike('%含校区全名%')` → 校区组必然 0（[volunteerUtils.ts#L1264-L1265](file:///workspace/HNGK2026-q60alo43/src/utils/volunteerUtils.ts#L1264-L1265)）。

| | 方案 | 内容 | 影响面 | 回滚 |
| --- | --- | --- | --- | --- |
| **数据侧根治（推荐）** | P1：`major_scores` 增 `school_base`，建 `school_alias(alias, school_base)`；专业分查询改按 `school_base` + 年级覆盖查（走 `v_major_scores_norm`） | 校区 → 母体自动归并，L3 成为常规路径而非补丁 | 专业召回扩大；不改分数、不改档位 | 删列/删表；视图 `DROP VIEW` |
| **前端最小修复（先上）** | P0：`majorScoreService` 在 0 行时，用“去掉末尾非数字括号”的母体名重查一次，并在返回结果加 `match_level: 'parent_school'` | 仅 service 层，`filterSchoolsAsync` 判断逻辑不动；实测可补 25 组 | 只是把 L5 变 L3；UI 需展示提示 | `git revert` |

**2026 缺失语义**：`majorScoreService` 返回 `{ rows, referenceYear, matchLevel }`；ResultPage 标题渲染「专业分参考年份：{referenceYear}（2026 暂无）」；专业条目只显示其真实年份分数，**不渲染 2026 空值**。

**推荐顺序**：P0 前端补丁 + P0 年份语义一起上；P1 归一后保留 `matchLevel` 字段用于观测，删除母体名猜测。

**验收**：校区组 0 专业 → 0；专业推荐 0 个组 ≤ 819；`matchLevel=parent_school` 的卡片必须带提示（抽样 20 张人工核对）。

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

配套文件：[accept_major_match.sql](file:///workspace/HNGK2026-q60alo43/data-governance/sql/accept_major_match.sql)（单条 SELECT，输出 `metric / current / target / pass`）。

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

### P0（止血，1–2 天，纯前端 + 只读校验）
1. R1 键修复 + 合并（`supabaseDataLoader`）——**需架构师确认 refScore 口径变化**。
2. R2 母体校回退（`majorScoreService`）+ `referenceYear/matchLevel` 字段。
3. 2026 缺失语义：结果页「专业分参考年份：2025（2026 暂无）」；空年显示「—（无该年数据）」。
4. 专业分数线页枚举修正（`必选物理`、删无数据省份/批次；或数据化）。
5. **验收**：跑 `accept_major_match.sql`，前 5 项全 pass；`npm run test -- --run`、`build`、`lint` 全绿；抽 20 张卡片人工核对文案。
6. **影响面**：结果页部分院校 `refScore` 变化（校区/同名多校区），排序可能微调；**不改** `filterSchoolsAsync` 区间、不改 `strategyConfig` 权重。

### P1（数据归一，3–5 天）
1. `school_alias` + 归一列 + `admission_group_map` 迁移（先回填、后设 NOT NULL）。
2. `major_scores` 拆 `group_no/subject_rule`，清洗「专业组（NN） - 」前缀。
3. 前端键/查询切到归一列与视图；P0 的“猜名字”与母体回退逻辑下线（保留 `matchLevel` 观测）。
4. 表结构漂移：补 4 列 + `source`，`batch_line` 取 [batchLines.ts](file:///workspace/HNGK2026-q60alo43/src/config/batchLines.ts) 单一真源；或按备选方案删展示。
5. **验收**：`dup_natural_key=0` 后建唯一索引；`hist_2025_ratio` 不回退；`schema_drift_cols=0`；`cacheService` 导入后失效验证。

### P2（补采集与质量，1–2 周）
1. 补 2026 专业分（走幂等入口 + `data_import_batches` 批次表 + 导入后自动跑验收 SQL）。
2. 补 318 家无专业分院校（优先 985/211 与海南本地院校）。
3. 清洗 `major_group`（目标 <20% 空）、组号冲突归零、`min_score` 空行标注原因而不是丢弃。
4. `pg_trgm` 索引 + 前后通配查询性能验证。
5. **验收**：`missing_schools ≤ 50`；`ref_year` 自动切 2026；专业推荐 0 个组 ≤ 3%；查询 P95 不劣化。

---

## 7. 风险与不做项

**风险**
1. **R1 改变 `refScore`**：校区组/同名多校区会拿到不同历史分，结果页排序可能变化。必须与架构师的并行结论交叉验证，并跑 87 个单测 + 结果页抽样；异常可 `git revert` 立即回滚。
2. **自动模糊映射危险**：实测 50 个模糊候选里大量是不同学校（`海南医科大学 → 南方医科大学`、`南阳理工学院 → 闽南理工学院`）。别名表只允许人工维护。
3. **`group_number` 跨年重排不可消除**：即使 R1 修好，仍有 25 个 2026 组无同组历史（真实口径变化），只能降级到 L3/L4 并明示。
4. **唯一索引建立失败**：线上无约束且存在重复，必须先体检再建。
5. **缓存**：空结果不入缓存，但非空旧值有 30 分钟 TTL；导入后必须显式 `invalidate`，否则“补了数据仍看不到”。

**不做项**
- 不补 2026 专业分本身（只留幂等入口与语义）；不假设 2026 会很快到。
- 不引入后端服务/定时任务；不扩展多省份。
- 不改 RLS、不改 `filterSchoolsAsync` 的分数区间、不改 `strategyConfig` 权重/阈值、不改 `batchLines` 口径（479/480）。
- 不改根目录 `import_*.py` 与 `hainan_data_batch_*.sql`（一次性产物，只读）。

---

## 8. 复现与证据

- 只读探测：anon(publishable) key 直连 PostgREST GET，未用 `service_role`；关键数值见 §0。
- 诊断脚本：[diag_major_scores_match.sql](file:///workspace/HNGK2026-q60alo43/data-governance/sql/diag_major_scores_match.sql)（8 段 40+ 指标）。
- 验收脚本：[accept_major_match.sql](file:///workspace/HNGK2026-q60alo43/data-governance/sql/accept_major_match.sql)（10 项 pass/fail）。
- 截图对应关系：`250301` = 电子科技大学(沙河校区)(01) 2026=679、2025=683（应显示）、2024=666；`117803` = 合肥工业大学(宣城校区)(03) 2026=676、2024=654（2025 该组确实无数据，应显示「—（无该年数据）」）。
