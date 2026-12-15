-- ============================================================
-- P2 登录链路安全修复 · 步骤 1/3：昵称 → 邮箱 服务端查询函数
-- ============================================================
-- 背景：客户端不再获取、也不再传递邮箱。验证码改由 Edge Function
--   send-otp 按「昵称」在服务端解析出邮箱后发送，客户端全程接触不到邮箱。
--
-- 本迁移只做新增，不改动既有表、RLS 策略、触发器和函数，可单独回滚：
--   DROP FUNCTION IF EXISTS public.resolve_email_by_nickname(text);
--
-- 为什么用数据库函数而不是让 Edge Function 直接查 profiles：
--   1) 统一兜底：profiles 缺行时回退 auth.users 的用户元数据，避免建档触发器
--      上线前注册的历史用户收不到验证码；
--   2) 权限收口：显式 REVOKE / GRANT，把执行权限限定给 service_role，
--      即使 anon / authenticated 拿到函数名也无法调用（纵深防御）；
--   3) 返回的邮箱只允许在服务端流转，绝不下发客户端。
--
-- 安全要点：
--   * SECURITY DEFINER 且固定 search_path，避免 search_path 劫持；
--   * 先 REVOKE ALL FROM PUBLIC，再单独 GRANT 给 service_role（默认 PUBLIC 执行权被移除）；
--   * 昵称按 trim 后精确匹配，与 profiles.nickname 的 UNIQUE 约束语义一致
--     （不改成忽略大小写，避免 Tom/tom 并存时命中不确定）。
--
-- 部署顺序说明（重要）：
--   既有的 public.get_email_by_nickname(text) 目前仍被线上前端「昵称登录」调用。
--   本迁移**不**收回它的执行权限，否则迁移单独上线会立刻打断线上登录。
--   待第 3 步客户端改造合并、前端不再调用后，再新增一个“收缩”迁移把它的
--   anon / authenticated 执行权收回。在此之前该函数仍是已知的邮箱暴露面，
--   属于本次分步上线的临时窗口，评审时请一并确认。
-- ============================================================

CREATE OR REPLACE FUNCTION public.resolve_email_by_nickname(p_nickname text)
RETURNS text
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT COALESCE(
    -- 首选：profiles.nickname 精确匹配，邮箱取 auth.users 中的权威值
    -- （profiles.email 是注册时快照，用户改邮箱后不会自动同步）
    (
      SELECT u.email
      FROM public.profiles p
      JOIN auth.users u ON u.id = p.id
      WHERE p.nickname = btrim(p_nickname)
      LIMIT 1
    ),
    -- 兜底：建档触发器上线前注册的历史用户，昵称只存在于用户元数据中
    (
      SELECT u.email
      FROM auth.users u
      WHERE u.raw_user_meta_data->>'nickname' = btrim(p_nickname)
      LIMIT 1
    )
  );
$$;

COMMENT ON FUNCTION public.resolve_email_by_nickname(text)
  IS 'P2 登录链路：仅供 service_role（Edge Function send-otp）按昵称解析邮箱，禁止客户端调用';

-- 收回默认授予 PUBLIC 的执行权限，只保留 service_role
REVOKE ALL ON FUNCTION public.resolve_email_by_nickname(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.resolve_email_by_nickname(text) FROM anon, authenticated;
GRANT EXECUTE ON FUNCTION public.resolve_email_by_nickname(text) TO service_role;

-- ------------------------------------------------------------
-- 验证（执行后人工确认）
-- ------------------------------------------------------------
-- 期望：anon_can_execute = false，authenticated_can_execute = false，service_role_can_execute = true
SELECT
  has_function_privilege('anon', 'public.resolve_email_by_nickname(text)', 'EXECUTE') AS anon_can_execute,
  has_function_privilege('authenticated', 'public.resolve_email_by_nickname(text)', 'EXECUTE') AS authenticated_can_execute,
  has_function_privilege('service_role', 'public.resolve_email_by_nickname(text)', 'EXECUTE') AS service_role_can_execute;

-- 期望：prosecdef = true（SECURITY DEFINER），proconfig 含 search_path=public, pg_temp
SELECT
  p.prosecdef,
  p.proconfig
FROM pg_proc p
JOIN pg_namespace n ON n.oid = p.pronamespace
WHERE n.nspname = 'public'
  AND p.proname = 'resolve_email_by_nickname';
