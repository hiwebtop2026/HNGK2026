-- >>> SQL_EDITOR_ONLY_BEGIN
-- ============================================================
-- Dashboard（SQL Editor）专用包装版 —— 请勿单独修改正文
-- ============================================================
-- 源文件（唯一真源）：supabase/migrations/20261216000800_p0_auth_otps_lockdown.sql
-- 一致性校验：bash data-governance/p3-p4/p0/sql_editor/check_parity.sh
--   校验脚本会剥离 SQL_EDITOR_ONLY 标记区间，再与 CLI 版逐字 diff。
-- 与 CLI 版的全部差异：仅首部 BEGIN; 与尾部 COMMIT;（以及本包装说明与标记行）。
-- 适用前提：**仅对已有 public.auth_otps 的环境**；表不存在时本脚本只打 WARNING 并跳过。
--   全新环境请先完成 P3 建表，再执行本脚本（或直接在 P3 建表迁移里一次做对）。
-- 用法：整段粘贴到 SQL Editor 执行；断言失败会整体回滚，不会留下半完成状态。
-- ============================================================
BEGIN;
-- <<< SQL_EDITOR_ONLY_END
-- ============================================================
-- P0 · public.auth_otps 权限收敛（只保留 service_role）
-- ============================================================
-- 适用前提（重要）：
--   **仅对"已有表"环境生效**。本仓库没有任何迁移创建 public.auth_otps
--   （该表是手工/Dashboard 建的），因此：
--     * 表已存在 → 本迁移启用 RLS、清空策略、收回 anon/authenticated/PUBLIC 权限；
--     * 表不存在（全新环境）→ 只打 WARNING 并跳过，**不建表**。
--       新环境请先完成 P3（见 data-governance/p3-p4/p3-p4-staging-validation.md）：
--       在建表迁移里直接 `ALTER TABLE ... ENABLE ROW LEVEL SECURITY` + 零策略 +
--       只 GRANT service_role，然后直接进入"加固态"验证，不需要本迁移。
--
-- 与既有迁移的关系（不是重复）：
--   20261215000000_rls_single_source.sql 只处理"策略层"：对 auth_otps 执行
--   ENABLE RLS 并删除其全部策略（零策略 = anon/authenticated 拿不到行）。
--   但它**没有收回表级 GRANT**——anon/authenticated 仍持有 Supabase 默认授予的
--   SELECT/INSERT/UPDATE/DELETE。于是：
--     * anon 直接读 → 因零策略返回空数组（HTTP 200），看起来"没数据"，
--       但表级权限与 Sequence 权限仍在，属于纵深防御缺口；
--     * 一旦有人误加一条策略（例如宽泛的 `USING (true)`），数据立刻可读。
--   本迁移补的就是"权限层"：REVOKE 之后 anon/authenticated 直接 401/403，
--   即使将来误加策略也不会泄露，两层互相兜底。
--
-- 本迁移做四件事：
--   1) 清空 public.auth_otps 上的全部策略（保持"零策略"不变量可确定复现）
--   2) ENABLE ROW LEVEL SECURITY（幂等）
--   3) REVOKE ALL ... FROM PUBLIC, anon, authenticated；只 GRANT 给 service_role
--   4) 关联 Sequence（自增/identity 列）同样收回 anon/authenticated，保留 service_role
--   自检断言覆盖：RLS 已启用、零策略、PUBLIC/anon/authenticated 无任何表权限、
--   service_role 具备 SELECT/INSERT/UPDATE/DELETE、owner 仍有权限。
--
-- 明确不做：
--   * 不建表、不改表结构、不加列、不改 RLS 策略的**内容**（只清空）
--   * 不动其它表的 RLS（那是 20261215000000 的职责）
--   * 不改 Edge Function `send-otp`（它用 SUPABASE_SERVICE_ROLE_KEY，走 service_role，
--     不受 RLS 限制，只需要表级 GRANT —— 本迁移保证保留）
--
-- 执行方式：Supabase CLI（supabase db push）。本文件不含 BEGIN / COMMIT。
--           Dashboard 版：data-governance/p3-p4/p0/sql_editor/20261216000800_p0_auth_otps_lockdown.sql
-- 验证脚本（只读）：supabase/s0_auth_otps_verify.sql
--
-- 影响面提示：REVOKE 之后，任何用 anon/authenticated key 直接读写 auth_otps 的客户端
--   会立即收到 401/403（而不是空数组）。仓库内 grep 确认只有 send-otp（service_role）
--   访问该表；如线上还有其它调用方，必须先改为经 Edge Function，否则会被打断。
--
-- 幂等性：可重复执行（DROP POLICY 前先查存在、ENABLE RLS / REVOKE / GRANT 均幂等）。
-- 回滚：
--   GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.auth_otps TO anon, authenticated;
--   GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO anon, authenticated;
--   ALTER TABLE public.auth_otps DISABLE ROW LEVEL SECURITY;
--   （仅 staging 演练使用；生产回滚需先确认暴露面可接受）
-- ============================================================

