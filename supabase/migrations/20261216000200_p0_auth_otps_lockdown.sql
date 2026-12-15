-- ============================================================
-- P0 止血迁移：锁死 public.auth_otps
-- 文件建议路径：supabase/migrations/20261216000200_p0_auth_otps_lockdown.sql
-- ============================================================
-- 背景：
--   线上 auth_otps 可被 anon 直接读到 email 与明文 code（2026-12-16 只读探测），
--   与 RLS 单一真源"仅 service_role 可访问"的设计相反。
--
-- 本迁移只做四件事：
--   1) ENABLE ROW LEVEL SECURITY；
--   2) REVOKE ALL ON TABLE public.auth_otps FROM anon, authenticated；
--   3) 只给 service_role 授 SELECT/INSERT/UPDATE/DELETE（send-otp 用 service_role 写入）；
--   4) 迁移内自检：RLS 必须开启、anon/authenticated 必须无任何表权限、
--      service_role 必须有 INSERT/SELECT、表上必须零策略。
--
-- 幂等性：ENABLE RLS / REVOKE / GRANT 均可重复执行。
--
-- 与 P3 建表迁移的先后：
--   * 推荐顺序：20261214000000_p3_create_missing_tables.sql（建表）
--              -> 20261215000000_rls_single_source.sql（策略）
--              -> 20261216000100_p4_views_single_source.sql（视图）
--              -> 本文件（20261216000200，权限锁死）。
--   * 本文件**不创建表**。若 public.auth_otps 不存在，直接 RAISE EXCEPTION，
--     不做任何静默跳过：
--       - 若决定保留 auth_otps：先执行 P3 建表迁移，再执行本文件；
--       - 若决定退役 auth_otps：不要执行本文件，改为删除本迁移并走退役流程。
--   * 因此在新环境上，本文件必须排在 P3 之后；时间戳已满足。
--
-- 执行方式：
--   * supabase CLI：随迁移事务自动提交；
--   * Dashboard SQL Editor：整段执行（本文件不写显式事务）。
-- ============================================================

-- ------------------------------------------------------------
-- 0. 前置检查（fail-closed）：表必须存在
-- ------------------------------------------------------------
DO $p0_pre$
BEGIN
  IF to_regclass('public.auth_otps') IS NULL THEN
    RAISE EXCEPTION
      'P0 无法执行：public.auth_otps 不存在。若保留该表，请先执行 20261214000000_p3_create_missing_tables.sql；若决定退役，请删除本迁移而不是跳过。';
  END IF;
END
$p0_pre$;

-- ------------------------------------------------------------
-- 1. 开启 RLS
-- ------------------------------------------------------------
ALTER TABLE public.auth_otps ENABLE ROW LEVEL SECURITY;

-- ------------------------------------------------------------
-- 2. 收回 anon / authenticated 的全部表权限
--    角色不存在时跳过（自建实例可能没有这两个角色），但会记录 NOTICE；
--    Supabase 上两者必然存在，下面第 4 步的自检会强制校验。
-- ------------------------------------------------------------
DO $p0_revoke$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    EXECUTE 'REVOKE ALL ON TABLE public.auth_otps FROM anon';
  ELSE
    RAISE NOTICE '角色 anon 不存在，跳过 REVOKE';
  END IF;

  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    EXECUTE 'REVOKE ALL ON TABLE public.auth_otps FROM authenticated';
  ELSE
    RAISE NOTICE '角色 authenticated 不存在，跳过 REVOKE';
  END IF;

  -- 防御性：若历史环境把权限授给了 PUBLIC，也要收回，
  -- 否则 anon/authenticated 仍会通过 PUBLIC 继承到权限（自检会失败）。
  EXECUTE 'REVOKE ALL ON TABLE public.auth_otps FROM PUBLIC';
END
$p0_revoke$;

-- ------------------------------------------------------------
-- 3. 只授 service_role
-- ------------------------------------------------------------
DO $p0_grant$
DECLARE
  seq text;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    RAISE EXCEPTION 'P0 无法执行：角色 service_role 不存在，不能只授 service_role';
  END IF;

  EXECUTE 'GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.auth_otps TO service_role';

  -- auth_otps.id 当前观测为 uuid，一般没有序列；若线上实际是 serial，
  -- 则把该列拥有的序列一并授权，避免 service_role 插入失败。
  seq := pg_get_serial_sequence('public.auth_otps', 'id');
  IF seq IS NOT NULL THEN
    EXECUTE format('GRANT USAGE, SELECT ON SEQUENCE %s TO service_role', seq);
  END IF;
END
$p0_grant$;

-- ------------------------------------------------------------
-- 4. 迁移内自检（任一不满足即失败）
-- ------------------------------------------------------------
DO $p0_assert$
DECLARE
  bad text[] := ARRAY[]::text[];
  p record;
BEGIN
  -- 4.1 RLS 必须开启
  IF NOT EXISTS (
    SELECT 1
    FROM pg_class c
    WHERE c.relnamespace = 'public'::regnamespace
      AND c.relname = 'auth_otps'
      AND c.relkind = 'r'
      AND c.relrowsecurity
  ) THEN
    bad := bad || 'RLS 未启用';
  END IF;

  -- 4.2 anon / authenticated 不得有任何表权限
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    IF has_table_privilege('anon', 'public.auth_otps', 'SELECT')
       OR has_table_privilege('anon', 'public.auth_otps', 'INSERT')
       OR has_table_privilege('anon', 'public.auth_otps', 'UPDATE')
       OR has_table_privilege('anon', 'public.auth_otps', 'DELETE') THEN
      bad := bad || 'anon 仍有表权限';
    END IF;
  END IF;

  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    IF has_table_privilege('authenticated', 'public.auth_otps', 'SELECT')
       OR has_table_privilege('authenticated', 'public.auth_otps', 'INSERT')
       OR has_table_privilege('authenticated', 'public.auth_otps', 'UPDATE')
       OR has_table_privilege('authenticated', 'public.auth_otps', 'DELETE') THEN
      bad := bad || 'authenticated 仍有表权限';
    END IF;
  END IF;

  -- 4.3 service_role 必须能读能写
  IF NOT has_table_privilege('service_role', 'public.auth_otps', 'SELECT') THEN
    bad := bad || 'service_role 缺少 SELECT';
  END IF;
  IF NOT has_table_privilege('service_role', 'public.auth_otps', 'INSERT') THEN
    bad := bad || 'service_role 缺少 INSERT';
  END IF;

  -- 4.4 必须零策略（RLS + 零策略 = 仅 BYPASSRLS 的 service_role 可访问）
  FOR p IN
    SELECT policyname, roles
    FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'auth_otps'
  LOOP
    bad := bad || format('存在策略 %s（roles=%s）', p.policyname, array_to_string(p.roles, ','));
  END LOOP;

  IF array_length(bad, 1) > 0 THEN
    RAISE EXCEPTION 'P0 自检失败: %', array_to_string(bad, ' | ');
  END IF;

  RAISE NOTICE 'P0 完成：auth_otps RLS 已启用、anon/authenticated 权限已收回、仅 service_role 可访问、零策略。';
END
$p0_assert$;
