-- ============================================================
-- P4 收敛迁移（草稿，未提交）
-- 文件建议路径：supabase/migrations/20261216000100_p4_views_single_source.sql
-- ============================================================
-- 目标：
--   1) 三个统计视图收敛为「含 province 的唯一版本」，并显式带
--      WITH (security_invoker = true)；
--   2) 兼容两种历史状态：
--        a. 视图不存在（新环境）；
--        b. 视图为旧的无 province 版本（执行过 supabase_admission_scores.sql）；
--        c. 视图为含 province 版本（现网状态，执行过 supabase_add_province.sql）；
--   3) 重跑幂等；重复执行不会删除/改变列；
--   4) 视图重建后显式补 SELECT 授权，避免 DROP/CREATE 丢失 anon 读权限。
--
-- 依据（PG 16.4 实测，见 p4/view_schema_diff.md）：
--   * CREATE OR REPLACE VIEW 不带 WITH 选项时，会把 reloptions 重置为 NULL，
--     即静默丢掉 security_invoker —— 这是旧脚本重跑导致保护回退的根因；
--   * 旧版视图（无 province）→ 新版（province 在首列）无法用
--     CREATE OR REPLACE 原地替换，必须 DROP 后重建；
--   * security_invoker 需要 PostgreSQL 15+。
--
-- 执行方式：
--   * supabase CLI：随迁移事务自动提交；
--   * Dashboard SQL Editor 手工执行：请自行在首尾加 BEGIN; ... COMMIT;
--     （本文件不写显式事务，避免与 CLI 的迁移事务嵌套）。
-- ============================================================

-- ------------------------------------------------------------
-- 0. 版本与前置表检查（fail-closed）
-- ------------------------------------------------------------
DO $p4_pre$
BEGIN
  IF current_setting('server_version_num')::int < 150000 THEN
    RAISE EXCEPTION 'P4 需要 PostgreSQL 15+（security_invoker 视图选项），当前为 %',
      current_setting('server_version');
  END IF;
END
$p4_pre$;

DO $p4_tables$
DECLARE
  t text;
  missing text[] := ARRAY[]::text[];
  base_tables text[] := ARRAY['admission_scores', 'major_scores', 'score_distribution'];
BEGIN
  FOREACH t IN ARRAY base_tables LOOP
    IF to_regclass(format('public.%I', t)) IS NULL THEN
      missing := missing || t;
    END IF;
  END LOOP;

  IF array_length(missing, 1) > 0 THEN
    RAISE EXCEPTION 'P4 前置表缺失: %。请先执行建表脚本/建表迁移。',
      array_to_string(missing, ', ');
  END IF;
END
$p4_tables$;

-- ------------------------------------------------------------
-- 1. province 列与索引（等价于 supabase_add_province.sql，幂等）
-- ------------------------------------------------------------
ALTER TABLE public.admission_scores
  ADD COLUMN IF NOT EXISTS province varchar(50) DEFAULT '海南';

ALTER TABLE public.major_scores
  ADD COLUMN IF NOT EXISTS province varchar(50) DEFAULT '海南';

CREATE INDEX IF NOT EXISTS admission_scores_province_idx
  ON public.admission_scores (province);
CREATE INDEX IF NOT EXISTS admission_scores_province_year_idx
  ON public.admission_scores (province, year);
CREATE INDEX IF NOT EXISTS major_scores_province_idx
  ON public.major_scores (province);
CREATE INDEX IF NOT EXISTS major_scores_province_year_idx
  ON public.major_scores (province, year);

-- 兼容历史 NULL 行；新库为空表时为空操作。已在旧脚本中执行过同样的回填。
UPDATE public.admission_scores SET province = '海南' WHERE province IS NULL;
UPDATE public.major_scores     SET province = '海南' WHERE province IS NULL;

-- ------------------------------------------------------------
-- 2. 依赖视图检查：禁止在存在下游视图时静默 CASCADE 删除
-- ------------------------------------------------------------
DO $p4_dep$
DECLARE
  r record;
  deps text[] := ARRAY[]::text[];
BEGIN
  FOR r IN
    SELECT DISTINCT dn.nspname || '.' || dv.relname AS dep_name
    FROM pg_depend d
    JOIN pg_rewrite rw ON rw.oid = d.objid
    JOIN pg_class dv   ON dv.oid = rw.ev_class
    JOIN pg_namespace dn ON dn.oid = dv.relnamespace
    JOIN pg_class sv   ON sv.oid = d.refobjid
    JOIN pg_namespace sn ON sn.oid = sv.relnamespace
    WHERE d.classid = 'pg_rewrite'::regclass
      AND d.refclassid = 'pg_class'::regclass
      AND sn.nspname = 'public'
      AND sv.relname IN (
        'admission_score_stats',
        'group_score_changes',
        'score_distribution_stats'
      )
      AND dv.relname <> sv.relname
  LOOP
    deps := deps || r.dep_name;
  END LOOP;

  IF array_length(deps, 1) > 0 THEN
    RAISE EXCEPTION '存在依赖这三个视图的下游对象，需先人工评估: %',
      array_to_string(deps, ', ');
  END IF;
END
$p4_dep$;

