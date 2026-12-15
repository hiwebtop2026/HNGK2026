-- >>> SQL_EDITOR_ONLY_BEGIN
-- ============================================================
-- Dashboard（SQL Editor）专用包装版 —— 请勿单独修改正文
-- ============================================================
-- 源文件（唯一真源）：supabase/migrations/20261216000300_p0_rpc_rls_auto_enable.sql
-- 一致性校验：bash p0/sql_editor/check_parity.sh
--   校验脚本会剥离以 SQL_EDITOR_ONLY 命名的标记区间，再与 CLI 版逐字 diff；
--   本段说明与标记行都被视为包装，任何正文差异都会 FAIL。
-- 与 CLI 版的全部差异：仅首部 BEGIN; 与尾部 COMMIT;（以及包装说明与标记行）。
--   原因：SQL Editor 默认逐句自动提交，包一层事务才能在断言失败时整体回滚。
-- 用法：把 BEGIN; 与 COMMIT; 之间的全部内容整段粘贴到 SQL Editor 执行。
-- ============================================================
BEGIN;
-- <<< SQL_EDITOR_ONLY_END
-- ============================================================
-- P0 · RPC 权限收敛 ①：public.rls_auto_enable()
-- ============================================================
-- 目标：把 SECURITY DEFINER + 动态 EXECUTE 的「自动启用 RLS」函数从匿名可执行面
--       收回，只保留 owner（以及刻意保留的 service_role）。
--       本迁移**不改函数体、不改事件触发器**，只调整 EXECUTE 授权。
--
-- 执行方式：Supabase CLI（supabase db push）。
--           本文件不含 BEGIN / COMMIT，事务由 CLI 自行包裹。
--           Dashboard（SQL Editor）版另存：
--             p0/sql_editor/20261216000300_p0_rpc_rls_auto_enable.sql
--
-- S0 只读核查事实（2026-12-16，PG 17.12 / public schema）：
--   * prosecdef = true
--   * anon / authenticated / PUBLIC 均可执行
--     ACL: "=X/postgres, postgres=X, anon=X, authenticated=X, service_role=X"
--   * 函数体含动态 SQL（pg_proc.prosrc 含 EXECUTE），未发现 execute_sql / pg_execute
--     / alter_table / disable_rls 等危险 RPC。
--
-- 判定依据（重要，避免误判为"项目自研后门"）：
--   该函数与 Supabase 官方文档的可选加固模板逐项吻合：
--     https://supabase.com/docs/guides/database/postgres/event-triggers
--     「Example trigger function - auto enable Row Level Security」
--     RETURNS EVENT_TRIGGER / LANGUAGE plpgsql / SECURITY DEFINER /
--     SET search_path = pg_catalog / 循环 pg_event_trigger_ddl_commands() 后
--     EXECUTE format('alter table if exists %s enable row level security', ...)，
--     配套事件触发器通常命名 ensure_rls（ON ddl_command_end,
--     WHEN TAG IN ('CREATE TABLE','CREATE TABLE AS','SELECT INTO')）。
--   它通常是在 Dashboard SQL Editor 里手工粘贴创建的，因此**不在任何迁移历史中**，
--   仓库里也搜不到定义（见 p0/rpc_inventory.md 第 4 节）。
--   线上是否与官方模板完全一致，仍以 pg_get_functiondef 输出为准（待验证）。
--
-- 为什么收回 EXECUTE 是安全的（事件触发器路径不受影响）：
--   1) 事件触发器与表触发器一样，由执行器直接调用函数，**不经过调用者的 EXECUTE
--      授权检查**；REVOKE 不会让 ensure_rls 停止工作。
--   2) anon / authenticated 没有 public schema 的 CREATE 权限，无法发起 DDL，
--      本来就永远走不到这个函数。
--   3) 保留 owner 执行权 ⇒ 函数仍由 owner 以 SECURITY DEFINER 身份运行，
--      「自动为新表启用 RLS」的行为完全不变。
--   4) 反向证据：函数体只有 pg_event_trigger_ddl_commands()，脱离事件触发器上下文
--      直接被调用会报 "can only be called in an event trigger"，
--      因此把 EXECUTE 暴露给 anon 没有正当用途，只是冗余攻击面。
--
-- 两个分支（本迁移只自动执行分支 A）：
--   A【自动执行】函数被 pg_event_trigger.evtfoid 引用 ⇒ 仅 REVOKE：
--       REVOKE EXECUTE FROM PUBLIC / anon / authenticated，owner 与 service_role 保留。
--   B【人工决策】若检测到该函数没有被任何事件触发器引用，本迁移会 **显式报错终止**
--     （不静默跳过，也不擅自 DROP），请按下列依据二选一后手工执行：
--     B1 DROP（推荐用于纯残留）：
--        依据 —— 函数体没有事件触发器上下文即不可用，也没有表触发器引用，
--                说明它是无主残留；保留一个匿名可执行的 SECURITY DEFINER 动态 SQL
--                函数毫无收益，删除可彻底消除攻击面。
--        DROP FUNCTION IF EXISTS public.rls_auto_enable();
--     B2 改 SECURITY INVOKER（保留功能、去掉 definer 提权）：
--        依据 —— 事件触发器以发起 DDL 的角色身份运行，而 ENABLE ROW LEVEL SECURITY
--                要求表 owner 权限；线上 DDL 基本都由 postgres / supabase_admin
--                （即表 owner）发起，因此 INVOKER 通常仍能工作。
--        做法 —— 无需重写函数体，直接翻转属性即可（不会与线上函数体产生副本漂移）：
--                ALTER FUNCTION public.rls_auto_enable() SECURITY INVOKER;
--        代价 —— 一旦发起 DDL 的角色不是表 owner，函数体内的
--                EXCEPTION WHEN OTHERS → RAISE 会连带把 CREATE TABLE 一起回滚；
--                且 upgrade 后新建表可能"看起来成功但 RLS 未启用"。
--        故仅在能担保「DDL 执行者恒为表 owner」时选 B2，否则回退到分支 A 保持
--        SECURITY DEFINER（此时收权已足够）。
--   两个分支的可执行语句见本文件第 5 节（默认注释，按需人工取用）。
--
-- 幂等性：可重复执行。REVOKE 是幂等的；函数不存在时只提示跳过。
-- 回滚（仅恢复原状，慎用；会重新暴露匿名可执行面）：
--   GRANT EXECUTE ON FUNCTION public.rls_auto_enable() TO PUBLIC;
--   GRANT EXECUTE ON FUNCTION public.rls_auto_enable() TO anon, authenticated;
-- ============================================================

