-- ============================================================================
-- HNGK2026 数据核对 · 只读诊断脚本
-- 用途：复现《数据核对与补齐优化方案》中的全部数字
-- 安全：本文件只包含 SELECT / WITH，不含任何 DDL/DML，可在 SQL Editor 反复执行
-- 前置：Supabase SQL Editor，或 psql（只读账号亦可，全部为表读取）
-- 校验：已用 pglast v7.13（libpg_query，PostgreSQL 官方解析器）解析全文，
--       15 条语句全部通过；regexp_replace 参数个数 ∈ {3,4}、replace = 3、
--       Q8 的 UNION ALL 两分支列数均为 3（详见交付说明）。
-- 数据：本脚本未在库内执行（无 service_role/直连凭据）；文中数字由等价的只读
--       REST 全量拉取（10,911 + 17,575 行）后本地聚合核对，SQL 与之一一对应。
-- 说明：所有“组号”解析统一使用生产同款规则：
--       substring(coalesce(nullif(major_group,''), subject_requirement)
--                 from '[（(]\s*0*(\d{1,3})\s*[）)]')
--       即「专业组（02）」「(02)」「专业组（01） - 必选物理」→ 2 / 2 / 1
-- ============================================================================


-- ----------------------------------------------------------------------------
-- Q1. admission_scores 分年份：行数、院校数、组数、关键字段空值
-- 预期：2023 2966 / 2024 2422 / 2025 2565 / 2026 2958；院校并集 998
-- ----------------------------------------------------------------------------
SELECT year,
       count(*)                                                AS rows,
       count(DISTINCT school_name)                             AS schools,
       count(DISTINCT (school_name, group_number))              AS school_groups,
       count(*) FILTER (WHERE coalesce(subject_requirement,'') = '') AS empty_subject,
       count(*) FILTER (WHERE coalesce(batch_type,'') = '')          AS empty_batch,
       count(*) FILTER (WHERE coalesce(school_code,'') = '')         AS empty_school_code,
       count(*) FILTER (WHERE score IS NULL)                         AS null_score
FROM admission_scores
GROUP BY year
ORDER BY year;


-- Q1b. 字段是否存在（列清单，确认专业组/选科/批次字段齐全）
SELECT column_name, data_type, is_nullable
FROM information_schema.columns
WHERE table_schema = 'public' AND table_name = 'admission_scores'
ORDER BY ordinal_position;


-- ----------------------------------------------------------------------------
-- Q2. major_scores 分年份：行数、院校数、组号可得性、空分
-- 预期：2023 5687 / 2024 5770 / 2025 6118；major_group 空值率 81.9%
-- ----------------------------------------------------------------------------
SELECT year,
       count(*)                                                     AS rows,
       count(DISTINCT school_name)                                  AS schools,
       count(*) FILTER (WHERE coalesce(major_group,'') <> '')        AS with_major_group,
       count(*) FILTER (WHERE min_score IS NULL)                     AS null_min_score,
       count(*) FILTER (WHERE coalesce(subject_requirement,'') = '') AS empty_subject
FROM major_scores
GROUP BY year
ORDER BY year;


-- ----------------------------------------------------------------------------
-- Q3. 各年「可解析出组号」的行数与（校,组）数 —— 本方案的核心事实
-- 预期：2023 约 5631 行 / 1778 组；2024 = 0；2025 约 25 行 / 15 组
-- 结论：2024、2025 专业分没有组维度，组级匹配只能落在 2023
-- ----------------------------------------------------------------------------
WITH g AS (
  SELECT year, school_name,
         substring(coalesce(nullif(major_group,''), subject_requirement)
                   from '[（(]\s*0*(\d{1,3})\s*[）)]') AS grp
  FROM major_scores
)
SELECT year,
       count(*) FILTER (WHERE grp IS NOT NULL)                                AS rows_with_group,
       count(DISTINCT (school_name, grp)) FILTER (WHERE grp IS NOT NULL)      AS school_groups,
       count(DISTINCT school_name) FILTER (WHERE grp IS NOT NULL)             AS schools
FROM g
GROUP BY year
ORDER BY year;


