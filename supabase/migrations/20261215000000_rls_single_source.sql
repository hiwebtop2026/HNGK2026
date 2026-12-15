-- ============================================================
-- RLS（行级安全）策略唯一真源
-- ============================================================
-- 本文件是仓库内 RLS 策略的**唯一权威定义**。其它历史脚本
-- （security_fix_rls.sql、enable_rls_*.sql 等）已改为跳转说明，不再包含
-- 可执行策略；schema 建表 SQL 也不再声明 RLS。新增/调整策略请只改本文件。
--
-- 执行方式（二选一）：
--   1) Supabase Dashboard → SQL Editor 中整段粘贴执行；
--   2) 已安装 Supabase CLI 时：supabase db push（本文件位于 migrations/）。
--
-- 先决条件：各业务表已由建表脚本创建（supabase_admission_scores.sql、
--   supabase_major_scores.sql、create_score_distribution.sql、supabase_setup.sql、
--   profiles_table_setup.sql）。本脚本对不存在的表只跳过并提示，不会中断。
--
-- 设计原则：
--   * 公开参考数据（分数线 / 一分一段 / 科目要求 / 院校信息）：仅开放 SELECT，
--     anon 与 authenticated 都只能读，任何前端写入一律拒绝；
--   * 用户私有数据（profiles / usage_logs / volunteer_plans）：按 auth.uid()
--     行级隔离，只允许本人读写，禁止跨用户访问；
--   * auth_otps（验证码）：仅供 Edge Function 使用 service_role 访问，
--     因此只启用 RLS、不建任何策略（等价于对 anon/authenticated 全拒绝）；
--   * 数据导入/维护继续走 service_role（脚本侧），service_role 不受 RLS 限制。
--
-- 视图说明：
--   PostgreSQL 不支持对视图执行 ALTER VIEW ... ENABLE ROW LEVEL SECURITY
--   （历史脚本 enable_rls_score_distribution_view.sql 因此必然报错）。
--   正确做法是让视图以调用者权限执行（security_invoker），从而继承基表的 RLS。
--
-- 幂等性：可重复执行。每次执行会先清空下列表上的全部策略再重建，
--   因此不要在 Dashboard 中手工新增策略（下次执行会被清除）。
-- ============================================================

-- ------------------------------------------------------------
-- 1. 启用 RLS，并清空既有策略（含历史遗留的开放写策略）
-- ------------------------------------------------------------
DO $$
DECLARE
  t text;
  r record;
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
BEGIN
  FOREACH t IN ARRAY target_tables LOOP
    IF to_regclass(format('public.%I', t)) IS NULL THEN
      RAISE NOTICE '表不存在，跳过: public.%', t;
      CONTINUE;
    END IF;

    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);

    FOR r IN
      SELECT policyname FROM pg_policies
      WHERE schemaname = 'public' AND tablename = t
    LOOP
      EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', r.policyname, t);
      RAISE NOTICE '已删除旧策略: %.%', t, r.policyname;
    END LOOP;
  END LOOP;
END $$;

-- ------------------------------------------------------------
-- 2. 公开参考数据：只读策略（anon + authenticated）
-- ------------------------------------------------------------
DO $$
DECLARE
  t text;
  read_only_tables text[] := ARRAY[
    'admission_scores',
    'major_scores',
    'score_distribution',
    'subject_requirements',
    'school_info'
  ];
BEGIN
  FOREACH t IN ARRAY read_only_tables LOOP
    IF to_regclass(format('public.%I', t)) IS NULL THEN
      CONTINUE;
    END IF;
    EXECUTE format(
      'CREATE POLICY %I ON public.%I FOR SELECT TO anon, authenticated USING (true)',
      'public_read_' || t, t
    );
  END LOOP;
END $$;

-- ------------------------------------------------------------
-- 3. 用户私有数据：按 auth.uid() 隔离
-- ------------------------------------------------------------

-- 3.1 profiles：本人可读、可改；写入（注册建档）由 SECURITY DEFINER 触发器完成
DO $$
BEGIN
  IF to_regclass('public.profiles') IS NOT NULL
     AND EXISTS (
       SELECT 1 FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name = 'profiles' AND column_name = 'id'
     ) THEN
    EXECUTE 'CREATE POLICY profiles_select_own ON public.profiles '
         || 'FOR SELECT TO authenticated USING (auth.uid() = id)';
    EXECUTE 'CREATE POLICY profiles_update_own ON public.profiles '
         || 'FOR UPDATE TO authenticated USING (auth.uid() = id) WITH CHECK (auth.uid() = id)';
  END IF;
END $$;

