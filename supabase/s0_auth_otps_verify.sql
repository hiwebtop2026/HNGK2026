-- ============================================================
-- auth_otps P0 · 只读验收脚本（单结果集）
-- ============================================================
-- 用途：验证 public.auth_otps 是否满足「RLS 已启用 + 零策略 + 仅 service_role 可访问」。
-- 属性：**只读**。仅 SELECT pg_catalog / pg_policies，另用 `SET LOCAL ROLE` 做读取模拟
--       （不改权限、不写表；无法切换角色时该项自动降级为 SKIP）。
--
-- 执行时机：
--   * 执行 20261216000200_p0_auth_otps_lockdown.sql 之后（P0，已有表环境）；
--   * P3 新环境建表之后（建成即应为加固态）。
--
-- 输出：单结果集 check_id / check_desc / expected / actual / status / note。
--       status ∈ PASS / FAIL / WARN / SKIP。
--       全部 PASS 才算通过；WARN 需人工判定；SKIP 需说明原因，不可当作通过。
--
-- 说明：本脚本不依赖具体列名（auth_otps 无建表迁移，列结构以线上为准），
--       只做 `count(*)` 级访问测试。
-- ============================================================

DROP TABLE IF EXISTS pg_temp._p0_otps_checks;
CREATE TEMP TABLE _p0_otps_checks (
  check_id   text,
  check_desc text,
  expected   text,
  actual     text,
  status     text,
  note       text
);

DO $$
DECLARE
  v_oid          oid := to_regclass('public.auth_otps');
  v_owner        name;
  v_rls          boolean;
  v_pol          int;
  v_public_cnt   int;
  v_seq_cnt      int;
  v_seq_bad      int;
  v_seq_svc_bad  int;
  v_can_switch   boolean;
  v_err          text;
  v_rows         bigint;
  v_result       text;
