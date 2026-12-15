-- ============================================================
-- P0 只读核查：auth_otps 的 RLS / 策略 / 表级与列级授权
-- 文件：data-governance/p3-p4/p0/readonly_auth_otps_rls_acl.sql
-- ============================================================
-- 执行顺序（4 步）：
--   1/4 本文件：只读核查并留证（不改任何东西）
--   2/4 supabase/migrations/20261216000200_p0_auth_otps_lockdown.sql：止血
--   3/4 高危函数处置：本轮不交付脚本，按安全评审单独执行
--   4/4 p0/verify_auth_otps_lockdown.sql：anon 复验
--
-- 用法：
--   * Supabase Dashboard → SQL Editor 整段单次执行；
--   * 或 psql -f 本文件。
--   本文件使用 BEGIN TRANSACTION READ ONLY，任何写操作都会直接报错。
--
-- 输出用途：
--   把每个结果集原样留存（截图或 CSV 导出），作为止血前的基线证据。
--   表不存在时不会报错：存在性为 NULL，后续依赖表的检查返回空集或 NULL。
-- ============================================================

BEGIN TRANSACTION READ ONLY;

-- ------------------------------------------------------------
-- 1. 表存在性、RLS 状态、owner、原始 ACL
-- ------------------------------------------------------------
SELECT
  'auth_otps' AS object_name,
  to_regclass('public.auth_otps') AS relation,
  c.relrowsecurity              AS rls_enabled,
  c.relforcerowsecurity         AS force_rls,
  pg_get_userbyid(c.relowner)   AS owner,
  c.relacl                      AS raw_acl
FROM (SELECT to_regclass('public.auth_otps') AS oid) x
LEFT JOIN pg_class c ON c.oid = x.oid;

-- ------------------------------------------------------------
-- 2. pg_policies 全量明细（期望止血后为 0 行）
-- ------------------------------------------------------------
SELECT
  schemaname,
  tablename,
  policyname,
  permissive,
  roles,
  cmd,
  qual,
  with_check
FROM pg_policies
WHERE schemaname = 'public'
  AND tablename = 'auth_otps'
ORDER BY policyname;

-- ------------------------------------------------------------
-- 3. 表级授权矩阵（只看实际存在的角色）
--    has_table_privilege 返回的是"有效权限"，已包含 PUBLIC 继承。
-- ------------------------------------------------------------
SELECT
  r.role_name,
  p.priv,
  CASE
    WHEN to_regclass('public.auth_otps') IS NULL THEN NULL
    ELSE has_table_privilege(r.role_name, 'public.auth_otps', p.priv)
  END AS granted
FROM (
  VALUES ('anon'), ('authenticated'), ('service_role')
) AS r(role_name)
CROSS JOIN (
  VALUES ('SELECT'), ('INSERT'), ('UPDATE'), ('DELETE'),
         ('TRUNCATE'), ('REFERENCES'), ('TRIGGER')
) AS p(priv)
WHERE EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r.role_name)
ORDER BY r.role_name, p.priv;

-- ------------------------------------------------------------
-- 4. 原始 ACL 展开（含 PUBLIC；grantee=0 即 PUBLIC）
-- ------------------------------------------------------------
SELECT
  CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(a.grantee) END AS grantee,
  a.privilege_type,
  a.is_grantable
FROM pg_class c
CROSS JOIN LATERAL aclexplode(c.relacl) AS a
WHERE c.oid = to_regclass('public.auth_otps')
ORDER BY grantee, a.privilege_type;

-- ------------------------------------------------------------
-- 5. 列级授权（information_schema 只显示显式列授权）
-- ------------------------------------------------------------
SELECT
  grantee,
  table_schema,
  table_name,
  column_name,
  privilege_type,
  is_grantable
FROM information_schema.column_privileges
WHERE table_schema = 'public'
  AND table_name = 'auth_otps'
ORDER BY grantee, column_name, privilege_type;

-- ------------------------------------------------------------
-- 6. 列级有效权限矩阵（含表级授权派生；表不存在时返回空集）
-- ------------------------------------------------------------
SELECT
  c.column_name,
  has_column_privilege('anon', 'public.auth_otps', c.column_name, 'SELECT')          AS anon_select,
  has_column_privilege('anon', 'public.auth_otps', c.column_name, 'INSERT')          AS anon_insert,
  has_column_privilege('authenticated', 'public.auth_otps', c.column_name, 'SELECT') AS authd_select,
  has_column_privilege('authenticated', 'public.auth_otps', c.column_name, 'INSERT') AS authd_insert,
  has_column_privilege('service_role', 'public.auth_otps', c.column_name, 'SELECT')  AS svc_select,
  has_column_privilege('service_role', 'public.auth_otps', c.column_name, 'INSERT')  AS svc_insert
FROM information_schema.columns c
WHERE c.table_schema = 'public'
  AND c.table_name = 'auth_otps'
ORDER BY c.ordinal_position;

-- ------------------------------------------------------------
-- 7. 序列（若 id 是 serial/identity；uuid 时为 NULL）
-- ------------------------------------------------------------
SELECT
  CASE
    WHEN to_regclass('public.auth_otps') IS NULL THEN NULL
    ELSE pg_get_serial_sequence('public.auth_otps', 'id')
  END AS id_sequence;

-- ------------------------------------------------------------
-- 8. 一行摘要（便于留证）
-- ------------------------------------------------------------
DO $readonly_summary$
DECLARE
  n_policies integer;
  rel regclass := to_regclass('public.auth_otps');
BEGIN
  IF rel IS NULL THEN
    RAISE NOTICE 'auth_otps 不存在（to_regclass = NULL），无可核查对象';
    RETURN;
  END IF;

  SELECT count(*) INTO n_policies
  FROM pg_policies
  WHERE schemaname = 'public' AND tablename = 'auth_otps';

  RAISE NOTICE 'auth_otps 核查摘要: rls=%, policies=%, anon_select=%, authenticated_select=%, service_role_select=%',
    (SELECT relrowsecurity FROM pg_class WHERE oid = rel),
    n_policies,
    has_table_privilege('anon', rel, 'SELECT'),
    has_table_privilege('authenticated', rel, 'SELECT'),
    has_table_privilege('service_role', rel, 'SELECT');
END
$readonly_summary$;

COMMIT;
