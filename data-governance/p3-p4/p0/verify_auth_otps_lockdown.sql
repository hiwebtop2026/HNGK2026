-- ============================================================
-- P0 止血后复验：auth_otps 对 anon / authenticated / service_role 的实际行为
-- 文件：data-governance/p3-p4/p0/verify_auth_otps_lockdown.sql
-- ============================================================
-- 执行顺序（4 步）：
--   1/4 p0/readonly_auth_otps_rls_acl.sql：只读核查并留证
--   2/4 supabase/migrations/20261216000200_p0_auth_otps_lockdown.sql：止血
--   3/4 高危函数处置：本轮不交付脚本，按安全评审单独执行
--   4/4 本文件：anon / authenticated / service_role 复验
--
-- 判定口径：
--   * anon / authenticated：SET LOCAL ROLE 后查询 auth_otps，
--       要么权限拒绝（SQLSTATE 42501），要么返回 0 行，二者都算 PASS；
--   * service_role：SET LOCAL ROLE 后必须能读；
--   * 目录侧：RLS 必须开启、策略数必须为 0、anon/authenticated 的表级与列级
--     有效权限必须为 false；
--   * 任一 FAIL 会在末尾 RAISE EXCEPTION，不会"看起来成功"。
--
-- 用法：
--   * Supabase Dashboard → SQL Editor 整段单次执行；
--   * 或 psql -f 本文件。
--   本文件必须带显式事务：SET LOCAL ROLE 只在事务内生效。
--   它不是迁移脚本，不要放进 supabase/migrations/。
-- ============================================================

BEGIN;

-- ------------------------------------------------------------
-- 0. 前置检查：表与角色必须存在
-- ------------------------------------------------------------
DO $p0_verify_pre$
DECLARE
  missing text[] := ARRAY[]::text[];
BEGIN
  IF to_regclass('public.auth_otps') IS NULL THEN
    RAISE EXCEPTION '复验无法执行：public.auth_otps 不存在';
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    missing := array_append(missing, 'anon');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    missing := array_append(missing, 'authenticated');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    missing := array_append(missing, 'service_role');
  END IF;

  IF array_length(missing, 1) > 0 THEN
    RAISE EXCEPTION '复验无法执行：缺少角色 %', array_to_string(missing, ', ');
  END IF;
END
$p0_verify_pre$;

-- ------------------------------------------------------------
-- 1. 目录侧复验 + 行为复验
-- ------------------------------------------------------------
DO $p0_verify$
DECLARE
  failures text[] := ARRAY[]::text[];
  n bigint;
  col record;
  rel regclass := to_regclass('public.auth_otps');
