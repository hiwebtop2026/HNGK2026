-- ============================================================
-- S0 · public schema 函数只读核查（单结果集）
-- ============================================================
-- 目标：一次看清 public schema 下全部函数（当前为 5 个）的定义、owner、
--       SECURITY DEFINER 标志、ACL 明细、anon / authenticated 的有效 EXECUTE 权限，
--       以及函数的"归属"——是否被事件触发器引用（pg_event_trigger.evtfoid）、
--       是否挂在表触发器上（pg_trigger.tgfoid，重点看 auth.users）。
--
-- 运行环境：PostgreSQL 17.x（Supabase），用 postgres / supabase_admin 身份执行。
-- 只读保证：仅查询 pg_catalog（pg_proc / pg_roles / pg_namespace /
--           pg_event_trigger / pg_trigger），不改任何对象、权限或数据；
--           全文无 DDL / DML / REVOKE / GRANT。
-- 用法：Dashboard → SQL Editor 整段粘贴执行，输出单个结果集，按函数名排序。
--
-- 配套迁移（本文件只诊断，不修复）：
--   supabase/migrations/20261216000300_p0_rpc_rls_auto_enable.sql（先收权、不 DROP）
--   supabase/migrations/20261216000400_p0_rpc_handle_new_user.sql
--   get_email_by_nickname 本轮不产生迁移，属例外项：p0/rpc_exceptions.md
--     （暂缓草案：data-governance/p3-p4/p0/deferred/20261216000500_p0_rpc_get_email_by_nickname.sql）
--   全 schema 扩展扫描见：supabase/s0_rpc_inspect_all_schemas.sql
--
-- 关键列读法：
--   acl_*_explicit    —— ACL 中"显式"授予该角色的 EXECUTE（不含 PUBLIC 继承）
--   anon_can_execute  —— has_function_privilege 的"有效"判定（含 PUBLIC 继承）
--   explicit=false 且 can=true ⇒ 该角色的执行权来自 PUBLIC 的默认授权，必须收回 PUBLIC。
--   proacl 为 NULL 时按 PostgreSQL 默认 ACL（acldefault('f', owner) = PUBLIC 可执行）展开，
--   因此不会把"未显式设置 ACL"误读成"无人可执行"。
-- ============================================================

SELECT
  p.oid,
  p.proname                                                                   AS function_name,
  pg_get_function_identity_arguments(p.oid)                                    AS identity_args,
  pg_get_function_result(p.oid)                                               AS result_type,
  CASE p.prokind
    WHEN 'f' THEN 'function'
    WHEN 'p' THEN 'procedure'
    WHEN 'a' THEN 'aggregate'
    WHEN 'w' THEN 'window'
    ELSE p.prokind::text
  END                                                                         AS kind,
  pg_get_userbyid(p.proowner)                                                 AS owner,
  p.prosecdef                                                                 AS security_definer,
  COALESCE(array_to_string(p.proconfig, ', '), '')                            AS proconfig,
  COALESCE(p.proacl::text, '(NULL → 默认 ACL：PUBLIC 可执行)')                 AS acl_raw,
  acl.public_exec                                                             AS acl_public_explicit,
  acl.anon_exec                                                               AS acl_anon_explicit,
  acl.auth_exec                                                               AS acl_authenticated_explicit,
  acl.svc_exec                                                                AS acl_service_role_explicit,
  acl.acl_summary                                                             AS acl_summary,
  CASE WHEN to_regrole('anon') IS NOT NULL
       THEN has_function_privilege('anon', p.oid, 'EXECUTE') END               AS anon_can_execute,
  CASE WHEN to_regrole('authenticated') IS NOT NULL
       THEN has_function_privilege('authenticated', p.oid, 'EXECUTE') END      AS authenticated_can_execute,
  et.refs                                                                     AS event_trigger_refs,
  (et.refs IS NOT NULL)                                                       AS is_event_trigger_function,
  trg.refs                                                                    AS table_trigger_refs,
  trg.on_auth_users                                                           AS on_auth_users_trigger,
  (p.prosrc ~* '\mexecute\M')                                                 AS body_has_dynamic_execute,
  array_remove(ARRAY[
    CASE WHEN p.prosecdef THEN 'SECURITY_DEFINER' END,
    CASE WHEN acl.public_exec THEN 'PUBLIC_EXECUTE' END,
    CASE WHEN acl.anon_exec THEN 'ANON_EXECUTE_EXPLICIT' END,
    CASE WHEN p.prosrc ~* '\mexecute\M' THEN 'BODY_DYNAMIC_EXECUTE' END,
    CASE WHEN et.refs IS NOT NULL THEN 'EVENT_TRIGGER_FUNCTION' END,
    CASE WHEN trg.refs IS NOT NULL THEN 'TABLE_TRIGGER_FUNCTION' END,
    CASE WHEN p.prosecdef AND NOT EXISTS (
           SELECT 1
           FROM unnest(COALESCE(p.proconfig, ARRAY[]::text[])) AS c
           WHERE c ILIKE 'search_path=%'
         ) THEN 'DEFINER_WITHOUT_SEARCH_PATH' END,
    CASE WHEN (acl.public_exec OR acl.anon_exec)
              AND et.refs IS NULL
              AND trg.refs IS NULL THEN 'DIRECTLY_CALLABLE_RPC' END
  ], NULL)                                                                    AS risk_flags,
  CASE WHEN p.prokind = 'f' THEN pg_get_functiondef(p.oid) END                 AS functiondef
FROM pg_proc p
JOIN pg_namespace n ON n.oid = p.pronamespace
CROSS JOIN LATERAL (
  SELECT
    COALESCE(bool_or(a.grantee = 0 AND a.privilege_type = 'EXECUTE'), false)                AS public_exec,
    COALESCE(bool_or(r.rolname = 'anon'          AND a.privilege_type = 'EXECUTE'), false)  AS anon_exec,
    COALESCE(bool_or(r.rolname = 'authenticated' AND a.privilege_type = 'EXECUTE'), false)  AS auth_exec,
    COALESCE(bool_or(r.rolname = 'service_role'  AND a.privilege_type = 'EXECUTE'), false)  AS svc_exec,
    string_agg(DISTINCT COALESCE(r.rolname, 'PUBLIC') || ':' || a.privilege_type, ', ')     AS acl_summary
  FROM aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) AS a
  LEFT JOIN pg_roles r ON r.oid = a.grantee
) acl
LEFT JOIN LATERAL (
  SELECT string_agg(
           e.evtname || ' [event=' || e.evtevent || ', enabled=' || e.evtenabled::text || ']',
           '; '
         ) AS refs
  FROM pg_event_trigger e
  WHERE e.evtfoid = p.oid
) et ON true
LEFT JOIN LATERAL (
  SELECT
    string_agg(
      format('%s ON %s%s',
             t.tgname,
             t.tgrelid::regclass,
             CASE t.tgenabled WHEN 'D' THEN ' (DISABLED)' ELSE '' END),
      '; '
    ) AS refs,
    COALESCE(bool_or(t.tgrelid = to_regclass('auth.users')), false) AS on_auth_users
  FROM pg_trigger t
  WHERE t.tgfoid = p.oid
) trg ON true
WHERE n.nspname = 'public'
ORDER BY p.proname;
