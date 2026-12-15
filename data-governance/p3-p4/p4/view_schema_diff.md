# P4：三个统计视图的两版定义 schema diff 与收敛依据

> 结论先行：仓库里确实存在两套 `admission_score_stats` / `group_score_changes` 定义，**含 `province` 的版本是现网版本**，应作为唯一真源收进迁移；旧版脚本归档。三个视图都必须显式 `WITH (security_invoker = true)`，否则重建视图会静默丢掉该保护。

## 1. 定义位置

| 视图 | 无 `province` 版（v1） | 含 `province` 版（v2） | 其他副本 |
| --- | --- | --- | --- |
| `admission_score_stats` | `supabase_admission_scores.sql:99-112` | `supabase_add_province.sql:39-53` | — |
| `group_score_changes` | `supabase_admission_scores.sql:115-138` | `supabase_add_province.sql:56-81` | — |
| `score_distribution_stats` | `create_score_distribution.sql:30-40` | 同左（本身已含 province） | `scripts/score_distribution_setup.py:60-70`（同一查询的 Python 内嵌副本） |

## 2. 列级 schema diff（PG 16.4 实际执行两版 DDL 后 introspect）

### 2.1 `admission_score_stats`

| # | v1 列 | 类型 | 可空 | v2 列 | 类型 | 可空 |
| --- | --- | --- | --- | --- | --- | --- |
| 1 | `school_name` | varchar | YES | `province` | varchar | YES |
| 2 | `school_code` | varchar | YES | `school_name` | varchar | YES |
| 3 | `years_count` | bigint | YES | `school_code` | varchar | YES |
| 4 | `min_score` | integer | YES | `years_count` | bigint | YES |
| 5 | `max_score` | integer | YES | `min_score` | integer | YES |
| 6 | `avg_score` | integer | YES | `max_score` | integer | YES |
| 7 | `score_2023` | integer | YES | `avg_score` | integer | YES |
| 8 | `score_2024` | integer | YES | `score_2023` | integer | YES |
| 9 | `score_2025` | integer | YES | `score_2024` | integer | YES |
| 10 | — | — | — | `score_2025` | integer | YES |

差异：
- **新增 `province`，且位于第 1 列**（不是追加到末尾）；
- `GROUP BY` 增加 `province`，`ORDER BY` 改为 `province, avg_score DESC`；
- 其余列名、顺序、类型完全一致（`COUNT(DISTINCT)` → bigint，其余 integer）。

### 2.2 `group_score_changes`

| # | v1 列 | 类型 | v2 列 | 类型 |
| --- | --- | --- | --- | --- |
| 1 | `group_code` | varchar | `province` | varchar |
| 2 | `group_name` | varchar | `group_code` | varchar |
| 3 | `school_name` | varchar | `group_name` | varchar |
| 4 | `subject_requirement` | varchar | `school_name` | varchar |
| 5 | `score_2023` | integer | `subject_requirement` | varchar |
| 6 | `score_2024` | integer | `score_2023` | integer |
| 7 | `score_2025` | integer | `score_2024` | integer |
| 8 | `change_23_24` | integer | `score_2025` | integer |
| 9 | `change_24_25` | integer | `change_23_24` | integer |
| 10 | — | — | `change_24_25` | integer |

差异：同样只多 `province`（首列），并在内层 `GROUP BY` 增加 `province`。

### 2.3 `score_distribution_stats`

只有一版，已含 `province`：

| # | 列 | 类型 |
| --- | --- | --- |
| 1 | `province` | varchar |
| 2 | `year` | integer |
| 3 | `min_score` | integer |
| 4 | `max_score` | integer |
| 5 | `total_students` | bigint |
| 6 | `max_cumulative` | integer |

> 注：`scripts/score_distribution_setup.py` 里还有一份同查询副本，但没有 `WITH (security_invoker)`，且该脚本同时内嵌了与 `create_score_distribution.sql` **不一致**的 `score_distribution` 建表语句（缺少 `rank`、`category` 列，索引名也不同）。这是另一处 schema 漂移，列入归档清单，不在 P4 迁移中处理。

## 3. 现网实际状态（2026-12-16 只读探测）

用仓库内遗留的 anon key（仅公开读权限）查询 PostgREST：

