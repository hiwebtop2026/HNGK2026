-- ============================================================
-- RLS 上线前 / 上线后验证脚本（可重复执行，只读，不改任何数据与策略）
-- ============================================================
-- 对应迁移：supabase/migrations/20261215000000_rls_single_source.sql
--
-- 用法（Supabase Dashboard → SQL Editor）：
--   1) 先执行迁移，再整段执行本文件；
--   2) 若全部通过，末尾会输出 NOTICE: RLS 验证通过；
--      若有问题，最后一条 DO 语句会抛出异常并列出全部失败项（该语句失败不影响前面只读查询的结果）。
--
-- 检查内容：
--   1. 9 张目标表是否都存在、是否都已启用 RLS；
--   2. 公开参考表只允许 SELECT，不允许任何写策略；
--   3. 用户私有表（profiles / usage_logs / volunteer_plans）策略是否按 auth.uid() 隔离；
--   4. auth_otps 是否“启用 RLS + 零策略”（等价于仅 service_role 可访问）；
--   5. 不存在授予 anon 的写策略；
--   6. 视图是否以 security_invoker 执行（替代 PG 不支持的 ALTER VIEW ... ENABLE RLS）。
--
-- 说明：本脚本只依赖 pg_catalog / information_schema，可在任意 Supabase 项目重复执行。
--       视图检查要求 PostgreSQL 15+（Supabase 现网满足）；低版本会把该检查记为 WARN。
-- ============================================================

-- ------------------------------------------------------------
-- 1. 目标表 RLS 启用状态（rls_enabled 必须全为 true；missing=true 表示表未创建）
-- ------------------------------------------------------------
SELECT
  t.table_name,
  to_regclass(format('public.%I', t.table_name)) IS NULL AS missing,
  COALESCE(c.relrowsecurity, false) AS rls_enabled
FROM (
  VALUES
    ('admission_scores'),
    ('major_scores'),
    ('score_distribution'),
    ('subject_requirements'),
    ('school_info'),
    ('profiles'),
    ('usage_logs'),
    ('volunteer_plans'),
    ('auth_otps')
) AS t(table_name)
LEFT JOIN pg_class c
  ON c.relname = t.table_name
 AND c.relnamespace = 'public'::regnamespace
 AND c.relkind = 'r'
ORDER BY t.table_name;

-- ------------------------------------------------------------
-- 2. 策略全量明细（人工复核用）
-- ------------------------------------------------------------
SELECT tablename, policyname, cmd, roles, qual, with_check
FROM pg_policies
WHERE schemaname = 'public'
  AND tablename IN (
    'admission_scores', 'major_scores', 'score_distribution',
    'subject_requirements', 'school_info',
    'profiles', 'usage_logs', 'volunteer_plans', 'auth_otps'
  )
ORDER BY tablename, cmd, policyname;

-- ------------------------------------------------------------
-- 3. 公开参考表：应只有 SELECT 策略（期望返回 0 行写策略）
-- ------------------------------------------------------------
SELECT tablename, policyname, cmd, roles
FROM pg_policies
WHERE schemaname = 'public'
  AND tablename IN (
    'admission_scores', 'major_scores', 'score_distribution',
    'subject_requirements', 'school_info'
  )
  AND cmd <> 'SELECT'
ORDER BY tablename, cmd, policyname;

-- ------------------------------------------------------------
-- 4. 用户私有表：每条策略都必须引用 auth.uid()（期望返回 0 行）
-- ------------------------------------------------------------
SELECT tablename, policyname, cmd, roles, qual, with_check
FROM pg_policies
WHERE schemaname = 'public'
  AND tablename IN ('profiles', 'usage_logs', 'volunteer_plans')
  AND COALESCE(qual, '') NOT ILIKE '%uid()%'
  AND COALESCE(with_check, '') NOT ILIKE '%uid()%'
ORDER BY tablename, cmd, policyname;

-- ------------------------------------------------------------
-- 5. auth_otps：必须零策略（期望返回 0 行）
-- ------------------------------------------------------------
SELECT tablename, policyname, cmd, roles
FROM pg_policies
WHERE schemaname = 'public'
  AND tablename = 'auth_otps';

-- ------------------------------------------------------------
-- 6. 全局：public schema 中授予 anon 的写策略（期望返回 0 行；
--    若出现迁移范围外的表，需要单独评估）
-- ------------------------------------------------------------
SELECT tablename, policyname, cmd, roles
FROM pg_policies
WHERE schemaname = 'public'
  AND cmd IN ('INSERT', 'UPDATE', 'DELETE')
  AND 'anon' = ANY (roles)
ORDER BY tablename, cmd, policyname;

-- ------------------------------------------------------------
-- 7. 视图 security_invoker 状态
-- ------------------------------------------------------------
SELECT
  v.view_name,
  to_regclass(format('public.%I', v.view_name)) IS NOT NULL AS exists,
  COALESCE(array_to_string(c.reloptions, ','), '') LIKE '%security_invoker=true%' AS security_invoker
