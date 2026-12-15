-- >>> SQL_EDITOR_ONLY_BEGIN
-- ============================================================
-- Dashboard（SQL Editor）专用包装版 —— 请勿单独修改正文
-- ============================================================
-- 源文件（唯一真源）：supabase/migrations/20261216000500_p0_rpc_get_email_by_nickname.sql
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
-- P0 · RPC 权限收敛 ③（草案，默认不执行）：public.get_email_by_nickname(text)
-- ============================================================
-- 状态：**草案 / 暂缓**。必须等 B1（客户端登录不再依赖「昵称 → 邮箱」映射）合并上线、
--       并经过一次注册+登录回归后，才允许执行。
--
-- 默认行为：即使被执行也是 no-op —— 文件内开关 c_b1_client_switched 默认 false，
--           脚本只输出提示，不做任何 REVOKE（可在追加 CHANGELOG 后整段重跑）。
--           开启方式：确认 B1 已上线后，把第 1 节的 c_b1_client_switched 改成 true，
--           然后重新执行本文件（或 supabase db push）。
--
-- 执行方式：Supabase CLI（supabase db push）。本文件不含 BEGIN / COMMIT。
--           Dashboard 版：p0/sql_editor/20261216000500_p0_rpc_get_email_by_nickname.sql
--
-- S0 只读核查事实（2026-12-16，PG 17.12 / public schema）：
--   * prosecdef = true，函数体无动态 SQL
--   * anon / authenticated / PUBLIC 均可执行（PUBLIC 可执行来自 PostgreSQL 默认函数 ACL）
--   * 语义：SECURITY DEFINER 读 public.profiles（绕过 profiles 的 RLS），
--     输入昵称、返回该用户邮箱
--
-- 风险定性（这是三个函数里唯一有真实数据暴露面的）：
--   * 匿名调用者可以「提交昵称 → 得到邮箱」，属于 PII 枚举 / 账号枚举，
--     可被用于撞库与钓鱼定向；配合 nickname 可猜测性，风险高于另外两个函数。
--   * 缓解：只能精确匹配单个昵称，无法一次遍历全表；但攻击者仍可批量试探。
--   * 因此它的处置不是"可选的收权"，而是"B1 完成后必须收权"，只是**顺序不能颠倒**：
--     客户端还在用（src/store/authStore.ts 的 findEmailByNickname → login 昵称登录），
--     先收权会直接打断昵称登录。
--
-- B1 完成的判定标准（执行本文件前逐条确认并留档）：
--   1) 代码证据：仓库内客户端调用点已移除
--        grep -rn "get_email_by_nickname" src/ --include=*.ts --include=*.tsx
--      期望 0 命中（当前命中：src/store/authStore.ts:138，调用链 authStore.ts:402）
--   2) 发布证据：B1 版本已部署到生产（gh-pages 对应 commit 已在线上），
--      并已跨过一次缓存周期（旧 bundle 不再被主流用户加载）。
--   3) 观测证据：收权前 24h 内 pg_stat_user_functions / API 日志无该函数调用
--      （需 track_functions = 'all'，否则用 PostgREST 日志代替）：
--        SELECT calls, total_time FROM pg_stat_user_functions
--        WHERE funcid = to_regprocedure('public.get_email_by_nickname(text)');
--   4) 功能证据：邮箱登录、验证码登录、注册建档在 B1 版本上全部回归通过。
--
-- 幂等性：可重复执行；函数不存在时提示跳过；REVOKE 幂等。
-- 回滚（仅恢复原状，慎用）：
--   GRANT EXECUTE ON FUNCTION public.get_email_by_nickname(text) TO PUBLIC;
--   GRANT EXECUTE ON FUNCTION public.get_email_by_nickname(text) TO anon, authenticated;
-- ============================================================

-- ------------------------------------------------------------
-- 1. 执行前快照（只读，任何状态下都可安全运行）
-- ------------------------------------------------------------
SELECT
  p.oid,
  p.proname                                        AS function_name,
  pg_get_function_identity_arguments(p.oid)        AS identity_args,
  pg_get_userbyid(p.proowner)                      AS owner,
  p.prosecdef                                      AS security_definer,
  COALESCE(p.proacl::text, '(NULL → 默认 ACL：PUBLIC 可执行)') AS acl,
  CASE WHEN to_regrole('anon') IS NOT NULL
       THEN has_function_privilege('anon', p.oid, 'EXECUTE') END          AS anon_can_execute,
  CASE WHEN to_regrole('authenticated') IS NOT NULL
       THEN has_function_privilege('authenticated', p.oid, 'EXECUTE') END AS authenticated_can_execute
FROM pg_proc p
WHERE p.oid = COALESCE(to_regprocedure('public.get_email_by_nickname(text)'), 0);

