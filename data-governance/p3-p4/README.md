# P3 / P4 数据层收敛方案

> 状态：**已按架构师决定推进；未改业务逻辑、未写生产库、未 commit / push。**
> 基线：`main @ ca4b714`（v1.1.0）
> 日期：2026-12-16
> 目录：`data-governance/p3-p4/`；P0 迁移已落到 `supabase/migrations/`

## 0. 结论摘要

- **P0 已落地（双版本）**：CLI 版 `supabase/migrations/20261216000200_p0_auth_otps_lockdown.sql` **无事务**；SQL Editor 版 `p0/sql_editor/20261216000200_p0_auth_otps_lockdown.sql` **带 `BEGIN/COMMIT`**。锁死 `auth_otps`（RLS + 表级/列级权限收回 + 只授 service_role + 迁移内自检），两版在 PG 16.4 各连跑两次通过，`p0/check_p0_tx_drift.sh` 校验一致。
- **P4 可评审/实施**：两版视图的列级 diff 已产出，收敛迁移在 fresh / 旧版 / 现网三种状态实测通过（含幂等、依赖保护、`security_invoker` 自检）。
- **`volunteer_plans` 已判定为死代码**：全仓无运行时读写；已出独立删除补丁，不建表。
- **P3 仍被凭据阻断**：无 `pg_dump`、无 `SUPABASE_DB_URL` / `SUPABASE_DB_PASSWORD`，`auth_otps` 的默认值/约束/索引无法导出，因此**没有编造 CREATE TABLE**；生成器与模板按指示收起，等只读连接。
- 安全发现已止血：此前 anon 可读 `auth_otps` 的验证码明文；P0 迁移用于关闭该通道。

## 1. 文件清单

| 文件 | 用途 |
| --- | --- |
| `supabase/migrations/20261216000200_p0_auth_otps_lockdown.sql` | **P0 止血迁移（无事务，供 CLI `db push`）**（已落仓，未提交） |
| `p0/sql_editor/20261216000200_p0_auth_otps_lockdown.sql` | P0 SQL Editor 版（带 `BEGIN/COMMIT`，供 Dashboard 整段单次执行） |
| `p0/check_p0_tx_drift.sh` | 校验 P0 两版去掉事务行后逐字一致 |
| `p3/pg_dump_status.md` | P3 取证、阻断项、未知项、安全发现、决策点 |
| `p3/build_p3_migration.sh` | 用 `pg_dump --schema-only` 生成幂等建表迁移（未执行，暂收起） |
| `p3/p3_create_missing_tables.template.sql` | 幂等装配模板；未生成时含 sentinel，直接执行会抛异常（暂收起） |
| `p3/rls_single_source_fail_fast.diff` | RLS 单一真源 fail-fast 补丁（已按删除 volunteer_plans 后的文件重新生成） |
| `p3/volunteer_plans_audit.md` | `volunteer_plans` 全仓引用清单与结论 |
| `p3/volunteer_plans_dead_code.diff` | 死代码删除补丁（5 个文件，基于 `ca4b714`） |
| `p4/view_schema_diff.md` | 两版视图定义 diff、现网状态、重跑回退路径、影响面 |
| `p4/20261216000100_p4_views_single_source.sql` | 视图收敛迁移草稿（含 `security_invoker`、幂等、自检、授权） |
| `evidence/verification_2026-12-16.md` | 只读探测与 PG 16.4 实测记录 |

## 2. 执行顺序

### 2.1 全新环境（按仓库脚本还原）

```text
1. 基表建表（现有脚本或后续 bootstrap 迁移）
   admission_scores / major_scores / score_distribution /
   subject_requirements / school_info / profiles / usage_logs
2. 20261214000000_p3_create_missing_tables.sql   （P3，仅 auth_otps；由 pg_dump 生成）
3. 20261215000000_rls_single_source.sql          （RLS 单一真源，8 表，已应用 fail-fast 补丁）
4. 20261216000100_p4_views_single_source.sql     （P4，视图收敛）
5. 20261216000200_p0_auth_otps_lockdown.sql      （P0，权限锁死）
6. supabase/verify_rls.sql                       （验证）
```

时间戳顺序即 CLI 执行顺序。**P3 必须排在 RLS 之前**，否则 fail-fast 前置检查会因缺表中断。

> 🔴 **P3 未生成前不要执行第 5 步 P0**（P0 不建表，缺表会直接失败）；详见 §8.2。

### 2.2 已有环境（已执行过 `20261215000000`）

