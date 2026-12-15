# `volunteer_plans` 全仓引用审计与死代码删除补丁

## 1. 结论

**没有任何应用运行时读写 `volunteer_plans`。** 全仓引用只分为四类：

1. 前端一个未被使用的常量 `TABLES.VOLUNTEER_PLANS`；
2. 一次性运维脚本 `scripts/clear_all_users.*`（清理用户数据时顺手统计/删除该表）；
3. RLS 单一真源与验证脚本里的表清单/策略块；
4. 文档与 CHANGELOG 的历史描述。

线上 PostgREST 返回 `PGRST205`（schema cache 无此表），仓库也没有任何 `CREATE TABLE ... volunteer_plans`。因此按架构师口径执行**删除死代码**，不建表。

## 2. 引用清单（文件:行）

### 2.1 应用运行时代码

| 文件:行 | 内容 | 结论 |
| --- | --- | --- |
| `src/lib/supabase.ts:29` | `VOLUNTEER_PLANS: 'volunteer_plans',` | 仅导出常量，全仓无 `TABLES.VOLUNTEER_PLANS` 消费方，死代码 |

### 2.2 一次性运维脚本

| 文件:行 | 内容 | 结论 |
| --- | --- | --- |
| `scripts/clear_all_users.sql:15` | `SELECT 'volunteer_plans', count(*) FROM volunteer_plans;` | 统计语句；表不存在时该脚本会报错 |
| `scripts/clear_all_users.sql:22` | `-- DELETE FROM volunteer_plans;` | 注释 |
| `scripts/clear_all_users.sql:36` | `-- SELECT setval('volunteer_plans_id_seq', 1);` | 注释 |
| `scripts/clear_all_users.sql:46` | `-- SELECT 'volunteer_plans', count(*) ...` | 注释 |
| `scripts/clear_all_users.py:29` | `print("  - volunteer_plans（用户志愿方案）")` | 提示文案 |
| `scripts/clear_all_users.py:50-51` | `supabase.table('volunteer_plans').select(...)` | 统计调用 |
| `scripts/clear_all_users.py:60-61` | `supabase.table('volunteer_plans').delete()...` | 删除调用 |

### 2.3 RLS / 验证基础设施

| 文件:行 | 内容 | 结论 |
| --- | --- | --- |
| `supabase/migrations/20261215000000_rls_single_source.sql:19` | 私有表说明含 volunteer_plans | 文案 |
| `:49` | `target_tables` 含 `volunteer_plans` | 目标清单 |
| `:130-149` | §3.3 volunteer_plans 四条 owner 策略 | 策略块 |
| `:201`、`:214` | §5 验证查询的表数组 | 验证清单 |
| `supabase/verify_rls.sql:14` | 注释 | 文案 |
| `:39` | 存在性检查 VALUES | 清单 |
| `:57` | 策略明细 IN 列表 | 清单 |
| `:80` | 私有表策略检查 IN 列表 | 清单 |
| `:139` | 自动断言 target_tables | 清单 |
| `:149` | `private_tables` | 清单 |
| `:257` | "9 张目标表" | 计数文案 |

### 2.4 仅文档（不纳入删除补丁）

| 文件:行 | 内容 |
| --- | --- |
| `DEV_DOCUMENTATION.md:377` | 数据表说明里的 `volunteer_plans` 行 |
| `DEV_DOCUMENTATION.md:713` | "用户私有数据（profiles, volunteer_plans）启用 RLS" |
| `CHANGELOG.md:12` | v1.1.0 历史变更说明 |

历史文档与 CHANGELOG 保留原样，避免改写已发布记录；后续文档整理时再单独更新。

## 3. 删除补丁

文件：`data-governance/p3-p4/p3/volunteer_plans_dead_code.diff`（217 行，基于 `main @ ca4b714`）。

覆盖 5 个文件：

- `src/lib/supabase.ts`：删除 `TABLES.VOLUNTEER_PLANS`；
- `scripts/clear_all_users.sql`：删除统计/注释里的 volunteer_plans；
- `scripts/clear_all_users.py`：删除提示、统计、删除调用，并把后续步骤序号前移；
- `supabase/migrations/20261215000000_rls_single_source.sql`：从目标清单与 §5 验证数组移除，删除 §3.3 策略块；
- `supabase/verify_rls.sql`：从所有清单/注释/断言移除，"9 张目标表"改为"8 张"。

验证：

```text
git apply --check volunteer_plans_dead_code.diff   -> 通过
apply 后 RLS 文件中 volunteer_plans 出现次数         -> 0
在 PG 16.4 上执行应用后的 RLS 迁移（8 表）两次      -> 均通过，策略总数 9
删除 usage_logs 后再执行                            -> 按预期 RAISE EXCEPTION
```

## 4. 与 P3 fail-fast 补丁的应用顺序

`rls_single_source_fail_fast.diff` 已基于**删除 volunteer_plans 之后**的 RLS 文件重新生成，因此必须按以下顺序应用：

```text
1. git apply data-governance/p3-p4/p3/volunteer_plans_dead_code.diff
2. git apply data-governance/p3-p4/p3/rls_single_source_fail_fast.diff
```

已实测两步可顺序应用，第二步 `--check` 通过。若顺序颠倒，第二步会因上下文不匹配失败。

## 5. 遗留说明

- `data-governance/p3-p4/p3/build_p3_migration.sh` 与 `p3_create_missing_tables.template.sql` 仍包含 `volunteer_plans` 段（上一轮按"两张表"设计）。按本轮决定它们已不再适用；按架构师要求**暂时收起、不改动**，等只读连接恢复后应改为仅 `auth_otps`，或直接删除该段。
- `supabase_major_scores.sql` / `supabase_admission_scores.sql` 等建表脚本没有 `volunteer_plans` 的 DDL，无需改动。
