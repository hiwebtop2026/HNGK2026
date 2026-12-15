-- ============================================================
-- 【DEFERRED · 非迁移 · 本轮不执行】public.get_email_by_nickname(text)
-- ============================================================
-- 位置说明（架构师口径）：
--   本文件放在 data-governance/p3-p4/p0/deferred/，**不属于 supabase/migrations/**，Supabase CLI 不会应用它。
--   本轮不产生任何可执行迁移；本函数记为 S0 收权迁移的**例外项**，
--   例外清单见：p0/rpc_exceptions.md（口径与本文件保持一致）。
--
-- 为什么它是例外、必须等 B1：
--   客户端昵称登录链路：src/store/authStore.ts:402（login 判断非邮箱）
--     → authStore.ts:129-149 findEmailByNickname → supabase.rpc('get_email_by_nickname')。
--   先收 anon 的 EXECUTE 会让昵称登录直接报错；而该函数是 SECURITY DEFINER 读
--   public.profiles（绕过该表 RLS），anon 输入昵称即得邮箱 ⇒ PII / 账号枚举。
--
-- 撤权时点口径（与 rpc_exceptions.md 完全一致，勿各写一套）：
--   * T0 = B1 生产上线时刻；
--   * 判据 = 旧版前端对该 RPC 的流量「连续 24h 占比 < 1%（或计数为 0）」——满足即可撤权，
--     不必等满 7 天；
--   * T0+7d 是**硬上限**（最晚必须完成撤权），不是最短观察期；
--   * **无法取得流量数据时，T0+7d 无条件撤权**（流量证据缺失不构成延期理由）；
--   * 满足即撤、最迟 T0+7d，不存在"T0+30d"或"2027-01-31"之类的额外宽限。
--
-- 启用前逐条确认并留档（四条，缺一不可）：
--   1) 代码证据：grep -rn "get_email_by_nickname" src/ --include=*.ts --include=*.tsx
--      返回 0 命中（当前命中 authStore.ts:138）。
--   2) 发布证据：B1 版本已上线生产（记录 T0 时间戳）。
--   3) 流量证据：连续 24h 内该 RPC 计数为 0，或占旧版前端 RPC 调用 < 1%（网关 / PostgREST
--      日志；可用 pg_stat_statements 作辅助证据）。
--   4) 功能证据：邮箱登录、验证码登录、注册建档（profiles 自动插入）全部回归通过。
--
-- 权限顺序（与 P0 两份迁移一致）：先 REVOKE ALL FROM PUBLIC, anon, authenticated，
--   再按需 GRANT EXECUTE TO service_role；**不给 authenticated 任何授权**。
--
-- 实现说明（架构师要求）：开关 c_b1_client_switched、收权动作、自检断言全部放在
--   **同一个 DO 块**内。这样不存在"半翻转"——不可能出现"已撤权但校验被跳过"的状态。
--
-- 幂等性：可重复执行；开关为 false 时整段 no-op（连快照比对都不做）。
-- 回滚：
--   GRANT EXECUTE ON FUNCTION public.get_email_by_nickname(text) TO PUBLIC;
--   GRANT EXECUTE ON FUNCTION public.get_email_by_nickname(text) TO anon, authenticated;
-- ============================================================

-- ------------------------------------------------------------
-- 1. 执行前快照（只读，任何状态下都可安全运行）
-- ------------------------------------------------------------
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
FROM pg_proc p
WHERE p.oid = COALESCE(to_regprocedure('public.get_email_by_nickname(text)'), 0);

-- ------------------------------------------------------------
-- 2. 开关 + 收权 + 自检断言（同一个 DO 块：不存在"已撤权但校验被跳过"的中间态）
-- ------------------------------------------------------------
DO $$
DECLARE
  -- ↓↓↓ 例外清单四条件全部满足后，只改这一行 ↓↓↓
  c_b1_client_switched constant boolean := false;
  -- ↑↑↑ 整个文件仅此一处开关 ↑↑↑

  v_oid             oid    := to_regprocedure('public.get_email_by_nickname(text)');
  v_target          text;
  v_owner           name;
  v_definer_before  boolean;
  v_proconfig_before text[];
  v_def_before      text;
  v_public          boolean;
  v_anon_acl        boolean;
  v_auth_acl        boolean;
  v_anon_eff        boolean;
  v_auth_eff        boolean;
  v_svc_eff         boolean;
  v_owner_eff       boolean;
  v_issues          text[] := ARRAY[]::text[];
BEGIN
  IF v_oid IS NULL THEN
    RAISE NOTICE '[skip] public.get_email_by_nickname(text) 不存在，无需处理';
    RETURN;
  END IF;

  IF NOT c_b1_client_switched THEN
    RAISE NOTICE
      '[deferred][no-op] 例外项未解禁（c_b1_client_switched=false），本文件不做任何变更。'
      '解禁判据：T0=B1 上线；旧 RPC 流量连续 24h 占比 <1%% 或计数为 0 即可撤，最晚 T0+7d（硬上限）。'
      '无法取得流量数据时，T0+7d 无条件撤权。'
      '详见 p0/rpc_exceptions.md。';
    RETURN;
  END IF;

  v_target := format('public.%I(%s)', 'get_email_by_nickname', pg_get_function_identity_arguments(v_oid));
  RAISE NOTICE '[info] 例外项解禁，开始收权：%', v_target;

  -- 2.1 收权前记录"不可变部分"，用于收权后证明只改了 ACL
  SELECT prosecdef, proconfig, pg_get_functiondef(v_oid)
    INTO v_definer_before, v_proconfig_before, v_def_before
    FROM pg_proc WHERE oid = v_oid;

  -- 2.2 先收回 PUBLIC 与两个 API 角色
  EXECUTE format('REVOKE ALL PRIVILEGES ON FUNCTION %s FROM PUBLIC', v_target);

  IF to_regrole('anon') IS NOT NULL THEN
    EXECUTE format('REVOKE ALL PRIVILEGES ON FUNCTION %s FROM %I', v_target, 'anon');
  END IF;
  IF to_regrole('authenticated') IS NOT NULL THEN
    EXECUTE format('REVOKE ALL PRIVILEGES ON FUNCTION %s FROM %I', v_target, 'authenticated');
  END IF;

  -- 2.3 再按需保留服务端能力（**不授予 authenticated**）
  IF to_regrole('service_role') IS NOT NULL THEN
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO %I', v_target, 'service_role');
  END IF;

  -- 2.4 自检断言（与收权同块执行，必然运行到）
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

  IF pg_get_functiondef(v_oid) IS DISTINCT FROM v_def_before THEN
    v_issues := v_issues || '函数定义被改动（本草案只收权）'::text;
  END IF;
  IF (SELECT proconfig FROM pg_proc WHERE oid = v_oid) IS DISTINCT FROM v_proconfig_before THEN
    v_issues := v_issues || 'proconfig 被改动（含 search_path，应原样保留）'::text;
  END IF;
  IF (SELECT prosecdef FROM pg_proc WHERE oid = v_oid) IS DISTINCT FROM v_definer_before THEN
    v_issues := v_issues || 'prosecdef 被改动'::text;
  END IF;

  IF array_length(v_issues, 1) > 0 THEN
    RAISE EXCEPTION '[verify][fail] public.get_email_by_nickname(text) 收权校验未通过（% 项）：%',
      array_length(v_issues, 1), array_to_string(v_issues, ' | ');
  END IF;

  RAISE NOTICE '[verify][pass] anon/authenticated/PUBLIC 已不可执行，service_role 与 owner % 保留；函数体、prosecdef、proconfig 均未改动', v_owner;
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

-- ------------------------------------------------------------
-- 4. 退役（更远期，需另开独立 DROP 迁移，不进 supabase/migrations/ 本轮范围）
-- ------------------------------------------------------------
-- DROP FUNCTION IF EXISTS public.get_email_by_nickname(text);
-- 注意：scripts/verify_database_setup.py、scripts/test_registration_flow.py 仍会
-- rpc('get_email_by_nickname')，退役后这两个一次性脚本需同步删除对应断言。