```text
1. supabase db push 应用 P0（P4 若尚未移入 migrations，则按 SQL Editor 手工执行）
2. 手工再执行一次 20261215000000_rls_single_source.sql
   （该文件幂等；已有库不会自动重跑，不重跑则新表/新删表状态不会同步）
3. 低峰期执行 P4，避免视图 DROP/CREATE 的短暂排他锁
4. supabase/verify_rls.sql 验证
```

> 🔴 **`20261215000000_rls_single_source.sql` 是已应用迁移，`supabase db push` 不会对已有库重跑。** 已有库必须手工重跑该文件（SQL Editor / psql）；否则本次 fail-fast 补丁与 `volunteer_plans` 清理**只对 fresh 环境生效**，已有库仍是旧行为（静默跳过 + 旧目标表清单）。

### 2.3 P3 生成步骤（需要只读连接的机器）

```bash
SUPABASE_DB_URL='postgresql://postgres.<ref>:<password>@<host>:5432/postgres' \
  bash data-governance/p3-p4/p3/build_p3_migration.sh
```

注意：本轮已决定删除 `volunteer_plans`，但生成器/模板仍保留上一轮的"两张表"结构（按要求暂收起未改）。恢复使用前必须先删掉模板/生成器里的 `volunteer_plans` 段，只保留 `auth_otps`。

### 2.4 P0 与 P3 的先后 / 表不存在时

> 🔴 **P0 只对已有 `auth_otps` 的环境执行；新环境必须先执行 P3 建表。否则 P0 在预检处 `RAISE EXCEPTION`，整批迁移会被中断。**

- P0 **不建表**。`public.auth_otps` 不存在时直接 `RAISE EXCEPTION`，不静默跳过：
  - 保留该表：先执行 P3 建表，再执行 P0；
  - 退役该表：删除 P0 迁移，走退役流程，而不是跳过。
- P0 时间戳（`20261216000200`）在 P3（`20261214000000`）之后，新环境顺序天然正确。

P0 有两份，仅事务行不同，由 `p0/check_p0_tx_drift.sh` 校验：

| 版本 | 路径 | 用途 |
| --- | --- | --- |
| CLI 版 | `supabase/migrations/20261216000200_p0_auth_otps_lockdown.sql` | 无 `BEGIN/COMMIT`，供 `supabase db push` |
| SQL Editor 版 | `p0/sql_editor/20261216000200_p0_auth_otps_lockdown.sql` | 带 `BEGIN/COMMIT`，供 Dashboard 整段执行 |

> ⚠️ **fail-fast 前置检查（`20261215000000`）把 `auth_otps` 列为必需表；当前保留该表。** 若后续退役 `auth_otps`，必须同步删除该检查项（以及 `supabase/verify_rls.sql` 的目标表清单），否则所有环境都会因缺表而迁移失败。

## 3. 幂等性

| 对象 | 幂等策略 | 重复执行结果 |
| --- | --- | --- |
| P3 建表 | 仅当 `to_regclass(...) IS NULL` 时执行 pg_dump DDL | 表已存在则整段跳过，不改列/约束/索引 |
| P3 RLS 基线 | `ALTER TABLE ... ENABLE ROW LEVEL SECURITY` | 无副作用 |
| P4 province 列 | `ADD COLUMN IF NOT EXISTS` + `CREATE INDEX IF NOT EXISTS` | 无副作用 |
| P4 视图 | 有 `province` → `CREATE OR REPLACE ... WITH (security_invoker=true)`；无 `province` → 先 `DROP` 再建 | 二次执行列不变、`security_invoker` 保持 |
| P4 授权 | `GRANT SELECT` | 重复授权无副作用 |
| RLS 单一真源 | 先删同表全部策略再重建 | 8 表重复执行策略稳定（实测 9 条） |
| P0 锁死 | `ENABLE RLS` / `REVOKE` / `GRANT` | 连续执行两次通过，权限与策略状态不变 |

`UPDATE ... SET province='海南' WHERE province IS NULL` 二次执行匹配 0 行。

## 4. 回滚与影响面

### 4.1 回滚