-- ----------------------------------------------------------------------------
-- Q4. 2026 在招专业组 × 各年专业分的命中分类（宽松校名归一化）
-- 归一化：全角括号转半角 → 去空白 → 去末尾括号片段 → 去「校区/分校」后缀
-- 离线结果（按行计，对照 2023）：1,284 / 831 / 843，合计 2,958；
-- 已知结论 1,289 / 825 / 844 与之差 ≤7 组（差异来自归一化细节）。
-- 说明：这就是已知结论里「1,289 / 825 / 844」的真实口径——它来自 2023 专业分，
--       不是 2025。把 Q4 的 yr 改成 2025 即可看到组级命中骤降到 1 组。
-- ----------------------------------------------------------------------------
WITH y AS (SELECT 2023 AS yr),                       -- ← 改这里：2023 / 2024 / 2025
g26 AS (
  SELECT regexp_replace(
           regexp_replace(
             replace(replace(regexp_replace(school_name,'\s','','g'),'（','('),'）',')'),
             '\([^()]*\)$',''),
           '(校区|分校)$','')                                         AS skey,
         substring(group_number from '0*(\d{1,3})')                    AS grp
  FROM admission_scores, y
  WHERE year = 2026
),
maj AS (
  SELECT regexp_replace(
           regexp_replace(
             replace(replace(regexp_replace(school_name,'\s','','g'),'（','('),'）',')'),
             '\([^()]*\)$',''),
           '(校区|分校)$','')                                         AS skey,
         substring(coalesce(nullif(major_group,''), subject_requirement)
                   from '[（(]\s*0*(\d{1,3})\s*[）)]')                  AS grp
  FROM major_scores, y
  WHERE year = y.yr
),
sch AS (SELECT DISTINCT skey FROM maj),
grp_keys AS (SELECT DISTINCT skey, grp FROM maj WHERE grp IS NOT NULL)
SELECT count(*) FILTER (WHERE gk.grp IS NOT NULL)                          AS exact_hit,
       count(*) FILTER (WHERE gk.grp IS NULL AND sch.skey IS NOT NULL)     AS school_only,
       count(*) FILTER (WHERE sch.skey IS NULL)                            AS no_data,
       count(*)                                                            AS total
FROM g26
LEFT JOIN sch ON sch.skey = g26.skey
LEFT JOIN grp_keys gk ON gk.skey = g26.skey AND gk.grp = g26.grp;


-- ----------------------------------------------------------------------------
-- Q5. 2026 校 × 专业分年份覆盖（院校层缺口）
-- 预期：937 校中 620 有数据、317 无；321 校无 2025；仅 2023/2024 的 4 校
-- ----------------------------------------------------------------------------
WITH s26 AS (SELECT DISTINCT school_name FROM admission_scores WHERE year = 2026),
yrs AS (SELECT school_name, array_agg(DISTINCT year ORDER BY year) AS ys
        FROM major_scores GROUP BY school_name)
SELECT CASE WHEN yrs.ys IS NULL THEN '无任何专业分'
            ELSE array_to_string(yrs.ys, ',') END AS year_pattern,
       count(*) AS schools
FROM s26 LEFT JOIN yrs USING (school_name)
GROUP BY 1
ORDER BY 2 DESC;


-- ----------------------------------------------------------------------------
-- Q6. 2026 组级缺口：无 2025 专业分的院校（按影响组数排序 top 20）
-- 预期 top：山东第一医科大学 12、海南医科大学 11、桂林医科大学 11、南阳理工学院 10
-- ----------------------------------------------------------------------------
WITH s26 AS (
  SELECT school_name, count(*) AS groups_2026
  FROM admission_scores WHERE year = 2026 GROUP BY school_name
), s25 AS (SELECT DISTINCT school_name FROM major_scores WHERE year = 2025)
SELECT a.school_name, a.groups_2026
FROM s26 a LEFT JOIN s25 b USING (school_name)
WHERE b.school_name IS NULL
ORDER BY a.groups_2026 DESC, a.school_name
LIMIT 20;


-- Q6b. 只有 2023/2024 专业分、没有 2025 的 2026 在招院校
WITH s26 AS (SELECT DISTINCT school_name FROM admission_scores WHERE year = 2026),
yrs AS (SELECT school_name, array_agg(DISTINCT year) AS ys FROM major_scores GROUP BY school_name)
SELECT s26.school_name, yrs.ys
FROM s26 JOIN yrs USING (school_name)
WHERE NOT (2025 = ANY (yrs.ys))
ORDER BY s26.school_name;


-- ----------------------------------------------------------------------------
-- Q7. 校名差异：2026 校名中在 major_scores 无同名者（别名/缺口候选）
-- 预期 317 条；这 317 条同时就是「零专业分行」院校，说明校名写法没有掩盖数据
-- ----------------------------------------------------------------------------
SELECT a.school_name
FROM (SELECT DISTINCT school_name FROM admission_scores WHERE year = 2026) a
LEFT JOIN (SELECT DISTINCT school_name FROM major_scores) m USING (school_name)
WHERE m.school_name IS NULL
ORDER BY 1;


