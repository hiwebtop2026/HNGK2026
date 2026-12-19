-- ============================================================
-- 2023–2026 投档组 × 专业分 映射验证（单条只读 SELECT）
-- ============================================================
-- 用法：Supabase Dashboard → SQL Editor 整段执行。仅 SELECT（含 information_schema），
--       不写库、不改结构、不需要 service_role。
-- 输出：section / item / value，可直接与
--       data-governance/offline-group-mapping-report-2023-2026.md 对照。
-- 口径：宽松键 = school_base + campus + group_no；严格键 = 再叠加 subject_code（000/0/不限 归一为 0）。
--       subject_code 为唯一真源：数字码排序去重（45≡54→45），文本规则（物+化(2科必选) 等）显式映射为数字码。
--       不使用 group_code（跨年复用）。group_no 为空时不参与严格匹配；group_no 只做展示，跨年关联走 group_uid。
-- ============================================================

WITH adm_raw AS (
  SELECT
    year,
    group_code,
    group_name,
    school_name,
    group_number,
    score,
    btrim(COALESCE(batch_type, ''))            AS batch_type,
    btrim(COALESCE(subject_requirement, ''))   AS subj
  FROM public.admission_scores
  WHERE province = '海南'
    AND score IS NOT NULL
),
adm_b AS (
  SELECT * FROM adm_raw WHERE batch_type IN ('本科批', '本科普通批')
),
step1 AS (
  SELECT
    *,
    regexp_replace(COALESCE(group_name, school_name), '\(\d+\)\s*$', '') AS gbase,
    COALESCE(
      NULLIF(btrim(group_number), ''),
      (regexp_match(COALESCE(group_name, ''), '\((\d+)\)'))[1]
    ) AS gno_raw
  FROM adm_b
),
step2 AS (
  SELECT
    *,
    CASE
      WHEN gbase LIKE '%克拉玛依校区' THEN '中国石油大学'
      WHEN gbase ~ '[（(][^（）()]+[）)]$'
       AND (regexp_match(gbase, '[（(]([^（）()]+)[）)]$'))[1] IN
           ('沙河校区','宣城校区','盘锦校区','苏州校区','威海校区','珠海校区','荣昌校区',
            '克拉玛依校区','马来西亚分校','深圳','威海','北京','武汉','华东','保定')
        THEN regexp_replace(gbase, '[（(][^（）()]+[）)]$', '')
      ELSE gbase
    END AS sbase,
    CASE
      WHEN gbase LIKE '%克拉玛依校区' THEN '克拉玛依校区'
      WHEN gbase ~ '[（(][^（）()]+[）)]$'
       AND (regexp_match(gbase, '[（(]([^（）()]+)[）)]$'))[1] IN
           ('沙河校区','宣城校区','盘锦校区','苏州校区','威海校区','珠海校区','荣昌校区',
            '克拉玛依校区','马来西亚分校','深圳','威海','北京','武汉','华东','保定')
        THEN (regexp_match(gbase, '[（(]([^（）()]+)[）)]$'))[1]
      ELSE NULL
    END AS campus,
    CASE
      WHEN subj IN ('', '0', '000', '不限') THEN '0'
      WHEN subj ~ '^[0-9]+$'
        THEN (SELECT string_agg(d, '' ORDER BY d)
                FROM (SELECT DISTINCT unnest(string_to_array(subj, NULL)) AS d) q)
      WHEN subj = '物+化(2科必选)' THEN '45'
      WHEN subj = '物+化+生(3科必选)' THEN '456'
      WHEN subj = '史+政(2科必选)' THEN '78'
      WHEN subj LIKE '必选%' THEN
        CASE left(substr(subj, 3), 1)
          WHEN '物' THEN '4' WHEN '化' THEN '5' WHEN '生' THEN '6'
          WHEN '政' THEN '7' WHEN '史' THEN '8' WHEN '地' THEN '9' ELSE subj END
      ELSE subj
    END AS subj_n,
    CASE
      WHEN regexp_replace(COALESCE(gno_raw, ''), '[()]', '', 'g') ~ '^\d+$'
        THEN (regexp_replace(COALESCE(gno_raw, ''), '[()]', '', 'g'))::int::text
      ELSE regexp_replace(COALESCE(gno_raw, ''), '[()]', '', 'g')
    END AS gno
  FROM step1
),
grp AS (
  SELECT sbase, COALESCE(campus, '') AS campus, gno, year, subj_n, score, group_code, group_name
  FROM step2
),
g26 AS (SELECT DISTINCT sbase, campus, gno FROM grp WHERE year = 2026),
g25 AS (SELECT DISTINCT sbase, campus, gno FROM grp WHERE year = 2025),
g24 AS (SELECT DISTINCT sbase, campus, gno FROM grp WHERE year = 2024),
g23 AS (SELECT DISTINCT sbase, campus, gno FROM grp WHERE year = 2023),
s26 AS (SELECT DISTINCT sbase, campus, gno, subj_n FROM grp WHERE year = 2026),
s25 AS (SELECT DISTINCT sbase, campus, gno, subj_n FROM grp WHERE year = 2025),
strict25 AS (
  SELECT DISTINCT a.sbase, a.campus, a.gno
  FROM s26 a JOIN s25 b USING (sbase, campus, gno, subj_n)
),
maj AS (
  SELECT
    year,
    school_name,
    COALESCE(
      NULLIF((regexp_match(COALESCE(major_group, ''), '[（(]\s*(\d{1,3})\s*[）)]'))[1], ''),
      (regexp_match(COALESCE(subject_requirement, ''), '[（(]\s*(\d{1,3})\s*[）)]'))[1]
    ) AS gno_raw
  FROM public.major_scores
),
maj2 AS (
  SELECT year, school_name,
         CASE WHEN gno_raw ~ '^\d+$' THEN gno_raw::int::text ELSE NULL END AS gno
  FROM maj
),
maj_keys AS (SELECT DISTINCT year, school_name, gno FROM maj2 WHERE gno IS NOT NULL),
maj_schools AS (SELECT DISTINCT year, school_name FROM maj2),
cov AS (
  SELECT
    g26.sbase, g26.campus, g26.gno, y.year,
    CASE
      WHEN EXISTS (
        SELECT 1 FROM maj_keys m
         WHERE m.year = y.year
           AND m.gno = g26.gno
           AND m.school_name = g26.sbase || CASE WHEN g26.campus <> '' THEN '(' || g26.campus || ')' ELSE '' END
      ) THEN 'group'
      WHEN EXISTS (
        SELECT 1 FROM maj_schools m
         WHERE m.year = y.year
           AND (m.school_name = g26.sbase || CASE WHEN g26.campus <> '' THEN '(' || g26.campus || ')' ELSE '' END
                OR (g26.campus <> '' AND m.school_name = g26.sbase))
      ) THEN 'school'
      ELSE 'none'
    END AS lvl
  FROM g26
  CROSS JOIN (VALUES (2023), (2024), (2025)) AS y(year)
),
adm26_names AS (SELECT DISTINCT school_name FROM public.admission_scores WHERE year = 2026),
adm_all_names AS (SELECT DISTINCT school_name FROM public.admission_scores),
major_names AS (SELECT DISTINCT school_name FROM public.major_scores),
pair26 AS (
  SELECT DISTINCT sbase, campus FROM grp WHERE year = 2026 AND campus <> ''
),
detail AS (
  SELECT
    g26.sbase, g26.campus, g26.gno,
    MAX(CASE WHEN grp.year = 2026 THEN grp.group_code END)  AS code,
    MAX(CASE WHEN grp.year = 2026 THEN grp.group_name END)  AS gname,
    MAX(CASE WHEN grp.year = 2026 THEN grp.score END)       AS s26,
    MAX(CASE WHEN grp.year = 2025 THEN grp.score END)       AS s25,
    MAX(CASE WHEN grp.year = 2024 THEN grp.score END)       AS s24,
    MAX(CASE WHEN grp.year = 2023 THEN grp.score END)       AS s23
  FROM g26
  LEFT JOIN grp
    ON grp.sbase = g26.sbase AND grp.campus = g26.campus AND grp.gno = g26.gno
  WHERE g26.campus <> ''
  GROUP BY g26.sbase, g26.campus, g26.gno
),
metrics AS (
  -- 1) 总体映射
  SELECT 'map' AS section, '2026 在招组（宽松键去重）' AS item,
         count(*)::text AS value FROM g26
  UNION ALL
  SELECT 'map', '能映射到 2025 同组', count(*)::text
    FROM g26 JOIN g25 USING (sbase, campus, gno)
  UNION ALL
  SELECT 'map', '能映射到 2024 同组', count(*)::text
    FROM g26 JOIN g24 USING (sbase, campus, gno)
  UNION ALL
  SELECT 'map', '能映射到 2023 同组', count(*)::text
    FROM g26 JOIN g23 USING (sbase, campus, gno)
  UNION ALL
  SELECT 'map', '四年连续（2023+2024+2025+2026）', count(*)::text
    FROM g26
    JOIN g25 USING (sbase, campus, gno)
    JOIN g24 USING (sbase, campus, gno)
    JOIN g23 USING (sbase, campus, gno)
  UNION ALL
  SELECT 'map', '三年内无任何对应组', count(*)::text
    FROM g26
   WHERE NOT EXISTS (SELECT 1 FROM g25 x WHERE x.sbase=g26.sbase AND x.campus=g26.campus AND x.gno=g26.gno)
     AND NOT EXISTS (SELECT 1 FROM g24 x WHERE x.sbase=g26.sbase AND x.campus=g26.campus AND x.gno=g26.gno)
     AND NOT EXISTS (SELECT 1 FROM g23 x WHERE x.sbase=g26.sbase AND x.campus=g26.campus AND x.gno=g26.gno)
  UNION ALL
  SELECT 'map', '2025 能映射但选科要求不同', count(*)::text
    FROM (
      SELECT g26.sbase, g26.campus, g26.gno
        FROM g26 JOIN g25 USING (sbase, campus, gno)
      EXCEPT
      SELECT sbase, campus, gno FROM strict25
    ) d
  UNION ALL
  SELECT 'map', '严格键（含选科）命中 2025', count(*)::text
    FROM strict25

  -- 2) 同键同年多值冲突
  UNION ALL
  SELECT 'collision', '同键同年出现多个不同分数的键数', count(*)::text
    FROM (
      SELECT sbase, campus, gno, year
        FROM grp
       GROUP BY sbase, campus, gno, year
      HAVING count(DISTINCT score) > 1
    ) t
  UNION ALL
  SELECT 'collision',
         '示例：青岛大学 2025 分数', string_agg(DISTINCT score::text, ' / ')
    FROM grp
   WHERE year = 2025 AND sbase = '青岛大学' AND gno = ''

  -- 3) group_no 缺失（不参与严格匹配）
  UNION ALL
  SELECT 'group_no', year::text || ' 年 group_no 为空的行数', count(*)::text
    FROM grp WHERE gno = '' AND year IN (2023, 2024, 2025)
   GROUP BY year

  -- 4) 校区组
  UNION ALL
  SELECT 'campus', '2026 校区组数', count(*)::text FROM detail
  UNION ALL
  SELECT 'campus', '2026 校区校名数（school_base+campus）', count(*)::text FROM pair26
  UNION ALL
  SELECT 'campus', '2026 母体校数', count(DISTINCT sbase)::text FROM pair26
  UNION ALL
  SELECT 'campus', '校区组中三年历史全无', count(*)::text
    FROM detail WHERE s25 IS NULL AND s24 IS NULL AND s23 IS NULL

  -- 5) 校区组明细（每行一个组，value 为各年分数）
  UNION ALL
  SELECT 'detail',
         sbase || ' | ' || campus || ' | ' || gno || ' | ' || COALESCE(code, '')
              || ' | ' || COALESCE(gname, ''),
         '2026=' || COALESCE(s26::text, '—')
         || ';2025=' || COALESCE(s25::text, '—')
         || ';2024=' || COALESCE(s24::text, '—')
         || ';2023=' || COALESCE(s23::text, '—')
    FROM detail

  -- 6) 专业分覆盖门（R2）：校级（school_name）
  UNION ALL
  SELECT 'major_cov', '校级命中（school_name 含校名）', count(*)::text
    FROM g26
   WHERE EXISTS (
     SELECT 1 FROM public.major_scores m
      WHERE m.school_name = g26.sbase || CASE WHEN g26.campus <> '' THEN '(' || g26.campus || ')' ELSE '' END
         OR position(g26.sbase || CASE WHEN g26.campus <> '' THEN '(' || g26.campus || ')' ELSE '' END
                     IN m.school_name) > 0
   )
  UNION ALL
  SELECT 'major_cov', 'L3 母体校回退可补回（仅校区组）', count(*)::text
    FROM g26
   WHERE g26.campus <> ''
     AND NOT EXISTS (
       SELECT 1 FROM public.major_scores m
        WHERE m.school_name = g26.sbase || '(' || g26.campus || ')'
           OR position(g26.sbase || '(' || g26.campus || ')' IN m.school_name) > 0
     )
     AND EXISTS (
       SELECT 1 FROM public.major_scores m
        WHERE m.school_name = g26.sbase OR position(g26.sbase IN m.school_name) > 0
     )
  UNION ALL
  SELECT 'major_cov', 'L5 无任何专业数据', count(*)::text
    FROM g26
   WHERE NOT EXISTS (
       SELECT 1 FROM public.major_scores m
        WHERE m.school_name = g26.sbase || CASE WHEN g26.campus <> '' THEN '(' || g26.campus || ')' ELSE '' END
           OR position(g26.sbase || CASE WHEN g26.campus <> '' THEN '(' || g26.campus || ')' ELSE '' END
                       IN m.school_name) > 0
     )
     AND NOT (
       g26.campus <> ''
       AND EXISTS (
         SELECT 1 FROM public.major_scores m
          WHERE m.school_name = g26.sbase OR position(g26.sbase IN m.school_name) > 0
       )
     )

  -- 6b) 组级覆盖（只有 2023 有组号；2024/2025 应为 0/≈0）
  UNION ALL
  SELECT 'major_group_cov', year::text || ' 组级命中', count(*)::text
    FROM cov WHERE lvl = 'group' GROUP BY year
  UNION ALL
  SELECT 'major_group_cov', year::text || ' 仅校级', count(*)::text
    FROM cov WHERE lvl = 'school' GROUP BY year
  UNION ALL
  SELECT 'major_group_cov', year::text || ' 无专业数据', count(*)::text
    FROM cov WHERE lvl = 'none' GROUP BY year
  UNION ALL
  SELECT 'major_group_cov', '2023 可解析组号行数', count(*)::text
    FROM maj2 WHERE year = 2023 AND gno IS NOT NULL
  UNION ALL
  SELECT 'major_group_cov', '2024 可解析组号行数', count(*)::text
    FROM maj2 WHERE year = 2024 AND gno IS NOT NULL
  UNION ALL
  SELECT 'major_group_cov', '2025 可解析组号行数', count(*)::text
    FROM maj2 WHERE year = 2025 AND gno IS NOT NULL
  UNION ALL
  SELECT 'major_group_cov', '2025 major_group 非空行数', count(*)::text
    FROM public.major_scores WHERE year = 2025 AND COALESCE(major_group, '') <> ''

  -- 6c) 两个分母口径（A=2026 在招，B=四年在招）
  UNION ALL
  SELECT 'denominator', 'A 分母：2026 在招院校数', count(*)::text FROM adm26_names
  UNION ALL
  SELECT 'denominator', 'A 并集：2026 在招 ∪ 专业分院校', count(*)::text
    FROM (SELECT school_name FROM adm26_names UNION SELECT school_name FROM major_names) u
  UNION ALL
  SELECT 'denominator', 'A 缺专业分院校数（含并集口径）', count(*)::text
    FROM adm26_names a
   WHERE NOT EXISTS (
     SELECT 1 FROM major_names m
      WHERE m.school_name = a.school_name OR position(a.school_name IN m.school_name) > 0
   )
  UNION ALL
  SELECT 'denominator', 'B 分母：四年在招院校数', count(*)::text FROM adm_all_names
  UNION ALL
  SELECT 'denominator', 'B 缺专业分院校数', count(*)::text
    FROM adm_all_names a
   WHERE NOT EXISTS (
     SELECT 1 FROM major_names m
      WHERE m.school_name = a.school_name OR position(a.school_name IN m.school_name) > 0
   )

  -- 6d) 选科编码双轨（45/54）与组号分带
  UNION ALL
  SELECT 'subject_code', '投档表文本型选科规则行数（已归一为数字码）', count(*)::text
    FROM grp WHERE subj_n !~ '^[0-9]+$'
  UNION ALL
  SELECT 'subject_code', '2026 同时出现 45 与 54 的校数（归一后应为 0）', count(*)::text
    FROM (SELECT sbase FROM grp WHERE year = 2026 AND subj_n IN ('45', '54')
           GROUP BY sbase HAVING count(DISTINCT subj_n) > 1) t
  UNION ALL
  SELECT 'subject_code', '2026 组号 >=80 的组数（跨年只在同带内匹配）', count(*)::text
    FROM g26 WHERE gno ~ '^[0-9]+$' AND gno::int >= 80
  UNION ALL
  SELECT 'subject_code', '2026 组号 <80 的组数', count(*)::text
    FROM g26 WHERE gno ~ '^[0-9]+$' AND gno::int < 80

  -- 7) 表结构核实
  UNION ALL
  SELECT 'schema', 'admission_scores 存在 avg_score 列（0=缺失）', count(*)::text
    FROM information_schema.columns
   WHERE table_schema = 'public' AND table_name = 'admission_scores' AND column_name = 'avg_score'
  UNION ALL
  SELECT 'schema', 'major_scores 缺失的期望列',
         string_agg(c, ', ' ORDER BY c)
    FROM (VALUES ('school_code'), ('avg_score'), ('batch_line'), ('batch_line_diff'), ('source')) v(c)
   WHERE NOT EXISTS (
     SELECT 1 FROM information_schema.columns ic
      WHERE ic.table_schema = 'public' AND ic.table_name = 'major_scores' AND ic.column_name = v.c
   )
  UNION ALL
  SELECT 'schema', 'major_scores 最新年份（reference_year）', max(year)::text
    FROM public.major_scores
  UNION ALL
  SELECT 'schema', 'major_scores 行数', count(*)::text
    FROM public.major_scores
)
SELECT section, item, value
FROM metrics
ORDER BY section, item;
