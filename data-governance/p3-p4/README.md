# P3 / P4 数据层收敛方案（草稿）

> 状态：**仅分析与草稿，未修改仓库现有文件，未执行任何写库操作，未 commit / push。**
> 基线：`main @ ca4b714`（v1.1.0）
> 日期：2026-12-16
> 目录：`data-governance/p3-p4/`

## 0. 一句话结论

- **P4 可以直接进入评审/实施**：两版视图的真实列级 diff 已产出，收敛迁移已在 fresh / 旧版 / 现网三种状态实测通过（含幂等与依赖保护）。
- **P3 被凭据阻断**：本环境没有 `pg_dump`，也没有 `SUPABASE_DB_URL` / `SUPABASE_DB_PASSWORD`，无法导出 `auth_otps` / `volunteer_plans` 的默认值、约束、索引。按"禁止编造 DDL"的约束，**没有生成 `CREATE TABLE`**；交付的是只读取证、导出/装配脚本、模板与 RLS fail-fast 补丁。
- 额外发现：**线上 `auth_otps` 可被 anon 直接读取验证码明文**，说明该表当前未按 RLS 单一真源生效，需要单独止血。

## 1. 文件清单

| 文件 | 用途 |
| --- | --- |
| `p3/pg_dump_status.md` | P3 取证、阻断项、未知项、安全发现、决策点 |
| `p3/build_p3_migration.sh` | 用 `pg_dump --schema-only` 生成幂等建表迁移（本次未执行） |
| `p3/p3_create_missing_tables.template.sql` | 幂等装配模板；未生成时含 sentinel，直接执行会抛异常 |
| `p3/rls_single_source_fail_fast.diff` | 把 RLS 单一真源的"静默跳过"改为显式失败（unified diff，不改原文件） |
| `p4/view_schema_diff.md` | 两版视图定义 diff、现网状态、重跑回退路径、影响面 |
| `p4/20261216000100_p4_views_single_source.sql` | 视图收敛迁移草稿（含 `security_invoker`、幂等、自检、授权） |
| `evidence/verification_2026-12-16.md` | 所有只读探测与 PG 16.4 实测记录 |

## 2. 执行顺序

### 2.1 全新环境（按仓库脚本还原）

```text
1. 基表建表（现有脚本或后续 bootstrap 迁移）
   admission_scores / major_scores / score_distribution /
   subject_requirements / school_info / profiles / usage_logs
2. 20261214000000_p3_create_missing_tables.sql   （P3，由 pg_dump 生成）
3. 20261215000000_rls_single_source.sql          （RLS 单一真源，已应用 fail-fast 补丁）
4. 20261216000100_p4_views_single_source.sql     （P4，视图收敛）
5. supabase/verify_rls.sql                       （验证）
```

时间戳顺序即 CLI 执行顺序。**P3 必须排在 RLS 之前**，否则新的 fail-fast 前置检查会因为缺表直接中断。

### 2.2 已有环境（已执行过 `20261215000000`）

```text
1. 先决策 auth_otps / volunteer_plans 是否保留（见 §7）
2. 若保留：supabase db push 应用 P3 + P4
3. 手工再执行一次 20261215000000_rls_single_source.sql
   （该文件幂等；已有库不会自动重跑，不重跑则新表没有策略）
4. supabase/verify_rls.sql 验证
5. 低峰期执行 P4，避免视图 DROP/CREATE 的短暂排他锁
```

### 2.3 P3 的生成步骤（需要凭据的机器）

```bash
SUPABASE_DB_URL='postgresql://postgres.<ref>:<password>@<host>:5432/postgres' \
  bash data-governance/p3-p4/p3/build_p3_migration.sh
```

若 `volunteer_plans` 在库中不存在，脚本会失败并提示先做决策，不会猜测建表。

## 3. 幂等性

| 对象 | 幂等策略 | 重复执行结果 |
| --- | --- | --- |
| P3 建表 | 仅当 `to_regclass(...) IS NULL` 时执行 pg_dump DDL | 表已存在则整段跳过，不改列/约束/索引 |
| P3 RLS 基线 | `ALTER TABLE ... ENABLE ROW LEVEL SECURITY` | 重复执行无副作用 |
| P4 province 列 | `ADD COLUMN IF NOT EXISTS` + `CREATE INDEX IF NOT EXISTS` | 无副作用 |
| P4 视图 | 有 `province` → `CREATE OR REPLACE ... WITH (security_invoker=true)`；无 `province` → 先 `DROP` 再建 | 二次执行列不变、`security_invoker` 保持 |
| P4 授权 | `GRANT SELECT` | 重复授权无副作用 |
| RLS 单一真源 | 先删同表全部策略再重建 | 重复执行策略数稳定（实测 13 条） |

`UPDATE ... SET province='海南' WHERE province IS NULL` 在二次执行时匹配 0 行。

## 4. 回滚与影响面

### 4.1 回滚

