-- ============================================================================
-- public.admission_scores 结构 / 数据质量 / 跨年匹配 只读验证（单条 SELECT）
-- ============================================================================
-- 用法：Supabase Dashboard → SQL Editor 整段执行（PG 15）。
-- 性质：只读。仅 SELECT + CTE，不建表、不写库、不改 RLS、不需要 service_role。
-- 输出：section / item / value 三列，按 section 排序，可直接与
--       data-governance/admission-scores-match-optimization-plan.md 的“实测值”对照。
--
-- 实测基准（2026-12-20 生产 SQL Editor 全量执行，快照 10,911 行；以本脚本输出为准）：
--   0_meta       10911；2023 2966 / 2024 2422 / 2025 2565 / 2026 2958；普通批 10259 / 本科批 549 / A段 92 / 提前 11 / 未知 0
--   1_uniqueness dup_year_group_code 0；dup_year_schoolkey_gno 115（extra 115）；dup_year_schoolname_gno 233；
--                跨批次同组 115；跨批次异分 0；全列重复 0
--   2_nulls      school_code_empty 3610（2026 2958）；group_number_empty 534；gno_underivable 537；非标准 118；
--                subject_empty 276；非数字选科 261；plan_count_null 8119（2025 2565 / 2026 2958）；2023 0 值 110 / >0 2677
--   3_source     6 位 10259；短码 115；HL 537（本科批 434，无组号 419）；HL 三年同分 121 / 可比 124；
--                专业组N 118（本科批 15）；普通批组级三年同分键 1（沈阳工程学院(01)=583×3）
--   4_campus     2026 含括号 49 行 / 18 校名；校区组 49；有 2025 分 21；有任何历史 24
--   5_key        distinct 7630；跨年复用 2327；复用且校名不同 1803；四年复用 156；前缀不一致 0；可回填 2958
--   6_loader     2026 2958；hit 2025 1943 / 2024 1789 / 2023 1904；四年 1538；同选科 1473；选科变 470；
--                abs(Δ)≥50 119；选科变且 abs≥50 65；更优候选 274；2025 被丢弃 443
--   7_nohist     703 = 654 + 49；1:1 可认领 456（2025 368 / 2024 56 / 2023 32）；无候选 198
--   8_gap2024    2024 键 2238；夹逼缺口 81；缺口校 79（校区口径；母体合并 80）
--   9_views      stats 3433 / 多行校 920 / 最多 10；changes 7245 / 重复码 1096
--
-- 口径提示（与前端不完全一致，勿当缺陷）：
--   gno_underivable=537 = 419（group_number 空且 group_name 无 (NN)，HL 家族）
--                       + 118（group_number='专业组（N）'，非纯数字也非末尾 (数字)）。
--   前端对后 118 行仍会以原字符串建键，但永远匹配不上标准 (NN)，故仍应视为不可组级匹配。
--   其中 103 行属本科批A段/提前批、15 行属本科批（HL），对普通批结论无影响。详见方案附录 C。
--
-- 归一约定（与前端 src/lib/schoolName.ts + src/utils/supabaseDataLoader.ts 对齐）：
--   gbase     group_name 去掉末尾“(NN)”后的院校（含校区）名
--   sres      前端实际使用的院校归属名：gbase 以 school_name 为前缀时取 gbase，否则取 school_name
--   school_key 前端匹配键用的归一院校名：去掉数字括号 + 全角括号转半角 + 去空格
--   gno       组号：group_number 数字归一；为空时从 group_name 末尾“(NN)”兜底
--   subj_code 选科集合码：数字码排序去重（54/45 → 45），文本规则显式映射，其余原样保留
--   is_ordinary_batch  batch_type ∈ ('本科批','本科普通批')，与前端归一映射一致
-- ============================================================================

