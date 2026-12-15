-- ============================================================
-- S0 安全核查：高危 RPC / 任意 SQL 执行面（只读）
-- ============================================================
-- 目的：确认现网（Supabase 托管 PostgreSQL）是否真的存在
--   execute_sql / pg_execute / alter_table / disable_rls 等高危函数，
--   以及 anon、authenticated 是否拥有 EXECUTE 权限。
--
-- 执行方式：Supabase Dashboard → SQL Editor → 整段粘贴执行。
-- 安全约束：本脚本只包含 SELECT 与只读事务，不含任何 DDL/DML，
--   不会修改函数、权限、策略或数据。
--   若 SQL Editor 不支持事务包裹，可删除首行 BEGIN 与末行 COMMIT。
--
-- 结果解读要点：
--   1) 第 1 段「结论速览」= 一键判断，suspicious_* 全部为 0 才算干净；
--   2) 第 2 段「高危函数明细」出现任何一行 → 现网存在任意 SQL 执行面，
--      且 anon_execute = true 时，任何持有前端 anon key 的人都能调用；
--   3) 第 3 段「public 可执行函数全集」用于查漏（含未列入名单的自定义 RPC）；
--   4) 第 6 段确认 PostgREST 暴露了哪些 schema（默认 public）。
--
-- 说明：PostgreSQL 默认把新建函数的 EXECUTE 授予 PUBLIC，
--   因此「函数存在」≈「anon / authenticated 都能调用」，
--   除非显式执行过 REVOKE EXECUTE ... FROM PUBLIC。
-- ============================================================

BEGIN TRANSACTION READ ONLY;
SET LOCAL statement_timeout = '60s';

-- ------------------------------------------------------------
-- 0. 环境基线（记录在执行结果里，便于复核）
-- ------------------------------------------------------------
SELECT
  current_user                          AS current_user,
  session_user                          AS session_user,
  current_setting('server_version')     AS server_version,
  current_setting('search_path')        AS search_path,
  (SELECT count(*) FROM pg_roles WHERE rolname IN ('anon', 'authenticated', 'service_role')) AS supabase_roles_present;

-- ------------------------------------------------------------
-- 1. 结论速览：单行判定（先看这一段）
-- ------------------------------------------------------------
WITH suspicious(fn_name) AS (
  VALUES
    ('execute_sql'), ('exec_sql'), ('exec'), ('sql_exec'), ('run_sql'),
    ('exec_sql_query'), ('execute'), ('exec_query'), ('run_query'), ('query_sql'),
    ('pg_execute'), ('alter_table'), ('disable_rls'), ('disable_rls_on_table'),
    ('enable_rls'), ('postgrest_rpc'), ('create_policy'), ('drop_policy'),
    ('get_all_tables'), ('get_table_rls_status'), ('check_rls_status'),
    ('remove_unsafe_policy'), ('get_email_by_nickname')
)
SELECT
  (SELECT count(*)
     FROM pg_proc p
     JOIN pg_namespace n ON n.oid = p.pronamespace
     JOIN suspicious s ON s.fn_name::text = p.proname::text
    WHERE p.prokind IN ('f', 'p'))                                   AS suspicious_function_count,
  (SELECT count(*)
     FROM pg_proc p
     JOIN pg_namespace n ON n.oid = p.pronamespace
     JOIN suspicious s ON s.fn_name::text = p.proname::text
    WHERE p.prokind IN ('f', 'p')
      AND n.nspname = 'public')                                      AS suspicious_in_public_count,
  (SELECT count(*)
     FROM pg_proc p
     JOIN pg_namespace n ON n.oid = p.pronamespace
     JOIN suspicious s ON s.fn_name::text = p.proname::text
    WHERE p.prokind IN ('f', 'p')
      AND n.nspname = 'public'
      AND to_regrole('anon') IS NOT NULL
      AND has_function_privilege('anon', p.oid, 'EXECUTE'))          AS suspicious_anon_executable_count,
  (SELECT count(*)
     FROM pg_proc p
     JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE p.prokind IN ('f', 'p')
      AND n.nspname = 'public'
      AND to_regrole('anon') IS NOT NULL
      AND has_function_privilege('anon', p.oid, 'EXECUTE'))          AS public_anon_executable_total;