-- ------------------------------------------------------------
-- 1. 加固（含前置跳过与断言；单块执行，避免半完成状态）
-- ------------------------------------------------------------
DO $$
DECLARE
  v_oid        oid := to_regclass('public.auth_otps');
  v_owner      name;
  v_rls_before boolean;
  v_pol_before int;
  v_acl_before text;
  v_pol        record;
  v_seq        record;
  v_seq_cnt    int := 0;
  v_issues     text[] := ARRAY[]::text[];
  v_tmp        int;
BEGIN
  IF v_oid IS NULL THEN
    RAISE WARNING
      '[skip] public.auth_otps 不存在：本迁移只针对"已有表"环境，不建表。'
      '新环境请先执行 P3 建表（建表时即 ENABLE RLS + 零策略 + 只 GRANT service_role），'
      '之后直接用 supabase/s0_auth_otps_verify.sql 验收。';
    RETURN;
  END IF;

  -- 1.1 执行前快照
  SELECT pg_get_userbyid(relowner), relrowsecurity, relacl::text
    INTO v_owner, v_rls_before, v_acl_before
    FROM pg_class WHERE oid = v_oid;
  SELECT count(*) INTO v_pol_before
    FROM pg_policy WHERE polrelid = v_oid;

  RAISE NOTICE '[info] 执行前：owner=% rls_enabled=% 策略数=% relacl=%',
    v_owner, v_rls_before, v_pol_before, COALESCE(v_acl_before, '(NULL → 默认：owner 全权)');

  -- 1.2 清空策略，确立"零策略"（RLS + 零策略 = 除 owner/BYPASSRLS 外无人能读写）
  FOR v_pol IN SELECT polname FROM pg_policy WHERE polrelid = v_oid LOOP
    EXECUTE format('DROP POLICY %I ON public.auth_otps', v_pol.polname);
    RAISE NOTICE '[ok] 已删除策略 %', v_pol.polname;
  END LOOP;

  -- 1.3 启用 RLS（幂等）
  EXECUTE 'ALTER TABLE public.auth_otps ENABLE ROW LEVEL SECURITY';

  -- 1.4 收权：先 PUBLIC（ACL 里的 =r/... 默认项），再两个 API 角色
  EXECUTE 'REVOKE ALL PRIVILEGES ON TABLE public.auth_otps FROM PUBLIC';
  IF to_regrole('anon') IS NOT NULL THEN
    EXECUTE 'REVOKE ALL PRIVILEGES ON TABLE public.auth_otps FROM anon';
  ELSE
    RAISE NOTICE '[skip] 角色 anon 不存在';
  END IF;
  IF to_regrole('authenticated') IS NOT NULL THEN
    EXECUTE 'REVOKE ALL PRIVILEGES ON TABLE public.auth_otps FROM authenticated';
  ELSE
    RAISE NOTICE '[skip] 角色 authenticated 不存在';
  END IF;

  -- 1.5 只保留 service_role（Edge Function send-otp 需要 INSERT；标记已用需要 UPDATE）
  IF to_regrole('service_role') IS NOT NULL THEN
    EXECUTE 'GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.auth_otps TO service_role';
  ELSE
    RAISE NOTICE '[skip] 角色 service_role 不存在，跳过 GRANT';
  END IF;

  -- 1.6 关联 Sequence（serial / identity 列）：同样只留 service_role
  FOR v_seq IN
    SELECT c.oid::regclass AS seq_name
      FROM pg_class c
      JOIN pg_depend d ON d.objid = c.oid AND d.classid = 'pg_class'::regclass
     WHERE c.relkind = 'S'
       AND d.refobjid = v_oid
       AND d.deptype IN ('a', 'i')
  LOOP
    EXECUTE format('REVOKE ALL PRIVILEGES ON SEQUENCE %s FROM PUBLIC', v_seq.seq_name);
    IF to_regrole('anon') IS NOT NULL THEN
      EXECUTE format('REVOKE ALL PRIVILEGES ON SEQUENCE %s FROM anon', v_seq.seq_name);
    END IF;
    IF to_regrole('authenticated') IS NOT NULL THEN
      EXECUTE format('REVOKE ALL PRIVILEGES ON SEQUENCE %s FROM authenticated', v_seq.seq_name);
    END IF;
    IF to_regrole('service_role') IS NOT NULL THEN
      EXECUTE format('GRANT USAGE, SELECT ON SEQUENCE %s TO service_role', v_seq.seq_name);
    END IF;
    v_seq_cnt := v_seq_cnt + 1;
    RAISE NOTICE '[ok] 关联序列已收权：%', v_seq.seq_name;
  END LOOP;

  -- 1.7 断言
  IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid = v_oid) THEN
    v_issues := v_issues || 'RLS 未启用'::text;
  END IF;

  SELECT count(*) INTO v_tmp FROM pg_policy WHERE polrelid = v_oid;
  IF v_tmp <> 0 THEN
    v_issues := v_issues || format('仍有 %s 条策略（应为 0）', v_tmp);
  END IF;

  SELECT count(*) INTO v_tmp
    FROM aclexplode(COALESCE((SELECT relacl FROM pg_class WHERE oid = v_oid),
                             acldefault('r', (SELECT relowner FROM pg_class WHERE oid = v_oid))))
   WHERE grantee = 0;
  IF v_tmp <> 0 THEN
    v_issues := v_issues || 'PUBLIC 仍持有表权限'::text;
  END IF;

  IF to_regrole('anon') IS NOT NULL THEN
    IF has_table_privilege('anon'::name, v_oid, 'SELECT')
       OR has_table_privilege('anon'::name, v_oid, 'INSERT')
       OR has_table_privilege('anon'::name, v_oid, 'UPDATE')
       OR has_table_privilege('anon'::name, v_oid, 'DELETE') THEN
      v_issues := v_issues || 'anon 仍持有表权限'::text;
    END IF;
  END IF;

  IF to_regrole('authenticated') IS NOT NULL THEN
    IF has_table_privilege('authenticated'::name, v_oid, 'SELECT')
       OR has_table_privilege('authenticated'::name, v_oid, 'INSERT')
       OR has_table_privilege('authenticated'::name, v_oid, 'UPDATE')
       OR has_table_privilege('authenticated'::name, v_oid, 'DELETE') THEN
      v_issues := v_issues || 'authenticated 仍持有表权限'::text;
    END IF;
  END IF;

  IF to_regrole('service_role') IS NOT NULL THEN
    IF NOT has_table_privilege('service_role'::name, v_oid, 'SELECT') THEN
      v_issues := v_issues || 'service_role 缺少 SELECT（send-otp 回查会失败）'::text;
    END IF;
    IF NOT has_table_privilege('service_role'::name, v_oid, 'INSERT') THEN
      v_issues := v_issues || 'service_role 缺少 INSERT（send-otp 写验证码会失败）'::text;
    END IF;
    IF NOT has_table_privilege('service_role'::name, v_oid, 'UPDATE') THEN
      v_issues := v_issues || 'service_role 缺少 UPDATE（验证码置为已用会失败）'::text;
    END IF;
  END IF;

  IF NOT has_table_privilege(v_owner, v_oid, 'SELECT') THEN
    v_issues := v_issues || 'owner 失去表权限（异常）'::text;
  END IF;

  IF array_length(v_issues, 1) > 0 THEN
    RAISE EXCEPTION '[verify][fail] public.auth_otps 加固校验未通过（% 项）：%',
      array_length(v_issues, 1), array_to_string(v_issues, ' | ');
  END IF;

  RAISE NOTICE '[verify][pass] auth_otps：RLS 已启用、零策略、仅 service_role 有权限（关联序列 % 个已同步收权）', v_seq_cnt;

  -- 1.8 让 PostgREST 立刻刷新权限缓存（无监听者时为 no-op，可安全执行）
  PERFORM pg_notify('pgrst', 'reload schema');
