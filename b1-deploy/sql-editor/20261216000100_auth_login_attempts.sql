BEGIN;
-- ============================================================
-- P2 登录链路安全修复 · auth_login_attempts：Edge Function 限频计数表
-- ============================================================
-- 消费方：仅 Edge Function nickname-login（rateLimit.ts），用 service_role 读写。
--   客户端、anon、authenticated 均不可见、不可写。
--
-- 设计要点：
--   * bucket_hash 存 sha256(维度 + 明文键) 的十六进制摘要，不落明文昵称 / IP；
--   * outcome 取 'auth_failed' / 'ok'（成功只写 IP 维度），用于事后统计与告警；
--   * RLS 启用且**不建任何策略** → 除 service_role（BYPASSRLS）外零访问路径；
--     另显式 REVOKE 表与序列权限，避免 anon/authenticated 通过 PostgREST 探测。
--
-- 保留期与清理：
--   * 只保留 7 天。Edge Function 在 recordLoginAttempt() 里按约 5% 采样概率
--     惰性删除 created_at < now() - 7 days 的历史行；不再依赖数据库定时任务。
--   * 若后续启用 pg_cron，可改为
--       select cron.schedule('prune-auth-login-attempts', '17 * * * *',
--         $$delete from public.auth_login_attempts where created_at < now() - interval '7 days'$$);
--     与惰性清理并存不冲突。
--
-- 回滚：
--   DROP TABLE IF EXISTS public.auth_login_attempts;
-- ============================================================

create table if not exists public.auth_login_attempts (
  id          bigserial primary key,
  bucket_hash text        not null,
  outcome     text        not null,
  created_at  timestamptz not null default now()
);

-- 主查询形态：按桶取窗口内记录（count / 最早一条），倒序索引同时服务两者
create index if not exists auth_login_attempts_bucket_created_idx
  on public.auth_login_attempts (bucket_hash, created_at desc);

-- 惰性清理：按时间扫全表
create index if not exists auth_login_attempts_created_idx
  on public.auth_login_attempts (created_at);

comment on table public.auth_login_attempts is
  'P2 nickname-login 限频计数（7 天保留）。bucket_hash 为 sha256 摘要，禁止写入明文昵称/IP；仅 service_role 可访问';
comment on column public.auth_login_attempts.bucket_hash is
  '限频桶键的 sha256 摘要，三个维度各自带 scope 前缀做 domain separation：
   nl:np -> sha256("nl:np|<nickname>|<ip>")，nl:n -> sha256("nl:n|<nickname>")，
   nl:ip -> sha256("nl:ip|<ip>")；禁止写入无前缀摘要或明文昵称/IP';
comment on column public.auth_login_attempts.outcome is
  'auth_failed（计入昵称类窗口）/ ok（仅计入 IP 窗口）';

-- RLS 启用 + 零策略：即使有人拿到 anon key 直连 PostgREST 也读不到、写不进
alter table public.auth_login_attempts enable row level security;

-- 显式收权（默认 PUBLIC 无表权限，但避免历史 GRANT 或后续默认权限带来的漂移）
revoke all on table public.auth_login_attempts from public;
revoke all on table public.auth_login_attempts from anon, authenticated;
grant select, insert, delete on table public.auth_login_attempts to service_role;
grant usage, select on sequence public.auth_login_attempts_id_seq to service_role;

-- ------------------------------------------------------------
-- 验证（执行后人工确认）
-- ------------------------------------------------------------
-- 期望：rls_enabled = true，policy_count = 0，
--       anon_can_select = false，authenticated_can_insert = false，service_role_can_insert = true
SELECT
  c.relrowsecurity                                                        AS rls_enabled,
  (SELECT count(*) FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'auth_login_attempts')     AS policy_count,
  has_table_privilege('anon', 'public.auth_login_attempts', 'SELECT')      AS anon_can_select,
  has_table_privilege('authenticated', 'public.auth_login_attempts', 'INSERT')
                                                                          AS authenticated_can_insert,
  has_table_privilege('service_role', 'public.auth_login_attempts', 'INSERT')
                                                                          AS service_role_can_insert
FROM pg_class c
JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = 'public' AND c.relname = 'auth_login_attempts';
COMMIT;