| 变更 | 回滚方式 | 注意事项 |
| --- | --- | --- |
| P0 锁死 | 按变更前 GRANT 记录恢复，并 `ALTER TABLE ... DISABLE ROW LEVEL SECURITY` | 会重新暴露验证码，强烈不建议；优先修调用方 |
| P3 建表 | `DROP TABLE public.auth_otps;` | 线上有 1 行且 Edge Function `send-otp` 仍写入；未退役前不要删 |
| volunteer_plans 删除 | 反向应用 `volunteer_plans_dead_code.diff`，再应用旧的 RLS 文件 | 需同时恢复 fail-fast 补丁的旧版本；不建议 |
| P4 `security_invoker` | `ALTER VIEW ... RESET (security_invoker);` | 等同恢复"视图不继承基表 RLS"，不建议 |
| P4 province 列 | `ALTER TABLE ... DROP COLUMN province;` | 现网视图依赖该列，需先回滚视图；不建议 |
| RLS fail-fast 补丁 | 恢复原 `20261215000000` 文件 | 补丁尚未应用，无实际回滚动作 |

### 4.2 影响面

- **P0**：anon/authenticated 立即失去 `auth_otps` 全部权限；唯一写入方 `supabase/functions/send-otp/index.ts:30` 用 service_role，不受影响。前端没有任何 `auth_otps` 读写（见 §7 的 grep 结论）。
- **P3**：只建 `auth_otps`，RLS enabled、零策略，默认拒绝 anon/authenticated。
- **P4**：
  - `admissionScoreService.getSchoolStats`（`:246`）与 `getGroupScoreChanges`（`:267`）都是 `select('*')`，新增 `province` 为加列，不破坏既有字段；
  - `scoreDistributionService.getStats`（`:270`）本来就按 `province`/`year` 过滤，无变化；
  - `security_invoker=true` 后视图继承基表 RLS；当前基表对 anon/authenticated 有 SELECT 策略，读行为不变；
  - `DROP/CREATE` 会短暂持有视图排他锁，建议低峰执行。
- **RLS fail-fast**：缺表环境会**部署失败**而不是"显示成功但没建表"；需通知新环境搭建同学。
- **volunteer_plans 删除**：只影响一次性运维脚本 `scripts/clear_all_users.*`（已随补丁删掉相关行），不影响应用。

## 5. PG 16.4 实测结论与视图段归档

### 5.1 `CREATE OR REPLACE VIEW` 会清空 reloptions（关键回归根因）

在 PostgreSQL 16.4（PGlite）上实测：

| 操作 | 结果 |
| --- | --- |
| 视图已有 `security_invoker=true`，执行 `CREATE OR REPLACE VIEW`（**不带 WITH**，列相同） | 成功，`reloptions` 变为 `NULL` → **静默丢失保护** |
| v2（`province` 首列）上执行 v1 | 报错 `cannot drop columns from view` |
| v1（无 `province`）上执行 v2 | 报错 `cannot change name of view column "school_name" to "province"` |
| `CREATE OR REPLACE VIEW ... WITH (security_invoker = true)` | 成功，`reloptions = security_invoker=true` |

因此：**重跑 `supabase_add_province.sql` 或 `create_score_distribution.sql` 会静默把 `security_invoker` 清掉**；P4 迁移必须在每条视图 DDL 上显式带 `WITH (security_invoker = true)`，并用 `ALTER VIEW ... SET (...)` + 迁移内自检兜底。当前自检已覆盖**三个视图**的 `security_invoker` 与 `province`（`admission_score_stats` / `group_score_changes` / `score_distribution_stats`）。

### 5.2 根目录脚本视图段归档清单

| 文件 | 视图段行号 | 现状 | 建议 |
| --- | --- | --- | --- |
| `supabase_admission_scores.sql` | `:99-112`（`admission_score_stats`）、`:115-138`（`group_score_changes`） | v1，无 `province`，无 `security_invoker` | 删除视图段；表/索引/触发器 DDL 移入 bootstrap/迁移；整文件归档 `docs/legacy/sql/` |
| `supabase_add_province.sql` | `:39-53`、`:56-81` | v2，含 `province`，无 `security_invoker`；重跑会静默清空保护 | 全文归档；province DDL 与视图已由 P4 迁移覆盖 |
| `supabase_add_province_simple.sql` | 无视图 | province DDL 重复 | 归档 |
| `create_score_distribution.sql` | `:30-40`（`score_distribution_stats`） | 无 `security_invoker` | 删除视图段；表 DDL 移入 bootstrap；视图归档 |
| `scripts/score_distribution_setup.py` | `:60-70` | 内嵌同一视图，无 `security_invoker`；建表语句还缺 `rank`/`category` | 归档（非产品代码） |
| `enable_rls_score_distribution_view.sql` | — | 对视图 `ENABLE RLS` 必报错（已是 stub） | 移 `docs/legacy/sql/` |
| `enable_rls_score_distribution.sql` | — | 历史开放写策略（stub） | 移 `docs/legacy/sql/` |
| `enable_rls_all_tables.sql` | — | 历史策略（stub） | 移 `docs/legacy/sql/` |
| `security_fix_rls.sql` | — | 历史策略（stub） | 移 `docs/legacy/sql/` |
| `auth_otps_table_setup.sql` | — | 0 字节 | 保留该表 + P0 锁死；用 P3 生成迁移替代，空文件可删除 |
| `supabase/verify_rls.sql` | — | §8.1 对缺表仍 `CONTINUE` | 建议改为缺表即 FAIL（本轮未改） |