| 变更 | 回滚方式 | 注意事项 |
| --- | --- | --- |
| P3 建表 | `DROP TABLE public.volunteer_plans;` | 仅当确认无写入；`auth_otps` 线上有 1 行且仓库内 Edge Function `send-otp` 仍有调用，未决策前不要删 |
| P4 `security_invoker` | `ALTER VIEW ... RESET (security_invoker);` | 等同恢复"视图不继承基表 RLS"的旧状态，不建议 |
| P4 province 列 | `ALTER TABLE ... DROP COLUMN province;` | 现网视图依赖该列，需先回滚视图；不建议 |
| P4 视图 | `DROP VIEW` + 重新执行旧定义 | 会重新引入 P4 的重复定义问题，仅应急 |
| RLS fail-fast 补丁 | 恢复原 `20261215000000` 文件 | 补丁尚未应用，无实际回滚动作 |

### 4.2 影响面

- **P3**：新表对 anon/authenticated 默认拒绝（RLS enabled、无策略）；`send-otp` 用 service_role，不受影响。已有库需手工重跑 RLS 迁移才有 `volunteer_plans` 策略。
- **P4**：
  - `admissionScoreService.getSchoolStats`（`:246`）与 `getGroupScoreChanges`（`:267`）都是 `select('*')`，新增 `province` 为加列，不破坏既有字段；
  - `scoreDistributionService.getStats`（`:270`）本来就按 `province`/`year` 过滤，无变化；
  - `security_invoker=true` 后视图继承基表 RLS；当前基表对 anon/authenticated 有 SELECT 策略，读行为不变；
  - `DROP/CREATE` 会短暂持有视图排他锁，建议低峰执行；迁移失败可整体回滚。
- **RLS fail-fast**：以后任何缺表的环境会**部署失败**而不是"显示成功但没建表"。这是有意的行为变化，需要通知新环境搭建同学。

## 5. 旧脚本归档清单

本轮**不移动文件**，只给建议；由架构师确认后统一执行。

| 文件 | 问题 | 建议 |
| --- | --- | --- |
| `supabase_admission_scores.sql` | 表/索引/触发器 + v1 视图混在一起；重跑在 `:52` 会因 trigger 已存在报错；视图段无 `security_invoker` | 表 DDL 移入 bootstrap/迁移；删除视图段，整文件归档到 `docs/legacy/sql/` |
| `supabase_add_province.sql` | province DDL + v2 视图（无 `security_invoker`）；重跑会**静默重置**视图保护 | 全文归档；内容已由 P4 迁移覆盖 |
| `supabase_add_province_simple.sql` | 与上面重复的 province DDL | 归档 |
| `create_score_distribution.sql` | 表 DDL + 视图（无 `security_invoker`） | 表 DDL 移入 bootstrap；视图归档 |
| `scripts/score_distribution_setup.py` | 内嵌第二套 `score_distribution` 建表（缺 `rank`/`category`，索引名不同）+ 视图 | 归档；表结构以 `create_score_distribution.sql` 为准 |
| `enable_rls_score_distribution_view.sql` | 对视图 `ENABLE ROW LEVEL SECURITY`，PG 必报错（已是说明性 stub） | 移 `docs/legacy/sql/` |
| `enable_rls_score_distribution.sql` | 历史开放写策略（已是 stub） | 移 `docs/legacy/sql/` |
| `enable_rls_all_tables.sql` | 历史策略（已是 stub） | 移 `docs/legacy/sql/` |
| `security_fix_rls.sql` | 历史策略（已是 stub） | 移 `docs/legacy/sql/` |
| `auth_otps_table_setup.sql` | 0 字节 | 取决于 `auth_otps` 决策：保留则用生成迁移替代；退役则删除 |
| `supabase/verify_rls.sql` | §8.1 对缺表仍 `CONTINUE`，会漏报"表没建" | 建议改为缺表即 FAIL（本轮未改） |

## 6. 无法验证项

1. `auth_otps` 的列宽、可空性、默认值、主键/唯一约束、索引、owner、GRANT、注释；
2. `volunteer_plans` 是否存在（404 只能证明 PostgREST schema cache 中没有）及其全部结构；
3. 现网三个视图当前是否真的带 `security_invoker`（PostgREST 读不到 `pg_class.reloptions`）；
4. 现网各表 `relrowsecurity` 的真实值（`auth_otps` 可被 anon 读，已间接说明其 RLS 未生效）；
5. Supabase 服务端精确小版本（本文用 PostgreSQL 16.4 行为验证；15+ 均支持 `security_invoker`）。

补齐方式：在具备 `SUPABASE_DB_URL` 的环境执行 P3 生成脚本，并运行 `supabase/verify_rls.sql`。

## 7. 需要架构师拍板的决策

1. **`auth_otps` 保留还是退役**：前端已改用 Supabase 内置 `signInWithOtp`，`send-otp` Edge Function 是第二套实现。若退役，不应补建表；若保留，先按 P3 流程导出 DDL，并立即修复 anon 可读验证码的问题。
2. **`volunteer_plans` 建还是删**：当前无任何读写方，属死代码。短期不做云端保存方案的话，建议从 RLS 目标清单移除并删掉 `TABLES.VOLUNTEER_PLANS`，而不是新建空表。
3. **视图 DDL 的唯一归属**：是否同意把三个视图从根目录脚本中彻底移除，只保留 `supabase/migrations/20261216000100_p4_views_single_source.sql`。

在这三点确认前，P3 部分保持"可生成但未生成"是安全状态；P4 可独立评审。
