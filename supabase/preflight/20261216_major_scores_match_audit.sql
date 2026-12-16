-- ============================================================
-- 只读诊断：major_scores ↔ admission_scores 匹配链路体检
-- 用途：排查「数据库已导入 2023–2025 专业分数，但前端专业分数线/专业推荐匹配不到」
-- 约束：本文件只包含 SELECT，不含任何 DDL/DML，可在 Supabase SQL Editor 整段执行。
-- 输出：三列 (section, metric, value)，从数据层 → 查询层 → 匹配层顺序阅读。
-- ============================================================
WITH latest_year AS (
  SELECT max(year) AS y
  FROM public.admission_scores
  WHERE province = '海南'
),
-- 最新一年「在招专业组」（口径与前端 supabaseDataLoader 的批次归一保持一致）
adm_groups AS (
  SELECT DISTINCT
         a.school_name,
         a.group_name,
         -- 前端 volunteerUtils.extractSchoolName：去掉结尾的 (数字)
         btrim(regexp_replace(a.group_name, '\(\d+\)$', '')) AS fe_school_name,
         -- 前端 parseGroupNumber 的入参：优先 group_number，其次 group_name 尾部括号
         COALESCE(NULLIF(btrim(a.group_number), ''), substring(a.group_name from '\(\d+\)')) AS group_token
  FROM public.admission_scores a
  CROSS JOIN latest_year ly
  WHERE a.province = '海南'
    AND a.year = ly.y
    AND btrim(COALESCE(a.batch_type, '')) IN ('本科批', '本科普通批')
),
-- 专业分数表 + 解析出的专业组号（major_group 优先，其次 subject_requirement 的「专业组（xx）」前缀）
maj_grp AS (
  SELECT m.school_name,
         m.major_name,
         m.year,
         m.min_score,
         m.major_group,
         m.subject_requirement,
         NULLIF(
           regexp_replace(
             COALESCE(
               substring(COALESCE(m.major_group, '') from '[（(]\s*(\d{1,3})\s*[）)]'),
               substring(COALESCE(m.subject_requirement, '') from '[（(]\s*(\d{1,3})\s*[）)]')
             ),
             '[^0-9]', '', 'g'
           ),
           ''
         )::int AS group_no
  FROM public.major_scores m
  WHERE m.province = '海南'
),
grp_stat AS (
  SELECT g.school_name,
         g.group_name,
         g.fe_school_name,
         (SELECT count(*) FROM maj_grp mg
           WHERE mg.school_name ILIKE '%' || g.fe_school_name || '%') AS school_rows,
         (SELECT count(*) FROM maj_grp mg
           WHERE mg.school_name ILIKE '%' || g.fe_school_name || '%'
             AND mg.group_no IS NOT NULL
             AND mg.group_no = NULLIF(regexp_replace(COALESCE(g.group_token, ''), '[^0-9]', '', 'g'), '')::int
         ) AS group_rows,
         EXISTS (SELECT 1 FROM maj_grp mg
                  WHERE mg.school_name = g.fe_school_name) AS has_exact_school
  FROM adm_groups g
)
-- ------------------------------------------------------------
-- 1. 数据层：表/列/年份/省份/批次的实际入库形态
-- ------------------------------------------------------------
SELECT '1.数据层' AS section, 'major_scores 总行数' AS metric,
       (SELECT count(*)::text FROM public.major_scores) AS value
UNION ALL SELECT '1.数据层', '其中 2023 年行数',
       (SELECT count(*)::text FROM public.major_scores WHERE year = 2023)
UNION ALL SELECT '1.数据层', '其中 2024 年行数',
       (SELECT count(*)::text FROM public.major_scores WHERE year = 2024)
UNION ALL SELECT '1.数据层', '其中 2025 年行数',
       (SELECT count(*)::text FROM public.major_scores WHERE year = 2025)
UNION ALL SELECT '1.数据层', '不同院校数（school_name distinct）',
       (SELECT count(DISTINCT school_name)::text FROM public.major_scores)
UNION ALL SELECT '1.数据层', '不同专业名数（major_name distinct）',
       (SELECT count(DISTINCT major_name)::text FROM public.major_scores)