归档执行原则：**先删视图段，再归档整文件**；避免"文件还在、视图又被重跑"导致 P4 回退。

## 6. 无法验证项

1. `auth_otps` 的列宽、可空性、默认值、主键/唯一约束、索引、owner、注释；
2. 现网三个视图当前是否真的带 `security_invoker`（PostgREST 读不到 `pg_class.reloptions`；需 `verify_rls.sql` 在库侧执行）；
3. 现网各表 `relrowsecurity` 的真实值；
4. Supabase 服务端精确小版本（本文用 PostgreSQL 16.4 行为验证；15+ 均支持 `security_invoker`）；
5. `volunteer_plans` 历史上是否短暂存在过（404 不能 100% 排除权限原因）——已决定删除，不再追查结构；
6. 三张基表（`admission_scores` / `major_scores` / `score_distribution`）的 anon SELECT 策略是否齐全——PostgREST 匿名探测读不到 `pg_policies`，也不能证明行级覆盖完整，必须在库侧按 §8.1 核查。

补齐方式：在具备 `SUPABASE_DB_URL` 的环境执行 P3 生成脚本，并运行 `supabase/verify_rls.sql`。

## 7. 已拍板事项与依据

1. **`auth_otps` 保留并立即锁死**：已落 P0 迁移。全仓唯一直接访问点是 `supabase/functions/send-otp/index.ts:30`（service_role insert）；前端已改用 `signInWithOtp`/`verifyOtp`，没有对 `auth_otps` 的查询。
2. **`volunteer_plans` 删除，不建表**：全仓无运行时读写，仅 `src/lib/supabase.ts:29` 死常量与一次性运维脚本；删除补丁见 `p3/volunteer_plans_dead_code.diff`，引用清单见 `p3/volunteer_plans_audit.md`。
3. **视图 DDL 唯一归属**：三个视图只保留在 P4 迁移中；根目录脚本视图段按 §5.2 删除并归档。

补丁应用顺序（已实测）：

```text
1. git apply data-governance/p3-p4/p3/volunteer_plans_dead_code.diff
2. git apply data-governance/p3-p4/p3/rls_single_source_fail_fast.diff
```

## 8. 部署前置检查与验收清单

### 8.1 P4 前置：三张基表的 anon 读权限与策略

P4 会把三个视图改为 `security_invoker=true`，视图开始继承基表 RLS。执行 P4 前，必须在**目标库**用只读 SQL 确认（Supabase 固定有 `anon` 角色；自建实例请替换为实际匿名角色）：

```sql
SELECT 'admission_scores' AS table_name,
       has_table_privilege('anon', 'public.admission_scores', 'SELECT') AS anon_select
UNION ALL
SELECT 'major_scores',
       has_table_privilege('anon', 'public.major_scores', 'SELECT')
UNION ALL
SELECT 'score_distribution',
       has_table_privilege('anon', 'public.score_distribution', 'SELECT');

SELECT tablename, policyname, cmd, roles
FROM pg_policies
WHERE schemaname = 'public'
  AND tablename IN ('admission_scores', 'major_scores', 'score_distribution')
ORDER BY tablename, policyname;
```

通过标准：

- 三行 `anon_select` 全部为 `true`；
- `pg_policies` 中三张表**各至少一条** `cmd` 为 `SELECT` 或 `ALL`、且 `roles` 含 `anon`（或 `{public}`）的策略。

不满足时：**先补策略，再执行 P4**。否则 `security_invoker=true` 生效后，公开页会返回空结果或 `42501 permission denied`。

> ⚠️ 这条不能只靠匿名只读探测推断：anon 能读到几行可能只是部分策略/部分列，且 PostgREST 暴露不了 `pg_policies`。必须以库侧查询为准。

### 8.2 执行顺序与硬性禁止项