-- ------------------------------------------------------------
-- 2. 高危函数明细 + 权限矩阵（名称精确匹配，跨 schema）
--    预期：0 行。任意一行都需要立即处置。
-- ------------------------------------------------------------
WITH suspicious(fn_name, risk_note) AS (
  VALUES
    ('execute_sql',          '任意 SQL 执行'),
    ('exec_sql',             '任意 SQL 执行'),
    ('exec',                 '任意 SQL 执行'),
    ('sql_exec',             '任意 SQL 执行'),
    ('run_sql',              '任意 SQL 执行'),
    ('exec_sql_query',       '任意 SQL 执行'),
    ('execute',              '任意 SQL 执行'),
    ('exec_query',           '任意 SQL 执行'),
    ('run_query',            '任意 SQL 执行'),
    ('query_sql',            '任意 SQL 执行'),
    ('pg_execute',           '任意 SQL 执行（冒用系统函数名）'),
    ('alter_table',          '任意 DDL / 关闭 RLS'),
    ('disable_rls',          '关闭行级安全'),
    ('disable_rls_on_table', '关闭行级安全'),
    ('enable_rls',           '变更行级安全'),
    ('postgrest_rpc',        '通用 RPC 转发'),
    ('create_policy',        '篡改 RLS 策略'),
    ('drop_policy',          '篡改 RLS 策略'),
    ('get_all_tables',       '结构探测（信息泄露）'),
    ('get_table_rls_status', '结构探测（信息泄露）'),
    ('check_rls_status',     '结构探测（信息泄露）'),
    ('remove_unsafe_policy', '篡改 RLS 策略'),
    ('get_email_by_nickname','邮箱枚举（SECURITY DEFINER）')
)
SELECT
  n.nspname                                                        AS schema_name,
  p.proname                                                        AS function_name,
  pg_get_function_identity_arguments(p.oid)                         AS arg_signature,
  p.oid::regprocedure::text                                         AS regprocedure,
  s.risk_note                                                       AS risk_note,
  pg_get_userbyid(p.proowner)                                       AS owner,
  p.prosecdef                                                       AS security_definer,
  p.proconfig                                                       AS function_settings,
  CASE WHEN to_regrole('anon') IS NOT NULL
       THEN has_function_privilege('anon', p.oid, 'EXECUTE') END    AS anon_execute,
  CASE WHEN to_regrole('authenticated') IS NOT NULL
       THEN has_function_privilege('authenticated', p.oid, 'EXECUTE') END AS authenticated_execute,
  CASE WHEN to_regrole('service_role') IS NOT NULL
       THEN has_function_privilege('service_role', p.oid, 'EXECUTE') END  AS service_role_execute,
  -- proacl 为 NULL 时表示使用默认 ACL（函数默认对 PUBLIC 授予 EXECUTE）
  EXISTS (
    SELECT 1
      FROM aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
     WHERE a.grantee = 0 AND a.privilege_type = 'EXECUTE'
  )                                                                 AS execute_granted_to_public,
  coalesce(p.proacl::text, '(NULL = 默认 ACL：EXECUTE 授予 PUBLIC)') AS acl,
  (pg_get_functiondef(p.oid) ILIKE '%EXECUTE%')                     AS body_contains_execute
FROM pg_proc p
JOIN pg_namespace n ON n.oid = p.pronamespace
JOIN suspicious s   ON s.fn_name::text = p.proname::text
WHERE p.prokind IN ('f', 'p')
ORDER BY (n.nspname = 'public') DESC, p.proname;

-- ------------------------------------------------------------
-- 2b. 名单外的可疑命名（模糊匹配，仅非系统 schema）
--     用于捕获 exec_sql_v2 / run_any_query 之类的变体。
-- ------------------------------------------------------------
SELECT
  n.nspname                                                         AS schema_name,
  p.proname                                                         AS function_name,
  pg_get_function_identity_arguments(p.oid)                          AS arg_signature,
  pg_get_userbyid(p.proowner)                                        AS owner,
  p.prosecdef                                                        AS security_definer,
  CASE WHEN to_regrole('anon') IS NOT NULL
       THEN has_function_privilege('anon', p.oid, 'EXECUTE') END     AS anon_execute,
  p.proacl::text                                                     AS acl
FROM pg_proc p
JOIN pg_namespace n ON n.oid = p.pronamespace
WHERE p.prokind IN ('f', 'p')
  AND n.nspname NOT IN ('pg_catalog', 'information_schema', 'pg_toast')
  AND p.proname ~* '(exec|execute|sql|rls|policy|rpc|run_query|any_query)'
ORDER BY n.nspname, p.proname;

