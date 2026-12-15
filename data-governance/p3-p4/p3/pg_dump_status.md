# P3：`auth_otps` / `volunteer_plans` 建表缺口——取证、阻断项与迁移装配说明

## 1. 结论（先看这段）

| 项 | 结论 |
| --- | --- |
| `auth_otps` | **线上库存在**，可只读探测到 1 行；但**没有可用的 `pg_dump` 导出**（缺凭据/工具），因此默认值、约束、索引、列宽、可空性**未验证**。 |
| `volunteer_plans` | PostgREST 返回 `PGRST205`（schema cache 无此表）；仓库无建表 DDL、前端无写入方。**极可能不存在**，但不能仅凭 404 断言（权限不足也会 404）。 |
| `pg_dump --schema-only` | **未执行**。缺 `SUPABASE_DB_URL` / `SUPABASE_DB_PASSWORD`，环境也没有 `pg_dump` / `psql`，MCP 连接配置为空。 |
| 是否产出 `CREATE TABLE` | **否**。按任务约束"禁止编造 DDL"，本目录只给出：导出脚本 + 幂等装配模板 + RLS fail-fast 补丁。真实 DDL 必须由 `build_p3_migration.sh` 生成。 |

> 安全侧同时发现一个**高优先级问题**：anon 公开 key 能直接读到 `auth_otps` 的 `email` 与明文 `code`（见 §3.3）。这说明该表当前**没有启用 RLS，或存在放行 anon 的策略**，与 RLS 单一真源"auth_otps 零策略、仅 service_role 可访问"的设计相反。需要单独处置。

## 2. 本次环境探测记录

### 2.1 数据库工具与凭据

```
$ which psql pg_dump
(无输出)
$ env | grep -iE 'supabase|database_url|pg'
(无输出)
$ ls .env*
-rw-r--r-- .env.example        # 只有占位符
$ cat ~/.postgres-mcp/connections.yaml
(不存在)
$ postgres_mcp_list_connection_profiles -> {"profiles": []}
```

缺少的具体项：

1. `SUPABASE_DB_URL` 或 `SUPABASE_DB_PASSWORD`（Supabase Dashboard → Settings → Database）；
2. `pg_dump` 可执行文件（`postgresql-client`，建议 15+）；
3. 具备 catalog 读取权限的只读数据库账号（`service_role` key 只能走 PostgREST，**不能**代替数据库密码做 `pg_dump`）。

### 2.2 可用的只读通道

仓库 `scripts/verify_database_setup.py:4`、`scripts/test_registration_flow.py:5`、`scripts/check_and_update_rls.py:7` 里遗留了线上项目 `jhcyqhtgtnomqvcdeeuo` 的 **anon 公开 key**（JWT `role=anon`）。用它可做 PostgREST 只读探测，但不能导出 DDL。

## 3. 只读取证结果（2026-12-16）

### 3.1 `auth_otps` 实际返回的行结构

```
GET /rest/v1/auth_otps?select=*&limit=2
HTTP 200
[{"id":"354d9f72-...","email":"<redacted>","code":"<redacted>",
  "expires_at":"2026-07-06T14:48:08.671+00:00","used":false,
  "created_at":"2026-07-06T14:38:09.702595+00:00"}]
```

列顺序（PostgREST 按表列顺序输出）：`id, email, code, expires_at, used, created_at`。

### 3.2 列类型探测（利用 PostgREST 的类型转换报错）

| 列 | 探测方式 | 返回值 | 可确认的类型 |
| --- | --- | --- | --- |
| `id` | `?id=eq.zzz` | `22P02 invalid input syntax for type uuid` | `uuid` |
| `expires_at` | `?expires_at=eq.zzz` | `22007 invalid input syntax for type timestamp with time zone` | `timestamptz` |
| `created_at` | `?created_at=eq.zzz` | 同上 | `timestamptz` |
| `used` | `?used=eq.zzz` | `22P02 invalid input syntax for type boolean` | `boolean` |
| `email` | `?email=eq.zzz` | `200 []`（无类型报错） | 字符串类，**无法区分 text / varchar(n)** |
| `code` | `?code=eq.zzz` | `200 []`（无类型报错） | 字符串类，**无法区分 text / varchar(n)** |

`id` 的值形如 UUID，`created_at` 是插入时刻（微秒精度），`expires_at` 由 Edge Function 写入 `now()+10min`，`used` 由 Edge Function 显式写 `false`。这些只能说明"数据形态"，**不能证明** `id`/`created_at` 有数据库默认值，也不能证明 `id` 是主键。

### 3.3 安全发现：anon 可读验证码

```
GET /rest/v1/auth_otps?select=count -> [{"count":1}]  HTTP 200
```

RLS 单一真源的设计是：`auth_otps` **只启用 RLS、不建任何策略**，因此 anon/authenticated 应读不到任何行（返回空数组或权限错误）。实测能读到完整行，说明二者之一成立：

- `auth_otps` 的 `relrowsecurity = false`（最可能：表是后来手工建的，没跑 RLS 迁移）；或
- 存在一条放行 anon 的 SELECT 策略（与仓库内所有脚本都不一致）。

两种都需要在数据库侧用 `supabase/verify_rls.sql` 确认并修复。**在补建表迁移之前，先确认这张表是否还应该存在**（见 §6）。

### 3.4 `volunteer_plans`

```
GET /rest/v1/volunteer_plans?select=*&limit=1
HTTP 404
{"code":"PGRST205","message":"Could not find the table 'public.volunteer_plans' in the schema cache"}
```

