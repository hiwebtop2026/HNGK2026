-- >>> SQL_EDITOR_ONLY_BEGIN
-- ============================================================
-- Dashboard（SQL Editor）专用包装版 —— 请勿单独修改正文
-- ============================================================
-- 源文件（唯一真源）：supabase/migrations/20261216000300_p0_rpc_rls_auto_enable.sql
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
-- P0 · RPC 权限收敛 ①：public.rls_auto_enable()
-- ============================================================
-- 本版口径（架构师 2026-12-16 调整）：**先收权、不 DROP**。
--   本迁移只做三件事：
--     1) REVOKE ALL PRIVILEGES ... FROM PUBLIC, anon, authenticated
--     2) 按需 GRANT EXECUTE ... TO service_role（幂等；不授予 authenticated）
--     3) 自检断言（含"函数体 / prosecdef / proconfig / 事件触发器归属均未被改动"）
--   **不做**：DROP FUNCTION、改 SECURITY DEFINER/INVOKER、改 proconfig（含 search_path）、
--            改事件触发器、改函数体。函数上已有的 SET search_path = pg_catalog 原样保留。
--
-- 执行方式：Supabase CLI（supabase db push）。本文件不含 BEGIN / COMMIT。
--           Dashboard 版：data-governance/p3-p4/p0/sql_editor/20261216000300_p0_rpc_rls_auto_enable.sql
--
-- S0 只读核查事实（2026-12-16，PG 17.12 / public schema）：
--   * prosecdef = true
--   * anon / authenticated / PUBLIC 均可执行
--     ACL: "=X/postgres, postgres=X, anon=X, authenticated=X, service_role=X"
--   * 函数体含动态 SQL（本次唯一 body_contains_execute 命中项）
--   * 未发现 execute_sql / pg_execute / alter_table / disable_rls 等危险 RPC
--
-- 判定依据（该函数的来源，避免误判为项目自研后门）：
--   与 Supabase 官方文档「auto enable Row Level Security」事件触发器模板吻合：
--     https://supabase.com/docs/guides/database/postgres/event-triggers
--     RETURNS EVENT_TRIGGER / plpgsql / SECURITY DEFINER / SET search_path = pg_catalog /
--     遍历 pg_event_trigger_ddl_commands() 后
--     EXECUTE format('alter table if exists %s enable row level security', ...)，
--     配套事件触发器通常命名 ensure_rls（ON ddl_command_end）。
--   这类函数一般在 Dashboard SQL Editor 手工粘贴创建，故不在迁移历史、不在仓库
--   （git grep 无命中）；线上是否与官方模板逐字一致仍待 pg_get_functiondef 验证。
--
-- 为什么只收权就足够、且不影响功能：
--   1) 事件触发器与表触发器一样由执行器直接调用函数，**不经过调用者的 EXECUTE 授权检查**；
--      REVOKE 不会让 ensure_rls 停止为新表启用 RLS。
--   2) anon / authenticated 在 public 上没有 CREATE 权限，无法发起 DDL，本来就到不了这里。
--   3) owner（postgres）保留执行权，函数仍以 SECURITY DEFINER 身份运行，行为不变。
--
-- 不通过时**显式失败**，绝不自动 DROP（架构师口径）：
--   * 情况 0｜`prosecdef=true` 但 `search_path` 未固定为 `pg_catalog`
--     ⇒ 中止，并提示**另开 search_path 加固迁移**
--       （`ALTER FUNCTION public.rls_auto_enable() SET search_path = pg_catalog;`）。
--       放行条件收紧为 `proconfig` 含 `search_path=pg_catalog` 或以 `pg_catalog` 开头
--       （允许 `pg_catalog, pg_temp`）；`search_path=public, pg_catalog` 之类不放行。
--       本迁移只收权、不改 proconfig；已满足条件时原样保留。
--   * 情况 1｜pg_event_trigger 无引用（evtfoid 无匹配）
--     ⇒ 前提不成立：它已不是事件触发器函数，可能是残留物。本迁移中止并提示另开
--       DROP 迁移（草案已放在 data-governance/p3-p4/p0/deferred/20261216000700_p0_rpc_rls_auto_enable_drop.sql）。
--   * 情况 2｜检测到 RPC / 直接调用迹象
--     ⇒ 说明仍有调用方，收权或删除都会打断它。本迁移中止，要求先确认调用方，
--       DROP 同样另开迁移，不与本迁移合并。
--   RPC 调用检测口径：
--     - pg_stat_statements（已安装时）：匹配 query ILIKE '%rls_auto_enable%' 的语句条数
--       > 0 即判定"存在 RPC/直接调用"（事件触发器触发不会产生语句记录，因此该信号
--       专指 SQL 层的直接调用）；
--     - pg_stat_user_functions.calls：**仅作参考**，事件触发器的调用也会计入，
--       不作为中止依据（避免误杀）。
--
-- 幂等性：可重复执行。REVOKE / GRANT 均幂等；函数不存在时只提示跳过。
-- 回滚（仅恢复原状，慎用；会重新暴露匿名可执行面）：
--   GRANT EXECUTE ON FUNCTION public.rls_auto_enable() TO PUBLIC;
--   GRANT EXECUTE ON FUNCTION public.rls_auto_enable() TO anon, authenticated;
-- ============================================================

