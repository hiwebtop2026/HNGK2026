-- ============================================================
-- S0-扩展 · 按 PostgREST 暴露范围扫描所有 schema 的函数
-- ============================================================
-- 目的：S0 只看了 public。PostgREST 实际暴露的 schema 由 pgrst.db_schemas 决定
--       （常见为 public、storage、graphql_public），这些 schema 内的 SECURITY DEFINER
--       函数同样可被 anon / authenticated 通过 /rest/v1/rpc/* 调用，必须一并盘。
--
-- 暴露 schema 的取数口径（按优先级）：
--   1) 角色级设置：pg_db_role_setting 中 rolname='authenticator' 且
--      setconfig 含 'pgrst.db_schemas=...'（Supabase 的实际配置位置）；
--   2) 数据库级设置：current_setting('pgrst.db_schemas', true)；
--   3) 兜底：public、storage、graphql_public（保证至少覆盖这三个）。
--   注意：这是"配置声明"口径，不是 PostgREST 进程的实时内存值；
--   若两处都未设置，则以第 3 条兜底清单为准。
--
-- 输出：单结果集。row_type='FUNCTION' 为每函数一行；row_type='SUMMARY' 为汇总计数行。
--       函数行中 total_functions / secdef_no_searchpath_count / public_or_anon_count 为 NULL；
--       汇总行的函数级列为 NULL。
--
-- 两个"单独标出"的列（架构师要求）：
--   flag_definer_no_fixed_search_path —— prosecdef=true 且 proconfig 中没有固定
--                                        search_path（= 可被 search_path 劫持的提权函数）
--   flag_acl_public_or_anon          —— ACL 中显式含 PUBLIC 或 anon 的 EXECUTE
--   这两列为 true 的行优先处置。
--
-- 只读保证：仅查询 pg_catalog（pg_proc / pg_roles / pg_namespace / pg_event_trigger /
--           pg_trigger / pg_db_role_setting / pg_extension），无 DDL/DML/GRANT/REVOKE。
-- ============================================================

WITH settings AS (
  SELECT
    (SELECT string_agg(x.cfg, ',')
       FROM (
         SELECT unnest(s.setconfig) AS cfg
         FROM pg_db_role_setting s
         JOIN pg_roles r ON r.oid = s.setrole
         WHERE r.rolname = 'authenticator'
       ) x
      WHERE x.cfg LIKE 'pgrst.db_schemas=%')                AS role_level,
    current_setting('pgrst.db_schemas', true)               AS db_level
),
raw_setting AS (
  SELECT COALESCE(role_level, db_level, '') AS setting_value FROM settings
),
parsed AS (
  SELECT DISTINCT
    btrim(
      btrim(
        CASE WHEN item LIKE 'pgrst.db_schemas=%'
             THEN split_part(item, '=', 2)
             ELSE item
        END,
        ' "'
      ),
      ' "'
    ) AS schema_name
  FROM raw_setting,
       regexp_split_to_table(setting_value, ',') AS item
),
exposed_schemas AS (
  SELECT schema_name FROM parsed WHERE schema_name <> ''
  UNION
  SELECT unnest(ARRAY['public', 'storage', 'graphql_public'])
),
fn AS (
  SELECT
    n.nspname                                                        AS schema_name,
    p.proname                                                        AS function_name,
    pg_get_function_identity_arguments(p.oid)                         AS identity_args,
    pg_get_function_result(p.oid)                                    AS result_type,
    CASE p.prokind
      WHEN 'f' THEN 'function' WHEN 'p' THEN 'procedure'
      WHEN 'a' THEN 'aggregate' WHEN 'w' THEN 'window' ELSE p.prokind::text
    END                                                              AS kind,
    pg_get_userbyid(p.proowner)::text                                 AS owner,
    p.prosecdef                                                       AS security_definer,
    COALESCE(array_to_string(p.proconfig, ', '), '')                  AS proconfig,
    COALESCE(p.proacl::text, '(NULL → 默认 ACL：PUBLIC 可执行)')       AS acl_raw,
    acl.public_exec                                                   AS acl_public_explicit,
    acl.anon_exec                                                     AS acl_anon_explicit,
    acl.auth_exec                                                     AS acl_authenticated_explicit,
    acl.svc_exec                                                      AS acl_service_role_explicit,
    CASE WHEN to_regrole('anon') IS NOT NULL
         THEN has_function_privilege('anon', p.oid, 'EXECUTE') END     AS anon_can_execute,
    CASE WHEN to_regrole('authenticated') IS NOT NULL
         THEN has_function_privilege('authenticated', p.oid, 'EXECUTE') END AS authenticated_can_execute,
    et.refs                                                           AS event_trigger_refs,
    trg.refs                                                          AS table_trigger_refs,
    (p.prosrc ~* '\mexecute\M')                                       AS body_has_dynamic_execute,
    -- 单独标出①：SECURITY DEFINER 且未固定 search_path
    (p.prosecdef AND NOT EXISTS (
       SELECT 1
       FROM unnest(COALESCE(p.proconfig, ARRAY[]::text[])) AS c
       WHERE c ILIKE 'search_path=%'
    ))                                                                AS flag_definer_no_fixed_search_path,
    -- 单独标出②：ACL 显式含 PUBLIC 或 anon 的 EXECUTE
    (acl.public_exec OR acl.anon_exec)                                AS flag_acl_public_or_anon,
    array_remove(ARRAY[
      CASE WHEN p.prosecdef THEN 'SECURITY_DEFINER' END,
      CASE WHEN acl.public_exec THEN 'PUBLIC_EXECUTE' END,
      CASE WHEN acl.anon_exec THEN 'ANON_EXECUTE_EXPLICIT' END,
      CASE WHEN acl.auth_exec THEN 'AUTHENTICATED_EXECUTE_EXPLICIT' END,
      CASE WHEN p.prosrc ~* '\mexecute\M' THEN 'BODY_DYNAMIC_EXECUTE' END,
      CASE WHEN et.refs IS NOT NULL THEN 'EVENT_TRIGGER_FUNCTION' END,
      CASE WHEN trg.refs IS NOT NULL THEN 'TABLE_TRIGGER_FUNCTION' END,
      CASE WHEN p.prosecdef AND NOT EXISTS (
             SELECT 1 FROM unnest(COALESCE(p.proconfig, ARRAY[]::text[])) AS c
             WHERE c ILIKE 'search_path=%'
           ) THEN 'DEFINER_WITHOUT_FIXED_SEARCH_PATH' END,
      CASE WHEN (acl.public_exec OR acl.anon_exec) AND et.refs IS NULL AND trg.refs IS NULL
           THEN 'DIRECTLY_CALLABLE_RPC' END
    ], NULL)                                                          AS risk_flags
  FROM pg_proc p
  JOIN pg_namespace n ON n.oid = p.pronamespace
  JOIN exposed_schemas es ON es.schema_name = n.nspname
  CROSS JOIN LATERAL (
    SELECT
      COALESCE(bool_or(a.grantee = 0 AND a.privilege_type = 'EXECUTE'), false)                AS public_exec,
      COALESCE(bool_or(r.rolname = 'anon'          AND a.privilege_type = 'EXECUTE'), false)  AS anon_exec,
      COALESCE(bool_or(r.rolname = 'authenticated' AND a.privilege_type = 'EXECUTE'), false)  AS auth_exec,
      COALESCE(bool_or(r.rolname = 'service_role'  AND a.privilege_type = 'EXECUTE'), false)  AS svc_exec
    FROM aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) AS a
    LEFT JOIN pg_roles r ON r.oid = a.grantee
  ) acl
  LEFT JOIN LATERAL (
    SELECT string_agg(e.evtname || ' [' || e.evtevent || ', enabled=' || e.evtenabled::text || ']', '; ') AS refs
    FROM pg_event_trigger e
    WHERE e.evtfoid = p.oid
  ) et ON true
  LEFT JOIN LATERAL (
    SELECT string_agg(format('%s ON %s%s', t.tgname, t.tgrelid::regclass,
                             CASE t.tgenabled WHEN 'D' THEN ' (DISABLED)' ELSE '' END), '; ') AS refs
    FROM pg_trigger t
    WHERE t.tgfoid = p.oid
  ) trg ON true
)
SELECT
  'FUNCTION'::text                                                   AS row_type,
  schema_name,
  function_name,
  identity_args,
  result_type,
  kind,
  owner,
  security_definer,
  proconfig,
  acl_raw,
  acl_public_explicit,
  acl_anon_explicit,
  acl_authenticated_explicit,
  acl_service_role_explicit,
  anon_can_execute,
  authenticated_can_execute,
  event_trigger_refs,
  table_trigger_refs,
  body_has_dynamic_execute,
  flag_definer_no_fixed_search_path,
  flag_acl_public_or_anon,
  risk_flags,
  (SELECT string_agg(schema_name, ', ' ORDER BY schema_name) FROM exposed_schemas) AS exposed_schemas,
  NULL::bigint                                                       AS total_functions,
  NULL::bigint                                                       AS secdef_no_searchpath_count,
  NULL::bigint                                                       AS public_or_anon_count
FROM fn
UNION ALL
SELECT
  'SUMMARY'::text,
  NULL, NULL, NULL, NULL, NULL, NULL,
  NULL::boolean, NULL, NULL,
  NULL::boolean, NULL::boolean, NULL::boolean, NULL::boolean,
  NULL::boolean, NULL::boolean,
  NULL, NULL,
  NULL::boolean, NULL::boolean, NULL::boolean,
  NULL::text[],
  (SELECT string_agg(schema_name, ', ' ORDER BY schema_name) FROM exposed_schemas),
  (SELECT count(*) FROM fn),
  (SELECT count(*) FROM fn WHERE flag_definer_no_fixed_search_path),
  (SELECT count(*) FROM fn WHERE flag_acl_public_or_anon)
ORDER BY row_type, schema_name NULLS LAST, function_name NULLS LAST;
