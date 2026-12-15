# 验证记录（2026-12-16）

> 所有命令均为只读；未修改仓库现有文件、未写入线上库、未 commit/push。
> 线上项目：`jhcyqhtgtnomqvcdeeuo.supabase.co`（只使用仓库内遗留的 anon 公开 key，`role=anon`，未使用 service_role）。
> PG 行为验证使用 PGlite（PostgreSQL 16.4 WASM），与 Supabase 服务端同主版本；**不是**线上库本身。

## 1. 环境与凭据

```text
$ which psql pg_dump
(无输出)

$ ls .env*
.env.example        # 仅占位符，无真实 SUPABASE_DB_URL / SUPABASE_DB_PASSWORD

$ ls ~/.postgres-mcp/connections.yaml
不存在

$ postgres_mcp_list_connection_profiles
{"profiles": []}
```

结论：无法执行 `pg_dump`，无法读取 `pg_class` / `pg_policies` / 约束 / 索引。

## 2. 线上只读探测（PostgREST，anon）

### 2.1 目标表存在性

| 表 | HTTP | 响应摘要 |
| --- | --- | --- |
| `admission_scores` | 200 | 有数据 |
| `major_scores` | 200 | 有数据 |
| `score_distribution` | 200 | 有数据 |
| `subject_requirements` | 200 | 有数据 |
| `school_info` | 200 | 空 |
| `profiles` | 200 | `[]`（RLS 生效时也会是空） |
| `usage_logs` | 200 | `[]` |
| `auth_otps` | 200 | `[{"id":...,"email":"<redacted>","code":"<redacted>"}]` |
| `volunteer_plans` | 404 | `PGRST205 Could not find the table 'public.volunteer_plans' in the schema cache` |

### 2.2 视图列（证明现网是含 province 版本）

```text
GET /rest/v1/admission_score_stats?select=*&limit=1
[{"province":"海南","school_name":"清华大学","school_code":"0003","years_count":3,
  "min_score":826,"max_score":893,"avg_score":850,
  "score_2023":828,"score_2024":831,"score_2025":826}]

GET /rest/v1/group_score_changes?select=*&limit=1
[{"province":"海南","group_code":"000102","group_name":"北京大学(02)",
  "school_name":"北京大学","subject_requirement":"000",
  "score_2023":841,"score_2024":838,"score_2025":827,
  "change_23_24":-3,"change_24_25":-11}]

GET /rest/v1/score_distribution_stats?select=*&limit=1
[{"province":"海南","year":2026,"min_score":254,"max_score":800,
  "total_students":281592,"max_cumulative":70398}]
```

### 2.3 `auth_otps` 类型探测

```text
?id=eq.zzz          -> 22P02 invalid input syntax for type uuid
?expires_at=eq.zzz  -> 22007 invalid input syntax for type timestamp with time zone
?created_at=eq.zzz  -> 22007 invalid input syntax for type timestamp with time zone
?used=eq.zzz        -> 22P02 invalid input syntax for type boolean
?email=eq.zzz       -> 200 []
?code=eq.zzz        -> 200 []
```

### 2.4 安全发现

```text
GET /rest/v1/auth_otps?select=count -> [{"count":1}]  HTTP 200
```

anon 能读到验证码明文，说明 `auth_otps` 未按 RLS 单一真源"启用 RLS + 零策略"执行。

## 3. PG 16.4 视图行为验证

### 3.1 `CREATE OR REPLACE VIEW` 会重置 reloptions

```text
1) ALTER VIEW ... SET (security_invoker = true)
   -> reloptions = [ 'security_invoker=true' ]

2) CREATE OR REPLACE VIEW（列完全相同，不带 WITH）
   -> reloptions = null          # 静默丢失保护

3) 在 v2（province 首列）上执行 v1
   -> ERROR: cannot drop columns from view

4) 在 v1（无 province）上执行 v2
   -> ERROR: cannot change name of view column "school_name" to "province"

5) DROP VIEW + CREATE VIEW WITH (security_invoker = true)
   -> reloptions = [ 'security_invoker=true' ]

6) CREATE OR REPLACE VIEW ... WITH (security_invoker = true)
   -> reloptions = [ 'security_invoker=true' ]
```

### 3.2 P4 收敛迁移三状态测试

对 `data-governance/p3-p4/p4/20261216000100_p4_views_single_source.sql`：

```text
state fresh（无视图）       first run OK   second run OK
state v1（旧版无 province） first run OK   second run OK
state v2（现网含 province） first run OK   second run OK
```

每次运行后检查：

- `admission_score_stats` 首列为 `province`，共 10 列；
- `group_score_changes` 首列为 `province`，共 10 列；
- `score_distribution_stats` 6 列；
- 三个视图 `reloptions = security_invoker=true`；
- 迁移自检已扩展为逐视图校验 `security_invoker` 与 `province`（3 个视图全覆盖）；
- `anon` / `authenticated` 均有 `SELECT`。

依赖保护：