```
GET /rest/v1/admission_score_stats?select=*&limit=1
-> [{"province":"海南","school_name":"清华大学","school_code":"0003",...}]

GET /rest/v1/group_score_changes?select=*&limit=1
-> [{"province":"海南","group_code":"000102",...}]

GET /rest/v1/score_distribution_stats?select=*&limit=1
-> [{"province":"海南","year":2026,...}]
```

即现网三个视图均为**含 `province` 的版本**，与 `supabase_add_province.sql` 一致。

> 无法从 PostgREST 读取 `pg_class.reloptions`，所以"现网视图当前是否带 `security_invoker`"**无法用这条只读链路验证**；需要 `supabase/verify_rls.sql` 第 7 节在数据库侧执行后才能确认。本文的 `security_invoker` 结论来自"DDL 文本缺失"这一静态事实，而不是现网实测。

## 4. 重跑旧脚本到底会不会"静默回退"？（PG 16.4 实测）

在 PGlite（PostgreSQL 16.4）上复现了三条关键行为：

| 场景 | 结果 | 含义 |
| --- | --- | --- |
| 视图已有 `security_invoker=true`，执行 `CREATE OR REPLACE VIEW`（**不带 WITH**，列完全相同） | 成功，`reloptions` 变为 `NULL` | **静默丢失保护**。这正是重跑 `supabase_add_province.sql` / `create_score_distribution.sql` 的回归路径 |
| 视图已是 v2（`province` 在首列），再执行 v1 | 报错 `cannot drop columns from view` | 旧版主建表脚本重跑不会静默降级，而是语句失败 |
| 视图是 v1（无 `province`），再执行 v2 | 报错 `cannot change name of view column "school_name" to "province"` | `province` 插在首列，无法原地 `CREATE OR REPLACE`，必须 DROP 后重建 |
| `CREATE OR REPLACE VIEW ... WITH (security_invoker = true)` | 成功，`reloptions = security_invoker=true` | 收敛迁移的正确写法 |

因此需要区分两条路径：

1. **真正的静默回退**：重跑 `supabase_add_province.sql`（视图列与现网一致）或 `create_score_distribution.sql`。`CREATE OR REPLACE` 成功，但 `security_invoker` 被重置为默认（关闭）。
2. **显式失败**：重跑 `supabase_admission_scores.sql` 的视图段，列不兼容会报错；但该脚本前半段的 `CREATE TRIGGER update_admission_scores_updated_at`（`:52`）没有 `IF NOT EXISTS`，在已有库上会先报 "trigger already exists"。SQL Editor 是否整批回滚取决于执行方式，不能依赖它来"保护"。

## 5. 收敛方案

1. 唯一版本 = 含 `province` 的 v2，收进新迁移
   `supabase/migrations/20261216000100_p4_views_single_source.sql`（本目录已给出草稿）。
2. 三个视图都显式 `WITH (security_invoker = true)`，并在迁移末尾 `ALTER VIEW ... SET (...)` 双保险 + 自检。
3. 处理三种起始状态：
   - 视图不存在 → 直接创建；
   - 旧版无 `province` → 先 `DROP VIEW`（迁移里先检查下游依赖，避免 CASCADE）再创建；
   - 现网含 `province` → `CREATE OR REPLACE`，不动列。
4. `DROP/CREATE` 会丢授权，迁移内显式 `GRANT SELECT TO anon, authenticated`。
5. 旧脚本归档（清单见根目录 `README.md` 第 6 节），并从视图 DDL 中移除 `CREATE OR REPLACE VIEW` 段，避免再次回退。

## 6. 影响面

- `src/services/admissionScoreService.ts:246` 查询 `admission_score_stats` 用 `select('*')`：新增 `province` 是**加列**，当前前端只消费既有字段，不破坏。
- `src/services/admissionScoreService.ts:267` 查询 `group_score_changes` 用 `select('*')`：同上。
- `src/services/scoreDistributionService.ts:270` 查询 `score_distribution_stats` 并 `.eq('province', ...)`：视图本来就有 `province`，无变化。
- `security_invoker=true` 会让视图按调用者权限检查基表 RLS。当前基表对 `anon/authenticated` 有 `SELECT` 策略，因此读行为不变；未来收紧基表 RLS 时视图会自动继承，这是本次改造的目的。
- 视图 `DROP + CREATE` 在事务内持有短暂排他锁，建议低峰执行；迁移由 Supabase CLI 包在事务里，失败会整体回滚。