-- ------------------------------------------------------------
-- 0. 执行前快照（临时表，供第 3 节证明"只改了 ACL"）
-- ------------------------------------------------------------
DROP TABLE IF EXISTS pg_temp._p0_snap_rls_auto_enable;
CREATE TEMP TABLE _p0_snap_rls_auto_enable AS
SELECT
  p.oid,
  p.prosecdef,
  p.proconfig,
  p.prosrc,
  CASE WHEN p.prokind = 'f' THEN pg_get_functiondef(p.oid) END AS functiondef,
  COALESCE((
    SELECT string_agg(e.evtname || ':' || e.evtenabled::text || ':' || e.evtevent, ', ' ORDER BY e.evtname)
    FROM pg_event_trigger e
    WHERE e.evtfoid = p.oid
  ), '(无)') AS event_trigger_refs,
  COALESCE((
    SELECT string_agg(format('%s ON %s', t.tgname, t.tgrelid::regclass), ', ' ORDER BY t.tgname)
    FROM pg_trigger t
    WHERE t.tgfoid = p.oid
  ), '(无)') AS table_trigger_refs
FROM pg_proc p
WHERE p.oid = COALESCE(to_regprocedure('public.rls_auto_enable()'), 0);

SELECT
  s.oid,
  pg_get_userbyid(p.proowner)                      AS owner,
  s.prosecdef                                      AS security_definer,
  COALESCE(array_to_string(s.proconfig, ', '), '(未设置)')  AS proconfig,
  COALESCE(p.proacl::text, '(NULL → 默认 ACL：PUBLIC 可执行)') AS acl,
  s.event_trigger_refs,
  s.table_trigger_refs
FROM _p0_snap_rls_auto_enable s
LEFT JOIN pg_proc p ON p.oid = s.oid;

-- ------------------------------------------------------------
-- 1. 前置判定（不满足则显式失败，不做任何变更）
-- ------------------------------------------------------------
DO $$
DECLARE
  v_oid         oid  := to_regprocedure('public.rls_auto_enable()');
  v_evt         text;
  v_evt_state   text;
  v_pss_schema  text;
  v_pss_hits    bigint := NULL;
  v_usf_calls   bigint := NULL;
  v_track       text;
  v_definer     boolean;
  v_proconfig   text[];
  v_has_sp      boolean;
  v_deferred    text := 'data-governance/p3-p4/p0/deferred/20261216000700_p0_rpc_rls_auto_enable_drop.sql';
