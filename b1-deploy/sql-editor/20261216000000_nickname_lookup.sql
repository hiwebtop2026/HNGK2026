BEGIN;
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
  v_nickname text := btrim(coalesce(p_nickname, ''));
  v_matches  bigint;
  v_email    text;
BEGIN
  IF v_nickname = '' THEN
    RETURN NULL;
  END IF;

  -- ------------------------------------------------------------
  -- 两个来源**合并去重后统一计数**（跨来源 fail-closed）：
  --   来源 A：profiles.nickname 精确匹配（有 UNIQUE 约束，正常 0/1 行）
  --   来源 B：auth.users.raw_user_meta_data->>'nickname'（历史用户兜底，无任何唯一性）
  --
  -- 为什么必须先 UNION 再计数，而不是「A 命中就不再查 B」：
  --   注册时昵称同时写入 profiles.nickname 与 user_metadata.nickname，若 A 有 1 行、
  --   B 另有 1 个**不同**账号同名，先查 A 会直接返回 A 的邮箱，等于把「重名」
  --   静默变成「选最早那个登进去」——越权。合并计数后总数 > 1 一律返回 NULL。
  --
  -- 为什么用 UNION（去重）而不是 UNION ALL：
  --   同一账号会同时命中 A 与 B，UNION ALL 会把每个正常用户都算成 2 行，
  --   导致所有昵称登录 fail-closed。UNION 按 (id, email, created_at) 去重，
  --   每个 user.id 只计一次。
  --
  -- 邮箱一律取 auth.users 的权威值：profiles.email 是注册时快照，用户改邮箱后不同步。
  -- ORDER BY m.created_at, m.id 只在「唯一命中」时保证确定性，不承担选人策略。
  -- ------------------------------------------------------------
  WITH m AS (
    SELECT u.id, u.email, u.created_at
      FROM public.profiles p
      JOIN auth.users u ON u.id = p.id
     WHERE p.nickname = v_nickname
    UNION
    SELECT u.id, u.email, u.created_at
      FROM auth.users u
     WHERE u.raw_user_meta_data->>'nickname' = v_nickname
  )
  SELECT count(*), (array_agg(m.email ORDER BY m.created_at, m.id))[1]
    INTO v_matches, v_email
    FROM m;

  IF v_matches > 1 THEN
    -- 数据异常日志：只记昵称哈希与命中数，不记明文昵称
    RAISE LOG 'nickname_lookup: duplicate nickname across sources, nickname_hash=%, matches=%',
      substr(md5(v_nickname), 1, 16), v_matches;
    RETURN NULL;
  END IF;

  IF v_matches = 0 THEN
    RETURN NULL;
  END IF;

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
-- 验证（fail-fast）：任一项不满足即 RAISE EXCEPTION，整个迁移回滚
-- ------------------------------------------------------------
-- 判读规则（SECURITY DEFINER 以 owner 身份执行，权限/RLS 任一不满足都会静默失效）：
--   * function_owner <> profiles_table_owner → 禁止上线：先统一函数 owner
--     （迁移以表 owner 身份执行），或改为 SECURITY INVOKER + 显式授权。
--     不得用 has_table_privilege 为 true 反推可以上线（超级用户恒为 true）。
--   * owner 读不到 auth.users → 调用必报 42501（硬失败，EF 返回 500 INTERNAL）。
--   * owner 读不到 public.profiles 或 profiles 被 FORCE RLS → 静默 0 行
--     （软失败，表现「所有昵称都提示昵称或密码错误」，最危险）。
--   * anon / authenticated 仍可执行 → 邮箱暴露面未收口。
DO $$
DECLARE
  v_prosecdef        boolean;
  v_proconfig        text[];
  v_owner            name;
  v_profiles_owner   name;
  v_owner_auth_users boolean;
  v_owner_profiles   boolean;
  v_force_rls        boolean;
  v_anon             boolean;
  v_authenticated    boolean;
  v_service_role     boolean;
