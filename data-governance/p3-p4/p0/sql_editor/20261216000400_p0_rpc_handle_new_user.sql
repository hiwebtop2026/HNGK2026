-- >>> SQL_EDITOR_ONLY_BEGIN
-- ============================================================
-- Dashboard（SQL Editor）专用包装版 —— 请勿单独修改正文
-- ============================================================
-- 源文件（唯一真源）：supabase/migrations/20261216000400_p0_rpc_handle_new_user.sql
-- 一致性校验：bash data-governance/p3-p4/p0/sql_editor/check_parity.sh
--   校验脚本会剥离以 SQL_EDITOR_ONLY 命名的标记区间，再与 CLI 版逐字 diff；
--   本段说明与标记行都被视为包装，任何正文差异都会 FAIL。
-- 与 CLI 版的全部差异：仅首部 BEGIN; 与尾部 COMMIT;（以及包装说明与标记行）。
--   原因：SQL Editor 默认逐句自动提交，包一层事务才能在断言失败时整体回滚。
-- 用法：把 BEGIN; 与 COMMIT; 之间的全部内容整段粘贴到 SQL Editor 执行。
-- ============================================================
BEGIN;
-- <<< SQL_EDITOR_ONLY_END
-- ============================================================
-- P0 · RPC 权限收敛 ②：public.handle_new_user()
-- ============================================================
-- 目标：收回 anon / authenticated / PUBLIC 对该触发器函数的 EXECUTE，
--       **不动触发器本身**（不 DROP、不重建、不改 tgfoid），也不改函数体。
--
-- 权限顺序（架构师口径）：先 REVOKE ALL FROM PUBLIC, anon, authenticated，
--       再按需 GRANT EXECUTE TO service_role；**不给 authenticated 任何授权**。
--       自检断言会校验这一点（authenticated 显式与有效均必须为 false）。
--
-- 执行方式：Supabase CLI（supabase db push）。本文件不含 BEGIN / COMMIT。
--           Dashboard 版：data-governance/p3-p4/p0/sql_editor/20261216000400_p0_rpc_handle_new_user.sql
--
-- S0 只读核查事实（2026-12-16，PG 17.12 / public schema）：
--   * prosecdef = true，函数体无动态 SQL（未发现 EXECUTE / execute_sql / pg_execute）
--   * anon / authenticated / PUBLIC 均可执行（PUBLIC 可执行来自 PostgreSQL 默认函数 ACL）
--   * 与仓库定义吻合：profiles_table_setup.sql 第 41-58 行
--       CREATE OR REPLACE FUNCTION public.handle_new_user() RETURNS TRIGGER
--       ... LANGUAGE plpgsql SECURITY DEFINER;
--       CREATE TRIGGER on_auth_user_created AFTER INSERT ON auth.users
--         FOR EACH ROW EXECUTE FUNCTION public.handle_new_user();
--     线上定义是否与仓库逐字一致仍待验证（见 p0/rpc_inventory.md 第 4 节）。
--
-- 为什么收回 EXECUTE 不影响注册建档（触发器不依赖 EXECUTE 授权）：
--   1) 表触发器由执行器在 INSERT auth.users 时**直接调用**函数，不校验调用者的
--      函数 EXECUTE 权限——这与「用户调用 RPC 函数」是两条完全不同的路径。
--      真正需要的权限是 auth.users 上的 TRIGGER 权限，本迁移不触碰。
--   2) 函数是 SECURITY DEFINER，运行时以 owner（postgres）身份执行，
--      因此向 public.profiles 插入（并绕过 profiles 的 RLS）依旧成立。
--   3) 即使保留 anon 的 EXECUTE 也毫无用处：RETURNS trigger 的函数不能被
--      普通 SELECT / PostgREST RPC 调用，直接调用只会报
--      "trigger functions can only be called as triggers"。
--      ⇒ 这条授权是纯冗余攻击面，收回零功能风险。
--   4) 迁移会在同一事务里比对收权前后触发器挂载清单，证明 tgfoid 未被改动。
--
-- 需要留意的唯一回归点（不是本迁移引入的）：
--   * 若将来有人把该函数改成 SECURITY INVOKER，或收回 owner 的 EXECUTE，
--     注册建档才会真正中断；本迁移的自检断言会守住 owner 执行权。
--   * 仓库版函数体没有 ON CONFLICT 处理，而 profiles.nickname 有 UNIQUE 约束；
--     昵称冲突会让整个 signup 失败（HTTP 500）。这是既有缺陷，属另一条 backlog，
--     本迁移**不做修改**（改函数体超出 P0 收权范围）。
--
-- 幂等性：可重复执行。REVOKE 幂等；函数不存在时提示跳过。
-- 回滚（仅恢复原状，慎用）：
--   GRANT EXECUTE ON FUNCTION public.handle_new_user() TO PUBLIC;
--   GRANT EXECUTE ON FUNCTION public.handle_new_user() TO anon, authenticated;
-- ============================================================