-- ------------------------------------------------------------
-- 1. 执行前快照（只读）
-- ------------------------------------------------------------
SELECT
  p.oid,
  p.proname                                        AS function_name,
  pg_get_userbyid(p.proowner)                      AS owner,
  p.prosecdef                                      AS security_definer,
  COALESCE(p.proacl::text, '(NULL → 默认 ACL：PUBLIC 可执行)') AS acl,
  COALESCE((
    SELECT string_agg(e.evtname || ' [' || e.evtevent || ', enabled=' || e.evtenabled::text || ']', '; ')
    FROM pg_event_trigger e
    WHERE e.evtfoid = p.oid
  ), '(无事件触发器引用)')                          AS event_trigger_refs
FROM pg_proc p
WHERE p.oid = COALESCE(to_regprocedure('public.rls_auto_enable()'), 0);

-- ------------------------------------------------------------
-- 2. 判定 + 收权（分支 A）
-- ------------------------------------------------------------
DO $$
DECLARE
  v_oid     oid  := to_regprocedure('public.rls_auto_enable()');
  v_target  text;
  v_evt     text;
  v_rettype text;
  v_definer boolean;
BEGIN
  IF v_oid IS NULL THEN
    RAISE NOTICE '[skip] public.rls_auto_enable() 不存在（可能已被删除），无需处理';
    RETURN;
  END IF;

  v_target  := format('public.%I(%s)', 'rls_auto_enable', pg_get_function_identity_arguments(v_oid));
  v_rettype := pg_get_function_result(v_oid);
  v_definer := (SELECT prosecdef FROM pg_proc WHERE oid = v_oid);

  SELECT string_agg(e.evtname, ', ')
    INTO v_evt
    FROM pg_event_trigger e
   WHERE e.evtfoid = v_oid;

  RAISE NOTICE '[info] 目标=% 返回类型=% security_definer=% 事件触发器=%',
    v_target, v_rettype, v_definer, COALESCE(v_evt, '(无)');

  IF v_evt IS NULL THEN
    RAISE EXCEPTION
      '[abort] % 未被任何事件触发器引用（pg_event_trigger.evtfoid 无匹配），不满足分支 A 的前置条件。'
      '本迁移不做自动处置，请按文件头选择：'
      'B1 DROP FUNCTION IF EXISTS public.rls_auto_enable();（无主残留时推荐） 或 '
      'B2 改为 SECURITY INVOKER（须确认 DDL 执行者恒为表 owner）。',
      v_target;
  END IF;

  -- 收回 PUBLIC（ACL 中的 "=X/postgres" 就是它；不收回 PUBLIC，下面两条单独 REVOKE 也白做）
  EXECUTE format('REVOKE EXECUTE ON FUNCTION %s FROM PUBLIC', v_target);

  IF to_regrole('anon') IS NOT NULL THEN
    EXECUTE format('REVOKE EXECUTE ON FUNCTION %s FROM %I', v_target, 'anon');
  ELSE
    RAISE NOTICE '[skip] 角色 anon 不存在，跳过';
  END IF;

  IF to_regrole('authenticated') IS NOT NULL THEN
    EXECUTE format('REVOKE EXECUTE ON FUNCTION %s FROM %I', v_target, 'authenticated');
  ELSE
    RAISE NOTICE '[skip] 角色 authenticated 不存在，跳过';
  END IF;

  RAISE NOTICE '[ok] 已收回 PUBLIC / anon / authenticated 的 EXECUTE；owner 与 service_role 保留';