BEGIN
  IF v_oid IS NULL THEN
    INSERT INTO _p0_otps_checks VALUES
      ('00', 'public.auth_otps 是否存在', 'EXISTS', 'ABSENT', 'SKIP',
       '仅对已有表环境适用；新环境请先执行 P3 建表（建表即 ENABLE RLS + 零策略 + 只 GRANT service_role）');
    RETURN;
  END IF;

  INSERT INTO _p0_otps_checks VALUES
    ('00', 'public.auth_otps 是否存在', 'EXISTS', 'EXISTS', 'PASS', NULL);

  SELECT pg_get_userbyid(relowner), relrowsecurity INTO v_owner, v_rls
    FROM pg_class WHERE oid = v_oid;

  -- 01 RLS 状态
  INSERT INTO _p0_otps_checks VALUES
    ('01', 'RLS 已启用（relrowsecurity）', 'true', v_rls::text,
     CASE WHEN v_rls THEN 'PASS' ELSE 'FAIL' END,
     CASE WHEN v_rls THEN NULL ELSE '执行 20261216000200 迁移，或 ALTER TABLE ... ENABLE ROW LEVEL SECURITY' END);

  -- 02 策略数（零策略）
  SELECT count(*) INTO v_pol FROM pg_policy WHERE polrelid = v_oid;
  INSERT INTO _p0_otps_checks VALUES
    ('02', '策略数量（应为零策略）', '0', v_pol::text,
     CASE WHEN v_pol = 0 THEN 'PASS' ELSE 'FAIL' END,
     CASE WHEN v_pol = 0 THEN NULL
          ELSE '存在策略：' || COALESCE((SELECT string_agg(polname, ', ' ORDER BY polname)
                                          FROM pg_policy WHERE polrelid = v_oid), '(未知)') END);

  -- 03 PUBLIC 是否仍有表权限
  SELECT count(*) INTO v_public_cnt
    FROM aclexplode(COALESCE((SELECT relacl FROM pg_class WHERE oid = v_oid),
                             acldefault('r', (SELECT relowner FROM pg_class WHERE oid = v_oid))))
   WHERE grantee = 0;
  INSERT INTO _p0_otps_checks VALUES
    ('03', 'PUBLIC 表的显式权限条目数', '0', v_public_cnt::text,
     CASE WHEN v_public_cnt = 0 THEN 'PASS' ELSE 'FAIL' END,
     CASE WHEN v_public_cnt = 0 THEN NULL ELSE 'relacl 仍含 =X/=r 形式的 PUBLIC 授权' END);

  -- 04 anon 表权限
  IF to_regrole('anon') IS NULL THEN
    INSERT INTO _p0_otps_checks VALUES ('04', 'anon 表权限（S/I/U/D）', '全 false', '角色不存在', 'SKIP', NULL);
  ELSE
    INSERT INTO _p0_otps_checks VALUES
      ('04', 'anon 表权限（S/I/U/D）', '全 false',
       format('%s/%s/%s/%s',
              has_table_privilege('anon'::name, v_oid, 'SELECT'),
              has_table_privilege('anon'::name, v_oid, 'INSERT'),
              has_table_privilege('anon'::name, v_oid, 'UPDATE'),
              has_table_privilege('anon'::name, v_oid, 'DELETE')),
       CASE WHEN has_table_privilege('anon'::name, v_oid, 'SELECT')
                 OR has_table_privilege('anon'::name, v_oid, 'INSERT')
                 OR has_table_privilege('anon'::name, v_oid, 'UPDATE')
                 OR has_table_privilege('anon'::name, v_oid, 'DELETE')
            THEN 'FAIL' ELSE 'PASS' END,
       NULL);
  END IF;

  -- 05 authenticated 表权限
  IF to_regrole('authenticated') IS NULL THEN
    INSERT INTO _p0_otps_checks VALUES ('05', 'authenticated 表权限（S/I/U/D）', '全 false', '角色不存在', 'SKIP', NULL);
  ELSE
    INSERT INTO _p0_otps_checks VALUES
      ('05', 'authenticated 表权限（S/I/U/D）', '全 false',
       format('%s/%s/%s/%s',
              has_table_privilege('authenticated'::name, v_oid, 'SELECT'),
              has_table_privilege('authenticated'::name, v_oid, 'INSERT'),
              has_table_privilege('authenticated'::name, v_oid, 'UPDATE'),
              has_table_privilege('authenticated'::name, v_oid, 'DELETE')),
       CASE WHEN has_table_privilege('authenticated'::name, v_oid, 'SELECT')
                 OR has_table_privilege('authenticated'::name, v_oid, 'INSERT')
                 OR has_table_privilege('authenticated'::name, v_oid, 'UPDATE')
                 OR has_table_privilege('authenticated'::name, v_oid, 'DELETE')
            THEN 'FAIL' ELSE 'PASS' END,
       NULL);
  END IF;

  -- 06 service_role 必须保留的能力（send-otp：INSERT + UPDATE；回查/清理：SELECT）
  IF to_regrole('service_role') IS NULL THEN
    INSERT INTO _p0_otps_checks VALUES ('06', 'service_role 表权限（S/I/U）', '全 true', '角色不存在', 'SKIP', NULL);
  ELSE
    INSERT INTO _p0_otps_checks VALUES
      ('06', 'service_role 表权限（S/I/U）', '全 true',
       format('%s/%s/%s',
              has_table_privilege('service_role'::name, v_oid, 'SELECT'),
              has_table_privilege('service_role'::name, v_oid, 'INSERT'),
              has_table_privilege('service_role'::name, v_oid, 'UPDATE')),
       CASE WHEN has_table_privilege('service_role'::name, v_oid, 'SELECT')
                 AND has_table_privilege('service_role'::name, v_oid, 'INSERT')
                 AND has_table_privilege('service_role'::name, v_oid, 'UPDATE')
            THEN 'PASS' ELSE 'FAIL' END,
       'send-otp 需要 INSERT；"置为已用"需要 UPDATE');
  END IF;

  -- 07 关联 Sequence 权限（仅当存在自增/identity 列）
  SELECT count(*) INTO v_seq_cnt
    FROM pg_class c
    JOIN pg_depend d ON d.objid = c.oid AND d.classid = 'pg_class'::regclass
   WHERE c.relkind = 'S' AND d.refobjid = v_oid AND d.deptype IN ('a', 'i');

  IF v_seq_cnt = 0 THEN
    INSERT INTO _p0_otps_checks VALUES ('07', '关联 Sequence 权限', '无序列或仅 service_role', '无关联序列', 'PASS', 'id 可能为 uuid 默认值，不涉及序列');
  ELSE
    SELECT count(*) INTO v_seq_bad
      FROM pg_class c
      JOIN pg_depend d ON d.objid = c.oid AND d.classid = 'pg_class'::regclass
     WHERE c.relkind = 'S' AND d.refobjid = v_oid AND d.deptype IN ('a', 'i')
       AND ( (to_regrole('anon') IS NOT NULL
              AND (has_sequence_privilege('anon'::name, c.oid, 'USAGE')
                   OR has_sequence_privilege('anon'::name, c.oid, 'SELECT')))
          OR (to_regrole('authenticated') IS NOT NULL
              AND (has_sequence_privilege('authenticated'::name, c.oid, 'USAGE')
                   OR has_sequence_privilege('authenticated'::name, c.oid, 'SELECT'))) );

    SELECT count(*) INTO v_seq_svc_bad
      FROM pg_class c
      JOIN pg_depend d ON d.objid = c.oid AND d.classid = 'pg_class'::regclass
     WHERE c.relkind = 'S' AND d.refobjid = v_oid AND d.deptype IN ('a', 'i')
       AND to_regrole('service_role') IS NOT NULL
       AND NOT has_sequence_privilege('service_role'::name, c.oid, 'USAGE');

    INSERT INTO _p0_otps_checks VALUES
      ('07', '关联 Sequence 权限（anon/authenticated 无、service_role 有）',
       format('共 %s 个序列：越权 0 / service_role 缺失 0', v_seq_cnt),
       format('越权 %s / service_role 缺失 %s', v_seq_bad, v_seq_svc_bad),
       CASE WHEN v_seq_bad = 0 AND v_seq_svc_bad = 0 THEN 'PASS' ELSE 'FAIL' END,
       NULL);
  END IF;

  -- 08 模拟 anon 实际读取：应因权限不足失败
  IF to_regrole('anon') IS NULL THEN
    INSERT INTO _p0_otps_checks VALUES ('08', 'anon 实际读取（模拟）', 'DENIED', '角色不存在', 'SKIP', NULL);
  ELSE
    v_can_switch := false;
    v_err := NULL;
    BEGIN
      SET LOCAL ROLE anon;
      v_can_switch := true;
    EXCEPTION WHEN OTHERS THEN
      v_err := SQLERRM;
    END;

    IF NOT v_can_switch THEN
      INSERT INTO _p0_otps_checks VALUES
        ('08', 'anon 实际读取（模拟）', 'DENIED', '无法切换角色', 'SKIP',
         format('当前会话不能 SET ROLE（%s）；以 04 项的 has_table_privilege 为准', COALESCE(v_err, '未知原因')));
    ELSE
      v_result := NULL;
      v_rows := NULL;
      BEGIN
        SELECT count(*) INTO v_rows FROM public.auth_otps;
        v_result := 'READ_OK';
      EXCEPTION WHEN insufficient_privilege THEN
        v_result := 'DENIED';
      END;
      RESET ROLE;

      INSERT INTO _p0_otps_checks VALUES
        ('08', 'anon 实际读取（模拟）', 'DENIED',
         CASE WHEN v_result = 'DENIED' THEN 'DENIED'
              ELSE format('READ_OK rows=%s', COALESCE(v_rows::text, '?')) END,
         CASE WHEN v_result = 'DENIED' THEN 'PASS'
              WHEN COALESCE(v_rows, 0) = 0 THEN 'WARN'
              ELSE 'FAIL' END,
         CASE WHEN v_result = 'DENIED' THEN NULL
              WHEN COALESCE(v_rows, 0) = 0 THEN 'RLS 零策略生效但 anon 仍有表 GRANT（纵深防御未闭合）'
              ELSE format('anon 读到 %s 行，真实数据泄露', v_rows) END);
    END IF;
  END IF;

  -- 09 模拟 authenticated 实际读取
  IF to_regrole('authenticated') IS NULL THEN
    INSERT INTO _p0_otps_checks VALUES ('09', 'authenticated 实际读取（模拟）', 'DENIED', '角色不存在', 'SKIP', NULL);
  ELSE
    v_can_switch := false;
    v_err := NULL;
    BEGIN
      SET LOCAL ROLE authenticated;
      v_can_switch := true;
    EXCEPTION WHEN OTHERS THEN
      v_err := SQLERRM;
    END;

    IF NOT v_can_switch THEN
      INSERT INTO _p0_otps_checks VALUES
        ('09', 'authenticated 实际读取（模拟）', 'DENIED', '无法切换角色', 'SKIP',
         format('当前会话不能 SET ROLE（%s）；以 05 项为准', COALESCE(v_err, '未知原因')));
    ELSE
      v_result := NULL;
      v_rows := NULL;
      BEGIN
        SELECT count(*) INTO v_rows FROM public.auth_otps;
        v_result := 'READ_OK';
      EXCEPTION WHEN insufficient_privilege THEN
        v_result := 'DENIED';
      END;
      RESET ROLE;

      INSERT INTO _p0_otps_checks VALUES
        ('09', 'authenticated 实际读取（模拟）', 'DENIED',
         CASE WHEN v_result = 'DENIED' THEN 'DENIED'
              ELSE format('READ_OK rows=%s', COALESCE(v_rows::text, '?')) END,
         CASE WHEN v_result = 'DENIED' THEN 'PASS'
              WHEN COALESCE(v_rows, 0) = 0 THEN 'WARN'
              ELSE 'FAIL' END,
         CASE WHEN v_result = 'DENIED' THEN NULL
              WHEN COALESCE(v_rows, 0) = 0 THEN 'RLS 零策略生效但 authenticated 仍有表 GRANT'
              ELSE format('authenticated 读到 %s 行，真实数据泄露', v_rows) END);
    END IF;
  END IF;

  -- 10 owner 仍可维护（用于后续 DDL / 数据修复）
  INSERT INTO _p0_otps_checks VALUES
    ('10', 'owner 仍持有表权限', 'true', has_table_privilege(v_owner, v_oid, 'SELECT')::text,
     CASE WHEN has_table_privilege(v_owner, v_oid, 'SELECT') THEN 'PASS' ELSE 'FAIL' END,
     format('owner=%s', v_owner));
END $$;

-- ------------------------------------------------------------
SELECT check_id, check_desc, expected, actual, status, note
FROM _p0_otps_checks
ORDER BY check_id;

DROP TABLE IF EXISTS pg_temp._p0_otps_checks;