BEGIN
  SELECT p.prosecdef, p.proconfig, pg_get_userbyid(p.proowner)
    INTO v_prosecdef, v_proconfig, v_owner
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
   WHERE n.nspname = 'public' AND p.proname = 'resolve_email_by_nickname'
   LIMIT 1;

  IF v_owner IS NULL THEN
    RAISE EXCEPTION 'nickname_lookup 校验失败：函数 public.resolve_email_by_nickname(text) 不存在';
  END IF;

  SELECT pg_get_userbyid(c.relowner), c.relforcerowsecurity
    INTO v_profiles_owner, v_force_rls
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
   WHERE n.nspname = 'public' AND c.relname = 'profiles'
   LIMIT 1;

  v_owner_auth_users := has_table_privilege(v_owner, 'auth.users', 'SELECT');
  v_owner_profiles   := has_table_privilege(v_owner, 'public.profiles', 'SELECT');
  v_anon             := has_function_privilege('anon', 'public.resolve_email_by_nickname(text)', 'EXECUTE');
  v_authenticated    := has_function_privilege('authenticated', 'public.resolve_email_by_nickname(text)', 'EXECUTE');
  v_service_role     := has_function_privilege('service_role', 'public.resolve_email_by_nickname(text)', 'EXECUTE');

  RAISE NOTICE 'nickname_lookup: prosecdef=%, search_path=%, owner=%, profiles_owner=%, owner_can_select_auth_users=%, owner_can_select_profiles=%, profiles_force_rls=%, anon_execute=%, authenticated_execute=%, service_role_execute=%',
    v_prosecdef, v_proconfig, v_owner, v_profiles_owner, v_owner_auth_users, v_owner_profiles,
    v_force_rls, v_anon, v_authenticated, v_service_role;

  IF v_prosecdef IS NOT TRUE THEN
    RAISE EXCEPTION 'nickname_lookup 校验失败：函数不是 SECURITY DEFINER';
  END IF;

  IF v_proconfig IS NULL OR NOT EXISTS (
       SELECT 1 FROM unnest(v_proconfig) AS setting WHERE setting LIKE 'search_path=%'
     ) THEN
    RAISE EXCEPTION 'nickname_lookup 校验失败：search_path 未固定（proconfig=%）', v_proconfig;
  END IF;

  IF v_owner IS DISTINCT FROM v_profiles_owner THEN
    RAISE EXCEPTION 'nickname_lookup 校验失败：函数 owner(%) 与 profiles 表 owner(%) 不一致，'
      '请以表 owner 身份执行本迁移', v_owner, v_profiles_owner;
  END IF;

  IF v_owner_auth_users IS NOT TRUE THEN
    RAISE EXCEPTION 'nickname_lookup 校验失败：owner(%) 无 auth.users SELECT 权限，调用将报 42501', v_owner;
  END IF;

  IF v_owner_profiles IS NOT TRUE THEN
    RAISE EXCEPTION 'nickname_lookup 校验失败：owner(%) 无 public.profiles SELECT 权限，查询会静默返回 0 行', v_owner;
  END IF;

  IF v_force_rls IS TRUE THEN
    RAISE EXCEPTION 'nickname_lookup 校验失败：public.profiles 启用了 FORCE ROW LEVEL SECURITY，'
      'owner 也会被策略过滤，查询会静默返回 0 行';
  END IF;

  IF v_anon IS TRUE OR v_authenticated IS TRUE THEN
    RAISE EXCEPTION 'nickname_lookup 校验失败：anon/authenticated 仍可执行（anon=%，authenticated=%）',
      v_anon, v_authenticated;
  END IF;

  IF v_service_role IS NOT TRUE THEN
    RAISE EXCEPTION 'nickname_lookup 校验失败：service_role 无法执行，Edge Function 将全部失败';
  END IF;
END;
$$;

-- ------------------------------------------------------------
-- 可执行验证 1/2：跨来源重复昵称审计（读线上数据，期望 0 行）
-- 任一昵称命中 >1 个账号时抛异常并中止迁移：该昵称会 100% 登录失败。
-- 修复方式：人工对齐 profiles.nickname 或 user_metadata.nickname（或让受影响用户换昵称），
-- 使每个昵称唯一后重跑本迁移。
-- ------------------------------------------------------------
DO $$
DECLARE
  v_nickname text;
  v_matches  bigint;
