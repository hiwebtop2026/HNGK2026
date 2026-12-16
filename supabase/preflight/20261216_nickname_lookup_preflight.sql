-- ============================================================
-- nickname_lookup · 上线前 preflight（只读，必跑）
-- ============================================================
-- 用途：在**执行迁移之前**跑一遍，把「上线即静默失效」的条件全部前移成硬失败。
-- 运行方式（任选其一，均需有 pg_catalog / auth 读取权限）：
--   psql "$SUPABASE_DB_URL" -v ON_ERROR_STOP=1 -f supabase/preflight/20261216_nickname_lookup_preflight.sql
--   Supabase SQL Editor 全选执行（看到 "PREFLIGHT PASSED" 才算通过）
--
-- 本脚本**不改动任何对象**（无 CREATE / ALTER / GRANT / INSERT）。
-- 任一断言失败会抛 EXCEPTION 并中止；通过时最后输出一条 NOTICE。
--
-- 部署清单要求（见 docs/nickname-login-contract-2026-12.md §2.7）：本脚本为必跑项，
-- 执行截图 / 输出需留档。
-- ============================================================

DO $$
DECLARE
  v_profiles_owner   name;
  v_force_rls        boolean;
  v_unique_nickname  boolean;
  v_service_role     boolean;
  v_fn_exists        boolean;
  v_fn_owner         name;
  v_dup_nickname     text;
  v_dup_matches      bigint;
BEGIN
  -- 1) 依赖对象存在
  IF to_regclass('public.profiles') IS NULL THEN
    RAISE EXCEPTION 'PREFLIGHT 失败：public.profiles 不存在';
  END IF;
  IF to_regclass('auth.users') IS NULL THEN
    RAISE EXCEPTION 'PREFLIGHT 失败：auth.users 不存在（非 Supabase 托管库？）';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    RAISE EXCEPTION 'PREFLIGHT 失败：角色 service_role 不存在';
  END IF;

  -- 2) profiles.nickname 唯一约束（fail-closed 之外的第一道保障）
  SELECT EXISTS (
    SELECT 1
      FROM pg_index i
      JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY (i.indkey)
     WHERE i.indrelid = 'public.profiles'::regclass
       AND i.indisunique
       AND a.attname = 'nickname'
  ) INTO v_unique_nickname;
  IF v_unique_nickname IS NOT TRUE THEN
    RAISE EXCEPTION 'PREFLIGHT 失败：public.profiles.nickname 缺少唯一索引/约束（重名将无法 fail-closed 兜住）';
  END IF;

  -- 3) profiles 的 owner 与 FORCE RLS（决定 SECURITY DEFINER 能否读到行）
  SELECT pg_get_userbyid(c.relowner), c.relforcerowsecurity
    INTO v_profiles_owner, v_force_rls
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
   WHERE n.nspname = 'public' AND c.relname = 'profiles'
   LIMIT 1;

  IF v_force_rls IS TRUE THEN
    RAISE EXCEPTION 'PREFLIGHT 失败：public.profiles 启用了 FORCE ROW LEVEL SECURITY，'
      'SECURITY DEFINER 会静默返回 0 行，昵称登录将 100%% 失败';
  END IF;

  RAISE NOTICE 'PREFLIGHT: profiles_owner=%, profiles_force_rls=%, nickname_unique=%',
    v_profiles_owner, v_force_rls, v_unique_nickname;

  -- 4) 若迁移已执行过，核对 owner 一致性（未执行则跳过）
  SELECT EXISTS (
    SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
     WHERE n.nspname = 'public' AND p.proname = 'resolve_email_by_nickname'
  ) INTO v_fn_exists;

  IF v_fn_exists THEN
    SELECT pg_get_userbyid(p.proowner)
      INTO v_fn_owner
      FROM pg_proc p
      JOIN pg_namespace n ON n.oid = p.pronamespace
     WHERE n.nspname = 'public' AND p.proname = 'resolve_email_by_nickname'
     LIMIT 1;

    IF v_fn_owner IS DISTINCT FROM v_profiles_owner THEN
      RAISE EXCEPTION 'PREFLIGHT 失败：函数 owner(%) 与 profiles 表 owner(%) 不一致；'
        '请以表 owner 身份执行迁移，或改为 SECURITY INVOKER + 显式授权', v_fn_owner, v_profiles_owner;
    END IF;

    SELECT has_function_privilege('service_role', 'public.resolve_email_by_nickname(text)', 'EXECUTE')
      INTO v_service_role;
    IF v_service_role IS NOT TRUE THEN
      RAISE EXCEPTION 'PREFLIGHT 失败：service_role 无法执行 resolve_email_by_nickname，Edge Function 将全部失败';
    END IF;
    RAISE NOTICE 'PREFLIGHT: 函数已存在，owner=%（与表 owner 一致）', v_fn_owner;
  ELSE
    RAISE NOTICE 'PREFLIGHT: 函数尚不存在，本次将新建（owner 应为 %）', v_profiles_owner;
  END IF;

  -- 5) 跨来源重复昵称审计（与迁移内的审计块同口径）
  --    期望 0 行；命中即抛异常，因为该昵称在 fail-closed 语义下会 100% 登录失败。
  FOR v_dup_nickname, v_dup_matches IN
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
    RAISE EXCEPTION 'PREFLIGHT 失败：昵称跨来源重复（nickname_hash=%，matches=%）。'
      '该昵称将无法登录，请先对齐 profiles.nickname / user_metadata.nickname 后重跑',
      substr(md5(v_dup_nickname), 1, 16), v_dup_matches;
  END LOOP;

  RAISE NOTICE 'PREFLIGHT PASSED：可执行 20261216000000_nickname_lookup.sql';
END;
$$;