-- ------------------------------------------------------------
-- 0. 执行前快照（临时表，供第 3 节证明"只改了 ACL"）
-- ------------------------------------------------------------
DROP TABLE IF EXISTS pg_temp._p0_snap_handle_new_user;
CREATE TEMP TABLE _p0_snap_handle_new_user AS
SELECT
  p.oid,
  p.prosecdef,
  p.proconfig,
  p.prosrc,
  CASE WHEN p.prokind = 'f' THEN pg_get_functiondef(p.oid) END AS functiondef,
  COALESCE((
    SELECT string_agg(format('%s ON %s [enabled=%s]', t.tgname, t.tgrelid::regclass, t.tgenabled), '; ' ORDER BY t.tgname)
    FROM pg_trigger t
    WHERE t.tgfoid = p.oid
  ), '(未挂任何表触发器)') AS table_trigger_refs
FROM pg_proc p
WHERE p.oid = COALESCE(to_regprocedure('public.handle_new_user()'), 0);

SELECT
  p.proname                                        AS function_name,
  pg_get_function_result(p.oid)                    AS result_type,
  pg_get_userbyid(p.proowner)                      AS owner,
  p.prosecdef                                      AS security_definer,
  COALESCE(array_to_string(p.proconfig, ', '), '(未设置)') AS proconfig,
  COALESCE(p.proacl::text, '(NULL → 默认 ACL：PUBLIC 可执行)') AS acl,
  s.table_trigger_refs
FROM _p0_snap_handle_new_user s
JOIN pg_proc p ON p.oid = s.oid;

-- ------------------------------------------------------------
-- 2. 判定 + 收权（同一事务内比对触发器挂载清单，证明触发器未被改动）
-- ------------------------------------------------------------
DO $$
DECLARE
  v_oid        oid  := to_regprocedure('public.handle_new_user()');
  v_target     text;
  v_rettype    text;
  v_trig_before text;
  v_trig_after  text;
  v_on_auth     boolean;
BEGIN
  IF v_oid IS NULL THEN
    RAISE NOTICE '[skip] public.handle_new_user() 不存在，无需处理';
    RETURN;
  END IF;

  v_target  := format('public.%I(%s)', 'handle_new_user', pg_get_function_identity_arguments(v_oid));
  v_rettype := pg_get_function_result(v_oid);

  SELECT
    COALESCE(string_agg(format('%s ON %s', t.tgname, t.tgrelid::regclass), '; ' ORDER BY t.tgname), '(未挂任何表触发器)'),
    COALESCE(bool_or(t.tgrelid = to_regclass('auth.users')), false)
    INTO v_trig_before, v_on_auth
    FROM pg_trigger t
   WHERE t.tgfoid = v_oid;

  RAISE NOTICE '[info] 目标=% 返回类型=% 触发器挂载=% 挂在 auth.users=%',
    v_target, v_rettype, v_trig_before, v_on_auth;

  IF v_rettype IS DISTINCT FROM 'trigger' THEN
    RAISE EXCEPTION
      '[abort] % 的返回类型是 % 而不是 trigger，与「注册触发器函数」的前提不符；'
      '请先人工确认它的真实用途（可能已被改造成普通 RPC），本迁移不做自动处置。',
      v_target, v_rettype;
  END IF;

  IF NOT v_on_auth THEN
    RAISE WARNING
      '[warn] % 没有挂在 auth.users 的触发器上（当前挂载：%）。'
      '含义：注册后自动创建 profiles 的行为当前并不生效，需要单独排查；'
      '本迁移只收权、不修业务，收权本身仍然安全并继续执行。',
      v_target, v_trig_before;
  END IF;

  -- 2.1 必做：先收回 PUBLIC 与两个 API 角色（函数只有 EXECUTE 一种权限，REVOKE ALL 更彻底）
  EXECUTE format('REVOKE ALL PRIVILEGES ON FUNCTION %s FROM PUBLIC', v_target);

  IF to_regrole('anon') IS NOT NULL THEN
    EXECUTE format('REVOKE ALL PRIVILEGES ON FUNCTION %s FROM %I', v_target, 'anon');
  ELSE
    RAISE NOTICE '[skip] 角色 anon 不存在，跳过';
  END IF;

  IF to_regrole('authenticated') IS NOT NULL THEN
    EXECUTE format('REVOKE ALL PRIVILEGES ON FUNCTION %s FROM %I', v_target, 'authenticated');
  ELSE
    RAISE NOTICE '[skip] 角色 authenticated 不存在，跳过';
  END IF;

  -- 2.2 按需：保留服务端执行能力（幂等；**不授予 authenticated**）
  IF to_regrole('service_role') IS NOT NULL THEN
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO %I', v_target, 'service_role');
  ELSE
    RAISE NOTICE '[skip] 角色 service_role 不存在，跳过 GRANT';
  END IF;

  -- 收权后再次读取触发器挂载清单：必须与收权前完全一致
  SELECT COALESCE(string_agg(format('%s ON %s', t.tgname, t.tgrelid::regclass), '; ' ORDER BY t.tgname), '(未挂任何表触发器)')
    INTO v_trig_after
    FROM pg_trigger t
   WHERE t.tgfoid = v_oid;

  IF v_trig_after IS DISTINCT FROM v_trig_before THEN
    RAISE EXCEPTION '[abort] 触发器挂载清单在收权过程中发生变化（before=%, after=%），已中止，请人工检查',
      v_trig_before, v_trig_after;
  END IF;

  RAISE NOTICE '[ok] 已收回 PUBLIC / anon / authenticated 的 EXECUTE，并保留 service_role；触发器 % 保持原样', v_trig_after;