```text
CREATE VIEW dep_on_stats AS SELECT school_name FROM admission_score_stats;
再执行 P4 迁移
-> ERROR: 存在依赖这三个视图的下游对象，需先人工评估: public.dep_on_stats
```

### 3.3 RLS fail-fast 补丁测试（volunteer_plans 已删除后的版本）

对 `data-governance/p3-p4/p3/rls_single_source_fail_fast.diff`（基于删除 volunteer_plans 后的 RLS 文件重新生成）应用后的文件：

```text
8 张表 + 关键列齐全:
  run 1 OK
  run 2 OK
  策略数 = 9
  auth_otps 策略数 = 0
  relrowsecurity: 8 张表全部 true

删除 usage_logs 后:
  RAISE EXCEPTION: 缺少 表 public.usage_logs

删除 profiles.id 列后:
  RAISE EXCEPTION: 缺少 列 public.profiles.id
```

### 3.4 P3 生成器测试（用合成 dump，不代表真实 schema；当前已收起）

```text
P3_DUMP_DIR=/tmp/p3dumps OUT=/tmp/p3gen.sql bash build_p3_migration.sh
-> 生成成功，无残留占位符

在 PG 16.4 连续执行生成物两次:
  run 1 OK
  run 2 OK
  auth_otps 6 列、volunteer_plans 4 列，RLS 均 true，主键/索引保留

直接执行未生成的模板:
  RAISE EXCEPTION: P3 模板未生成，禁止执行
```

说明：这一步只验证"装配 + 幂等"逻辑，**不验证** `auth_otps` / `volunteer_plans` 的真实结构。
`volunteer_plans` 已被判定删除，生成器/模板按指示暂收起；恢复使用前必须删掉 `volunteer_plans` 段。

### 3.5 P0 锁死迁移测试

对 `supabase/migrations/20261216000200_p0_auth_otps_lockdown.sql`：

```text
初始状态（模拟泄露）:
  rls=false, anon SELECT=true, authenticated INSERT=true,
  service_role SELECT/INSERT=false, policies=0

run 1 OK / run 2 OK
执行后:
  rls=true, anon/authenticated 无任何表权限,
  service_role SELECT/INSERT=true, policies=0

表不存在:
  RAISE EXCEPTION: P0 无法执行：public.auth_otps 不存在...

存在遗留策略:
  RAISE EXCEPTION: P0 自检失败: 存在策略 leak（roles=anon）

service_role 不存在:
  RAISE EXCEPTION: 角色 service_role 不存在
```

### 3.6 volunteer_plans 死代码补丁测试

```text
git apply --check volunteer_plans_dead_code.diff        -> 通过
应用后 RLS 文件 volunteer_plans 出现次数                -> 0
再 git apply --check rls_single_source_fail_fast.diff   -> 通过
两步顺序应用                                             -> 通过
```

### 3.7 只读核查 / 止血 / 复验三脚本测试（PG 16.4）

```text
A. 止血前执行 readonly_auth_otps_rls_acl.sql
   -> OK（只读事务，输出 relrowsecurity / pg_policies / 表级与列级授权 / ACL）

B. 执行 20261216000200_p0_auth_otps_lockdown.sql（已带 BEGIN/COMMIT）
   run 1 OK
   run 2 OK
   before: rls=false, anon SELECT=true, authenticated INSERT=true,
           service_role SELECT/INSERT=false, policies=0
           额外列级授权：anon SELECT(email, code)、authenticated UPDATE(used)
   after : rls=true,  anon/authenticated 表级与列级权限全部 false,
           service_role SELECT/INSERT=true, policies=0

C. 止血后执行 verify_auth_otps_lockdown.sql
   -> OK（anon/authenticated 均 42501；service_role 可读）

D. 止血前执行 verify_auth_otps_lockdown.sql
   -> 按预期 RAISE EXCEPTION，列出 20 项失败
      （RLS 未启用、anon/authenticated 仍有表级/列级权限等）

E. 止血后再次执行 readonly_auth_otps_rls_acl.sql
   -> OK
```

说明：`SET LOCAL ROLE anon/authenticated/service_role` 的行为复验在 PGlite 中可执行；
在 Supabase SQL Editor 中以 `postgres` 执行同样适用。

### 3.8 P0 双版本（CLI 无事务 / SQL Editor 带事务）测试

```text
CLI 版（migrations/，无 BEGIN/COMMIT）
  before: rls=false, anon 表级/列级可读, service_role 不可读
  run 1 OK -> rls=true, anon 表级/列级=false, service_role 可读, policies=0, anon=42501
  run 2 OK -> 同上（幂等）
  verify_auth_otps_lockdown.sql OK

SQL Editor 版（p0/sql_editor/，带 BEGIN/COMMIT）
  run 1 OK -> 与 CLI 版最终状态一致
  run 2 OK -> 同上（幂等）
  verify_auth_otps_lockdown.sql OK

check_p0_tx_drift.sh
  migration tx lines = 0，editor BEGIN=1 COMMIT=1
  去掉事务行后两份 sha256 相同 -> PASS
```