判断：PostgREST 的 schema cache 只包含"当前角色有权限"的表，所以 404 有两种可能：表不存在，或表存在但 anon 无任何权限。结合以下事实：

- 全仓库 SQL 中没有 `CREATE TABLE ... volunteer_plans`（`git log -S` 也只有单个初始提交，无法从历史找回）；
- 前端只有 `src/lib/supabase.ts:29` 的常量 `TABLES.VOLUNTEER_PLANS`，**没有任何读写调用**；
- 开发侧审计（`code-audit-2026-12.md` P2-1）也把 `TABLES.VOLUNTEER_PLANS` 标为未使用死代码。

结论：**该表在生产库中几乎可以确定不存在**，且当前没有任何业务依赖。

## 4. 无法验证的清单（必须等 pg_dump 才能补）

- 列的精确定义：`text` vs `varchar(n)`、是否 `NOT NULL`；
- 默认值：`id` 是否 `gen_random_uuid()`、`created_at` 是否 `now()`；
- 约束：主键/唯一键/外键/CHECK；
- 索引：名称、列、是否唯一、是否部分索引；
- 表的 owner、GRANT、RLS 实际状态；
- 注释（COMMENT）、触发器、序列归属；
- `volunteer_plans` 的全部结构（表是否存在都未最终确认）。

因此**不提供任何 `CREATE TABLE` 文本**。

## 5. 交付物与用法

### 5.1 `build_p3_migration.sh`（生成器）

有凭据时执行：

```bash
SUPABASE_DB_URL='postgresql://postgres.<ref>:<password>@<host>:5432/postgres' \
  bash data-governance/p3-p4/p3/build_p3_migration.sh
```

脚本会：

1. 对 `public.auth_otps`、`public.volunteer_plans` 分别执行
   `pg_dump --schema-only --no-owner --no-privileges -t ...`；
2. 过滤 `SET` / `SELECT pg_catalog.set_config` / `\restrict` 等非 DDL 行；
3. 把两段 DDL 填入模板的两个占位符，输出
   `supabase/migrations/20261214000000_p3_create_missing_tables.sql`；
4. 若 `volunteer_plans` 不存在，`pg_dump` 会报 `no matching tables were found`，
   脚本直接失败并提示先做架构决策，**不会**自动补一张猜出来的表。

离线复核模式（已有 dump 文件）：

```bash
P3_DUMP_DIR=/path/to/dumps OUT=/tmp/p3.sql \
  bash data-governance/p3-p4/p3/build_p3_migration.sh
```

### 5.2 `p3_create_missing_tables.template.sql`（模板）

- 带 sentinel，**直接执行必然抛异常**，防止误用；
- 生成后的语义：表不存在 → 执行完整 pg_dump DDL；表已存在 → 完全跳过（幂等）；
- 末尾对两张表 `ENABLE ROW LEVEL SECURITY`，形成 fail-closed 基线；
- **不定义任何策略**，策略仍只来自 RLS 单一真源迁移。

### 5.3 `rls_single_source_fail_fast.diff`（对现有迁移的补丁）

不改原文件，只给 unified diff。内容：

1. 新增 §0 前置检查：9 张表 + `profiles.id` / `usage_logs.user_id` / `volunteer_plans.user_id` 缺失即 `RAISE EXCEPTION`；
2. §1 的 `RAISE NOTICE ... CONTINUE` 改为 `RAISE EXCEPTION`；
3. §2 的静默 `CONTINUE` 改为 `RAISE EXCEPTION`；
4. §3.1/3.2 补 `ELSE RAISE EXCEPTION`，§3.3 的 NOTICE 改为 EXCEPTION；
5. §4 `security_invoker` 设置失败由 NOTICE 改为 EXCEPTION（不再静默降级）。

已在 PG 16.4 验证：9 表齐全时连续执行两次通过（13 条策略）；缺 `volunteer_plans` 或缺 `profiles.id` 时按预期抛异常。测试记录见 `../evidence/verification_2026-12-16.md`。

> 注意迁移顺序：补表迁移必须排在 RLS 迁移**之前**（建议时间戳 `20261214000000`），否则新环境会被 fail-fast 前置检查直接拦下。已有库不会自动重跑 RLS 迁移，补表后需手工再执行一次 `20261215000000_rls_single_source.sql`（该文件本身幂等）。

## 6. 需要架构师先决策的两点

1. **`auth_otps` 是否继续保留？**
   前端注册已改用 Supabase Auth 的 `signInWithOtp` / `verifyOtp`（`src/store/authStore.ts:253/314`），`supabase/functions/send-otp` 是第二套自建 OTP（SendGrid + 自建表），开发审计建议只保留一套。若决定退役，则 P3 不应"补建表"，而应：删除空文件 `auth_otps_table_setup.sql`、归档 Edge Function、对线上表做只读/删除处置（先确认无调用）。若决定保留，再走本目录的导出与迁移流程。

2. **`volunteer_plans` 是否应该存在？**
   当前没有任何读写方，属于死代码。若短期不做"志愿方案云端保存"功能，建议从 RLS 目标表清单移除该表、删除 `TABLES.VOLUNTEER_PLANS`，而不是新建一张空表；若要做该功能，再先设计表结构并纳入 p3 生成流程。

在这两点拍板前，本目录的 P3 迁移保持"可生成但未生成"的状态是安全的。