WITH src AS (
    SELECT
        year,
        group_code,
        group_name,
        school_name,
        btrim(COALESCE(school_code, ''))          AS school_code,
        btrim(COALESCE(group_number, ''))         AS group_number_raw,
        btrim(COALESCE(subject_requirement, ''))  AS subj_raw,
        score,
        plan_count,
        admission_count,
        btrim(COALESCE(batch_type, ''))           AS batch_type
    FROM public.admission_scores
    WHERE province = '海南'
),
nrm AS (
    SELECT
        s.*,
        regexp_replace(s.group_name, '[（(]\s*\d{1,3}\s*[）)]\s*$', '') AS gbase,
        -- 组号：优先 group_number，其次 group_name 末尾 (NN)
        CASE
            WHEN s.group_number_raw ~ '^[（(]?\d{1,3}[）)]?$'
                 AND regexp_replace(s.group_number_raw, '[^0-9]', '', 'g') <> ''
                THEN (regexp_replace(s.group_number_raw, '[^0-9]', '', 'g'))::int::text
            WHEN (regexp_match(s.group_name, '[（(](\d{1,3})[）)]\s*$'))[1] IS NOT NULL
                THEN ((regexp_match(s.group_name, '[（(](\d{1,3})[）)]\s*$'))[1])::int::text
            ELSE ''
        END AS gno,
        -- 选科集合码（canonical）
        CASE
            WHEN s.subj_raw IN ('', '0', '000', '不限') THEN '0'
            WHEN s.subj_raw ~ '^\d+$' THEN
                (SELECT string_agg(d, '' ORDER BY d)
                   FROM (SELECT DISTINCT unnest(string_to_array(s.subj_raw, NULL)) AS d) u)
            WHEN s.subj_raw = '物+化(2科必选)'    THEN '45'
            WHEN s.subj_raw = '物+化+生(3科必选)' THEN '456'
            WHEN s.subj_raw = '史+政(2科必选)'    THEN '78'
            WHEN s.subj_raw = '化+生(2科必选)'    THEN '56'
            WHEN s.subj_raw = '必选物理'          THEN '4'
            WHEN s.subj_raw = '必选化学'          THEN '5'
            WHEN s.subj_raw = '必选生物'          THEN '6'
            WHEN s.subj_raw = '必选政治'          THEN '7'
            WHEN s.subj_raw = '必选历史'          THEN '8'
            WHEN s.subj_raw = '必选地理'          THEN '9'
            WHEN s.subj_raw = '物/化(2选1)'       THEN '45'
            WHEN s.subj_raw = '物/史/地(3选1)'    THEN '489'
            WHEN s.subj_raw = '化/生(2选1)'       THEN '56'
            ELSE s.subj_raw
        END AS subj_code,
        (s.batch_type IN ('本科批', '本科普通批')) AS is_ordinary_batch
    FROM src s
),
keyed AS (
    SELECT
        n.*,
        -- 前端 resolveAdmissionSchoolName 等价实现
        CASE
            WHEN n.gbase = '' THEN n.school_name
            WHEN regexp_replace(n.school_name, '[（(]\d+[）)]', '', 'g') = '' THEN n.gbase
            WHEN regexp_replace(n.gbase, '[（(]\d+[）)]', '', 'g')
                 LIKE regexp_replace(n.school_name, '[（(]\d+[）)]', '', 'g') || '%'
                THEN n.gbase
            ELSE n.school_name
        END AS sres
    FROM nrm n
),
final AS (
    SELECT
        k.*,
        replace(
            replace(
                replace(regexp_replace(k.sres, '[（(]\d+[）)]', '', 'g'), '（', '('),
                '）', ')'),
            ' ', ''
        ) AS school_key
    FROM keyed k
),
-- 普通批候选（前端实际会保留的行）
ord AS (
    SELECT * FROM final WHERE is_ordinary_batch AND score IS NOT NULL
),
-- 组级键（必须是校区感知 + 组号）
grp AS (
    SELECT * FROM ord WHERE gno <> ''
),
key_years AS (
    SELECT school_key, gno, year, max(score) AS score, min(subj_code) AS subj_code
    FROM grp
    GROUP BY school_key, gno, year
),
k26 AS (
    SELECT * FROM key_years WHERE year = 2026
),
-- 2026 无同键历史的组
nohist AS (
    SELECT k26.*
    FROM k26
    WHERE NOT EXISTS (
        SELECT 1 FROM key_years h
        WHERE h.school_key = k26.school_key AND h.gno = k26.gno AND h.year IN (2023, 2024, 2025)
    )
),
-- 2026 与 2025 同键对
pair25 AS (
    SELECT a.school_key, a.gno,
           a.score AS score_2026, b.score AS score_2025,
           a.subj_code AS subj_2026, b.subj_code AS subj_2025
    FROM key_years a
    JOIN key_years b ON b.school_key = a.school_key AND b.gno = a.gno AND b.year = 2025
    WHERE a.year = 2026
),
-- 2026 组相对 2025 的“唯一同选科候选”（用于评估同键绑定是否合理）
better_cand AS (
    SELECT p.school_key, p.gno
    FROM pair25 p
    WHERE p.subj_2026 <> p.subj_2025
      AND (
        SELECT count(*)
        FROM key_years c
        WHERE c.year = 2025 AND c.school_key = p.school_key
          AND c.gno <> p.gno AND c.subj_code = p.subj_2026
          AND abs(c.score - p.score_2026) <= 20
      ) = 1
),
-- 重排型：母体在 2023–2025 有数据，但 2026 该组号不存在
renum AS (
    SELECT nh.*
    FROM nohist nh
    WHERE EXISTS (
        SELECT 1 FROM key_years h
        WHERE h.school_key = nh.school_key AND h.year IN (2023, 2024, 2025)
    )
),
-- 重排型 1:1 候选（同校同选科、唯一、|Δ|≤20，按 2025→2024→2023 顺序）
renum_hit AS (
    SELECT r.school_key, r.gno,
           (SELECT max(c.year)
              FROM key_years c
             WHERE c.school_key = r.school_key AND c.gno <> r.gno
               AND c.subj_code = r.subj_code
               AND abs(c.score - r.score) <= 20
               AND c.year IN (2023, 2024, 2025)
               AND (
                 SELECT count(*) FROM key_years c2
                  WHERE c2.school_key = r.school_key AND c2.year = c.year
                    AND c2.gno <> r.gno AND c2.subj_code = r.subj_code
                    AND abs(c2.score - r.score) <= 20
               ) = 1
           ) AS hit_year
    FROM renum r
),
-- 2024 缺口：2023 与 2025 都有、2024 没有
hole2024 AS (
    SELECT a.school_key, a.gno
    FROM key_years a
    JOIN key_years b ON b.school_key = a.school_key AND b.gno = a.gno AND b.year = 2025
    WHERE a.year = 2023
      AND NOT EXISTS (
        SELECT 1 FROM key_years c
        WHERE c.school_key = a.school_key AND c.gno = a.gno AND c.year = 2024
      )
),
-- 统计视图（admission_score_stats）一校多行
stats_multi AS (
    SELECT school_name, count(*) AS row_cnt
    FROM public.admission_score_stats
    WHERE province = '海南'
    GROUP BY school_name
    HAVING count(*) > 1
)
SELECT * FROM (
    -- 0. 快照与总量 ---------------------------------------------------------
    SELECT '0_meta' AS section, 'rows_total' AS item, count(*)::text AS value FROM src
    UNION ALL SELECT '0_meta', 'rows_2023', count(*)::text FROM src WHERE year = 2023
    UNION ALL SELECT '0_meta', 'rows_2024', count(*)::text FROM src WHERE year = 2024
    UNION ALL SELECT '0_meta', 'rows_2025', count(*)::text FROM src WHERE year = 2025
    UNION ALL SELECT '0_meta', 'rows_2026', count(*)::text FROM src WHERE year = 2026
    UNION ALL SELECT '0_meta', 'province_distinct', count(DISTINCT province)::text FROM public.admission_scores
    UNION ALL SELECT '0_meta', 'batch_本科普通批', count(*)::text FROM src WHERE batch_type = '本科普通批'
    UNION ALL SELECT '0_meta', 'batch_本科批', count(*)::text FROM src WHERE batch_type = '本科批'
    UNION ALL SELECT '0_meta', 'batch_本科批A段', count(*)::text FROM src WHERE batch_type = '本科批A段'
    UNION ALL SELECT '0_meta', 'batch_本科提前批A段', count(*)::text FROM src WHERE batch_type = '本科提前批A段'
    UNION ALL SELECT '0_meta', 'batch_空值或未知', count(*)::text FROM src
        WHERE batch_type NOT IN ('本科普通批', '本科批', '本科批A段', '本科提前批A段')

    -- 1. 唯一性 ------------------------------------------------------------
    UNION ALL SELECT '1_uniqueness', 'dup_year_group_code',
        count(*)::text FROM (SELECT 1 FROM src GROUP BY year, group_code HAVING count(*) > 1) t
    UNION ALL SELECT '1_uniqueness', 'dup_year_schoolname_gno',
        count(*)::text FROM (
            SELECT 1 FROM final GROUP BY year, school_name, gno HAVING count(*) > 1
        ) t
    UNION ALL SELECT '1_uniqueness', 'dup_year_schoolkey_gno',
        count(*)::text FROM (
            SELECT 1 FROM final WHERE gno <> '' GROUP BY year, school_key, gno HAVING count(*) > 1
        ) t
    UNION ALL SELECT '1_uniqueness', 'dup_year_schoolkey_gno_rows_extra',
        COALESCE(sum(c - 1), 0)::text FROM (
            SELECT count(*) AS c FROM final WHERE gno <> '' GROUP BY year, school_key, gno HAVING count(*) > 1
        ) t
    UNION ALL SELECT '1_uniqueness', 'dup_exact_all_columns',
        COALESCE(sum(c - 1), 0)::text FROM (
            SELECT count(*) AS c FROM src
            GROUP BY year, group_code, group_name, school_name, school_code,
                     group_number_raw, subj_raw, score, plan_count, admission_count, batch_type
            HAVING count(*) > 1
        ) t
    UNION ALL SELECT '1_uniqueness', 'dup_across_batches_same_group',
        count(*)::text FROM (
            SELECT 1 FROM final WHERE gno <> ''
            GROUP BY year, school_key, gno
            HAVING count(DISTINCT batch_type) > 1
        ) t
    UNION ALL SELECT '1_uniqueness', 'dup_across_batches_diff_score',
        count(*)::text FROM (
            SELECT 1 FROM final WHERE gno <> ''
            GROUP BY year, school_key, gno
            HAVING count(DISTINCT batch_type) > 1 AND count(DISTINCT score) > 1
        ) t

    -- 2. 空值与字段可用性 --------------------------------------------------
    UNION ALL SELECT '2_nulls', 'school_code_empty', count(*)::text FROM src WHERE school_code = ''
    UNION ALL SELECT '2_nulls', 'school_code_empty_2026', count(*)::text FROM src WHERE school_code = '' AND year = 2026
    UNION ALL SELECT '2_nulls', 'group_number_empty', count(*)::text FROM src WHERE group_number_raw = ''
    UNION ALL SELECT '2_nulls', 'gno_underivable', count(*)::text FROM final WHERE gno = ''
    UNION ALL SELECT '2_nulls', 'group_number_非标准格式', count(*)::text FROM src
        WHERE group_number_raw <> '' AND group_number_raw !~ '^[（(]?\d{1,3}[）)]?$'
    UNION ALL SELECT '2_nulls', 'subject_empty', count(*)::text FROM src WHERE subj_raw = ''
    UNION ALL SELECT '2_nulls', 'subject_非数字码', count(*)::text FROM src
        WHERE subj_raw <> '' AND subj_raw !~ '^\d+$'
    UNION ALL SELECT '2_nulls', 'plan_count_null', count(*)::text FROM src WHERE plan_count IS NULL
    UNION ALL SELECT '2_nulls', 'plan_count_null_2025', count(*)::text FROM src WHERE plan_count IS NULL AND year = 2025
    UNION ALL SELECT '2_nulls', 'plan_count_null_2026', count(*)::text FROM src WHERE plan_count IS NULL AND year = 2026
    UNION ALL SELECT '2_nulls', 'plan_count_zero_2023', count(*)::text FROM src WHERE plan_count = 0 AND year = 2023
    UNION ALL SELECT '2_nulls', 'plan_count_positive_2023', count(*)::text FROM src WHERE plan_count > 0 AND year = 2023
    UNION ALL SELECT '2_nulls', 'admission_count_null', count(*)::text FROM src WHERE admission_count IS NULL
    UNION ALL SELECT '2_nulls', 'score_min', min(score)::text FROM src
    UNION ALL SELECT '2_nulls', 'score_max', max(score)::text FROM src
    UNION ALL SELECT '2_nulls', 'score_lt_500', count(*)::text FROM src WHERE score < 500

    -- 3. 一表三源：形态识别 ------------------------------------------------
    UNION ALL SELECT '3_source', 'group_code_6位', count(*)::text FROM src WHERE group_code ~ '^\d{6}$'
    UNION ALL SELECT '3_source', 'group_code_短码_3to5位', count(*)::text FROM src WHERE group_code ~ '^\d{3,5}$'
    UNION ALL SELECT '3_source', 'group_code_HL前缀', count(*)::text FROM src WHERE group_code LIKE 'HL%'
    UNION ALL SELECT '3_source', 'HL_行数', count(*)::text FROM src WHERE group_code LIKE 'HL%'
    UNION ALL SELECT '3_source', 'HL_批次_本科批', count(*)::text FROM src WHERE group_code LIKE 'HL%' AND batch_type = '本科批'
    UNION ALL SELECT '3_source', 'HL_无组号', count(*)::text FROM src WHERE group_code LIKE 'HL%' AND group_number_raw = ''
    UNION ALL SELECT '3_source', 'HL_三年同分校数', count(*)::text FROM (
        SELECT school_name FROM src WHERE group_code LIKE 'HL%' AND batch_type = '本科批'
        GROUP BY school_name
        HAVING count(DISTINCT year) = 3 AND count(DISTINCT score) = 1
    ) t
    UNION ALL SELECT '3_source', 'HL_三年可比校数', count(*)::text FROM (
        SELECT school_name FROM src WHERE group_code LIKE 'HL%' AND batch_type = '本科批'
        GROUP BY school_name HAVING count(DISTINCT year) = 3
    ) t
    UNION ALL SELECT '3_source', '普通批_组级_三年同分键数', count(*)::text FROM (
        SELECT school_key, gno FROM grp
        WHERE year IN (2023, 2024, 2025)
        GROUP BY school_key, gno
        HAVING count(DISTINCT year) = 3 AND count(DISTINCT score) = 1
    ) t
    UNION ALL SELECT '3_source', '专业组N_命名行数', count(*)::text FROM src WHERE group_number_raw LIKE '%专业组%'
    UNION ALL SELECT '3_source', '专业组N_其中本科批', count(*)::text FROM src
        WHERE group_number_raw LIKE '%专业组%' AND batch_type = '本科批'

    -- 4. 校区 --------------------------------------------------------------
    UNION ALL SELECT '4_campus', '2026_school_name含括号行数', count(*)::text FROM src
        WHERE year = 2026 AND school_name ~ '[（(]'
    UNION ALL SELECT '4_campus', '2026_school_name含括号校名数', count(DISTINCT school_name)::text FROM src
        WHERE year = 2026 AND school_name ~ '[（(]'
    UNION ALL SELECT '4_campus', '2026_校区组数', count(*)::text FROM k26 WHERE school_key ~ '[（(]'
    UNION ALL SELECT '4_campus', '2026_校区组有2025分', count(*)::text FROM k26 k
        WHERE k.school_key ~ '[（(]'
          AND EXISTS (SELECT 1 FROM key_years h WHERE h.school_key = k.school_key AND h.gno = k.gno AND h.year = 2025)
    UNION ALL SELECT '4_campus', '2026_校区组有任何历史', count(*)::text FROM k26 k
        WHERE k.school_key ~ '[（(]'
          AND EXISTS (SELECT 1 FROM key_years h WHERE h.school_key = k.school_key AND h.gno = k.gno AND h.year IN (2023, 2024, 2025))

    -- 5. 跨年键可用性 ------------------------------------------------------
    UNION ALL SELECT '5_key', 'group_code_distinct', count(DISTINCT group_code)::text FROM src
    UNION ALL SELECT '5_key', 'group_code_跨年复用', count(*)::text FROM (
        SELECT group_code FROM src GROUP BY group_code HAVING count(DISTINCT year) > 1
    ) t
    UNION ALL SELECT '5_key', 'group_code_复用且校名不同', count(*)::text FROM (
        SELECT group_code FROM src
        GROUP BY group_code HAVING count(DISTINCT year) > 1 AND count(DISTINCT school_name) > 1
    ) t
    UNION ALL SELECT '5_key', 'group_code_四年复用', count(*)::text FROM (
        SELECT group_code FROM src GROUP BY group_code HAVING count(DISTINCT year) = 4
    ) t
    UNION ALL SELECT '5_key', 'school_code_与group_code前缀不一致', count(*)::text FROM src
        WHERE group_code ~ '^\d{6}$' AND school_code <> '' AND school_code <> left(group_code, 4)
    UNION ALL SELECT '5_key', 'school_code_可回填行数', count(*)::text FROM src
        WHERE group_code ~ '^\d{6}$' AND school_code = ''

    -- 6. 前端口径复现：2026 组的历史覆盖 --------------------------------
    UNION ALL SELECT '6_loader', 'groups_2026', count(*)::text FROM k26
    UNION ALL SELECT '6_loader', 'hit_2025_same_key', count(*)::text FROM k26 k
        WHERE EXISTS (SELECT 1 FROM key_years h WHERE h.school_key = k.school_key AND h.gno = k.gno AND h.year = 2025)
    UNION ALL SELECT '6_loader', 'hit_2024_same_key', count(*)::text FROM k26 k
        WHERE EXISTS (SELECT 1 FROM key_years h WHERE h.school_key = k.school_key AND h.gno = k.gno AND h.year = 2024)
    UNION ALL SELECT '6_loader', 'hit_2023_same_key', count(*)::text FROM k26 k
        WHERE EXISTS (SELECT 1 FROM key_years h WHERE h.school_key = k.school_key AND h.gno = k.gno AND h.year = 2023)
    UNION ALL SELECT '6_loader', 'full_4years', count(*)::text FROM (
        SELECT k.school_key, k.gno FROM k26 k
        WHERE EXISTS (SELECT 1 FROM key_years h WHERE h.school_key = k.school_key AND h.gno = k.gno AND h.year = 2025)
          AND EXISTS (SELECT 1 FROM key_years h WHERE h.school_key = k.school_key AND h.gno = k.gno AND h.year = 2024)
          AND EXISTS (SELECT 1 FROM key_years h WHERE h.school_key = k.school_key AND h.gno = k.gno AND h.year = 2023)
    ) t
    UNION ALL SELECT '6_loader', 'pair25_same_subject', count(*)::text FROM pair25 WHERE subj_2026 = subj_2025
    UNION ALL SELECT '6_loader', 'pair25_subject_changed', count(*)::text FROM pair25 WHERE subj_2026 <> subj_2025
    UNION ALL SELECT '6_loader', 'pair25_absdiff_ge_50', count(*)::text FROM pair25 WHERE abs(score_2026 - score_2025) >= 50
    UNION ALL SELECT '6_loader', 'pair25_subject_changed_and_absdiff_ge_50', count(*)::text FROM pair25
        WHERE subj_2026 <> subj_2025 AND abs(score_2026 - score_2025) >= 50
    UNION ALL SELECT '6_loader', 'pair25_subject_changed_with_better_cand', count(*)::text FROM better_cand
    UNION ALL SELECT '6_loader', 'history_dropped_2025', count(*)::text FROM (
        SELECT school_key, gno FROM key_years WHERE year = 2025
        EXCEPT
        SELECT school_key, gno FROM key_years WHERE year = 2026
    ) t

    -- 7. 无历史 2026 组的分类 --------------------------------------------
    UNION ALL SELECT '7_nohist', 'nohist_total', count(*)::text FROM nohist
    UNION ALL SELECT '7_nohist', 'nohist_school_has_history', count(*)::text FROM renum
    UNION ALL SELECT '7_nohist', 'nohist_school_no_history', count(*)::text FROM nohist nh
        WHERE NOT EXISTS (SELECT 1 FROM key_years h WHERE h.school_key = nh.school_key AND h.year IN (2023, 2024, 2025))
    UNION ALL SELECT '7_nohist', 'renum_1to1_candidate', count(*)::text FROM renum_hit WHERE hit_year IS NOT NULL
    UNION ALL SELECT '7_nohist', 'renum_1to1_candidate_2025', count(*)::text FROM renum_hit WHERE hit_year = 2025
    UNION ALL SELECT '7_nohist', 'renum_1to1_candidate_2024', count(*)::text FROM renum_hit WHERE hit_year = 2024
    UNION ALL SELECT '7_nohist', 'renum_1to1_candidate_2023', count(*)::text FROM renum_hit WHERE hit_year = 2023
    UNION ALL SELECT '7_nohist', 'renum_no_candidate', count(*)::text FROM renum_hit WHERE hit_year IS NULL

    -- 8. 2024 稀疏 --------------------------------------------------------
    UNION ALL SELECT '8_gap2024', 'keys_2024', count(*)::text FROM key_years WHERE year = 2024
    UNION ALL SELECT '8_gap2024', 'hole_2024_sandwiched', count(*)::text FROM hole2024
    UNION ALL SELECT '8_gap2024', 'schools_2024_deficit',
        count(*)::text FROM (
            SELECT school_key FROM key_years WHERE year IN (2023, 2024, 2025)
            GROUP BY school_key
            HAVING count(*) FILTER (WHERE year = 2024) < LEAST(
                       count(*) FILTER (WHERE year = 2023),
                       count(*) FILTER (WHERE year = 2025))
               AND count(*) FILTER (WHERE year = 2023) > 0
               AND count(*) FILTER (WHERE year = 2025) > 0
        ) t

    -- 9. 统计视图缺陷 ------------------------------------------------------
    UNION ALL SELECT '9_views', 'stats_rows', count(*)::text FROM public.admission_score_stats
    UNION ALL SELECT '9_views', 'stats_schools_multi_row', count(*)::text FROM stats_multi
    UNION ALL SELECT '9_views', 'stats_max_rows_per_school', COALESCE(max(row_cnt), 0)::text FROM stats_multi
    UNION ALL SELECT '9_views', 'changes_rows', count(*)::text FROM public.group_score_changes
    UNION ALL SELECT '9_views', 'changes_dup_group_code',
        count(*)::text FROM (
            SELECT group_code FROM public.group_score_changes GROUP BY group_code HAVING count(*) > 1
        ) t
) x
ORDER BY section, item;