-- ------------------------------------------------------------
-- 3. public schema 中 anon 可执行的全部函数（PostgREST 真实暴露面）
--    这是查漏用的全集：除白名单外，任何函数都不该让 anon 执行。
-- ------------------------------------------------------------
SELECT
  p.proname                                                         AS function_name,
  pg_get_function_identity_arguments(p.oid)                          AS arg_signature,
  p.prosecdef                                                       AS security_definer,
  p.proconfig                                                       AS function_settings,
  CASE WHEN to_regrole('anon') IS NOT NULL
       THEN has_function_privilege('anon', p.oid, 'EXECUTE') END     AS anon_execute,
  CASE WHEN to_regrole('authenticated') IS NOT NULL
       THEN has_function_privilege('authenticated', p.oid, 'EXECUTE') END AS authenticated_execute,
  pg_get_userbyid(p.proowner)                                       AS owner,
  p.proacl::text                                                     AS acl
FROM pg_proc p
JOIN pg_namespace n ON n.oid = p.pronamespace
WHERE n.nspname = 'public'
  AND p.prokind IN ('f', 'p')
ORDER BY anon_execute DESC NULLS LAST, p.proname;

-- ------------------------------------------------------------
-- 4. 函数定义体（确认是否真能执行任意 SQL）
--    只看第 2 段命中的函数，截断 1500 字符，避免结果过长。
-- ------------------------------------------------------------
WITH suspicious(fn_name) AS (
  VALUES
    ('execute_sql'), ('exec_sql'), ('exec'), ('sql_exec'), ('run_sql'),
    ('exec_sql_query'), ('execute'), ('exec_query'), ('run_query'), ('query_sql'),
    ('pg_execute'), ('alter_table'), ('disable_rls'), ('disable_rls_on_table'),
    ('enable_rls'), ('postgrest_rpc'), ('create_policy'), ('drop_policy'),
    ('get_all_tables'), ('get_table_rls_status'), ('check_rls_status'),
    ('remove_unsafe_policy'), ('get_email_by_nickname')
)
SELECT
  n.nspname                                                         AS schema_name,
  p.proname                                                         AS function_name,
  pg_get_function_identity_arguments(p.oid)                          AS arg_signature,
  substring(pg_get_functiondef(p.oid) FROM 1 FOR 1500)               AS definition_head
FROM pg_proc p
JOIN pg_namespace n ON n.oid = p.pronamespace
JOIN suspicious s   ON s.fn_name::text = p.proname::text
WHERE p.prokind IN ('f', 'p')
ORDER BY (n.nspname = 'public') DESC, p.proname;

-- ------------------------------------------------------------
-- 5. ACL 逐条展开（谁被显式授权，含 PUBLIC 伪角色 grantee = 0）
-- ------------------------------------------------------------
WITH suspicious(fn_name) AS (
  VALUES
    ('execute_sql'), ('exec_sql'), ('exec'), ('sql_exec'), ('run_sql'),
    ('exec_sql_query'), ('execute'), ('exec_query'), ('run_query'), ('query_sql'),
    ('pg_execute'), ('alter_table'), ('disable_rls'), ('disable_rls_on_table'),
    ('enable_rls'), ('postgrest_rpc'), ('create_policy'), ('drop_policy'),
    ('get_all_tables'), ('get_table_rls_status'), ('check_rls_status'),
    ('remove_unsafe_policy'), ('get_email_by_nickname')
)
SELECT
  n.nspname                                                         AS schema_name,
  p.proname                                                         AS function_name,
  pg_get_function_identity_arguments(p.oid)                          AS arg_signature,
  CASE WHEN a.grantee = 0 THEN 'PUBLIC'
       ELSE pg_get_userbyid(a.grantee) END                           AS grantee,
  a.privilege_type                                                  AS privilege,
  a.is_grantable                                                    AS is_grantable
FROM pg_proc p
JOIN pg_namespace n ON n.oid = p.pronamespace
JOIN suspicious s   ON s.fn_name::text = p.proname::text
CROSS JOIN LATERAL aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
WHERE p.prokind IN ('f', 'p')
ORDER BY (n.nspname = 'public') DESC, p.proname, grantee;

-- ------------------------------------------------------------
-- 6. PostgREST 暴露的 schema（决定 /rest/v1/rpc/<fn> 能否命中）
-- ------------------------------------------------------------
SELECT
  coalesce(r.rolname, '(所有角色)')                                  AS role_name,
  s.setconfig                                                       AS settings
FROM pg_db_role_setting s
LEFT JOIN pg_roles r ON r.oid = s.setrole
WHERE EXISTS (
  SELECT 1 FROM unnest(s.setconfig) c WHERE c LIKE 'pgrst.%'
)
ORDER BY role_name;

-- 运行会话中的有效配置（SQL Editor 以 postgres 身份运行时可能为空，属正常）
SELECT
  current_setting('pgrst.db_schemas', true)          AS pgrst_db_schemas,
  current_setting('pgrst.db_extra_search_path', true) AS pgrst_extra_search_path;

COMMIT;