END $$;

-- ------------------------------------------------------------
-- 3. 自检断言（不通过则抛异常，CLI 会把整个迁移判为失败）
-- ------------------------------------------------------------
DO $$
DECLARE
  v_oid       oid := to_regprocedure('public.rls_auto_enable()');
  v_owner     name;
  v_public    boolean;
  v_anon_acl  boolean;
  v_auth_acl  boolean;
  v_anon_eff  boolean;
  v_auth_eff  boolean;
  v_owner_eff boolean;
  v_evt       text;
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
                      THEN has_function_privilege('anon', v_oid, 'EXECUTE') ELSE false END;
  v_auth_eff  := CASE WHEN to_regrole('authenticated') IS NOT NULL
                      THEN has_function_privilege('authenticated', v_oid, 'EXECUTE') ELSE false END;
  v_owner_eff := has_function_privilege(v_owner, v_oid, 'EXECUTE');

  SELECT string_agg(e.evtname || ' [' || e.evtevent || ', enabled=' || e.evtenabled::text || ']', '; ')
    INTO v_evt
    FROM pg_event_trigger e
   WHERE e.evtfoid = v_oid;

  IF v_public THEN    v_issues := v_issues || 'PUBLIC 仍显式持有 EXECUTE'::text; END IF;
  IF v_anon_acl THEN  v_issues := v_issues || 'anon 仍显式持有 EXECUTE'::text; END IF;
  IF v_auth_acl THEN  v_issues := v_issues || 'authenticated 仍显式持有 EXECUTE'::text; END IF;
  IF v_anon_eff THEN  v_issues := v_issues || 'anon 仍可有效执行（可能来自其他角色的授权链）'::text; END IF;
  IF v_auth_eff THEN  v_issues := v_issues || 'authenticated 仍可有效执行（可能来自其他角色的授权链）'::text; END IF;
  IF NOT v_owner_eff THEN v_issues := v_issues || 'owner 失去 EXECUTE（事件触发器会失效，必须修复）'::text; END IF;
  IF v_evt IS NULL THEN v_issues := v_issues || '事件触发器引用在收权后消失（异常）'::text; END IF;

  IF array_length(v_issues, 1) > 0 THEN
    RAISE EXCEPTION '[verify][fail] public.rls_auto_enable() 收权校验未通过（% 项）：%',
      array_length(v_issues, 1), array_to_string(v_issues, ' | ');
  END IF;

  RAISE NOTICE '[verify][pass] public.rls_auto_enable()：PUBLIC/anon/authenticated 已不可执行，owner % 保留执行权，事件触发器 % 仍在',
    v_owner, v_evt;
