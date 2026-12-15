-- ============================================================
-- P2 登录链路安全修复 · nickname_lookup：昵称 → 邮箱 服务端查询函数
-- ============================================================
-- 背景：客户端不再获取、也不再传递邮箱。邮箱解析只在服务端发生，由
--   Edge Function nickname-login（昵称 + 密码登录）调用本函数完成；
--   send-otp 保持现状（未接线的死代码），不在本改造范围内，也不得
--   引用本函数的「唯一消费方」身份。
--
-- 本迁移只做新增，不改动既有表、RLS 策略、触发器和函数，可单独回滚：
--   DROP FUNCTION IF EXISTS public.resolve_email_by_nickname(text);
--
-- 为什么用数据库函数而不是让 Edge Function 直接查 profiles：
--   1) 统一兜底：profiles 缺行时回退 auth.users 的用户元数据，避免建档触发器
--      上线前注册的历史用户无法登录；
--   2) 权限收口：显式 REVOKE / GRANT，把执行权限限定给 service_role，
--      即使 anon / authenticated 拿到函数名也无法调用（纵深防御）；
--   3) 返回的邮箱只允许在服务端流转，绝不下发客户端。
--
-- 安全要点：
--   * SECURITY DEFINER 且固定 search_path，避免 search_path 劫持；
--   * 先 REVOKE ALL FROM PUBLIC，再单独 GRANT 给 service_role（默认 PUBLIC 执行权被移除）；
--   * 昵称按 btrim 后精确匹配，与 profiles.nickname 的 UNIQUE 约束语义一致
--     （不改成忽略大小写，避免 Tom/tom 并存时命中不确定）；
--   * 本函数语义是「查不到就返回 NULL」，调用方（nickname-login）必须把
--     NULL 与密码错误合并为同一个 AUTH_FAILED 响应，禁止向客户端区分；
--   * 重复昵称 fail-closed：两处来源都先计数，匹配数 > 1 时返回 NULL 并记一条
--     数据异常日志（RAISE LOG，只记昵称哈希与命中数，不记明文昵称）。
--     宁可登录失败，也不在多个账号之间「猜」一个登录进去；
--   * 排序 ORDER BY u.created_at, u.id 只作为确定性兜底（计数 = 1 时结果唯一），
--     不是「同名优先选谁」的业务策略。
--
-- 部署顺序说明（重要）：
--   既有的 public.get_email_by_nickname(text) 目前仍被线上前端「昵称登录」调用。
--   本迁移**不**收回它的执行权限，否则迁移单独上线会立刻打断线上登录。
--   待 B1 客户端切换（昵称登录改走 Edge Function nickname-login）合并、前端不再
--   调用后，再新增一个“收缩”迁移把它的 anon / authenticated 执行权收回。
--   在此之前该函数仍是已知的邮箱暴露面，属于本次分步上线的临时窗口。
-- ============================================================

CREATE OR REPLACE FUNCTION public.resolve_email_by_nickname(p_nickname text)
RETURNS text
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_nickname      text := btrim(coalesce(p_nickname, ''));
  v_profile_hits  bigint;
  v_metadata_hits bigint;
  v_email         text;