UNION ALL SELECT '1.数据层', 'province 分布（省份=行数）',
       (SELECT COALESCE(string_agg(province || '=' || c, '，' ORDER BY c DESC), '无')
          FROM (SELECT COALESCE(province, '(NULL)') AS province, count(*)::text AS c
                  FROM public.major_scores GROUP BY 1) t)
UNION ALL SELECT '1.数据层', 'batch 分布（批次=行数）',
       (SELECT COALESCE(string_agg(batch || '=' || c, '，' ORDER BY c DESC), '无')
          FROM (SELECT COALESCE(batch, '(NULL)') AS batch, count(*)::text AS c
                  FROM public.major_scores GROUP BY 1) t)
UNION ALL SELECT '1.数据层', 'min_score 为空的行数（前端会直接丢弃）',
       (SELECT count(*)::text FROM public.major_scores WHERE min_score IS NULL)
UNION ALL SELECT '1.数据层', 'major_group 为空的行数（组号只能靠 subject_requirement 兜底）',
       (SELECT count(*)::text FROM public.major_scores WHERE major_group IS NULL OR btrim(major_group) = '')
UNION ALL SELECT '1.数据层', '可解析出专业组号的行数（占全量比例）',
       (SELECT count(*)::text || '（' ||
               round(100.0 * count(*) / NULLIF((SELECT count(*) FROM public.major_scores), 0), 1)::text || '%）'
          FROM maj_grp WHERE group_no IS NOT NULL)
UNION ALL SELECT '1.数据层', '有无院校/专业代码列（school_id/major_id/major_code）',
       (SELECT COALESCE(string_agg(column_name, '，'), '均不存在')
          FROM information_schema.columns
         WHERE table_schema = 'public' AND table_name = 'major_scores'
           AND column_name IN ('school_id', 'school_code', 'major_id', 'major_code'))
-- ------------------------------------------------------------
-- 2. 查询层：前端下拉/过滤条件在库里的实际命中数（0 行即页面空白）
-- ------------------------------------------------------------
UNION ALL SELECT '2.查询层', '专业分数线页默认条件：year=2025',
       (SELECT count(*)::text FROM public.major_scores WHERE year = 2025)
UNION ALL SELECT '2.查询层', '附加 province=海南 后',
       (SELECT count(*)::text FROM public.major_scores WHERE year = 2025 AND province = '海南')
UNION ALL SELECT '2.查询层', '附加 batch=本科批 后',
       (SELECT count(*)::text FROM public.major_scores WHERE year = 2025 AND batch = '本科批')
UNION ALL SELECT '2.查询层', '选科下拉值「必选物理」（库内真实写法）',
       (SELECT count(*)::text FROM public.major_scores WHERE subject_requirement ILIKE '%必选物理%')
UNION ALL SELECT '2.查询层', '选科下拉值「物理必选」（前端旧选项，预期 0）',
       (SELECT count(*)::text FROM public.major_scores WHERE subject_requirement ILIKE '%物理必选%')
UNION ALL SELECT '2.查询层', '批次下拉值「本科提前批」（预期 0）',
       (SELECT count(*)::text FROM public.major_scores WHERE batch = '本科提前批')
UNION ALL SELECT '2.查询层', '省份下拉值「天津 / 宁夏 / 其他」（预期 0）',
       (SELECT count(*)::text FROM public.major_scores WHERE province IN ('天津', '宁夏', '其他'))
UNION ALL SELECT '2.查询层', 'ilike 跨校命中示例：school_name 含「北京大学」',
       (SELECT count(*)::text || ' 行 / ' || count(DISTINCT school_name)::text || ' 所院校'
          FROM public.major_scores WHERE school_name ILIKE '%北京大学%')
UNION ALL SELECT '2.查询层', '其中同名院校「北京大学」精确行数',
       (SELECT count(*)::text FROM public.major_scores WHERE school_name = '北京大学')
-- ------------------------------------------------------------
-- 3. 匹配层：最新一年在招专业组能否落到分专业数据（前端 filterSchoolsAsync 口径）
-- ------------------------------------------------------------
UNION ALL SELECT '3.匹配层', '最新投档年在招专业组数（province=海南，本科批/本科普通批）',
       (SELECT count(*)::text FROM grp_stat)
