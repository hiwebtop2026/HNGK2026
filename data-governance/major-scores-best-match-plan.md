# 最佳匹配优化方案（投档线 4 年 + 专业分 3 年，v3）

> 前置结论：[report-mapping-2023-2026.md](./offline-group-mapping-report-2023-2026.md)、[audit-l1-mapping-2026-12-16.md](./audit-l1-mapping-2026-12-16.md)。
> 本文只做方案设计：**不写库、不用 `service_role`、不改 RLS、不改志愿算法权重/阈值、不改 `filterSchoolsAsync`**。文中 DDL 均为草案，需评审后在迁移中落地。
> 所有数字为 2026-12-16 anon 只读快照实测；生产零改动。

---

## 0. 既定事实（设计前提）

| 数据 | 覆盖 | 实测 |
| --- | --- | --- |
| 投档线 `admission_scores` | **2023–2026（4 年）** | **10,911 行**（2023 2,966 / 2024 2,422 / 2025 2,565 / 2026 2,958）；其中本科批海南有分数 10,808 行 |
| 专业分 `major_scores` | **2023–2025（3 年）** | 17,575 行（5,687 / 5,770 / 6,118）；`year=2026` **0 行** |
| 专业分组级数据 | **仅 2023 完整** | 组号可解析：2023 5,631 行 / 2024 0 / 2025 25 行（`major_group` 非空 13） |
| 2026 在招组 | 2,958 | 有 2025 同键 1,943（65.7%）；严格键 1,473（49.8%）；四年连续 1,538（52.0%） |
| 无法映射的 2026 组 | 703（23.8%） | 632 组号扩容 / 25 校区 / 27 首次 / 12 改名 / 3 待核（无同源）/ 2 待核（疑似校区）/ 2 数据缺口 |
| 2025 组号回填 | 已赋 5,737 / 6,118 | 93.8%；硬约束违反 0；抽样 20/20 |
| 缺专业分院校 | A 口径 **325**（937 在招） | B 口径 **358**（999 四年在招）；逐所名单已附 |
| `plan_count` | 2023 2,787/2,931；2024 5/2,388；**2025/2026 = 0** | 统一标 `plan_count_source=missing`，不用 0 冒充 |
| 校区行口径漂移 | 49 组 / 18 校名 / 13 母体 | 其中 25 组三年历史全无 |

**核心约束**：产品口径是「用最近 3 年专业分参考 2026 在招专业组」，但**只有 2023 有组级数据**。因此 2026 缺专业分是**常态**，方案必须给出正确语义（参考 2025 并明示年份），并在 2026 补入后**无需改前端**自动切换。

---

## 1. 验收总览

| 指标 | 现状 | 目标 | 阶段 |
| --- | --- | --- | --- |
| 校区组「假 `-`」 | 49 组 × 2 年 | **0** | P0 |
| 校区组专业推荐 0 个 | 25 组（历史全无） | 0（走 L4 母体提示） | P0 |
| 2025 组号回填 | 93.8% 已赋 | ≥93.8%，歧义 0，硬约束违反 0 | **P0** |
| 2026 组有 2025 同键 | 1,943 | ≥1,943，同键多值冲突 1 → 0 | P0 |
| 专业分页稳定 0 行筛选组合 | 5 组 | **0** | P0 |
| 映射精度门 | 50/50 | ≥49/50（已达标） | P0 |
| `group_uid` 1:1 | 单 uid 单 2026 组；历史共享 2,019（68.3%） | `anchored_uid_without_hist=0`，历史共享 ≥68% | P0 |
| 表结构漂移列 | 5 个 | 0（补列或删展示） | P1 |
| `major_group` 空 / 组号冲突 | 81.9% / 149 键 | <20% / 0 | P2 |
| 2026 专业分缺失的错误展示 | 存在空 `-` | **0**，统一「2026 专业分待补，参考 2025」 | P0 |

---

## 2. 匹配优先级阶梯（三链共用）

统一维度：`school_base + campus + group_no + year`，**跨年关联走 `group_uid`，禁止用 `group_code`**（跨年复用）。

| 级别 | 规则 | 可用年份 | 现状组数 | UI 文案 |
| --- | --- | --- | --- | --- |
| **L1 组级·精确** | `school_base + campus + group_no + subject_code` | **仅 2023** | 1,282（组级命中） | 默认，无额外提示 |
| **L2 组级·母体** | `school_base + group_no + subject_code`（忽略 campus） | 仅 2023 | 含在 L1 内 | 「按母体院校同名专业组参考」 |
| **L3 校级** | `school_base + year` | 2024 / 2025 只能到这一级 | 2,102（2025 校级） | 「2024/2025 专业分无组号，按该校专业池参考」 |
| **L4 母体校回退** | 校区无数据 → 母体校专业池 | 全部 | 25 个校区组 | 「按母体院校 `{school_base}` 专业池参考，可能与本组招生专业不一致」 |
| **L5 无数据** | 无任何命中 | — | 894（2023）/ 855（2025） | 「该校暂无分专业录取数据」，**不显示空 `-`** |