BEGIN
  IF v_oid IS NULL THEN
    RAISE NOTICE '[skip] public.rls_auto_enable() 不存在（可能已被删除），无需处理';
    RETURN;
  END IF;

  SELECT prosecdef, proconfig INTO v_definer, v_proconfig FROM pg_proc WHERE oid = v_oid;
  v_has_sp := EXISTS (
    SELECT 1 FROM unnest(COALESCE(v_proconfig, ARRAY[]::text[])) AS c
    -- 收紧口径：必须是 search_path=pg_catalog…（允许 pg_catalog, pg_temp），
    -- 只要 pg_catalog 不在首位（例如 search_path=public, pg_catalog）一律不放行；
    -- 追加引号形态以兼容 SET search_path = "pg_catalog" 的存储方式。
    WHERE c ILIKE 'search_path=pg_catalog%'
       OR c ILIKE 'search_path="pg_catalog%'
  );

  SELECT string_agg(e.evtname, ', ' ORDER BY e.evtname), string_agg(e.evtname || ':' || e.evtenabled::text, ', ' ORDER BY e.evtname)
    INTO v_evt, v_evt_state
    FROM pg_event_trigger e
   WHERE e.evtfoid = v_oid;

  RAISE NOTICE '[info] 目标=% security_definer=% search_path固定为pg_catalog=% proconfig=% 事件触发器=%',
    format('public.%I(%s)', 'rls_auto_enable', pg_get_function_identity_arguments(v_oid)),
    v_definer, v_has_sp,
    COALESCE(array_to_string(v_proconfig, ', '), '(未设置)'),
    COALESCE(v_evt_state, '(无)');

  -- 情况 0：SECURITY DEFINER 但 search_path 未固定为 pg_catalog ⇒ 中止（本迁移不做加固）
  IF v_definer AND NOT v_has_sp THEN
    RAISE EXCEPTION
      '[abort] public.rls_auto_enable() 是 SECURITY DEFINER，但 proconfig 未把 search_path 固定为 pg_catalog'
      '（当前：%）。放行条件仅为 search_path=pg_catalog 或以 pg_catalog 开头（允许 pg_catalog, pg_temp）；'
      'search_path=public, pg_catalog 这类"pg_catalog 不在首位"的配置同样不放行。'
      '本迁移只做收权、不做 search_path 加固；请另开加固迁移'
      '（ALTER FUNCTION public.rls_auto_enable() SET search_path = pg_catalog;）后再执行本迁移。',
      COALESCE(array_to_string(v_proconfig, ', '), '(未设置)');
  END IF;

  -- 情况 1：没有事件触发器引用 ⇒ 中止，提示另开 DROP 迁移
  IF v_evt IS NULL THEN
    RAISE EXCEPTION
      '[abort] public.rls_auto_enable() 未被任何事件触发器引用（pg_event_trigger.evtfoid 无匹配），'
      '"自动为新表启用 RLS" 的前提不成立，可能是残留物。本迁移按口径不自动 DROP；'
      '请先核对 pg_get_functiondef，确认无调用方后另开 DROP 迁移：%', v_deferred;
  END IF;

  -- 情况 2：检测到 RPC / 直接调用迹象 ⇒ 中止
  SELECT n.nspname INTO v_pss_schema
    FROM pg_extension e
    JOIN pg_namespace n ON n.oid = e.extnamespace
   WHERE e.extname = 'pg_stat_statements';

  IF v_pss_schema IS NOT NULL THEN
    BEGIN
      EXECUTE format(
        'SELECT count(*) FROM %I.pg_stat_statements WHERE query ILIKE %L',
        v_pss_schema, '%rls_auto_enable%'
      ) INTO v_pss_hits;
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE '[info] 无法读取 pg_stat_statements（%），跳过该来源的调用检测', SQLERRM;
      v_pss_hits := NULL;
    END;
  ELSE
    RAISE NOTICE '[info] 未安装 pg_stat_statements，该来源的调用检测跳过';
  END IF;

  v_track := current_setting('track_functions', true);
  BEGIN
    SELECT f.calls INTO v_usf_calls FROM pg_stat_user_functions f WHERE f.funcid = v_oid;
  EXCEPTION WHEN OTHERS THEN
    v_usf_calls := NULL;
  END;

  RAISE NOTICE '[info] 调用迹象：pg_stat_statements 命中=%（NULL=不可用）; pg_stat_user_functions.calls=%（track_functions=%；含事件触发器触发，仅参考）',
    COALESCE(v_pss_hits::text, 'NULL'), COALESCE(v_usf_calls::text, 'NULL'), COALESCE(v_track, 'NULL');

  IF v_pss_hits IS NOT NULL AND v_pss_hits > 0 THEN
    RAISE EXCEPTION
      '[abort] pg_stat_statements 中有 % 条语句涉及 rls_auto_enable，判定存在 RPC/直接调用。'
      '此时收权或删除都可能打断调用方；请先定位调用方并单独评估，DROP 需另开迁移：%',
      v_pss_hits, v_deferred;
  END IF;

  IF v_evt_state LIKE '%:D%' THEN
    RAISE WARNING '[warn] 事件触发器当前处于 DISABLED 状态（%）：收权不受影响，但"新表自动启用 RLS"目前并未生效，需另行确认', v_evt_state;
  END IF;
END $$;

