-- ============================================================
-- P3 建表迁移（模板 / 生成物）
-- 目标路径：supabase/migrations/20261214000000_p3_create_missing_tables.sql
-- ============================================================
-- 本文件由 build_p3_migration.sh 从 p3_create_missing_tables.template.sql 生成：
--   * 两处 DDL 占位符替换为 pg_dump --schema-only 的输出；
--   * 表不存在才执行 DDL，表已存在完全跳过（幂等）；
--   * 最后启用 RLS（fail-closed）；策略仍只来自 RLS 单一真源迁移；
--   * 未替换占位符的模板含 sentinel，直接执行会抛异常。
--
-- 生成方式（需服务端只读凭据）：
--   SUPABASE_DB_URL='postgresql://postgres.<ref>:<password>@<host>:5432/postgres' \
--     bash data-governance/p3-p4/p3/build_p3_migration.sh
-- ============================================================

-- __P3_TEMPLATE_SENTINEL__
DO $p3_sentinel$
BEGIN
  RAISE EXCEPTION
    'P3 模板未生成，禁止执行。请先运行 build_p3_migration.sh 生成含真实 pg_dump DDL 的迁移文件。';
END
$p3_sentinel$;

-- ------------------------------------------------------------
-- 1. auth_otps（缺失时按 pg_dump 结果创建）
-- ------------------------------------------------------------
DO $p3_auth_otps$
BEGIN
  IF to_regclass('public.auth_otps') IS NULL THEN
    EXECUTE $p3dump_auth_otps$
%%AUTH_OTPS_DDL%%
$p3dump_auth_otps$;
  END IF;
END
$p3_auth_otps$;

-- ------------------------------------------------------------
-- 2. volunteer_plans（缺失时按 pg_dump 结果创建）
-- ------------------------------------------------------------
DO $p3_volunteer_plans$
BEGIN
  IF to_regclass('public.volunteer_plans') IS NULL THEN
    EXECUTE $p3dump_volunteer_plans$
%%VOLUNTEER_PLANS_DDL%%
$p3dump_volunteer_plans$;
  END IF;
END
$p3_volunteer_plans$;

-- ------------------------------------------------------------
-- 3. fail-closed 基线：新表默认拒绝，策略由单一真源迁移补
-- ------------------------------------------------------------
ALTER TABLE public.auth_otps       ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.volunteer_plans ENABLE ROW LEVEL SECURITY;

-- ------------------------------------------------------------
-- 4. 迁移内自检
-- ------------------------------------------------------------
DO $p3_assert$
DECLARE
  missing text[] := ARRAY[]::text[];
BEGIN
  IF to_regclass('public.auth_otps') IS NULL THEN
    missing := missing || 'auth_otps';
  END IF;
  IF to_regclass('public.volunteer_plans') IS NULL THEN
    missing := missing || 'volunteer_plans';
  END IF;

  IF array_length(missing, 1) > 0 THEN
    RAISE EXCEPTION 'P3 建表后仍缺少: %', array_to_string(missing, ', ');
  END IF;
END
$p3_assert$;