UNION ALL SELECT '3.匹配层', 'A 无任何分专业数据（学校名 ilike 命中 0 行）→ 前端显示「暂无分专业数据」',
       (SELECT count(*)::text || '（' || round(100.0 * count(*) / NULLIF((SELECT count(*) FROM grp_stat), 0), 1)::text || '%）'
          FROM grp_stat WHERE school_rows = 0)
UNION ALL SELECT '3.匹配层', 'B 有数据但专业组号对不上（退化为全校专业，可能与所报专业组不符）',
       (SELECT count(*)::text || '（' || round(100.0 * count(*) / NULLIF((SELECT count(*) FROM grp_stat), 0), 1)::text || '%）'
          FROM grp_stat WHERE school_rows > 0 AND group_rows = 0)
UNION ALL SELECT '3.匹配层', 'C 专业组号精确命中',
       (SELECT count(*)::text || '（' || round(100.0 * count(*) / NULLIF((SELECT count(*) FROM grp_stat), 0), 1)::text || '%）'
          FROM grp_stat WHERE group_rows > 0)
UNION ALL SELECT '3.匹配层', 'D 学校名 ilike 命中了多所院校（跨校串数据风险）',
       (SELECT count(*)::text FROM grp_stat g
         WHERE (SELECT count(DISTINCT mg.school_name) FROM maj_grp mg
                 WHERE mg.school_name ILIKE '%' || g.fe_school_name || '%') > 1)
UNION ALL SELECT '3.匹配层', 'admission_scores 有投档、major_scores 无同名院校的学校数',
       (SELECT count(*)::text
          FROM (SELECT DISTINCT school_name FROM public.admission_scores WHERE province = '海南') a
         WHERE NOT EXISTS (SELECT 1 FROM public.major_scores m WHERE m.school_name = a.school_name))
UNION ALL SELECT '3.匹配层', '上述缺数据院校中影响最大的 10 所（院校=最新年专业组数）',
       (SELECT COALESCE(string_agg(school_name || '=' || grp_cnt, '，' ORDER BY grp_cnt DESC), '无')
          FROM (SELECT g.school_name, count(*)::text AS grp_cnt
                  FROM grp_stat g
                 WHERE g.school_rows = 0
                 GROUP BY g.school_name
                 ORDER BY count(*) DESC
                 LIMIT 10) t)
UNION ALL SELECT '3.匹配层', '校区/括号后缀名对不上、但基名有数据的院校（admission 名=专业组数）',
       (SELECT COALESCE(string_agg(school_name || '=' || grp_cnt, '，' ORDER BY grp_cnt DESC), '无')
          FROM (SELECT g.school_name, count(*)::text AS grp_cnt
                  FROM grp_stat g
                 WHERE g.school_rows = 0
                   AND g.school_name <> g.fe_school_name
                   AND EXISTS (SELECT 1 FROM maj_grp mg
                                WHERE mg.school_name = regexp_replace(g.school_name, '[（(][^）)]*[）)]', '', 'g'))
                 GROUP BY g.school_name
                 ORDER BY count(*) DESC
                 LIMIT 10) t)
-- ------------------------------------------------------------
-- 4. 样例行：最新年某个在招专业组对应的分专业数据（按 need 关注 XXX 替换院校名）
-- ------------------------------------------------------------
UNION ALL SELECT '4.样例行', 'major_scores 最近 5 行（院校|年份|专业名|组|最低分|选科）',
       (SELECT COALESCE(string_agg(line, E'\n' ORDER BY line), '无')
          FROM (SELECT school_name || '|' || year::text || '|' || major_name || '|' ||
                       COALESCE(major_group, '(NULL)') || '|' ||
                       COALESCE(min_score::text, '(NULL)') || '|' ||
                       COALESCE(subject_requirement, '(NULL)') AS line
                  FROM public.major_scores
                 ORDER BY year DESC, school_name
                 LIMIT 5) t) -- 需要看某校时把上面 FROM 改成 WHERE school_name = '海南大学'
ORDER BY section, metric;