FROM (
  VALUES
    ('score_distribution_stats'),
    ('admission_score_stats'),
    ('group_score_changes')
) AS v(view_name)
LEFT JOIN pg_class c
  ON c.relname = v.view_name
 AND c.relnamespace = 'public'::regnamespace
 AND c.relkind = 'v'
ORDER BY v.view_name;

-- ------------------------------------------------------------
-- 8. 自动断言：任一 FAIL 即抛异常并列出全部问题
-- ------------------------------------------------------------
DO $$
DECLARE
  failures text[] := ARRAY[]::text[];
  r record;
  t text;
  target_tables text[] := ARRAY[
    'admission_scores',
    'major_scores',
    'score_distribution',
    'subject_requirements',
    'school_info',
    'profiles',
    'usage_logs',
    'volunteer_plans',
    'auth_otps'
  ];
  public_tables text[] := ARRAY[
    'admission_scores',
    'major_scores',
    'score_distribution',
    'subject_requirements',
    'school_info'
  ];
  private_tables text[] := ARRAY['profiles', 'usage_logs', 'volunteer_plans'];
  views text[] := ARRAY[
    'score_distribution_stats',
    'admission_score_stats',
    'group_score_changes'
  ];
  policy_count integer;
BEGIN
  -- 8.1 RLS 必须对已存在的目标表全部启用
  FOREACH t IN ARRAY target_tables LOOP
    IF to_regclass(format('public.%I', t)) IS NULL THEN
      CONTINUE;
    END IF;
    IF NOT EXISTS (
      SELECT 1 FROM pg_class c
      WHERE c.relname = t
        AND c.relnamespace = 'public'::regnamespace
        AND c.relkind = 'r'
        AND c.relrowsecurity
    ) THEN
      failures := failures || format('RLS 未启用: public.%s', t);
    END IF;
  END LOOP;

  -- 8.2 公开参考表不允许写策略
  FOR r IN
    SELECT tablename, policyname, cmd
    FROM pg_policies
    WHERE schemaname = 'public'
      AND tablename = ANY (public_tables)
      AND cmd <> 'SELECT'
  LOOP
    failures := failures || format('公开表存在写策略: public.%s.%s (%s)', r.tablename, r.policyname, r.cmd);
  END LOOP;

  -- 8.3 私有表至少有一条策略，且所有策略都必须按 auth.uid() 隔离
  FOREACH t IN ARRAY private_tables LOOP
    IF to_regclass(format('public.%I', t)) IS NULL THEN
      CONTINUE;
    END IF;

    SELECT count(*) INTO policy_count
    FROM pg_policies
    WHERE schemaname = 'public' AND tablename = t;

    IF policy_count = 0 THEN
      failures := failures || format('私有表没有任何策略（启用 RLS 后将全部拒绝）: public.%s', t);
    END IF;

    FOR r IN
      SELECT policyname, cmd
      FROM pg_policies
      WHERE schemaname = 'public'
        AND tablename = t
        AND COALESCE(qual, '') NOT ILIKE '%uid()%'
        AND COALESCE(with_check, '') NOT ILIKE '%uid()%'
    LOOP
      failures := failures || format('私有表策略未按 auth.uid() 隔离: public.%s.%s (%s)', t, r.policyname, r.cmd);
    END LOOP;
  END LOOP;

  -- 8.4 auth_otps 必须零策略
  IF to_regclass('public.auth_otps') IS NOT NULL THEN
    SELECT count(*) INTO policy_count
    FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'auth_otps';

    IF policy_count > 0 THEN
      failures := failures || format('auth_otps 不应存在策略，实际 %s 条', policy_count);
    END IF;
  END IF;

  -- 8.5 public schema 内不允许 anon 写策略
  FOR r IN
    SELECT tablename, policyname, cmd
    FROM pg_policies
    WHERE schemaname = 'public'
      AND cmd IN ('INSERT', 'UPDATE', 'DELETE')
      AND 'anon' = ANY (roles)
  LOOP
    failures := failures || format('anon 拥有写策略: public.%s.%s (%s)', r.tablename, r.policyname, r.cmd);
  END LOOP;

  -- 8.6 已存在的视图必须设置 security_invoker
  FOREACH t IN ARRAY views LOOP
    IF NOT EXISTS (
      SELECT 1 FROM pg_class c
      WHERE c.relname = t
        AND c.relnamespace = 'public'::regnamespace
        AND c.relkind = 'v'
    ) THEN
      CONTINUE;
    END IF;

    IF NOT EXISTS (
      SELECT 1 FROM pg_class c
      WHERE c.relname = t
        AND c.relnamespace = 'public'::regnamespace
        AND COALESCE(array_to_string(c.reloptions, ','), '') LIKE '%security_invoker=true%'
    ) THEN
      failures := failures || format('视图缺少 security_invoker: public.%s', t);
    END IF;
  END LOOP;

  IF array_length(failures, 1) > 0 THEN
    RAISE EXCEPTION 'RLS 验证失败（% 项）：%', array_length(failures, 1), array_to_string(failures, ' | ');
  END IF;

  RAISE NOTICE 'RLS 验证通过：9 张目标表 RLS 已启用，公开表只读、私有表按 auth.uid() 隔离、auth_otps 零策略、视图 security_invoker 已生效。';
END $$;
