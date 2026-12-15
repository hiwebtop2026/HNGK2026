-- ============================================================
-- 【DEFERRED · 非迁移 · 本轮不执行】public.get_email_by_nickname(text)
-- ============================================================
-- 位置说明（架构师 2026-12-16 口径）：
--   本文件放在 p0/deferred/，**不属于 supabase/migrations/**，Supabase CLI 不会应用它。
--   本轮不产生任何可执行迁移；`get_email_by_nickname` 记为 S0 收权迁移的**例外项**，
--   例外清单见：p0/rpc_exceptions.md（含 B1 完成判定、7 天观察期、旧 bundle 清零、到期日）。
--
-- 为什么它是例外、必须等 B1：
--   客户端昵称登录链路：src/store/authStore.ts:402（login 判断非邮箱）
--     → authStore.ts:129-149 findEmailByNickname → supabase.rpc('get_email_by_nickname')。
--   先收 anon 的 EXECUTE 会让昵称登录直接报错；而该函数是 SECURITY DEFINER 读
--   public.profiles（绕过该表 RLS），anon 输入昵称即得邮箱 ⇒ PII / 账号枚举，
--   收权是**必须做**的，只是顺序不能颠倒。
--
-- 启用本草案的四个前置条件（缺一不可，均需留档）：
--   1) 代码证据：grep -rn "get_email_by_nickname" src/ --include=*.ts --include=*.tsx
--      期望 0 命中（当前命中 authStore.ts:138）。
--   2) 发布证据：B1 版本已上线，并跨过旧 bundle 缓存周期（旧 bundle 占比清零，见例外清单）。
--   3) 观察证据：B1 上线后满 7 天观察期，期间网关/RUM 日志无 rpc/get_email_by_nickname 请求，
--      且 pg_stat_statements 无相关语句。
--   4) 功能证据：邮箱登录、验证码登录、注册建档全部回归通过。
--   到期日：T0（B1 上线日）+ 30 天，且不得晚于例外清单中记录的口径日期；逾期按 P0 未关闭上报。
--
-- 权限顺序（与 P0 两份迁移一致）：先 REVOKE ALL FROM PUBLIC, anon, authenticated，
--   再按需 GRANT EXECUTE TO service_role；**不给 authenticated 任何授权**。
--
-- 幂等性：可重复执行；开关默认 false 时整段为 no-op。
-- 回滚：
--   GRANT EXECUTE ON FUNCTION public.get_email_by_nickname(text) TO PUBLIC;
--   GRANT EXECUTE ON FUNCTION public.get_email_by_nickname(text) TO anon, authenticated;
-- ============================================================

-- ------------------------------------------------------------
-- 0. 执行前快照（只读）
-- ------------------------------------------------------------
DROP TABLE IF EXISTS pg_temp._p0_snap_get_email;
CREATE TEMP TABLE _p0_snap_get_email AS
SELECT
  p.oid,
  p.prosecdef,
  p.proconfig,
  CASE WHEN p.prokind = 'f' THEN pg_get_functiondef(p.oid) END AS functiondef
FROM pg_proc p
WHERE p.oid = COALESCE(to_regprocedure('public.get_email_by_nickname(text)'), 0);

SELECT
  p.proname                                        AS function_name,
  pg_get_function_identity_arguments(p.oid)        AS identity_args,
  pg_get_userbyid(p.proowner)                      AS owner,
  p.prosecdef                                      AS security_definer,
  COALESCE(array_to_string(p.proconfig, ', '), '(未设置)') AS proconfig,
  COALESCE(p.proacl::text, '(NULL → 默认 ACL：PUBLIC 可执行)') AS acl,
  CASE WHEN to_regrole('anon') IS NOT NULL
       THEN has_function_privilege('anon', p.oid, 'EXECUTE') END          AS anon_can_execute,
  CASE WHEN to_regrole('authenticated') IS NOT NULL
       THEN has_function_privilege('authenticated', p.oid, 'EXECUTE') END AS authenticated_can_execute
FROM _p0_snap_get_email s
JOIN pg_proc p ON p.oid = s.oid;

-- ------------------------------------------------------------
-- 1. 开关 + 收权（默认 no-op）
-- ------------------------------------------------------------
DO $$
DECLARE
  -- ↓↓↓ 例外清单四条件全部满足后，才把这里改成 true ↓↓↓
  c_b1_client_switched constant boolean := false;
  -- ↑↑↑ 只改这一行 ↑↑↑
  v_oid    oid  := to_regprocedure('public.get_email_by_nickname(text)');
  v_target text;
BEGIN
  IF v_oid IS NULL THEN
    RAISE NOTICE '[skip] public.get_email_by_nickname(text) 不存在，无需处理';
    RETURN;
  END IF;

  IF NOT c_b1_client_switched THEN
    RAISE NOTICE
      '[deferred][no-op] 例外项未解禁（c_b1_client_switched=false），不做任何变更。'
      '解禁条件见 p0/rpc_exceptions.md：B1 上线 + 旧 bundle 清零 + 7 天观察期 + 回归通过。';
    RETURN;
  END IF;

  v_target := format('public.%I(%s)', 'get_email_by_nickname', pg_get_function_identity_arguments(v_oid));
  RAISE NOTICE '[info] 例外项解禁，开始收权：%', v_target;

  -- 1.1 先收回 PUBLIC 与两个 API 角色
  EXECUTE format('REVOKE ALL PRIVILEGES ON FUNCTION %s FROM PUBLIC', v_target);

  IF to_regrole('anon') IS NOT NULL THEN
    EXECUTE format('REVOKE ALL PRIVILEGES ON FUNCTION %s FROM %I', v_target, 'anon');
  END IF;
  IF to_regrole('authenticated') IS NOT NULL THEN
    EXECUTE format('REVOKE ALL PRIVILEGES ON FUNCTION %s FROM %I', v_target, 'authenticated');
  END IF;

  -- 1.2 再按需保留服务端能力（**不授予 authenticated**）
  IF to_regrole('service_role') IS NOT NULL THEN
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO %I', v_target, 'service_role');
  END IF;

  RAISE NOTICE '[ok] 已收回 PUBLIC / anon / authenticated；service_role 与 owner 保留';
END $$;

-- ------------------------------------------------------------
-- 2. 自检断言（开关为 false 时跳过）
-- ------------------------------------------------------------
DO $$
DECLARE
  c_b1_client_switched constant boolean := false;   -- 必须与第 1 节保持一致
  v_oid       oid := to_regprocedure('public.get_email_by_nickname(text)');
  v_owner     name;
  v_public    boolean;
  v_anon_acl  boolean;
  v_auth_acl  boolean;
  v_anon_eff  boolean;
  v_auth_eff  boolean;
  v_svc_eff   boolean;
  v_owner_eff boolean;
  v_issues    text[] := ARRAY[]::text[];
BEGIN
  IF v_oid IS NULL THEN
    RAISE NOTICE '[verify][skip] 函数不存在，跳过断言';
    RETURN;
  END IF;

  IF NOT c_b1_client_switched THEN
    RAISE NOTICE '[verify][skip] 例外项未解禁，跳过断言（anon 仍可执行属预期状态）';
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
  v_svc_eff   := CASE WHEN to_regrole('service_role') IS NOT NULL
                      THEN has_function_privilege('service_role', v_oid, 'EXECUTE') ELSE true END;
  v_owner_eff := has_function_privilege(v_owner, v_oid, 'EXECUTE');

  IF v_public THEN    v_issues := v_issues || 'PUBLIC 仍显式持有 EXECUTE'::text; END IF;
  IF v_anon_acl THEN  v_issues := v_issues || 'anon 仍显式持有 EXECUTE'::text; END IF;
  IF v_auth_acl THEN  v_issues := v_issues || 'authenticated 仍显式持有 EXECUTE（口径要求不给 authenticated）'::text; END IF;
  IF v_anon_eff THEN  v_issues := v_issues || 'anon 仍可有效执行'::text; END IF;
  IF v_auth_eff THEN  v_issues := v_issues || 'authenticated 仍可有效执行（口径要求不给 authenticated）'::text; END IF;
  IF NOT v_svc_eff THEN v_issues := v_issues || 'service_role 失去 EXECUTE'::text; END IF;
  IF NOT v_owner_eff THEN v_issues := v_issues || 'owner 失去 EXECUTE'::text; END IF;

  IF (SELECT functiondef FROM _p0_snap_get_email WHERE oid = v_oid)
       IS DISTINCT FROM pg_get_functiondef(v_oid) THEN
    v_issues := v_issues || '函数定义被改动（本草案只收权）'::text;
  END IF;
  IF (SELECT proconfig FROM _p0_snap_get_email WHERE oid = v_oid)
       IS DISTINCT FROM (SELECT proconfig FROM pg_proc WHERE oid = v_oid) THEN
    v_issues := v_issues || 'proconfig 被改动（含 search_path，应原样保留）'::text;
  END IF;
  IF (SELECT prosecdef FROM _p0_snap_get_email WHERE oid = v_oid)
       IS DISTINCT FROM (SELECT prosecdef FROM pg_proc WHERE oid = v_oid) THEN
    v_issues := v_issues || 'prosecdef 被改动'::text;
  END IF;

  IF array_length(v_issues, 1) > 0 THEN
    RAISE EXCEPTION '[verify][fail] public.get_email_by_nickname(text) 收权校验未通过（% 项）：%',
      array_length(v_issues, 1), array_to_string(v_issues, ' | ');
  END IF;

  RAISE NOTICE '[verify][pass] anon/authenticated/PUBLIC 已不可执行，service_role 与 owner % 保留，函数体与 proconfig 未改动', v_owner;
END $$;

-- ------------------------------------------------------------
-- 3. 执行后快照（人工留档）
-- ------------------------------------------------------------
SELECT
  p.proname                                        AS function_name,
  pg_get_userbyid(p.proowner)                      AS owner,
  p.prosecdef                                      AS security_definer,
  COALESCE(array_to_string(p.proconfig, ', '), '(未设置)') AS proconfig,
  COALESCE(p.proacl::text, '(NULL)')               AS acl,
  CASE WHEN to_regrole('anon') IS NOT NULL
       THEN has_function_privilege('anon', p.oid, 'EXECUTE') END          AS anon_can_execute,
  CASE WHEN to_regrole('authenticated') IS NOT NULL
       THEN has_function_privilege('authenticated', p.oid, 'EXECUTE') END AS authenticated_can_execute,
  CASE WHEN to_regrole('service_role') IS NOT NULL
       THEN has_function_privilege('service_role', p.oid, 'EXECUTE') END  AS service_role_can_execute,
  has_function_privilege(pg_get_userbyid(p.proowner), p.oid, 'EXECUTE')   AS owner_can_execute
FROM pg_proc p
WHERE p.oid = COALESCE(to_regprocedure('public.get_email_by_nickname(text)'), 0);

DROP TABLE IF EXISTS pg_temp._p0_snap_get_email;

-- ------------------------------------------------------------
-- 4. 退役（更远期，需另开独立 DROP 迁移，不进 supabase/migrations/ 本轮范围）
-- ------------------------------------------------------------
-- DROP FUNCTION IF EXISTS public.get_email_by_nickname(text);
-- 注意：scripts/verify_database_setup.py、scripts/test_registration_flow.py 仍会
-- rpc('get_email_by_nickname')，退役后这两个一次性脚本需同步删除对应断言。