END $$;

-- ------------------------------------------------------------
-- 4. 执行后快照（人工留档 / 与第 1 节对比）
-- ------------------------------------------------------------
SELECT
  p.proname                                        AS function_name,
  pg_get_userbyid(p.proowner)                      AS owner,
  p.prosecdef                                      AS security_definer,
  COALESCE(p.proacl::text, '(NULL)')               AS acl,
  CASE WHEN to_regrole('anon') IS NOT NULL
       THEN has_function_privilege('anon', p.oid, 'EXECUTE') END          AS anon_can_execute,
  CASE WHEN to_regrole('authenticated') IS NOT NULL
       THEN has_function_privilege('authenticated', p.oid, 'EXECUTE') END AS authenticated_can_execute,
  has_function_privilege(pg_get_userbyid(p.proowner), p.oid, 'EXECUTE') AS owner_can_execute,
  COALESCE((
    SELECT string_agg(e.evtname || ' [' || e.evtevent || ', enabled=' || e.evtenabled::text || ']', '; ')
    FROM pg_event_trigger e
    WHERE e.evtfoid = p.oid
  ), '(无)')                                       AS event_trigger_refs
FROM pg_proc p
WHERE p.oid = COALESCE(to_regprocedure('public.rls_auto_enable()'), 0);

-- ------------------------------------------------------------
-- 5. 分支 B：仅当第 2 节报 [abort] 时人工取用（默认注释，不参与执行）
-- ------------------------------------------------------------
-- 判断依据速查：
--   * 函数体出现 pg_event_trigger_ddl_commands() / pg_event_trigger_dropped_objects()，
--     或 oid 出现在 pg_event_trigger.evtfoid ⇒ 它就是事件触发器函数，走第 2 节分支 A；
--   * 以上都不成立 ⇒ 它脱离了唯一可用的上下文，是残留物 ⇒ 用 B1；
--     只有"确实还有别的代码用它、且必须保留"时才用 B2。
--
-- 5.1 B1 · 无主残留时直接删除（推荐；删除后 PUBLIC/anon/authenticated 的授权自然消失）
--     DROP FUNCTION IF EXISTS public.rls_auto_enable();
--
-- 5.2 B2 · 保留功能但去掉 definer 提权（先翻转属性，再收权；两条都要执行）
--     ALTER FUNCTION public.rls_auto_enable() SECURITY INVOKER;
--     REVOKE EXECUTE ON FUNCTION public.rls_auto_enable() FROM PUBLIC;
--     REVOKE EXECUTE ON FUNCTION public.rls_auto_enable() FROM anon, authenticated;
--     验证：
--     SELECT p.prosecdef,
--            has_function_privilege('anon', p.oid, 'EXECUTE')          AS anon_can,
--            has_function_privilege('authenticated', p.oid, 'EXECUTE') AS auth_can
--       FROM pg_proc p WHERE p.oid = to_regprocedure('public.rls_auto_enable()');
--     期望：prosecdef=false，anon_can=false，auth_can=false。
-- >>> SQL_EDITOR_ONLY_BEGIN
COMMIT;
-- <<< SQL_EDITOR_ONLY_END