-- ------------------------------------------------------------
-- 2. 收权（顺序固定：先 REVOKE PUBLIC/anon/authenticated，再按需 GRANT service_role）
-- ------------------------------------------------------------
DO $$
DECLARE
  v_oid    oid  := to_regprocedure('public.rls_auto_enable()');
  v_target text;
BEGIN
  IF v_oid IS NULL THEN
    RAISE NOTICE '[skip] 函数不存在，跳过收权';
    RETURN;
  END IF;

  v_target := format('public.%I(%s)', 'rls_auto_enable', pg_get_function_identity_arguments(v_oid));

  -- 2.1 必做：收回 PUBLIC（ACL 里的 "=X/postgres"）与两个 API 角色
  --     函数只有 EXECUTE 一种权限，REVOKE ALL 等价于 REVOKE EXECUTE，语义更彻底。
  EXECUTE format('REVOKE ALL PRIVILEGES ON FUNCTION %s FROM PUBLIC', v_target);

  IF to_regrole('anon') IS NOT NULL THEN
    EXECUTE format('REVOKE ALL PRIVILEGES ON FUNCTION %s FROM %I', v_target, 'anon');
  ELSE
    RAISE NOTICE '[skip] 角色 anon 不存在';
  END IF;

  IF to_regrole('authenticated') IS NOT NULL THEN
    EXECUTE format('REVOKE ALL PRIVILEGES ON FUNCTION %s FROM %I', v_target, 'authenticated');
  ELSE
    RAISE NOTICE '[skip] 角色 authenticated 不存在';
  END IF;

  -- 2.2 按需：保留服务端调用能力（幂等；**不授予 authenticated**）
  IF to_regrole('service_role') IS NOT NULL THEN
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO %I', v_target, 'service_role');
  ELSE
    RAISE NOTICE '[skip] 角色 service_role 不存在，跳过 GRANT';
  END IF;

  RAISE NOTICE '[ok] 已收回 PUBLIC / anon / authenticated；service_role 与 owner 保留；未做 DROP，未改函数体与事件触发器';
END $$;

-- ------------------------------------------------------------
-- 3. 自检断言（不通过即抛异常，CLI 会把整个迁移判为失败）
-- ------------------------------------------------------------
DO $$
DECLARE
  v_oid        oid := to_regprocedure('public.rls_auto_enable()');
  v_owner      name;
  v_public     boolean;
  v_anon_acl   boolean;
  v_auth_acl   boolean;
  v_svc_acl    boolean;
  v_anon_eff   boolean;
  v_auth_eff   boolean;
  v_svc_eff    boolean;
  v_owner_eff  boolean;
  v_evt        text;
  v_issues     text[] := ARRAY[]::text[];
