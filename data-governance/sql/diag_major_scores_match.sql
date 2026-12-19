-- ============================================================
-- 专业分数线 / 专业推荐 匹配失败 —— 单条只读诊断脚本
-- ============================================================
-- 用法：Supabase Dashboard → SQL Editor 整段粘贴执行（一条 WITH 语句，只读）。
-- 权限：public 表已由 20261215000000_rls_single_source.sql 开放 anon SELECT；
--       不需要 service_role，不产生任何写入。
-- 输出：section / item / value 三列，便于逐行对照报告。
-- 对应报告：data-governance/major-scores-match-diagnosis.md
-- ============================================================

WITH base_adm AS (
  SELECT
    year,
    btrim(COALESCE(batch_type, ''))                       AS batch_type,
    school_name,
    group_name,
    group_code,
    -- 与前端 supabaseDataLoader.ts:117 一致：group_number 为空时从 group_name 兜底
    COALESCE(
      NULLIF(btrim(group_number), ''),
      (regexp_match(COALESCE(group_name, ''), '\((\d+)\)'))[1]
    )                                                     AS gno,
    score
  FROM public.admission_scores
  WHERE province = '海南'
    AND score IS NOT NULL
),
adm_ok AS (
  -- 前端只保留归一为「本科普通批」的批次（本科批 / 本科普通批）
  SELECT * FROM base_adm WHERE batch_type IN ('本科批', '本科普通批')
),
grp AS (
  -- 复现前端聚合键：normalizeSchoolName(school_name) + '#' + '(' || gno || ')'
  SELECT
    year,
    regexp_replace(school_name, '\(\d+\)', '', 'g')
      || '#' || COALESCE('(' || gno || ')', '')            AS grp_key
  FROM adm_ok
),
grp_year AS (
  SELECT grp_key, year, count(*) AS n FROM grp GROUP BY grp_key, year
),
g26 AS (SELECT grp_key FROM grp_year WHERE year = 2026),
campus26 AS (
  SELECT * FROM base_adm
  WHERE year = 2026 AND school_name ~ '[（(]'
),
metrics AS (
  -- 1. 行数 / 年份覆盖
  SELECT '1_rows' AS section, 'major_scores 总行数' AS item,
         count(*)::text AS value FROM public.major_scores
  UNION ALL
  SELECT '1_rows', 'major_scores ' || year::text || ' 行数', count(*)::text
    FROM public.major_scores GROUP BY year
  UNION ALL
  SELECT '1_rows', 'admission_scores ' || year::text || ' 行数', count(*)::text
    FROM public.admission_scores GROUP BY year

  -- 2. 批次口径（跨表是否一致）
  UNION ALL
  SELECT '2_batch', 'admission_scores batch_type=' || btrim(batch_type), count(*)::text
    FROM public.admission_scores GROUP BY btrim(batch_type)
  UNION ALL
  SELECT '2_batch', 'major_scores batch=' || COALESCE(batch, '(NULL)'), count(*)::text
    FROM public.major_scores GROUP BY COALESCE(batch, '(NULL)')

  -- 3. 跨年聚合键：2026 组是否拿得到 2025/2024 同键历史
  UNION ALL
  SELECT '3_key', '2026 在招组数（唯一键）', count(*)::text FROM g26
  UNION ALL
  SELECT '3_key', '其中同键有 2025 分的组数', count(*)::text
    FROM g26 g JOIN grp_year y ON y.grp_key = g.grp_key AND y.year = 2025
  UNION ALL
  SELECT '3_key', '其中同键有 2024 分的组数', count(*)::text
    FROM g26 g JOIN grp_year y ON y.grp_key = g.grp_key AND y.year = 2024

  -- 4. 2026 把校区写进 school_name 的行（历史行只写在 group_name）
  UNION ALL
  SELECT '4_campus', '2026 school_name 含括号（校区/分校）的行数', count(*)::text
    FROM campus26
  UNION ALL
  SELECT '4_campus', '这些行中同键拿不到任何历史年份的组数', count(*)::text
    FROM campus26 c
   WHERE NOT EXISTS (
     SELECT 1 FROM grp_year y
      WHERE y.grp_key = regexp_replace(c.school_name, '\(\d+\)', '', 'g')
                        || '#' || COALESCE('(' || c.gno || ')', '')
        AND y.year <> 2026
   )

  -- 5. 前端专业推荐原样条件命中数（majorScoreService.getBySchoolAndProvince）
  UNION ALL
  SELECT '5_major', 'ilike %电子科技大学(沙河校区)%', count(*)::text
    FROM public.major_scores WHERE school_name ILIKE '%电子科技大学(沙河校区)%'
  UNION ALL
  SELECT '5_major', 'ilike %电子科技大学%', count(*)::text
    FROM public.major_scores WHERE school_name ILIKE '%电子科技大学%'
  UNION ALL
  SELECT '5_major', 'ilike %合肥工业大学(宣城校区)%', count(*)::text
    FROM public.major_scores WHERE school_name ILIKE '%合肥工业大学(宣城校区)%'
  UNION ALL
  SELECT '5_major', 'ilike %合肥工业大学%', count(*)::text
    FROM public.major_scores WHERE school_name ILIKE '%合肥工业大学%'
  UNION ALL
  SELECT '5_major', 'major_scores 有专业数据的院校数(distinct school_name)',
         count(DISTINCT school_name)::text FROM public.major_scores
  UNION ALL
  SELECT '5_major', 'admission_scores 2026 院校数(distinct school_name)',
         count(DISTINCT school_name)::text FROM public.admission_scores WHERE year = 2026

  -- 6. 专业分表内部质量
  UNION ALL
  SELECT '6_quality', 'major_group 为空的行数', count(*)::text
    FROM public.major_scores WHERE major_group IS NULL OR btrim(major_group) = ''
  UNION ALL
  SELECT '6_quality', 'subject_requirement 含「专业组」前缀的行数', count(*)::text
    FROM public.major_scores WHERE subject_requirement LIKE '%专业组%'
  UNION ALL
  SELECT '6_quality', 'major_group 与 subject_requirement 组号冲突的行数', count(*)::text
    FROM public.major_scores
   WHERE (regexp_match(COALESCE(major_group, ''), '[（(]\s*(\d{1,3})\s*[）)]'))[1]
         IS NOT NULL
     AND (regexp_match(COALESCE(subject_requirement, ''), '[（(]\s*(\d{1,3})\s*[）)]'))[1]
         IS NOT NULL
     AND (regexp_match(COALESCE(major_group, ''), '[（(]\s*(\d{1,3})\s*[）)]'))[1]
         <> (regexp_match(COALESCE(subject_requirement, ''), '[（(]\s*(\d{1,3})\s*[）)]'))[1]
  UNION ALL
  SELECT '6_quality', 'min_score 为空的行数', count(*)::text
    FROM public.major_scores WHERE min_score IS NULL
  UNION ALL
  SELECT '6_quality', 'province 取值', string_agg(DISTINCT COALESCE(province, '(NULL)'), ', ')
    FROM public.major_scores

  -- 7. group_code 跨年复用（同一代码在不同年份指向不同学校）
  UNION ALL
  SELECT '7_code', '跨年被 2 个及以上不同 school_name 使用的 group_code 数', count(*)::text
    FROM (
      SELECT group_code
        FROM public.admission_scores
       GROUP BY group_code
      HAVING count(DISTINCT school_name) > 1
    ) t
  UNION ALL
  SELECT '7_code', '示例：250301 的年份/学校', string_agg(year || ':' || school_name, ' | ' ORDER BY year)
    FROM public.admission_scores WHERE group_code = '250301'
  UNION ALL
  SELECT '7_code', '示例：117803 的年份/学校', string_agg(year || ':' || school_name, ' | ' ORDER BY year)
    FROM public.admission_scores WHERE group_code = '117803'

  -- 8. 专业分数线页（MajorScorePage）筛选枚举的 0 行组合
  UNION ALL
  SELECT '8_page', 'province=天津', count(*)::text
    FROM public.major_scores WHERE province = '天津'
  UNION ALL
  SELECT '8_page', 'province=宁夏', count(*)::text
    FROM public.major_scores WHERE province = '宁夏'
  UNION ALL
  SELECT '8_page', 'province=其他', count(*)::text
    FROM public.major_scores WHERE province = '其他'
  UNION ALL
  SELECT '8_page', 'batch=本科提前批', count(*)::text
    FROM public.major_scores WHERE batch = '本科提前批'
  UNION ALL
  SELECT '8_page', 'subject_requirement ilike %物理必选%', count(*)::text
    FROM public.major_scores WHERE subject_requirement ILIKE '%物理必选%'
  UNION ALL
  SELECT '8_page', 'subject_requirement ilike %必选物理%', count(*)::text
    FROM public.major_scores WHERE subject_requirement ILIKE '%必选物理%'
)
SELECT section, item, value
FROM metrics
ORDER BY section, item;
