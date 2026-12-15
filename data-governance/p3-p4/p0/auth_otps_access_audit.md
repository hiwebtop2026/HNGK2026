# `auth_otps` 全仓访问点审计（含 `supabase/functions`）

> 目的：确认 P0 锁死迁移（收回 anon/authenticated、只授 service_role）不会误伤除 Edge Function 之外的调用方。

## 1. 直接查询 `auth_otps` 的可执行代码

| 文件:行 | 语句 | 使用角色 | 结论 |
| --- | --- | --- | --- |
| `supabase/functions/send-otp/index.ts:30` | `supabase.from('auth_otps').insert({ email, code, expires_at, used: false })` | `SUPABASE_SERVICE_ROLE_KEY`（`index.ts:21-24` 创建 client） | **唯一直接写入方**；service_role 不受 RLS 限制，P0 保留其 SELECT/INSERT/UPDATE/DELETE 即可 |

全仓没有其它 `.from('auth_otps')`、`FROM auth_otps`、`INSERT INTO auth_otps` 等读写语句。

## 2. 前端与业务代码

- `src/` 下没有任何 `auth_otps` 引用；
- 注册流程已改用 Supabase Auth 内置能力：
  - `src/store/authStore.ts:253` `supabase.auth.signInWithOtp(...)`
  - `src/store/authStore.ts:314` `supabase.auth.verifyOtp(...)`
- 因此 P0 收回 anon/authenticated 权限不会影响前端。

## 3. 基础设施 / 文档引用（非运行时访问）

| 文件:行 | 内容 |
| --- | --- |
| `supabase/migrations/20261215000000_rls_single_source.sql:21` | 设计说明：auth_otps 仅供 service_role |
| `:50` | RLS 目标表清单 |
| `:151` | §3.4 说明：零策略 |
| `:201`、`:214` | §5 验证查询表数组 |
| `supabase/verify_rls.sql:15`、`:40`、`:57`、`:86-91`、`:140`、`:210-217` | RLS 验证清单与零策略断言 |
| `security_fix_rls.sql:5` | 历史说明（stub） |
| `CHANGELOG.md:13` | v1.1.0 历史变更说明 |
| `auth_otps_table_setup.sql` | 0 字节空文件；P3 生成迁移应替代它 |

## 4. 结论

1. P0 的 `REVOKE ALL ... FROM anon, authenticated` + 只授 `service_role` **不会误伤应用**：前端已不使用该表，唯一写入方使用 service_role。
2. `send-otp` Edge Function 是第二套自建 OTP；是否退役另行决定。本轮按"保留并锁死"执行，因此 P0 给它保留了 `SELECT, INSERT, UPDATE, DELETE`。
3. P0 自检要求表上**零策略**；若线上存在历史策略，迁移会失败并列出策略名，需人工确认后删除，不会静默放过。