BEGIN
  IF v_oid IS NULL THEN
    RAISE NOTICE '[verify][skip] 函数不存在，跳过断言';
    RETURN;
  END IF;

  SELECT pg_get_userbyid(proowner) INTO v_owner FROM pg_proc WHERE oid = v_oid;

  SELECT
    COALESCE(bool_or(a.grantee = 0 AND a.privilege_type = 'EXECUTE'), false),
    COALESCE(bool_or(r.rolname = 'anon'          AND a.privilege_type = 'EXECUTE'), false),
    COALESCE(bool_or(r.rolname = 'authenticated' AND a.privilege_type = 'EXECUTE'), false),
    COALESCE(bool_or(r.rolname = 'service_role'  AND a.privilege_type = 'EXECUTE'), false)
    INTO v_public, v_anon_acl, v_auth_acl, v_svc_acl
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

  SELECT string_agg(e.evtname || ':' || e.evtenabled::text, ', ' ORDER BY e.evtname)
    INTO v_evt
    FROM pg_event_trigger e
   WHERE e.evtfoid = v_oid;

  -- 3.1 权限断言
  IF v_public THEN    v_issues := v_issues || 'PUBLIC 仍显式持有 EXECUTE'::text; END IF;
  IF v_anon_acl THEN  v_issues := v_issues || 'anon 仍显式持有 EXECUTE'::text; END IF;
  IF v_auth_acl THEN  v_issues := v_issues || 'authenticated 仍显式持有 EXECUTE（口径要求不给 authenticated）'::text; END IF;
  IF v_anon_eff THEN  v_issues := v_issues || 'anon 仍可有效执行（可能存在其他授权链）'::text; END IF;
  IF v_auth_eff THEN  v_issues := v_issues || 'authenticated 仍可有效执行（口径要求不给 authenticated）'::text; END IF;
  IF NOT v_svc_eff THEN v_issues := v_issues || 'service_role 失去 EXECUTE（与"保留 service_role"口径不符）'::text; END IF;
  IF NOT v_owner_eff THEN v_issues := v_issues || 'owner 失去 EXECUTE（事件触发器会失效，必须修复）'::text; END IF;

  -- 3.2 "只改 ACL" 断言：函数体 / prosecdef / proconfig / 触发器归属必须与执行前一致
  IF (SELECT functiondef FROM _p0_snap_rls_auto_enable WHERE oid = v_oid)
       IS DISTINCT FROM pg_get_functiondef(v_oid) THEN
    v_issues := v_issues || '函数定义被改动（本迁移不应改函数体）'::text;
  END IF;
  IF (SELECT prosecdef FROM _p0_snap_rls_auto_enable WHERE oid = v_oid)
       IS DISTINCT FROM (SELECT prosecdef FROM pg_proc WHERE oid = v_oid) THEN
    v_issues := v_issues || 'prosecdef 被改动（本迁移不应改 SECURITY DEFINER/INVOKER）'::text;
  END IF;
  IF (SELECT proconfig FROM _p0_snap_rls_auto_enable WHERE oid = v_oid)
       IS DISTINCT FROM (SELECT proconfig FROM pg_proc WHERE oid = v_oid) THEN
    v_issues := v_issues || 'proconfig 被改动（含 search_path，本迁移应原样保留）'::text;
  END IF;
  IF (SELECT event_trigger_refs FROM _p0_snap_rls_auto_enable WHERE oid = v_oid) = '(无)' THEN
    v_issues := v_issues || '执行前就没有事件触发器引用（应在第 1 节中止）'::text;
  ELSIF v_evt IS NULL THEN
    v_issues := v_issues || '事件触发器引用在收权后消失（异常）'::text;
  END IF;

  IF array_length(v_issues, 1) > 0 THEN
    RAISE EXCEPTION '[verify][fail] public.rls_auto_enable() 收权校验未通过（% 项）：%',
      array_length(v_issues, 1), array_to_string(v_issues, ' | ');
  END IF;

  RAISE NOTICE '[verify][pass] 已收权：PUBLIC/anon/authenticated 不可执行，service_role 与 owner % 保留；函数体、prosecdef、proconfig、事件触发器（%）均未改动',
    v_owner, v_evt;
END $$;

-- ------------------------------------------------------------
-- 4. 执行后快照（人工留档 / 与第 0 节对比）
-- ------------------------------------------------------------
SELECT
  p.proname                                        AS function_name,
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
  (SELECT event_trigger_refs FROM _p0_snap_rls_auto_enable WHERE oid = p.oid) AS event_trigger_refs_before,
  COALESCE((
    SELECT string_agg(e.evtname || ':' || e.evtenabled::text, ', ' ORDER BY e.evtname)
    FROM pg_event_trigger e
    WHERE e.evtfoid = p.oid
  ), '(无)')                                       AS event_trigger_refs_after
FROM pg_proc p
WHERE p.oid = COALESCE(to_regprocedure('public.rls_auto_enable()'), 0);

DROP TABLE IF EXISTS pg_temp._p0_snap_rls_auto_enable;

-- ------------------------------------------------------------
-- 5. 需要 DROP / 改 INVOKER 时的后续动作（本迁移不含，见 data-governance/p3-p4/p0/deferred/）
-- ------------------------------------------------------------
-- 5.1 若第 1 节报"未被任何事件触发器引用"⇒ 按残留物处理，另开迁移：
--     data-governance/p3-p4/p0/deferred/20261216000700_p0_rpc_rls_auto_enable_drop.sql
--     （该文件不在 supabase/migrations/ 下，不会被 db push 自动应用）
-- 5.2 若确认要保留功能但去掉 definer 提权（架构师口径之外的另一决策，需单独评审）：
--     ALTER FUNCTION public.rls_auto_enable() SECURITY INVOKER;
--     注意：本迁移刻意不修改 proconfig；若线上已有 SET search_path = pg_catalog，保持原样。
-- >>> SQL_EDITOR_ONLY_BEGIN
COMMIT;
-- <<< SQL_EDITOR_ONLY_END