-- ------------------------------------------------------------
-- 3. 旧版视图（无 province）无法原地替换，先 DROP
--    （含 province 的现网版本不需要 DROP，走第 4 步的 CREATE OR REPLACE）
-- ------------------------------------------------------------
DO $p4_drop$
BEGIN
  IF to_regclass('public.admission_score_stats') IS NOT NULL
     AND NOT EXISTS (
       SELECT 1 FROM information_schema.columns
       WHERE table_schema = 'public'
         AND table_name = 'admission_score_stats'
         AND column_name = 'province'
     ) THEN
    DROP VIEW public.admission_score_stats;
  END IF;

  IF to_regclass('public.group_score_changes') IS NOT NULL
     AND NOT EXISTS (
       SELECT 1 FROM information_schema.columns
       WHERE table_schema = 'public'
         AND table_name = 'group_score_changes'
         AND column_name = 'province'
     ) THEN
    DROP VIEW public.group_score_changes;
  END IF;
END
$p4_drop$;

-- ------------------------------------------------------------
-- 4. 唯一版本视图定义（含 province + security_invoker）
-- ------------------------------------------------------------
CREATE OR REPLACE VIEW public.admission_score_stats
WITH (security_invoker = true) AS
SELECT
    province,
    school_name,
    school_code,
    COUNT(DISTINCT year) AS years_count,
    MIN(score) AS min_score,
    MAX(score) AS max_score,
    AVG(score)::INTEGER AS avg_score,
    MIN(score) FILTER (WHERE year = 2023) AS score_2023,
    MIN(score) FILTER (WHERE year = 2024) AS score_2024,
    MIN(score) FILTER (WHERE year = 2025) AS score_2025
FROM public.admission_scores
GROUP BY province, school_name, school_code
ORDER BY province, avg_score DESC;

CREATE OR REPLACE VIEW public.group_score_changes
WITH (security_invoker = true) AS
SELECT
    province,
    group_code,
    group_name,
    school_name,
    subject_requirement,
    score_2023,
    score_2024,
    score_2025,
    COALESCE(score_2024 - score_2023, 0) AS change_23_24,
    COALESCE(score_2025 - score_2024, 0) AS change_24_25
FROM (
    SELECT
        province,
        group_code,
        group_name,
        school_name,
        subject_requirement,
        MIN(score) FILTER (WHERE year = 2023) AS score_2023,
        MIN(score) FILTER (WHERE year = 2024) AS score_2024,
        MIN(score) FILTER (WHERE year = 2025) AS score_2025
    FROM public.admission_scores
    GROUP BY province, group_code, group_name, school_name, subject_requirement
) t
WHERE score_2023 IS NOT NULL
   OR score_2024 IS NOT NULL
   OR score_2025 IS NOT NULL;

CREATE OR REPLACE VIEW public.score_distribution_stats
WITH (security_invoker = true) AS
SELECT
    province,
    year,
    MIN(score) AS min_score,
    MAX(score) AS max_score,
    SUM(count) AS total_students,
    MAX(cumulative_count) AS max_cumulative
FROM public.score_distribution
GROUP BY province, year
ORDER BY province, year DESC;

-- ------------------------------------------------------------
-- 5. 双保险：显式再设置一次 reloptions（防止后续误改）
-- ------------------------------------------------------------
ALTER VIEW public.admission_score_stats   SET (security_invoker = true);
ALTER VIEW public.group_score_changes     SET (security_invoker = true);
ALTER VIEW public.score_distribution_stats SET (security_invoker = true);

-- ------------------------------------------------------------
-- 6. 授权：DROP/CREATE 会丢授权，显式补回只读 SELECT
--    仅授予存在的角色（Supabase 固定有 anon / authenticated）
-- ------------------------------------------------------------
DO $p4_grants$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    EXECUTE 'GRANT SELECT ON public.admission_score_stats TO anon';
    EXECUTE 'GRANT SELECT ON public.group_score_changes TO anon';
    EXECUTE 'GRANT SELECT ON public.score_distribution_stats TO anon';
  END IF;

  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    EXECUTE 'GRANT SELECT ON public.admission_score_stats TO authenticated';
    EXECUTE 'GRANT SELECT ON public.group_score_changes TO authenticated';
    EXECUTE 'GRANT SELECT ON public.score_distribution_stats TO authenticated';
  END IF;
END
$p4_grants$;

-- ------------------------------------------------------------
-- 7. 迁移内自检：任一不满足即抛异常，避免"执行成功但保护没生效"
-- ------------------------------------------------------------
DO $p4_assert$
DECLARE
  v text;
  bad text[] := ARRAY[]::text[];
  views text[] := ARRAY[
    'admission_score_stats',
    'group_score_changes',
    'score_distribution_stats'
  ];
BEGIN
  FOREACH v IN ARRAY views LOOP
    IF NOT EXISTS (
      SELECT 1
      FROM pg_class c
      WHERE c.relnamespace = 'public'::regnamespace
        AND c.relname = v
        AND c.relkind = 'v'
        AND COALESCE(array_to_string(c.reloptions, ','), '') LIKE '%security_invoker=true%'
    ) THEN
      bad := bad || format('%s(security_invoker)', v);
    END IF;
  END LOOP;

  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'admission_score_stats'
      AND column_name = 'province'
  ) THEN
    bad := bad || 'admission_score_stats(province)';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'group_score_changes'
      AND column_name = 'province'
  ) THEN
    bad := bad || 'group_score_changes(province)';
  END IF;

  IF array_length(bad, 1) > 0 THEN
    RAISE EXCEPTION 'P4 自检失败: %', array_to_string(bad, ', ');
  END IF;
END
$p4_assert$;