END $$;

-- ------------------------------------------------------------
-- 3. 自检断言
-- ------------------------------------------------------------
DO $$
DECLARE
  v_oid       oid := to_regprocedure('public.handle_new_user()');
  v_owner     name;
  v_public    boolean;
  v_anon_acl  boolean;
  v_auth_acl  boolean;
  v_anon_eff  boolean;
  v_auth_eff  boolean;
  v_svc_eff   boolean;
  v_owner_eff boolean;
  v_trig      text;
  v_issues    text[] := ARRAY[]::text[];
BEGIN
  IF v_oid IS NULL THEN
    RAISE NOTICE '[verify][skip] 函数不存在，跳过断言';
    RETURN;
  END IF;

  SELECT pg_get_userbyid(proowner) INTO v_owner FROM pg_proc WHERE oid = v_oid;

  SELECT
    COALESCE(bool_or(a.grantee = 0 AND a.privilege_type = 'EXECUTE'), false),
    COALESCE(bool_or(r.rolname = 'anon'          AND a.privilege_type = 'EXECUTE'), false),
    COALESCE(bool_or(r.rolname = 'authenticated' AND a.privilege_type = 'EXECUTE'), false)
    INTO v_public, v_anon_acl, v_auth_acl
    FROM pg_proc p
    CROSS JOIN LATERAL aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) AS a
    LEFT JOIN pg_roles r ON r.oid = a.grantee
   WHERE p.oid = v_oid;

  v_anon_eff  := CASE WHEN to_regrole('anon') IS NOT NULL
                      THEN has_function_privilege('anon'::name, v_oid, 'EXECUTE') ELSE false END;
  v_auth_eff  := CASE WHEN to_regrole('authenticated') IS NOT NULL
                      THEN has_function_privilege('authenticated', v_oid, 'EXECUTE') ELSE false END;
  v_svc_eff   := CASE WHEN to_regrole('service_role') IS NOT NULL
                      THEN has_function_privilege('service_role', v_oid, 'EXECUTE') ELSE true END;
  v_owner_eff := has_function_privilege(v_owner, v_oid, 'EXECUTE');

  SELECT COALESCE(string_agg(format('%s ON %s [enabled=%s]', t.tgname, t.tgrelid::regclass, t.tgenabled), '; ' ORDER BY t.tgname),
                  '(未挂任何表触发器)')
    INTO v_trig
    FROM pg_trigger t
   WHERE t.tgfoid = v_oid;

  -- 3.1 权限断言（口径：不给 authenticated，保留 service_role 与 owner）
  IF v_public THEN    v_issues := v_issues || 'PUBLIC 仍显式持有 EXECUTE'::text; END IF;
  IF v_anon_acl THEN  v_issues := v_issues || 'anon 仍显式持有 EXECUTE'::text; END IF;
  IF v_auth_acl THEN  v_issues := v_issues || 'authenticated 仍显式持有 EXECUTE（口径要求不给 authenticated）'::text; END IF;
  IF v_anon_eff THEN  v_issues := v_issues || 'anon 仍可有效执行'::text; END IF;
  IF v_auth_eff THEN  v_issues := v_issues || 'authenticated 仍可有效执行（口径要求不给 authenticated）'::text; END IF;
  IF NOT v_svc_eff THEN
    v_issues := v_issues || 'service_role 失去 EXECUTE（与"保留 service_role"口径不符）'::text;
  END IF;
  IF NOT v_owner_eff THEN
    v_issues := v_issues || 'owner 失去 EXECUTE（注册触发器会失效，必须修复）'::text;
  END IF;

  -- 3.2 "只改 ACL" 断言：函数体 / prosecdef / proconfig / 触发器挂载必须与执行前一致
  IF (SELECT functiondef FROM _p0_snap_handle_new_user WHERE oid = v_oid)
       IS DISTINCT FROM pg_get_functiondef(v_oid) THEN
    v_issues := v_issues || '函数定义被改动（本迁移不应改函数体）'::text;
  END IF;
  IF (SELECT prosecdef FROM _p0_snap_handle_new_user WHERE oid = v_oid)
       IS DISTINCT FROM (SELECT prosecdef FROM pg_proc WHERE oid = v_oid) THEN
    v_issues := v_issues || 'prosecdef 被改动'::text;
  END IF;
  IF (SELECT proconfig FROM _p0_snap_handle_new_user WHERE oid = v_oid)
       IS DISTINCT FROM (SELECT proconfig FROM pg_proc WHERE oid = v_oid) THEN
    v_issues := v_issues || 'proconfig 被改动（本迁移应原样保留）'::text;
  END IF;
  IF (SELECT table_trigger_refs FROM _p0_snap_handle_new_user WHERE oid = v_oid) IS DISTINCT FROM v_trig THEN
    v_issues := v_issues || '表触发器挂载被改动'::text;
  END IF;

  IF array_length(v_issues, 1) > 0 THEN
    RAISE EXCEPTION '[verify][fail] public.handle_new_user() 收权校验未通过（% 项）：%',
      array_length(v_issues, 1), array_to_string(v_issues, ' | ');
  END IF;

  RAISE NOTICE '[verify][pass] public.handle_new_user()：anon/authenticated/PUBLIC 已不可执行，service_role 与 owner % 保留，函数体与触发器 % 均未改动',
    v_owner, v_trig;

  IF v_trig = '(未挂任何表触发器)' THEN
    RAISE WARNING '[verify][warn] 该函数当前未挂任何表触发器：注册自动建档不生效，需另行排查（与本次收权无关）';
  END IF;