-- 3.2 usage_logs：本人可写自己的行为日志、可读自己的日志；不允许改/删
DO $$
BEGIN
  IF to_regclass('public.usage_logs') IS NOT NULL
     AND EXISTS (
       SELECT 1 FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name = 'usage_logs' AND column_name = 'user_id'
     ) THEN
    EXECUTE 'CREATE POLICY usage_logs_insert_own ON public.usage_logs '
         || 'FOR INSERT TO authenticated WITH CHECK (auth.uid() = user_id)';
    EXECUTE 'CREATE POLICY usage_logs_select_own ON public.usage_logs '
         || 'FOR SELECT TO authenticated USING (auth.uid() = user_id)';
  END IF;
END $$;

-- 3.3 volunteer_plans：本人志愿方案的增删改查（业务需要，全部限本人行）
DO $$
BEGIN
  IF to_regclass('public.volunteer_plans') IS NOT NULL
     AND EXISTS (
       SELECT 1 FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name = 'volunteer_plans' AND column_name = 'user_id'
     ) THEN
    EXECUTE 'CREATE POLICY volunteer_plans_select_own ON public.volunteer_plans '
         || 'FOR SELECT TO authenticated USING (auth.uid() = user_id)';
    EXECUTE 'CREATE POLICY volunteer_plans_insert_own ON public.volunteer_plans '
         || 'FOR INSERT TO authenticated WITH CHECK (auth.uid() = user_id)';
    EXECUTE 'CREATE POLICY volunteer_plans_update_own ON public.volunteer_plans '
         || 'FOR UPDATE TO authenticated USING (auth.uid() = user_id) WITH CHECK (auth.uid() = user_id)';
    EXECUTE 'CREATE POLICY volunteer_plans_delete_own ON public.volunteer_plans '
         || 'FOR DELETE TO authenticated USING (auth.uid() = user_id)';
  ELSE
    RAISE NOTICE 'volunteer_plans 不存在或缺少 user_id 列，已跳过策略创建（仅启用 RLS，默认拒绝）';
  END IF;
END $$;

-- 3.4 auth_otps：仅 service_role（Edge Function send-otp）可访问。
--     启用 RLS 后不创建任何策略，anon/authenticated 的读写全部被拒绝。

-- ------------------------------------------------------------
-- 4. 视图：以调用者权限执行，继承基表 RLS（替代无效的 ENABLE RLS）
-- ------------------------------------------------------------
DO $$
DECLARE
  v text;
  v_name text;
  views text[] := ARRAY[
    'score_distribution_stats',
    'admission_score_stats',
    'group_score_changes'
  ];
BEGIN
  FOREACH v IN ARRAY views LOOP
    v_name := NULL;

    -- 视图必须已存在，且确实是一个视图（relkind = 'v'）
    SELECT c.relname INTO v_name
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relname = v AND c.relkind = 'v';

    IF v_name IS NULL THEN
      RAISE NOTICE '视图不存在或不是普通视图，跳过: public.%', v;
      CONTINUE;
    END IF;

    BEGIN
      EXECUTE format('ALTER VIEW public.%I SET (security_invoker = true)', v);
      RAISE NOTICE '已设置 security_invoker: public.%', v;
    EXCEPTION WHEN OTHERS THEN
      -- PostgreSQL < 15 不支持 security_invoker，此时视图只能由基表 RLS 间接保护
      RAISE NOTICE '设置 security_invoker 失败（PostgreSQL 版本过低?）: public.% -> %', v, SQLERRM;
    END;
  END LOOP;
END $$;

-- ------------------------------------------------------------
-- 5. 验证：执行后人工确认以下结果
-- ------------------------------------------------------------
-- 5.1 应只看到：公开表 = SELECT；私有表 = 仅本人行（auth.uid() = ...）；auth_otps = 无策略
SELECT tablename, policyname, cmd, roles, qual, with_check
FROM pg_policies
WHERE schemaname = 'public'
  AND tablename IN (
    'admission_scores', 'major_scores', 'score_distribution',
    'subject_requirements', 'school_info',
    'profiles', 'usage_logs', 'volunteer_plans', 'auth_otps'
  )
ORDER BY tablename, cmd, policyname;

-- 5.2 所有目标表的 relrowsecurity 必须为 true
SELECT c.relname AS table_name, c.relrowsecurity AS rls_enabled
FROM pg_class c
JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = 'public'
  AND c.relkind = 'r'
  AND c.relname IN (
    'admission_scores', 'major_scores', 'score_distribution',
    'subject_requirements', 'school_info',
    'profiles', 'usage_logs', 'volunteer_plans', 'auth_otps'
  )
ORDER BY c.relname;

-- 5.3 断言：不存在授予 anon 的写策略（期望返回 0 行）
SELECT tablename, policyname, cmd, roles
FROM pg_policies
WHERE schemaname = 'public'
  AND cmd IN ('INSERT', 'UPDATE', 'DELETE')
  AND 'anon' = ANY (roles);