**年份语义**：每个专业条目带 `reference_year = max(year)`（当前 2023–2025 之一）；标题显示「专业分参考年份：2025（2026 暂无）」。2026 补入后 `reference_year` 自动变 2026，前端零改动。投档线展示 2026/2025/2024 三年，空年显示「—（无该年数据）」并 tooltip 说明。

**禁止项**：L4 及以下不得用字符串相似度自动映射。实测 0.82 阈值会把 `海南医科大学→南方医科大学`、`南阳理工学院→闽南理工学院` 错配。别名只能进人工维护的 `school_alias`。

---

## 3. 三条匹配链

### 3.1 跨年投档聚合（R1/R3）

现状：`school_name + group_number` 做键，第二轮 `result.set` 覆盖（[supabaseDataLoader.ts#L116-L120](file:///workspace/HNGK2026-q60alo43/src/utils/supabaseDataLoader.ts#L116-L120)）。

| | 方案 | 影响面 | 回滚 |
| --- | --- | --- | --- |
| **前端最小修复（先上）** | P0：键改 `group_uid`（过渡期用规范化基名键），第二轮 `set` 改合并，保留各年 | 只影响“哪年分数挂哪个组”；`refScore` 输入变化需回归 | `git revert` |
| **数据侧根治（推荐）** | P1：`admission_scores` 增 `school_base/campus/group_no/subject_code`，`admission_group_map` 提供 `group_uid`；前端读视图 | 键稳定；2026 补数据只补映射表 | 删列/删表 + 前端 revert |

**推荐顺序**：P0 前端止血（当天可验证）→ P1 归一并行 → P0 的“猜名字”逻辑下线。

### 3.2 专业推荐匹配（R2）

现状：`extractSchoolName(group_name)` → `ilike('%含校区全名%')` → 校区组必然 0（[volunteerUtils.ts#L1264-L1265](file:///workspace/HNGK2026-q60alo43/src/utils/volunteerUtils.ts#L1264-L1265)）。

| | 方案 | 影响面 | 回滚 |
| --- | --- | --- | --- |
| **前端最小修复（先上）** | P0：0 行时用“去末尾非数字括号”的母体名重查一次，返回 `match_level: 'parent_school'` | 仅 service 层；实测可补 25 组 | `git revert` |
| **数据侧根治（推荐）** | P1：`major_scores` 增 `school_base/campus/subject_code`（**`school_name` 原列保留不动**），建 `school_alias` + `v_major_scores_norm` 视图 | 校区→母体自动归并；历史行零改写 | 删列/视图；`school_name` 未动天然可回 |

**2026 缺失语义**：`majorScoreService` 返回 `{ rows, referenceYear, matchLevel }`；ResultPage 标题渲染「专业分参考年份：{referenceYear}（2026 暂无）」；专业条目只显示真实年份分数，**不渲染 2026 空值**。

**跨年边界**：R2 组级映射**只以 2023 组结构为准**；2024/2025 按 `school_base` 校级。2025 组号回填完成后才评估纳入组级。

### 3.3 专业分数线页（R5/R7）

| | 方案 | 影响面 | 回滚 |
| --- | --- | --- | --- |
| **数据侧根治（推荐）** | P1：`major_scores` 补 `school_code/avg_score/batch_line/batch_line_diff`；`batch_line` 取 [batchLines.ts](file:///workspace/HNGK2026-q60alo43/src/config/batchLines.ts) 口径（2025=480、2026=479）；`batch_line_diff = min_score - batch_line` | 17,575 行可分批回填 | `DROP COLUMN`；回填有备份批次 |
| **前端最小修复** | P0：删「平均分/批次线差」两列与 `school_code`，表头改「最低位次/录取人数/选科要求」 | 纯 UI | `git revert` |
| **筛选枚举数据化** | P0：省份/批次/选科从只读 `distinct` 查询生成；至少把「物理必选」改「必选物理」 | 消除 5 个稳定 0 行组合 | `git revert` |

**2026 缺失语义**：年份下拉保持 2023–2025，页头注明「专业分覆盖 2023–2025；2026 专业分待补，投档线已到 2026」。2026 入库后下拉改从 `max(year)` 动态生成，无需改页面。

---

## 4. 表结构 / 迁移草案（评审用，未执行）

### 4.1 归一列 + 映射表（P1）

> **硬约束**：只**新增**列并回填，`school_name` 原列**保持不动**；前端改读视图/新增列，随时可回退。

```sql
-- 1) 院校别名（人工维护，禁止自动模糊写入）
CREATE TABLE IF NOT EXISTS public.school_alias (
  alias       text PRIMARY KEY,          -- '淮安大学' / '应急管理大学'
  school_base text NOT NULL,             -- '淮阴工学院' / '华北科技学院'
  campus      text,
  relation    text,                      -- rename | merge | campus
  note        text,
  updated_at  timestamptz DEFAULT now()
);

-- 2) 投档表归一列（可空，回填后设 NOT NULL）
ALTER TABLE public.admission_scores
  ADD COLUMN IF NOT EXISTS school_base  text,
  ADD COLUMN IF NOT EXISTS campus       text,
  ADD COLUMN IF NOT EXISTS group_no     text,
  ADD COLUMN IF NOT EXISTS subject_code text;

-- 3) 专业分表归一列
ALTER TABLE public.major_scores
  ADD COLUMN IF NOT EXISTS school_base  text,
  ADD COLUMN IF NOT EXISTS campus       text,
  ADD COLUMN IF NOT EXISTS group_no     text,
  ADD COLUMN IF NOT EXISTS subject_code text;

-- 4) 跨年映射表：group_no 只展示，跨年关联走 group_uid
CREATE TABLE IF NOT EXISTS public.admission_group_map (
  year              smallint NOT NULL,
  group_code        text     NOT NULL,
  school_base       text     NOT NULL,
  campus            text,
  group_no          text,
  subject_rule_raw  text,
  subject_code      text,
  group_uid         text     NOT NULL,
  uid_status        text     NOT NULL,
  anchor_group_no   text,
  anchor_year       smallint,
  name_jaccard      numeric,
  score_diff        smallint,
  evidence          text,
  plan_count        integer,
  plan_count_source text,
  is_derived        boolean DEFAULT true,
  PRIMARY KEY (year, group_code)
);
-- group_uid 由离线两遍传播生成：2026 行直接继承锚定行 uid（不得用锚组号重算 md5）
CREATE INDEX IF NOT EXISTS idx_agm_uid  ON public.admission_group_map (group_uid);
CREATE INDEX IF NOT EXISTS idx_agm_base ON public.admission_group_map (school_base, campus, subject_code, group_no);
```

### 4.2 幂等导入契约（为 2026 专业分留入口）

```sql
-- 自然键：同 (年, 校基名, 校区, 专业, 组号) 只允许一行
CREATE UNIQUE INDEX IF NOT EXISTS ux_major_scores_natural
  ON public.major_scores (year, school_base, campus, major_name, group_no);

-- 导入统一写法：不覆盖人工修正
INSERT INTO public.major_scores (...) VALUES (...)
ON CONFLICT (year, school_base, campus, major_name, group_no) DO UPDATE
  SET min_score = EXCLUDED.min_score,
      min_rank  = EXCLUDED.min_rank,
      person_count = EXCLUDED.person_count,
      updated_at = now()
  WHERE public.major_scores.manual_override IS NOT TRUE;
```

> 线上当前**无唯一约束**，建索引前必须先跑重复体检（`diag_major_scores_match.sql` 的 `dup_natural_key`），否则迁移失败。

### 4.3 只读视图（前端过渡期可直接用）

```sql
CREATE OR REPLACE VIEW public.v_admission_group_map AS
SELECT year, group_code, school_base, campus, group_no, subject_code,
       group_uid, uid_status, plan_count, plan_count_source
FROM public.admission_group_map;

CREATE OR REPLACE VIEW public.v_major_scores_norm AS
SELECT id, year, school_name,
       COALESCE(school_base, regexp_replace(school_name, '\s*[（(][^）)]*[）)]\s*$', '')) AS school_base,
       group_no, subject_code, major_name, min_score, min_rank, person_count, batch, province
FROM public.major_scores;

CREATE OR REPLACE VIEW public.v_major_latest_year AS
SELECT max(year)::int AS reference_year FROM public.major_scores;
```

---

## 5. 2026 专业分「延迟补采」独立阶段（P2，不阻塞 P0/P1）

**触发条件**：省考试局/夸克发布 2026 专业分，或业务确认补采文件。**责任边界**：数据侧负责入库与校验，前端不改代码。

1. **导入**：按 §4.2 自然键 upsert；同校同组同专业同年重复导入不产生重复、不覆盖 `manual_override=true` 的人工修正。
2. **缺年状态表达**：`year=2026` 0 行时，`v_major_latest_year.reference_year=2025`，页面自动显示「2026 专业分待补，参考 2025」；补入后 `reference_year=2026` 自动生效。
3. **补采验收**（分母 = 2026 投档线在招组 2,958）：
   - 专业分覆盖率 ≥ 目标值（建议先 ≥90% 的 2023 组级覆盖基线）；
   - 0 行组清单（按 `group_uid`）；
   - `major_group` 缺失/错位清单（组号为空、组号在 2026 投档组中不存在）。
4. **字段模板**：`year, school_name, school_base, campus, group_no, major_name, min_score, min_rank, person_count, batch, subject_requirement, source`。
5. **缓存/构建失效**：数据走 Supabase 实时查询则无需重建；若前端内置静态数据（`src/data`），补采后需重新 `npm run build` 并发布，同时把 `v_major_latest_year` 作为年份来源避免硬编码。

---

## 6. P0/P1/P2 与验收口径

| 优先级 | 事项 | 验收口径 | 影响范围 |
| --- | --- | --- | --- |
| **P0** | 2025 组号回填入库（staging → 评审 → 生产） | 已赋 ≥93.8%，歧义 0，硬约束违反 0，抽样 20/20 | 专业分页、R2 |
| **P0** | 校区组母体重查（前端 service 层） | 25 组 0 专业 → 0；`matchLevel` 提示抽样 20 张 | R2、校区页 |
| **P0** | 2026 缺失语义（「待补，参考 2025」） | 错误展示 0（无空 `-`）；`reference_year` 正确 | 专业分页、推荐卡片 |
| **P0** | 筛选枚举数据化 | 稳定 0 行组合 5 → 0 | 专业分页 |
| **P0** | `admission_group_map` + `group_uid` 视图 | 单 uid 单 2026 组；`anchored_uid_without_hist=0`；历史共享 ≥68% | R1/R3、历史趋势 |
| **P1** | 归一列 + `school_alias` + 视图 | `school_name` 未改；校区组 L3 覆盖率 ≥99%；别名仅人工 | 全局 |
| **P1** | 补 `avg_score/batch_line/batch_line_diff/school_code` | 4 列有真实值；`batch_line_diff` 与 `batchLines.ts` 一致 | 专业分页 |
| **P2** | 2026 专业分补采（独立阶段） | 覆盖率达标、0 行组清单归零、`major_group` 缺失 <20% | 全链 |
| **P2** | `major_group` 清洗 + 唯一索引 | 组号冲突 149 → 0；空值 81.9% → <20% | 数据治理 |

---

## 7. 风险与不做项

**风险**
1. 无官方跨年组等价真值，100% 为 50 组人工逐行核对；939 组（31.7%）无法锚定，其中 818 组有候选但缺第二类证据。
2. `plan_count` 2025/2026 全缺，计划数证据维度未启用；补采后需重跑组号扩容判定与 uid 锚定。
3. 5 所更名/合并校未入 `school_alias`，暂不参与历史关联；325 所缺专业分需业务确认补采。
4. 前端若继续用 `school_name + group_number` 猜键，新校区/更名会持续产生假 `-`。

**不做项**
- 不改 RLS 策略、不改志愿算法权重/阈值、不改 `filterSchoolsAsync`。
- 不做字符串相似度自动映射（含 0.82 阈值）。
- 不原地重写 `school_name`；不删除原始列。
- 不在生产执行本文任何 DDL；L2/L3 未放行前不建生产表。

---

## 8. L2 影子双读放行条件（实现约束，L3 仍冻结）

> 架构师结论：**L2 影子双读有条件放行；L3 用户可见仍冻结**。以下条件在 PR 中逐条实现，任一不满足即回滚 flag。

| 条件 | 实现要求 | 验收 |
| --- | --- | --- |
| flag 默认关 | `shadow_group_uid` 默认 false；仅服务端配置开启 | 开关关闭时行为与现网一致 |
| 只写对比日志 | 影子结果**不缓存、不展示、不写生产**，仅写 `shadow_compare_log` | 生产表 0 写入；页面 0 变化 |
| unresolved 一律“无历史” | 939 组年度域 uid 不得走 L4 猜测，直接按“无历史”返回 | 影子日志中 L4 命中数 = 0 |
| 日志字段 | `group_uid`、认领来源（2023_key/2025_key/唯一/年度域）、分差、2023 名称命中、请求 id | 抽样 20 条字段齐全 |
| 异常回滚 | 影子异常率 >1% 或 P95 延迟 +50ms 即自动关 flag | 演练一次回滚 |
| 阈值冻结 | **±20 为最终阈值**，写入审计后不再调整；后续优化只改证据维度，不改阈值 | 审计 §9 冻结声明 |

**L3 继续冻结的三条理由**（架构师口径）：31.7% 的 2026 组无历史；362 组 `unresolved`；50/50 为自审而非官方真值，且 ±20 属事后调参。