END $$;

-- ------------------------------------------------------------
-- 4. 执行后快照（人工留档）
-- ------------------------------------------------------------
SELECT
  p.proname                                        AS function_name,
  pg_get_function_result(p.oid)                    AS result_type,
  pg_get_userbyid(p.proowner)                      AS owner,
  p.prosecdef                                      AS security_definer,
  COALESCE(array_to_string(p.proconfig, ', '), '(未设置)') AS proconfig,
  COALESCE(p.proacl::text, '(NULL)')               AS acl,
  CASE WHEN to_regrole('anon') IS NOT NULL
       THEN has_function_privilege('anon'::name, p.oid, 'EXECUTE') END          AS anon_can_execute,
  CASE WHEN to_regrole('authenticated') IS NOT NULL
       THEN has_function_privilege('authenticated', p.oid, 'EXECUTE') END AS authenticated_can_execute,
  CASE WHEN to_regrole('service_role') IS NOT NULL
       THEN has_function_privilege('service_role', p.oid, 'EXECUTE') END  AS service_role_can_execute,
  has_function_privilege(pg_get_userbyid(p.proowner), p.oid, 'EXECUTE')   AS owner_can_execute,
  (SELECT table_trigger_refs FROM _p0_snap_handle_new_user WHERE oid = p.oid) AS table_trigger_refs_before,
  COALESCE((
    SELECT string_agg(format('%s ON %s [enabled=%s]', t.tgname, t.tgrelid::regclass, t.tgenabled), '; ' ORDER BY t.tgname)
    FROM pg_trigger t
    WHERE t.tgfoid = p.oid
  ), '(未挂任何表触发器)')                          AS table_trigger_refs_after
FROM pg_proc p
WHERE p.oid = COALESCE(to_regprocedure('public.handle_new_user()'), 0);

DROP TABLE IF EXISTS pg_temp._p0_snap_handle_new_user;
-- >>> SQL_EDITOR_ONLY_BEGIN
COMMIT;
-- <<< SQL_EDITOR_ONLY_END