BEGIN
  -- 1.1 RLS 必须开启
  IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid = rel) THEN
    failures := array_append(failures, 'RLS 未启用');
  END IF;

  -- 1.2 策略数必须为 0
  SELECT count(*) INTO n
  FROM pg_policies
  WHERE schemaname = 'public' AND tablename = 'auth_otps';
  IF n > 0 THEN
    failures := array_append(failures, format('策略数应为 0，实际 %s', n));
  END IF;

  -- 1.3 anon / authenticated 不得有表级有效权限
  IF has_table_privilege('anon', rel, 'SELECT')
     OR has_table_privilege('anon', rel, 'INSERT')
     OR has_table_privilege('anon', rel, 'UPDATE')
     OR has_table_privilege('anon', rel, 'DELETE') THEN
    failures := array_append(failures, 'anon 仍有表级权限');
  END IF;

  IF has_table_privilege('authenticated', rel, 'SELECT')
     OR has_table_privilege('authenticated', rel, 'INSERT')
     OR has_table_privilege('authenticated', rel, 'UPDATE')
     OR has_table_privilege('authenticated', rel, 'DELETE') THEN
    failures := array_append(failures, 'authenticated 仍有表级权限');
  END IF;

  -- 1.4 service_role 必须有读/写能力
  IF NOT has_table_privilege('service_role', rel, 'SELECT') THEN
    failures := array_append(failures, 'service_role 缺少 SELECT');
  END IF;
  IF NOT has_table_privilege('service_role', rel, 'INSERT') THEN
    failures := array_append(failures, 'service_role 缺少 INSERT');
  END IF;

  -- 1.5 列级有效权限：anon / authenticated 不得有任何列权限
  --     列级权限只有 SELECT / INSERT / UPDATE / REFERENCES，没有 DELETE。
  FOR col IN
    SELECT column_name
    FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'auth_otps'
    ORDER BY ordinal_position
  LOOP
    IF has_column_privilege('anon', rel, col.column_name, 'SELECT')
       OR has_column_privilege('anon', rel, col.column_name, 'INSERT')
       OR has_column_privilege('anon', rel, col.column_name, 'UPDATE') THEN
      failures := array_append(failures, format('anon 仍有列权限: %s', col.column_name));
    END IF;

    IF has_column_privilege('authenticated', rel, col.column_name, 'SELECT')
       OR has_column_privilege('authenticated', rel, col.column_name, 'INSERT')
       OR has_column_privilege('authenticated', rel, col.column_name, 'UPDATE') THEN
      failures := array_append(failures, format('authenticated 仍有列权限: %s', col.column_name));
    END IF;
  END LOOP;

  -- 1.6 行为复验：anon
  BEGIN
    EXECUTE 'SET LOCAL ROLE anon';
    BEGIN
      EXECUTE 'SELECT count(*) FROM public.auth_otps' INTO n;
      IF n = 0 THEN
        RAISE NOTICE 'PASS anon: 查询成功但返回 0 行';
      ELSE
        failures := array_append(failures, format('anon 仍可读取 %s 行', n));
      END IF;
    EXCEPTION WHEN insufficient_privilege THEN
      RAISE NOTICE 'PASS anon: 权限拒绝（42501）';
    END;
    EXECUTE 'RESET ROLE';
  EXCEPTION WHEN insufficient_privilege THEN
    failures := array_append(failures, 'anon: 当前角色无权 SET ROLE，行为复验未执行');
  END;

  -- 1.7 行为复验：authenticated
  BEGIN
    EXECUTE 'SET LOCAL ROLE authenticated';
    BEGIN
      EXECUTE 'SELECT count(*) FROM public.auth_otps' INTO n;
      IF n = 0 THEN
        RAISE NOTICE 'PASS authenticated: 查询成功但返回 0 行';
      ELSE
        failures := array_append(failures, format('authenticated 仍可读取 %s 行', n));
      END IF;
    EXCEPTION WHEN insufficient_privilege THEN
      RAISE NOTICE 'PASS authenticated: 权限拒绝（42501）';
    END;
    EXECUTE 'RESET ROLE';
  EXCEPTION WHEN insufficient_privilege THEN
    failures := array_append(failures, 'authenticated: 当前角色无权 SET ROLE，行为复验未执行');
  END;

  -- 1.8 行为复验：service_role 必须可读
  BEGIN
    EXECUTE 'SET LOCAL ROLE service_role';
    BEGIN
      EXECUTE 'SELECT count(*) FROM public.auth_otps' INTO n;
      RAISE NOTICE 'PASS service_role: 可读，当前 % 行', n;
    EXCEPTION WHEN insufficient_privilege THEN
      failures := array_append(failures, 'service_role 无法读取 auth_otps');
    END;
    EXECUTE 'RESET ROLE';
  EXCEPTION WHEN insufficient_privilege THEN
    failures := array_append(failures, 'service_role: 当前角色无权 SET ROLE，行为复验未执行');
  END;

  -- 1.9 汇总
  IF array_length(failures, 1) > 0 THEN
    RAISE EXCEPTION 'P0 复验失败（% 项）: %', array_length(failures, 1), array_to_string(failures, ' | ');
  END IF;

  RAISE NOTICE 'P0 复验通过：RLS 开启、零策略、anon/authenticated 无表级/列级权限且查询被拒绝或 0 行、service_role 可读。';
END
$p0_verify$;

COMMIT;
