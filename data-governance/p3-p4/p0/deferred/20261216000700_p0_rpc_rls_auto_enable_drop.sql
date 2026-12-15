-- ============================================================
-- 【DEFERRED · 非迁移 · 不自动执行】public.rls_auto_enable() 的 DROP 分支
-- ============================================================
-- 位置说明（架构师 2026-12-16 口径）：
--   本文件放在 data-governance/p3-p4/p0/deferred/，**不属于 supabase/migrations/**，拓扑上不会被
--   `supabase db push` 应用；DROP 不复用 00300 的收权迁移（先收权、不 DROP）。
--   只有在 00300 第 1 节报 `[abort] ... 未被任何事件触发器引用` 之后，
--   经人工确认无调用方，才允许启用本草案。
--
-- 适用前提（三条全部成立才可执行）：
--   1) `SELECT count(*) FROM pg_event_trigger WHERE evtfoid = to_regprocedure('public.rls_auto_enable()')`
--      返回 0 —— 它已经不是事件触发器函数；
--   2) "新表自动启用 RLS" 已有别的保障，或该保障本就未启用且确认不需要
--      （例：改由 pgrst.db_schemas 收敛 + RLS 唯一真源迁移保证）；
--   3) 无调用方证据：pg_stat_statements 中无 `%rls_auto_enable%` 语句；
--      pg_stat_user_functions.calls 仅作参考（事件触发器触发也会计数）。
--
-- 语义：函数体只调用 pg_event_trigger_ddl_commands()，脱离事件触发器上下文即报错，
--       因此删除它不会损失任何"可直接调用"的能力；DROP 会连带清除 ACL，
--       不再需要单独的 REVOKE。
--
-- 执行方式：确认后把本文件复制到 supabase/migrations/ 并改成当前时间戳
--           （例 2026122xxxxxxx_p0_rpc_rls_auto_enable_drop.sql），再 supabase db push。
--           也可以直接在 SQL Editor 执行（本文件不含 BEGIN/COMMIT）。
-- 回滚：无（DROP 不可逆）。如需重建，请按 Supabase 官方模板重新创建函数与
--       ensure_rls 事件触发器，并设置 SET search_path = pg_catalog。
-- ============================================================

-- ------------------------------------------------------------
-- 0. 前置判定（不满足则显式失败，绝不静默 DROP）
-- ------------------------------------------------------------
DO $$
DECLARE
  v_oid      oid := to_regprocedure('public.rls_auto_enable()');
  v_evt      text;
  v_trig     text;
  v_pss_sch  text;
  v_pss_hits bigint := NULL;
BEGIN
  IF v_oid IS NULL THEN
    RAISE NOTICE '[skip] public.rls_auto_enable() 不存在，DROP 已无意义';
    RETURN;
  END IF;

  SELECT string_agg(e.evtname, ', ') INTO v_evt
    FROM pg_event_trigger e WHERE e.evtfoid = v_oid;

  SELECT string_agg(format('%s ON %s', t.tgname, t.tgrelid::regclass), ', ') INTO v_trig
    FROM pg_trigger t WHERE t.tgfoid = v_oid;

  RAISE NOTICE '[info] 事件触发器引用=% 表触发器引用=%', COALESCE(v_evt, '(无)'), COALESCE(v_trig, '(无)');

  IF v_evt IS NOT NULL THEN
    RAISE EXCEPTION
      '[abort] public.rls_auto_enable() 仍被事件触发器 % 引用，"自动为新表启用 RLS" 正在生效。'
      '删除会同时移除该保障；请先评估替代方案，或改用 00300 的收权方案（先收权、不 DROP）。',
      v_evt;
  END IF;

  IF v_trig IS NOT NULL THEN
    RAISE EXCEPTION '[abort] public.rls_auto_enable() 仍挂在表触发器 % 上，请先确认用途', v_trig;
  END IF;

  SELECT n.nspname INTO v_pss_sch
    FROM pg_extension e JOIN pg_namespace n ON n.oid = e.extnamespace
   WHERE e.extname = 'pg_stat_statements';
  IF v_pss_sch IS NOT NULL THEN
    BEGIN
      EXECUTE format('SELECT count(*) FROM %I.pg_stat_statements WHERE query ILIKE %L',
                     v_pss_sch, '%rls_auto_enable%') INTO v_pss_hits;
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE '[info] 无法读取 pg_stat_statements（%），跳过调用检测', SQLERRM;
      v_pss_hits := NULL;
    END;
  END IF;

  IF v_pss_hits IS NOT NULL AND v_pss_hits > 0 THEN
    RAISE EXCEPTION
      '[abort] pg_stat_statements 中有 % 条语句涉及 rls_auto_enable，仍存在调用方；先定位调用方再删除',
      v_pss_hits;
  END IF;

  RAISE NOTICE '[precheck][pass] 无事件触发器/表触发器引用，未发现调用迹象，可以执行 DROP';
END $$;

-- ------------------------------------------------------------
-- 1. DROP（默认注释；第 0 节通过后人工取消注释）
-- ------------------------------------------------------------
-- DROP FUNCTION IF EXISTS public.rls_auto_enable();

-- ------------------------------------------------------------
-- 2. 自检（执行 DROP 后再跑；未 DROP 时应提示"仍存在"）
-- ------------------------------------------------------------
DO $$
DECLARE
  v_oid oid := to_regprocedure('public.rls_auto_enable()');
BEGIN
  IF v_oid IS NOT NULL THEN
    RAISE NOTICE '[verify][info] 函数仍存在（DROP 尚未执行，这是本草案默认状态）';
    RETURN;
  END IF;

  IF EXISTS (SELECT 1 FROM pg_event_trigger WHERE evtfoid = v_oid) THEN
    RAISE EXCEPTION '[verify][fail] 函数已删除但事件触发器仍引用该 oid（异常状态）';
  END IF;

  RAISE NOTICE '[verify][pass] public.rls_auto_enable() 已删除，且无事件触发器悬空引用';
END $$;