BEGIN
  FOR v_nickname, v_matches IN
    WITH m AS (
      SELECT p.nickname AS nickname, u.id AS user_id
        FROM public.profiles p
        JOIN auth.users u ON u.id = p.id
       WHERE p.nickname IS NOT NULL
      UNION
      SELECT u.raw_user_meta_data->>'nickname' AS nickname, u.id AS user_id
        FROM auth.users u
       WHERE u.raw_user_meta_data->>'nickname' IS NOT NULL
    )
    SELECT nickname, count(*)
      FROM m
     GROUP BY nickname
    HAVING count(*) > 1
  LOOP
    RAISE EXCEPTION 'nickname_lookup 校验失败：昵称跨来源重复（nickname_hash=%，matches=%），'
      '该昵称将无法登录，请先修正数据（profiles.nickname / user_metadata.nickname）后重跑',
      substr(md5(v_nickname), 1, 16), v_matches;
  END LOOP;
END;
$$;

-- ------------------------------------------------------------
-- 可执行验证 2/2：去重语义回归（仅在 pg_temp 临时表上复现函数内的 union 计数逻辑，
-- 不写任何业务表）
--   夹具 A：同一账号同时命中 profiles 与元数据 → 应计 1（UNION 去重）
--   夹具 B：两个不同账号跨来源同名            → 应计 2（>1，函数返回 NULL）
--   夹具 C：无命中                            → 应计 0（函数返回 NULL）
-- ------------------------------------------------------------
DO $$
DECLARE
  v_same_user bigint;
  v_two_users bigint;
  v_no_match  bigint;
BEGIN
  CREATE TEMP TABLE _nl_probe_profiles(id int, nickname text) ON COMMIT DROP;
  CREATE TEMP TABLE _nl_probe_users(id int, email text, created_at timestamptz, meta_nickname text) ON COMMIT DROP;

  -- 夹具 A
  INSERT INTO _nl_probe_profiles VALUES (1, 'nick-a');
  INSERT INTO _nl_probe_users VALUES (1, 'a@example.com', '2026-01-01T00:00:00Z', 'nick-a');
  WITH m AS (
    SELECT u.id, u.email, u.created_at
      FROM _nl_probe_profiles p
      JOIN _nl_probe_users u ON u.id = p.id
     WHERE p.nickname = 'nick-a'
    UNION
    SELECT u.id, u.email, u.created_at
      FROM _nl_probe_users u
     WHERE u.meta_nickname = 'nick-a'
  )
  SELECT count(*) INTO v_same_user FROM m;

  IF v_same_user <> 1 THEN
    RAISE EXCEPTION 'nickname_lookup 语义回归失败（夹具 A）：同一账号跨来源命中应计 1 次，实际 %', v_same_user;
  END IF;

  -- 夹具 B
  TRUNCATE _nl_probe_profiles;
  TRUNCATE _nl_probe_users;
  INSERT INTO _nl_probe_profiles VALUES (2, 'nick-b');
  INSERT INTO _nl_probe_users VALUES (2, 'b@example.com', '2026-01-02T00:00:00Z', NULL);
  INSERT INTO _nl_probe_users VALUES (3, 'c@example.com', '2026-01-03T00:00:00Z', 'nick-b');
  WITH m AS (
    SELECT u.id, u.email, u.created_at
      FROM _nl_probe_profiles p
      JOIN _nl_probe_users u ON u.id = p.id
     WHERE p.nickname = 'nick-b'
    UNION
    SELECT u.id, u.email, u.created_at
      FROM _nl_probe_users u
     WHERE u.meta_nickname = 'nick-b'
  )
  SELECT count(*) INTO v_two_users FROM m;

  IF v_two_users <> 2 THEN
    RAISE EXCEPTION 'nickname_lookup 语义回归失败（夹具 B）：两个账号跨来源同名应计 2 次，实际 %', v_two_users;
  END IF;

  -- 夹具 C
  WITH m AS (
    SELECT u.id, u.email, u.created_at
      FROM _nl_probe_profiles p
      JOIN _nl_probe_users u ON u.id = p.id
     WHERE p.nickname = 'nick-c'
    UNION
    SELECT u.id, u.email, u.created_at
      FROM _nl_probe_users u
     WHERE u.meta_nickname = 'nick-c'
  )
  SELECT count(*) INTO v_no_match FROM m;

  IF v_no_match <> 0 THEN
    RAISE EXCEPTION 'nickname_lookup 语义回归失败（夹具 C）：无命中应计 0 次，实际 %', v_no_match;
  END IF;

  RAISE NOTICE 'nickname_lookup: 去重语义回归通过（same_user=%, two_users=%, no_match=%）',
    v_same_user, v_two_users, v_no_match;
END;
$$;
COMMIT;