-- ------------------------------------------------------------
-- 2. 开关 + 收权（默认 no-op）
-- ------------------------------------------------------------
DO $$
DECLARE
  -- ↓↓↓ B1 已上线并完成回归后，才把这里改成 true ↓↓↓
  c_b1_client_switched constant boolean := false;
  -- ↑↑↑ 只改这一行；其余逻辑不要动 ↑↑↑
  v_oid    oid  := to_regprocedure('public.get_email_by_nickname(text)');
  v_target text;
BEGIN
  IF v_oid IS NULL THEN
    RAISE NOTICE '[skip] public.get_email_by_nickname(text) 不存在，无需处理';
    RETURN;
  END IF;

  IF NOT c_b1_client_switched THEN
    RAISE NOTICE
      '[draft][no-op] B1 客户端切换未确认（c_b1_client_switched=false），本迁移不做任何变更。'
      '确认标准见文件头四步；确认后把开关改为 true 再执行。';
    RETURN;
  END IF;

  v_target := format('public.%I(%s)', 'get_email_by_nickname', pg_get_function_identity_arguments(v_oid));
  RAISE NOTICE '[info] B1 已确认，开始收权：%', v_target;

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
-- 3. 自检断言（开关为 false 时同样跳过，不做任何判定）
-- ------------------------------------------------------------
DO $$
DECLARE
  c_b1_client_switched constant boolean := false;   -- 与第 2 节保持一致
  v_oid       oid := to_regprocedure('public.get_email_by_nickname(text)');
  v_owner     name;
  v_public    boolean;
  v_anon_acl  boolean;
  v_auth_acl  boolean;
  v_anon_eff  boolean;
  v_auth_eff  boolean;
  v_owner_eff boolean;
  v_issues    text[] := ARRAY[]::text[];
BEGIN
  IF v_oid IS NULL THEN
    RAISE NOTICE '[verify][skip] 函数不存在，跳过断言';
    RETURN;
  END IF;

  IF NOT c_b1_client_switched THEN
    RAISE NOTICE '[verify][skip] 草案未启用，跳过断言（anon 仍可执行属预期状态）';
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

  IF v_public THEN    v_issues := v_issues || 'PUBLIC 仍显式持有 EXECUTE'::text; END IF;
  IF v_anon_acl THEN  v_issues := v_issues || 'anon 仍显式持有 EXECUTE'::text; END IF;
  IF v_auth_acl THEN  v_issues := v_issues || 'authenticated 仍显式持有 EXECUTE'::text; END IF;
  IF v_anon_eff THEN  v_issues := v_issues || 'anon 仍可有效执行'::text; END IF;
  IF v_auth_eff THEN  v_issues := v_issues || 'authenticated 仍可有效执行'::text; END IF;
  IF NOT v_owner_eff THEN v_issues := v_issues || 'owner 失去 EXECUTE'::text; END IF;

  IF array_length(v_issues, 1) > 0 THEN
    RAISE EXCEPTION '[verify][fail] public.get_email_by_nickname(text) 收权校验未通过（% 项）：%',
      array_length(v_issues, 1), array_to_string(v_issues, ' | ');
  END IF;

  RAISE NOTICE '[verify][pass] public.get_email_by_nickname(text)：anon/authenticated/PUBLIC 已不可执行，owner % 保留', v_owner;
END $$;

-- ------------------------------------------------------------
-- 4. 执行后快照（人工留档）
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
  has_function_privilege(pg_get_userbyid(p.proowner), p.oid, 'EXECUTE')   AS owner_can_execute
FROM pg_proc p
WHERE p.oid = COALESCE(to_regprocedure('public.get_email_by_nickname(text)'), 0);

-- ------------------------------------------------------------
-- 5. 备选与退役（均未启用，按需人工取用）
-- ------------------------------------------------------------
-- 5.1 若 B1 后仍有"登录态页面按昵称查邮箱"的合法需求：只收匿名面，保留登录态
--     REVOKE EXECUTE ON FUNCTION public.get_email_by_nickname(text) FROM PUBLIC;
--     REVOKE EXECUTE ON FUNCTION public.get_email_by_nickname(text) FROM anon;
--
-- 5.2 退役（建议观察 2 周且 pg_stat_user_functions 无调用后再执行；DROP 会连带删除 ACL）
--     DROP FUNCTION IF EXISTS public.get_email_by_nickname(text);
--     注意：scripts/verify_database_setup.py、scripts/test_registration_flow.py
--     仍会 rpc('get_email_by_nickname')，退役后这两个一次性脚本需同步删除对应断言。
-- >>> SQL_EDITOR_ONLY_BEGIN
COMMIT;
-- <<< SQL_EDITOR_ONLY_END