BEGIN
  IF v_nickname = '' THEN
    RETURN NULL;
  END IF;

  -- ------------------------------------------------------------
  -- 首选来源：profiles.nickname 精确匹配，邮箱取 auth.users 中的权威值
  -- （profiles.email 是注册时快照，用户改邮箱后不会自动同步）
  -- 该路径受 profiles.nickname 的 UNIQUE 约束保护，正常恒为 0 或 1 行；
  -- 计数只为兜住「约束被历史脚本移除 / 脏数据」的异常局面。
  -- ------------------------------------------------------------
  SELECT count(*)
    INTO v_profile_hits
    FROM public.profiles p
    JOIN auth.users u ON u.id = p.id
   WHERE p.nickname = v_nickname;

  IF v_profile_hits > 1 THEN
    RAISE LOG 'nickname_lookup: duplicate nickname in profiles, nickname_hash=%, matches=%',
      substr(md5(v_nickname), 1, 16), v_profile_hits;
    RETURN NULL;
  END IF;

  IF v_profile_hits = 1 THEN
    SELECT u.email
      INTO v_email
      FROM public.profiles p
      JOIN auth.users u ON u.id = p.id
     WHERE p.nickname = v_nickname
     ORDER BY u.created_at, u.id
     LIMIT 1;
    RETURN v_email;
  END IF;

  -- ------------------------------------------------------------
  -- 兜底来源：建档触发器上线前注册的历史用户，昵称只存在于用户元数据中。
  -- 该来源**没有任何唯一性约束**，必须 fail-closed。
  -- ------------------------------------------------------------
  SELECT count(*)
    INTO v_metadata_hits
    FROM auth.users u
   WHERE u.raw_user_meta_data->>'nickname' = v_nickname;

  IF v_metadata_hits > 1 THEN
    RAISE LOG 'nickname_lookup: duplicate nickname in auth.users metadata, nickname_hash=%, matches=%',
      substr(md5(v_nickname), 1, 16), v_metadata_hits;
    RETURN NULL;
  END IF;

  IF v_metadata_hits = 0 THEN
    RETURN NULL;
  END IF;

  SELECT u.email
    INTO v_email
    FROM auth.users u
   WHERE u.raw_user_meta_data->>'nickname' = v_nickname
   ORDER BY u.created_at, u.id
   LIMIT 1;

  RETURN v_email;
END;
$$;

COMMENT ON FUNCTION public.resolve_email_by_nickname(text)
  IS 'P2 登录链路：仅供 service_role（Edge Function nickname-login）按昵称解析邮箱，禁止客户端调用；重复昵称 fail-closed（返回 NULL）';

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

-- 期望：
--   function_settings 含 search_path=public, pg_temp
--   function_owner = profiles_table_owner（通常为 postgres）
--   owner_can_select_auth_users = true
--   owner_can_select_profiles = true
--   profiles_force_rls = false
--   prosecdef = true（SECURITY DEFINER）
--
-- 判读规则（SECURITY DEFINER 以 owner 身份执行，权限/RLS 任一不满足都会静默失效）：
--   * function_owner <> profiles_table_owner → 禁止上线：先统一函数 owner
--     （迁移以表 owner 身份执行），或改为 SECURITY INVOKER + 显式授权。
--     不得用 has_table_privilege 为 true 反推可以上线（超级用户恒为 true）。
--   * owner_can_select_auth_users = false → 调用必报 42501，表现为 EF 返回 500 INTERNAL（硬失败）。
--   * owner_can_select_profiles = false 或 profiles_force_rls = true → 子查询静默返回 0 行，
--     表现为「所有昵称都提示昵称或密码错误」且没有任何报错（软失败，最危险）。
--     此时必须先显式 GRANT SELECT ON public.profiles TO <owner>，或取消 FORCE RLS。
-- 本组检查只读，不改动任何对象。
SELECT
  p.prosecdef                                            AS security_definer,
  p.proconfig                                            AS function_settings,
  pg_get_userbyid(p.proowner)                            AS function_owner,
  has_table_privilege(pg_get_userbyid(p.proowner), 'auth.users', 'SELECT')
                                                         AS owner_can_select_auth_users,
  has_table_privilege(pg_get_userbyid(p.proowner), 'public.profiles', 'SELECT')
                                                         AS owner_can_select_profiles,
  (
    SELECT pg_get_userbyid(c.relowner)
    FROM pg_class c
    JOIN pg_namespace n2 ON n2.oid = c.relnamespace
    WHERE n2.nspname = 'public' AND c.relname = 'profiles'
  )                                                      AS profiles_table_owner,
  (
    SELECT c.relforcerowsecurity
    FROM pg_class c
    JOIN pg_namespace n2 ON n2.oid = c.relnamespace
    WHERE n2.nspname = 'public' AND c.relname = 'profiles'
  )                                                      AS profiles_force_rls
FROM pg_proc p
JOIN pg_namespace n ON n.oid = p.pronamespace
WHERE n.nspname = 'public'
  AND p.proname = 'resolve_email_by_nickname';