END $$;

-- ------------------------------------------------------------
-- 2. 执行后快照（人工留档；权限与 RLS 状态一眼可见）
-- ------------------------------------------------------------
SELECT
  c.relname                                   AS table_name,
  pg_get_userbyid(c.relowner)                 AS owner,
  c.relrowsecurity                            AS rls_enabled,
  c.relforcerowsecurity                       AS rls_forced,
  (SELECT count(*) FROM pg_policy p WHERE p.polrelid = c.oid)               AS policy_count,
  COALESCE(c.relacl::text, '(NULL)')          AS table_acl,
  CASE WHEN to_regrole('anon') IS NOT NULL
       THEN has_table_privilege('anon'::name, c.oid, 'SELECT') END                AS anon_select,
  CASE WHEN to_regrole('authenticated') IS NOT NULL
       THEN has_table_privilege('authenticated'::name, c.oid, 'SELECT') END       AS authenticated_select,
  CASE WHEN to_regrole('service_role') IS NOT NULL
       THEN has_table_privilege('service_role'::name, c.oid, 'SELECT') END        AS service_role_select,
  CASE WHEN to_regrole('service_role') IS NOT NULL
       THEN has_table_privilege('service_role'::name, c.oid, 'INSERT') END        AS service_role_insert
FROM pg_class c
WHERE c.oid = COALESCE(to_regclass('public.auth_otps'), 0);

-- ------------------------------------------------------------
-- 3. 后续动作
-- ------------------------------------------------------------
-- 3.1 立刻执行只读验收：supabase/s0_auth_otps_verify.sql（单结果集，含 anon 读取失败模拟）
-- 3.2 若第 1 节报 [skip]（表不存在）⇒ 走 P3：新建环境建表迁移中直接
--       ENABLE RLS + 零策略 + 只 GRANT service_role，然后复用同一验证脚本。
-- 3.3 若验证发现 anon 仍可读 ⇒ 先查是否有其它 GRANT 来源
--       （SELECT * FROM pg_class WHERE relname='auth_otps' 的 relacl），
--       再查是否有 `USING (true)` 策略被其它流程重建。
-- >>> SQL_EDITOR_ONLY_BEGIN
COMMIT;
-- <<< SQL_EDITOR_ONLY_END