> 🔴 **P0 只对已有 `auth_otps` 的环境执行。新环境必须先执行 P3 建表；否则 P0 会在预检处 `RAISE EXCEPTION`，整批迁移被中断。** 正确顺序是 P3 建表 → RLS → P4 → P0。若决定退役 `auth_otps`，删除 P0 而不是跳过。
>
> 🔴 **`20261215000000_rls_single_source.sql` 是已应用迁移，`supabase db push` 不会对已有库重跑。** 已有库必须手工重跑该文件；否则 fail-fast 与 `volunteer_plans` 清理只对 fresh 环境生效。fail-fast 前置检查目前把 `auth_otps` 列为必需表；若后续退役该表，须同步修改检查项与 `verify_rls.sql` 清单。
>
> 🔴 **P4 必须先在可连库的 staging 验证，不能直接上生产。** 用 fresh（按仓库脚本全新建）/ 旧版（执行过 `supabase_admission_scores.sql`）/ 现网（执行过 `supabase_add_province.sql`）三种起始状态各跑两遍，确认第二遍幂等、无 `cannot drop columns` / `cannot change name`、三视图 `reloptions` 均含 `security_invoker=true`。
>
> 🔴 **PGlite 不能替代 Supabase 的 RLS/授权行为验证。** PGlite 只验证了 SQL 语法、`CREATE OR REPLACE VIEW` 的 reloptions 语义和幂等性；它没有 Supabase 的 `anon`/`authenticated`/`service_role` 角色体系、默认 GRANT、PostgREST 暴露面与真实策略数据。P4 涉及的 `security_invoker` 实际读行为必须在 staging 用 anon key 做端到端查询验证（本仓库当前环境不具备该连接）。

推荐部署顺序：

```text
0. 库侧执行 §8.1 前置检查（缺策略先补）
1. staging：fresh / 旧版 / 现网 三态各跑两遍 P4
2. staging：anon 端到端查询三个视图（非空、无 42501）
3. 生产低峰：P4（DROP/CREATE 有短暂排他锁）→ 复跑 supabase/verify_rls.sql
4. 确认 P3 已生成后再执行 P0
```

### 8.3 验收清单

- [ ] §8.1 三表 `anon_select=true`，且各有一条 anon SELECT 策略
- [ ] P4 在 staging 三态 × 两遍全部通过
- [ ] 三个视图 `reloptions` 均含 `security_invoker=true`
- [ ] 三个视图均含 `province` 列（P4 迁移自检已覆盖全部三个）
- [ ] anon 查询三视图非空、无 42501
- [ ] P3 生成并应用后，P0 自检通过（anon/authenticated 表级+列级权限均为 false）
- [ ] `p0/check_p0_tx_drift.sh` 通过（两版去掉事务行后 sha256 一致）

## 9. PR 描述模板（数据层）

> 复制到 PR 描述，按实际勾选；不适用的条目写明原因。

```markdown
## 数据层变更

### 变更摘要
- P0：auth_otps 止血（RLS + 表级/列级权限收回 + 仅 service_role）
- P4：三个统计视图收敛为含 province + security_invoker 的唯一版本
- RLS fail-fast 与 volunteer_plans 清理

### 部署前确认（必须逐项勾选）
- [ ] `20261215000000_rls_single_source.sql` 是**已应用迁移**，`supabase db push` 不会对已有库重跑；本 PR 已在所有已有库**手工重跑**该文件，否则 fail-fast 与 volunteer_plans 清理只对 fresh 环境生效
- [ ] fail-fast 前置检查把 `auth_otps` 列为**必需表**，本次保留该表；若退役 auth_otps，已同步修改 `20261215000000` 的检查项与 `supabase/verify_rls.sql` 的目标表清单（当前不适用）
- [ ] P0 只对已有 auth_otps 的环境执行；新环境已先执行 P3 建表（否则整批迁移会被 `RAISE EXCEPTION` 中断）
- [ ] P4 已在可连库 staging 按 fresh / 旧版 / 现网三态各跑两遍
- [ ] §8.1 三张基表 anon SELECT 权限与策略已核查；缺失已先补策略
- [ ] `p0/check_p0_tx_drift.sh` 通过
- [ ] 根目录旧视图脚本已按 §5.2 删除视图段并归档

### 回滚
- P4：`ALTER VIEW ... RESET (security_invoker)`；province 列需先回滚视图再删
- P0：按变更前 GRANT 记录恢复（会重新暴露验证码，强烈不建议）

### 验证记录
- 附 `evidence/verification_2026-12-16.md` 或等价输出
```