-- Q7b. major_scores 独有旧校名（更名/转设前身，别名表第一手来源）
-- 预期 45 条 / 450 行，如 福建工程学院、河北中医学院、泸州医学院
SELECT m.school_name,
       count(*)                                        AS rows,
       array_agg(DISTINCT m.year ORDER BY m.year)       AS years,
       min(m.min_score)                                 AS min_score
FROM major_scores m
WHERE NOT EXISTS (SELECT 1 FROM admission_scores a WHERE a.school_name = m.school_name)
GROUP BY m.school_name
ORDER BY rows DESC;


-- ----------------------------------------------------------------------------
-- Q8. 唯一键体检：重复行 / 空分行
-- 预期：(校,年,专业) 有 441 组重复、1001 行；再加 min_score 后仅 7 组（均空分）
-- ----------------------------------------------------------------------------
SELECT 'school+year+major' AS key_desc, count(*) AS dup_groups, sum(c) AS dup_rows
FROM (SELECT count(*) c FROM major_scores GROUP BY school_name, year, major_name HAVING count(*) > 1) t
UNION ALL
SELECT 'school+year+major+score', count(*), sum(c)
FROM (SELECT count(*) c FROM major_scores GROUP BY school_name, year, major_name, min_score HAVING count(*) > 1) t;


-- ----------------------------------------------------------------------------
-- Q9. 组号稳定性：2026 与 2025 同校同组线的年度差（用于方案 B 的校正系数）
-- 预期：n≈1934，median≈-3，p25≈-16，p75≈+12，|Δ|≤10 仅约 38%
-- ----------------------------------------------------------------------------
WITH a26 AS (
  SELECT school_name, substring(group_number from '0*(\d{1,3})') AS g, score
  FROM admission_scores WHERE year = 2026
), a25 AS (
  SELECT school_name, substring(group_number from '0*(\d{1,3})') AS g, score
  FROM admission_scores WHERE year = 2025
)
SELECT count(*)                                                           AS matched_groups,
       round(avg(a26.score - a25.score)::numeric, 1)                       AS mean_delta,
       percentile_cont(0.5)  WITHIN GROUP (ORDER BY a26.score - a25.score) AS median_delta,
       percentile_cont(0.25) WITHIN GROUP (ORDER BY a26.score - a25.score) AS p25_delta,
       percentile_cont(0.75) WITHIN GROUP (ORDER BY a26.score - a25.score) AS p75_delta,
       min(a26.score - a25.score)                                          AS min_delta,
       max(a26.score - a25.score)                                          AS max_delta,
       round(100.0 * count(*) FILTER (WHERE abs(a26.score - a25.score) <= 10) / count(*), 1) AS pct_within_10
FROM a26 JOIN a25 USING (school_name, g);


-- ----------------------------------------------------------------------------
-- Q10. 2025 专业分选科要求文本分布（组号回填映射的输入）
-- 预期：25 种写法，「物+化(2科必选)」3276 行为主体
-- 说明：把这张表与 subject_requirements.code 做映射后即可回填组号；
--       离线测算结果：唯一可定 72.5% / 歧义 20.0% / 无对应 7.6%（见方案 C）
-- ----------------------------------------------------------------------------
SELECT subject_requirement, count(*) AS n,
       count(DISTINCT school_name) AS schools
FROM major_scores
WHERE year = 2025
GROUP BY subject_requirement
ORDER BY n DESC;


-- ----------------------------------------------------------------------------
-- Q11. 组号/组码一致性 + 2026 缺失 school_code 的规模
-- 预期：2023/2024/2025 各有 40/39/39 行 group_code 末两位 != group_number；
--       2026 行 2958 全部 school_code 为空
-- ----------------------------------------------------------------------------
SELECT year,
       count(*) FILTER (
         WHERE coalesce(school_code,'') <> ''
           AND substring(group_code from '..$') <> lpad(substring(group_number from '0*(\d{1,3})'), 2, '0')
       )                                              AS group_code_mismatch,
       count(*) FILTER (WHERE coalesce(school_code,'') = '') AS empty_school_code,
       count(*)                                       AS rows
FROM admission_scores
GROUP BY year
ORDER BY year;


-- ----------------------------------------------------------------------------
-- Q12. 空筛选项体检（专业分页 / 分析页下拉框的取值源）
-- ----------------------------------------------------------------------------
SELECT 'major_scores.subject_requirement' AS field, subject_requirement AS value, count(*) AS n
FROM major_scores GROUP BY 1,2 ORDER BY n DESC LIMIT 20;
