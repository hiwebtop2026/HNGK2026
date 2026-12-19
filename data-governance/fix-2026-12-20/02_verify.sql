-- ============================================================================
-- 修正后校验（只读 SELECT，可重复执行；不写库）
-- 执行：psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f 02_verify.sql
-- 期望值见 README「预期输出」；任一项不符即视为修正未生效或需回滚。
-- ============================================================================

\echo '== A. 行数与批次分布（期望 total=10796 / 2023=2856 / 2024=2417 / 2025=2565 / 2026=2958）=='
SELECT year,
       count(*) AS rows,
       count(*) FILTER (WHERE batch_type = '本科普通批') AS ordinary,
       count(*) FILTER (WHERE batch_type = '本科批')     AS legacy,
       count(*) FILTER (WHERE batch_type = '本科批A段')  AS batch_a,
       count(*) FILTER (WHERE batch_type = '本科提前批A段') AS advance
  FROM public.admission_scores
 GROUP BY year
 ORDER BY year;

\echo '== B. 错误类归零检查（期望三项全为 0）=='
SELECT
  count(*) FILTER (
    WHERE batch_type = '本科批'
      AND btrim(coalesce(group_number, '')) = ''
      AND group_code ~ '^[0-9]{3,5}$'
  ) AS legacy_dup_remaining,
  count(*) FILTER (
    WHERE year = 2026 AND btrim(coalesce(school_code, '')) = ''
  ) AS sc2026_empty,
  count(*) FILTER (
    WHERE group_code ~ '^[0-9]{6}$'
      AND btrim(coalesce(school_code, '')) <> ''
      AND school_code <> left(group_code, 4)
  ) AS sc_prefix_mismatch
FROM public.admission_scores;

\echo '== C. 抽样：2023 组级选科唯一且与官方一致（期望各 1 行）=='
SELECT year, group_code, group_name, subject_requirement, score, batch_type
  FROM public.admission_scores
 WHERE (year, group_code) IN (
        (2023, '000103'),   -- 北京大学(03)   官方 4  / 848
        (2023, '004904'),   -- 华电北京(04)   官方 5  / 660
        (2023, '004902'),   -- 华电北京(02)   官方 000/ 664
        (2023, '015702'),   -- 华电保定(02)   官方 5  / 645
        (2023, '000304')    -- 清华大学(04)   官方 4  / 846
       )
 ORDER BY group_code;

\echo '== D. 抽样：主校区 vs 盘锦（期望 745 / 673 两条并存）=='
SELECT year, group_code, group_name, school_name, subject_requirement, score
  FROM public.admission_scores
 WHERE year = 2025
   AND group_code IN ('043502', '054902')
 ORDER BY group_code;

\echo '== E. 华北电力大学(北京)(04) 四年历史（期望 660/664/671/730）=='
SELECT year, group_code, group_name, subject_requirement, score
  FROM public.admission_scores
 WHERE group_name = '华北电力大学(北京)(04)'
 ORDER BY year;

\echo '== F. 未改动确认（HL 占位应与修正前一致 537 行；2026 行数 2958）=='
SELECT
  count(*) FILTER (WHERE group_code LIKE 'HL%') AS hl_rows,
  count(*) FILTER (WHERE year = 2026)           AS rows_2026,
  count(*) FILTER (WHERE year = 2026 AND group_code ~ '^HL') AS hl_2026
FROM public.admission_scores;

\echo '== G. 同键（组名+组号）跨批次重复应归零（期望 0）=='
WITH k AS (
  SELECT year,
         group_name,
         regexp_replace(coalesce(group_number, ''), '[^0-9]', '', 'g') AS gno,
         count(*) AS c
    FROM public.admission_scores
   WHERE batch_type IN ('本科批', '本科普通批')
     AND btrim(coalesce(group_number, '')) <> ''
   GROUP BY 1, 2, 3
)
SELECT count(*) AS dup_keys
  FROM k
 WHERE c > 1;
