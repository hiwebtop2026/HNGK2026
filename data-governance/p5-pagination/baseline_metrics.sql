-- ============================================================================
-- baseline_metrics.sql
-- 用途：采集「分页收编（#3 admission_scores / #5 major_scores）」改造前的只读基线。
-- 口径：province = '海南'；admission_scores 年份 = 2023/2024/2025/2026。
-- 只读：全部语句为 SELECT，整体包在只读事务中并以 ROLLBACK 结束；不写库。
-- 执行：Supabase SQL Editor 整段执行，或 psql -f。
--       若编辑器只回显最后一个结果集，请按 Q 编号逐段执行（每条都可单独运行）。
-- 权威性：
--   * Q4 是「假定应用全量加载无错误」下的可复核近似；
--   * 精确 M/K/D/A 以 DEV 日志或 baseline_fetch.mjs 的复算结果为准（见 manifest.json）。
-- 关联代码：
--   #3 src/services/admissionScoreService.ts:136-176（页 500、order id、出错 break、
--      error 日志 156、结束日志 173、无每页日志）；调用 src/utils/supabaseDataLoader.ts:57。
--   #5 src/services/majorScoreService.ts:99-141（页 500、order id、出错 break、
--      error 119、每页 128、结束 137）；调用 volunteerUtils.ts:774、HomePage.tsx:257。
--   D/A 聚合：src/utils/supabaseDataLoader.ts:72-225（键、批次、最近年份、剔除逻辑）。
-- ============================================================================

BEGIN TRANSACTION READ ONLY;
SET LOCAL statement_timeout = '60s';

-- ----------------------------------------------------------------------------
-- Q0. 结构与索引前置检查
-- 目的：确认后续查询依赖的列与索引真实存在，避免“列不存在”被误判成“数据为空”。
-- 期望：admission_scores 有 id/province/year/group_code/group_name/school_name/
--       group_number/subject_requirement/score/batch_type；
--       major_scores 有 id/province/year/school_name/major_name 等。
-- 失败判据：缺 province 或 id，或 admission_scores 缺 group_number/batch_type
--       → 停止后续查询，先确认生产库 schema 版本（本仓库 migration 与线上可能漂移）。
-- ----------------------------------------------------------------------------
SELECT table_name, column_name, data_type, is_nullable
FROM information_schema.columns
WHERE table_schema = 'public'
  AND table_name IN ('admission_scores', 'major_scores')
ORDER BY table_name, ordinal_position;

-- 目的：确认 admission_scores 的 (year, group_code) 唯一索引是否存在；
--       major_scores 是否有任何唯一约束（历史上没有）。
-- 失败判据：admission_scores 唯一索引缺失 → 同一 (year, group_code) 可能重复，
--       Q6 的 code 序列与 Q3 的专业组计数需按重复口径解释。
SELECT tablename, indexname, indexdef
FROM pg_indexes
WHERE schemaname = 'public'
  AND tablename IN ('admission_scores', 'major_scores')
ORDER BY tablename, indexname;

-- 目的：确认 province 取值与页面/脚本的 '海南' 完全一致；同时得到两表全省行数分布。
-- 失败判据：存在 '海南省' / 空白 / NULL 等等价但不相等的写法 → 后续 Q1/Q7 会少算，
--       必须先在上游统一省份口径，不能把“查不到”当成“没数据”。
SELECT 'admission_scores' AS table_name,
       COALESCE(province, '（NULL）') AS province,
       COUNT(*) AS row_count
FROM admission_scores
GROUP BY province
UNION ALL
SELECT 'major_scores' AS table_name,
       COALESCE(province, '（NULL）') AS province,
       COUNT(*) AS row_count
FROM major_scores
GROUP BY province
ORDER BY table_name, row_count DESC;

-- ----------------------------------------------------------------------------
-- Q1. admission_scores 逐年原始记录数
-- 目的：给出 #3 getByProvinceAndYear 每次调用「应返回」的行数基线（不含业务过滤）。
-- 期望：2023/2024/2025 > 0；2026 允许为 0（未入库时 loader 回退到 2025）。
-- 失败判据：
--   * 2023/2024/2025 任一为 0 → 对应年份数据缺失；
--   * 2026 > 0 但 Q3 中 2026 valid_rows = 0 → 见 Q5 的“2026 静默清空”风险；
--   * null_score/zero_score/blank_school_name > 0 → 这些行会被 loader 丢弃，
--     Q1 与 Q3 的差值必须能由这些列解释。
-- ----------------------------------------------------------------------------
SELECT
  year,
  COUNT(*) AS raw_rows,
  COUNT(DISTINCT group_code) AS distinct_group_code,
  COUNT(*) FILTER (WHERE group_code IS NULL) AS null_group_code,
  COUNT(*) FILTER (WHERE score IS NULL) AS null_score,
  COUNT(*) FILTER (WHERE score = 0) AS zero_score,
  COUNT(*) FILTER (WHERE school_name IS NULL OR btrim(school_name) = '') AS blank_school_name,
  MIN(score) AS min_score,
  MAX(score) AS max_score
FROM admission_scores
WHERE province = '海南'
  AND year BETWEEN 2023 AND 2026
GROUP BY year
ORDER BY year;

-- ----------------------------------------------------------------------------
-- Q2. admission_scores 逐年原始批次分布（归一前，含后续会被丢弃的行）
-- 目的：复核 loader 的批次白名单：'本科普通批' 与历史别名 '本科批' 归一放行，其它全部忽略。
-- 注意：本查询不剔除空校名/0 分行，因此 canonical 行数 >= Q3.valid_rows；
--       loader 的 console.info 批次分布只统计「校名与分数均非空」的行。
-- 期望：canonical 行占绝大多数；unknown 行为 0 或有明确来源（如本科提前批）。
-- 失败判据：
--   * canonical = 0 且 row_count > 0 → 「批次口径异常」，页面可能整批无数据；
--   * unknown 行跨年大量存在 → 导入脚本批次口径漂移，需在上游修数据。
-- ----------------------------------------------------------------------------
SELECT
  year,
  COALESCE(NULLIF(btrim(batch_type), ''), '（空）') AS batch_label,
  COUNT(*) AS row_count,
  CASE
    WHEN btrim(COALESCE(batch_type, '')) IN ('本科普通批', '本科批') THEN 'canonical'
    ELSE 'unknown'
  END AS app_class
FROM admission_scores
WHERE province = '海南'
  AND year BETWEEN 2023 AND 2026
GROUP BY year, batch_label, app_class
ORDER BY year, row_count DESC, batch_label;

-- ----------------------------------------------------------------------------
-- Q3. admission_scores 逐年「应用键」专业组数（聚合后专业组数的逐年版本）
-- 应用键：normalizeSchoolName(school_name) || '#' ||
--         COALESCE(NULLIF(group_number,''),
--                  (regexp_match(coalesce(group_name,''),'\([0-9]+\)'))[1], '')
-- 组号：不做 btrim，保持前端 truthy 语义（空白 group_number 仍原样使用）。
-- 归一：两次 regexp_replace（半角/全角数字括号）+ trim，与 src/lib/schoolName.ts 同构。
-- 期望：valid_rows <= raw_rows；groups <= valid_rows；dup_key_rows 记录同年同键重复。
-- 失败判据：
--   * groups > valid_rows → 计算错误；
--   * dup_key_rows > 0 → 同一年同一键多行，Map 只保留一个分数（后行覆盖），
--     会把「原始记录数」误当「专业组数」，必须记录并解释；
--   * 2026 raw_rows > 0 且 valid_rows = 0 → 批次/必填字段把整年过滤空。
-- ----------------------------------------------------------------------------
WITH prepared AS (
  SELECT
    a.id,
    a.year,
    a.school_name,
    a.group_name,
    a.group_code,
    a.score,
    btrim(
      regexp_replace(
        regexp_replace(a.school_name, '\([0-9]+\)', '', 'g'),
        '（[0-9]+）', '', 'g'
      ),
      E' \t\n\r\f\v'
    ) AS norm_school,
    COALESCE(
      NULLIF(a.group_number, ''),
      (regexp_match(COALESCE(a.group_name, ''), '\([0-9]+\)'))[1],
      ''
    ) AS group_number_effective,
    (btrim(COALESCE(a.batch_type, ''), E' \t\n\r\f\v') IN ('本科普通批', '本科批')) AS canonical_batch
  FROM admission_scores a
  WHERE a.province = '海南'
    AND a.year BETWEEN 2023 AND 2026
),
keyed AS (
  SELECT
    p.*,
    p.norm_school || '#' || p.group_number_effective AS app_key,
    (
      p.canonical_batch
      AND COALESCE(p.school_name, '') <> ''
      AND p.score IS NOT NULL
      AND p.score <> 0
    ) AS is_valid
  FROM prepared p
)
SELECT
  year,
  COUNT(*) AS raw_rows,
  COUNT(*) FILTER (WHERE is_valid) AS valid_rows,
  COUNT(DISTINCT app_key) FILTER (WHERE is_valid) AS groups,
  COUNT(*) FILTER (WHERE is_valid)
    - COUNT(DISTINCT app_key) FILTER (WHERE is_valid) AS dup_key_rows,
  COUNT(*) FILTER (WHERE NOT canonical_batch) AS unknown_batch_rows,
  COUNT(*) FILTER (WHERE canonical_batch AND COALESCE(school_name, '') = '')
    AS blank_school_rows,
  COUNT(*) FILTER (WHERE canonical_batch AND (score IS NULL OR score = 0))
    AS unusable_score_rows
FROM keyed
GROUP BY year
ORDER BY year;

-- ----------------------------------------------------------------------------
-- Q4. 跨年合并后的 G / M / D / A / K 近似
-- 定义（与 supabaseDataLoader.ts 对齐）：
--   G = 合并后专业组总数（Map size，日志 195）
--   latest_year = 2023..2026 中「原始记录数 > 0」的最大年；全 0 时回退 2025（日志 201-204）
--   M = 加载的院校专业组数（日志 58；= activeGroups.length，因此 M = A）
--   D = 剔除 latest_year 未招生专业组数（日志 217）
--   A = 保留在招专业组数（日志 217；= M）
--   K = 合并后二次键去重数（日志 66）：
--       normalizeSchoolName(item.name) || '#' || (item.groupNumber || item.code)
--       item.name/code 取「latest_year 内按 id 升序的第一行」（同年后行不覆盖元数据）
--   F = 最近三年数据齐全的在招专业组（日志 222）
-- 期望：G = M + D；A = M；K <= M；F <= M。
-- 失败判据：
--   * K > M → SQL 复算逻辑与应用不一致（不应发生）；
--   * 2026 raw_rows > 0 且 A = 0 → 2026 有记录但无本科普通批有效行，
--     loader 会把全部专业组剔除并返回空（页面可能静默回退静态数据）；
--   * D < 0 或 G <> M + D → 计算错误。
-- 说明：SQL 不能感知分页中途出错返回部分数据，也不能完全复现 Map 的插入顺序；
--       因此把本查询标记为「近似」，精确值以 baseline_fetch.mjs 复算与 DEV 日志为准。
-- ----------------------------------------------------------------------------
WITH prepared AS (
  SELECT
    a.id,
    a.year,
    a.school_name,
    a.group_name,
    a.group_code,
    a.score,
    btrim(
      regexp_replace(
        regexp_replace(a.school_name, '\([0-9]+\)', '', 'g'),
        '（[0-9]+）', '', 'g'
      ),
      E' \t\n\r\f\v'
    ) AS norm_school,
    COALESCE(
      NULLIF(a.group_number, ''),
      (regexp_match(COALESCE(a.group_name, ''), '\([0-9]+\)'))[1],
      ''
    ) AS group_number_effective,
    (btrim(COALESCE(a.batch_type, ''), E' \t\n\r\f\v') IN ('本科普通批', '本科批')) AS canonical_batch
  FROM admission_scores a
  WHERE a.province = '海南'
    AND a.year BETWEEN 2023 AND 2026
),
valid AS (
  SELECT
    p.*,
    p.norm_school || '#' || p.group_number_effective AS app_key
  FROM prepared p
  WHERE p.canonical_batch
    AND COALESCE(p.school_name, '') <> ''
    AND p.score IS NOT NULL
    AND p.score <> 0
),
year_counts AS (
  SELECT year, COUNT(*) AS c
  FROM admission_scores
  WHERE province = '海南'
    AND year BETWEEN 2023 AND 2026
  GROUP BY year
),
latest AS (
  SELECT COALESCE((SELECT MAX(year) FROM year_counts WHERE c > 0), 2025) AS y
),
merged AS (
  SELECT
    app_key,
    array_agg(DISTINCT year ORDER BY year) AS years,
    COUNT(*) AS rows_cnt
  FROM valid
  GROUP BY app_key
),
active AS (
  SELECT m.*
  FROM merged m
  CROSS JOIN latest l
  WHERE l.y = ANY (m.years)
),
latest_meta AS (
  SELECT DISTINCT ON (v.app_key)
    v.app_key,
    v.school_name,
    v.group_name,
    v.group_number_effective,
    v.group_code
  FROM valid v
  CROSS JOIN latest l
  WHERE v.year = l.y
  ORDER BY v.app_key, v.id
),
k AS (
  SELECT COUNT(DISTINCT
    btrim(
      regexp_replace(
        regexp_replace(
          COALESCE(NULLIF(lm.group_name, ''), lm.school_name),
          '\([0-9]+\)', '', 'g'
        ),
        '（[0-9]+）', '', 'g'
      ),
      E' \t\n\r\f\v'
    )
    || '#' || COALESCE(
      NULLIF(lm.group_number_effective, ''),
      NULLIF(lm.group_code, ''),
      lm.app_key
    )
  ) AS k_groups
  FROM latest_meta lm
  JOIN active a ON a.app_key = lm.app_key
),
recent AS (
  SELECT array_agg(y ORDER BY y) AS years
  FROM (
    SELECT s.y
    FROM (SELECT unnest(ARRAY[2023, 2024, 2025, 2026]) AS y) s
    CROSS JOIN latest l
    WHERE s.y <= l.y
    ORDER BY s.y DESC
    LIMIT 3
  ) t
)
SELECT
  (SELECT y FROM latest) AS latest_year,
  (SELECT COUNT(*) FROM merged) AS merged_groups_G,
  (SELECT COUNT(*) FROM active) AS active_groups_M,
  (SELECT COUNT(*) FROM merged) - (SELECT COUNT(*) FROM active) AS dropped_groups_D,
  (SELECT COUNT(*) FROM active) AS active_groups_A,
  (SELECT k_groups FROM k) AS rekeyed_groups_K_approx,
  (SELECT COUNT(*) FROM merged m CROSS JOIN recent r WHERE r.years <@ m.years)
    AS full_history_groups_F,
  (SELECT COUNT(DISTINCT norm_school) FROM valid) AS distinct_schools,
  (SELECT COUNT(*) FROM valid) AS valid_rows_total;

-- ----------------------------------------------------------------------------
-- Q5. 最近招生年判定（loader 201-204 行）
-- 目的：解释 latest_year 为什么是某一年；区分「某年完全无记录」与「有记录但被批次过滤」。
-- 期望：latest_year = 有记录的最大年；全 0 时 2025。
-- 失败判据：2026 loaded_rows > 0 但 Q3 2026 valid_rows = 0 →
--       最新年会被判为 2026，所有专业组因 score2026 为空被剔除，A = 0；
--       这是数据口径事故，不应按「无数据」回退静态数据。
-- ----------------------------------------------------------------------------
WITH year_counts AS (
  SELECT year, COUNT(*) AS loaded_rows
  FROM admission_scores
  WHERE province = '海南'
    AND year BETWEEN 2023 AND 2026
  GROUP BY year
)
SELECT
  y.year,
  y.loaded_rows,
  COALESCE(MAX(y.year) FILTER (WHERE y.loaded_rows > 0) OVER (), 2025) AS latest_year,
  CASE
    WHEN y.year = COALESCE(MAX(y.year) FILTER (WHERE y.loaded_rows > 0) OVER (), 2025)
      THEN 'latest'
    ELSE 'history'
  END AS role
FROM year_counts y
ORDER BY y.year;

-- ----------------------------------------------------------------------------
-- Q6. #3 结果页院校 code 列表基线（逐年、按 id 升序）
-- 目的：与 baseline_fetch.mjs 的 codes-<year>.txt 做逐字节 diff；此处给出行数与序列 md5。
-- 期望：code_rows = Q1.raw_rows；code_seq_md5 = manifest.admission.perYear[year].codeSeqMd5。
-- 失败判据：行数或 md5 与脚本不一致 → 过滤/排序/分页口径不同（项目不对齐）。
-- 说明：string_agg 会跳过 NULL；Q1 的 null_group_code 应为 0，否则需单独记录。
-- ----------------------------------------------------------------------------
SELECT
  year,
  COUNT(*) AS code_rows,
  COUNT(*) FILTER (WHERE group_code IS NULL) AS null_codes,
  md5(string_agg(group_code, '|' ORDER BY id)) AS code_seq_md5
FROM admission_scores
WHERE province = '海南'
  AND year BETWEEN 2023 AND 2026
GROUP BY year
ORDER BY year;

-- 目的：导出完整的有序 code 明细（供人工抽查）；结果可能很大，
--       在 SQL Editor 中建议“下载 CSV”，不要直接逐行查看。
-- 失败判据：同一 year 内 id 出现重复 → 排序不唯一，分页基线不可用（见 Q9）。
SELECT
  year,
  row_number() OVER (PARTITION BY year ORDER BY id) AS seq,
  id,
  group_code,
  school_name,
  group_name,
  group_number,
  batch_type,
  score
FROM admission_scores
WHERE province = '海南'
  AND year BETWEEN 2023 AND 2026
ORDER BY year, id;

-- ----------------------------------------------------------------------------
-- Q7. major_scores 海南全省逐年总览
-- 目的：给出 #5 getByProvince('海南') 的总行数与字段缺失基线。
-- 期望：id 唯一；年份覆盖 2023-2026（至少 2023-2025）；必填字段缺失可解释。
-- 失败判据：
--   * distinct_ids < raw_rows 或 null_ids > 0 → order by id 不是全序，分页会漏/重；
--   * 某年 raw_rows = 0 → 年份覆盖缺口；
--   * blank_school/blank_major 大量存在 → 应用侧过滤后为 0 的风险。
-- ----------------------------------------------------------------------------
SELECT
  year,
  COUNT(*) AS raw_rows,
  COUNT(DISTINCT id) AS distinct_ids,
  COUNT(*) FILTER (WHERE id IS NULL) AS null_ids,
  COUNT(*) FILTER (WHERE province IS NULL) AS null_province,
  COUNT(*) FILTER (WHERE school_name IS NULL OR btrim(school_name) = '') AS blank_school,
  COUNT(*) FILTER (WHERE major_name IS NULL OR btrim(major_name) = '') AS blank_major,
  COUNT(*) FILTER (WHERE min_score IS NULL) AS null_min_score,
  COUNT(*) FILTER (WHERE min_rank IS NULL) AS null_min_rank,
  COUNT(*) FILTER (WHERE btrim(COALESCE(batch, '')) = '') AS blank_batch,
  COUNT(*) FILTER (WHERE btrim(COALESCE(subject_requirement, '')) = '') AS blank_subject_requirement
FROM major_scores
WHERE province = '海南'
GROUP BY year
ORDER BY year;

-- 目的：全省合计与 id 稳定性（排序键是否可作为分页锚点）。
-- 期望：total_rows = distinct_ids；min_id/max_id 非空。
-- 失败判据：distinct_ids < total_rows → 主键失效，必须改用业务键并重新设计分页。
SELECT
  COUNT(*) AS total_rows,
  COUNT(DISTINCT id) AS distinct_ids,
  COUNT(*) FILTER (WHERE id IS NULL) AS null_ids,
  MIN(id)::text AS min_id,
  MAX(id)::text AS max_id
FROM major_scores
WHERE province = '海南';

-- ----------------------------------------------------------------------------
-- Q8. major_scores 唯一键与重复行
-- 候选键：year | school_name | major_name | major_group | subject_requirement | min_score
-- 目的：确认是否存在可直接去重的业务唯一键；若不存在，改造后分页也不能假设“无重复”。
-- 期望：duplicate_rows = 0 最理想；> 0 时记录基线值，并抽查 top 50。
-- 失败判据：
--   * duplicate_rows 占比很高 → 该候选键不成立，不能据此去重或做 upsert；
--   * 同一键 min_score 不同 → 导入批次冲突，需上游清洗，不能在查询侧掩盖。
-- ----------------------------------------------------------------------------
WITH keyed AS (
  SELECT
    year,
    school_name,
    major_name,
    COALESCE(NULLIF(btrim(major_group), ''), '') AS major_group_norm,
    COALESCE(NULLIF(btrim(subject_requirement), ''), '') AS subject_requirement_norm,
    COALESCE(min_score::text, '') AS min_score_text,
    concat_ws('|',
      year::text,
      COALESCE(btrim(school_name), ''),
      COALESCE(btrim(major_name), ''),
      COALESCE(NULLIF(btrim(major_group), ''), ''),
      COALESCE(NULLIF(btrim(subject_requirement), ''), ''),
      COALESCE(min_score::text, '')
    ) AS dup_key
  FROM major_scores
  WHERE province = '海南'
)
SELECT
  COUNT(*) AS row_count,
  COUNT(DISTINCT dup_key) AS distinct_keys,
  COUNT(*) - COUNT(DISTINCT dup_key) AS duplicate_rows
FROM keyed;

-- 目的：抽查重复最多的业务键，判断是“同分同专业多行”还是“导入重复”。
-- 失败判据：同一键的 distinct_scores > 1 且无法由专业组/选科解释 → 数据冲突。
SELECT
  year,
  school_name,
  major_name,
  COALESCE(major_group, '') AS major_group,
  COALESCE(subject_requirement, '') AS subject_requirement,
  COALESCE(min_score::text, '') AS min_score,
  COUNT(*) AS c,
  COUNT(DISTINCT min_score) AS distinct_scores,
  COUNT(DISTINCT min_rank) AS distinct_ranks
FROM major_scores
WHERE province = '海南'
GROUP BY year, school_name, major_name, major_group, subject_requirement, min_score
HAVING COUNT(*) > 1
ORDER BY c DESC, year DESC
LIMIT 50;

-- ----------------------------------------------------------------------------
-- Q9. admission_scores 排序键稳定性
-- 目的：确认 order by id 可作为分页锚点（id 唯一、非空）。
-- 期望：total = distinct_ids；null_ids = 0。
-- 失败判据：任一不满足 → offset 分页会漏行/重复，baseline 与改造后结果都不能直接对比。
-- 说明：即使 id 唯一，分页期间若有并发写入，offset 仍可能漂移；
--       baseline_fetch.mjs 会用“跨页重复 id / 累计≠total”检测。
-- ----------------------------------------------------------------------------
SELECT
  year,
  COUNT(*) AS total_rows,
  COUNT(DISTINCT id) AS distinct_ids,
  COUNT(*) FILTER (WHERE id IS NULL) AS null_ids
FROM admission_scores
WHERE province = '海南'
  AND year BETWEEN 2023 AND 2026
GROUP BY year
ORDER BY year;

-- ----------------------------------------------------------------------------
-- Q10. 院校覆盖缺口（admission 有、major 无）
-- 目的：粗查 major_scores 是否漏掉某些招生院校（按年、按归一院校名）。
-- 期望：缺口可解释（该校当年无专业数据/仅专科批等）。
-- 失败判据：缺口集中在主流本科院校 → major_scores 导入不完整。
-- 说明：admission 是专业组粒度，major 是专业粒度，本查询只能做“院校级”近似，
--       不能据此断言某个专业组缺行。
-- ----------------------------------------------------------------------------
WITH admission_schools AS (
  SELECT DISTINCT
    year,
    btrim(
      regexp_replace(
        regexp_replace(school_name, '\([0-9]+\)', '', 'g'),
        '（[0-9]+）', '', 'g'
      ),
      E' \t\n\r\f\v'
    ) AS school_key
  FROM admission_scores
  WHERE province = '海南'
    AND year BETWEEN 2023 AND 2026
    AND COALESCE(school_name, '') <> ''
    AND score IS NOT NULL
    AND score <> 0
    AND btrim(COALESCE(batch_type, ''), E' \t\n\r\f\v') IN ('本科普通批', '本科批')
),
major_schools AS (
  SELECT DISTINCT
    year,
    btrim(
      regexp_replace(
        regexp_replace(school_name, '\([0-9]+\)', '', 'g'),
        '（[0-9]+）', '', 'g'
      ),
      E' \t\n\r\f\v'
    ) AS school_key
  FROM major_scores
  WHERE province = '海南'
    AND COALESCE(school_name, '') <> ''
)
SELECT
  a.year,
  COUNT(*) AS admission_schools,
  COUNT(*) FILTER (WHERE m.school_key IS NULL) AS missing_in_major,
  COUNT(*) FILTER (WHERE m.school_key IS NOT NULL) AS covered
FROM admission_schools a
LEFT JOIN major_schools m
  ON m.year = a.year
 AND m.school_key = a.school_key
GROUP BY a.year
ORDER BY a.year;

-- ----------------------------------------------------------------------------
-- Q11. group_number 格式漂移
-- 目的：应用键直接用 group_number；若跨年格式在 '02' / '(02)' 之间漂移，
--       同一专业组会被拆成两个键，虚增 G 与 D。
-- 期望：各年以同一种格式为主；other 为 0。
-- 失败判据：相邻年份主格式变化，或 other 大量存在 → 跨年键不可比，
--       D/A 的“未招生”可能是格式差异而非真实停招。
-- ----------------------------------------------------------------------------
SELECT
  year,
  COUNT(*) FILTER (WHERE group_number ~ '^\d+$') AS plain_digits,
  COUNT(*) FILTER (WHERE group_number ~ '^\(\d+\)$') AS paren_digits,
  COUNT(*) FILTER (WHERE group_number IS NULL OR group_number = '')
    AS empty_or_null,
  COUNT(*) FILTER (
    WHERE COALESCE(group_number, '') <> ''
      AND group_number !~ '^\d+$'
      AND group_number !~ '^\(\d+\)$'
  ) AS other
FROM admission_scores
WHERE province = '海南'
  AND year BETWEEN 2023 AND 2026
GROUP BY year
ORDER BY year;

-- ----------------------------------------------------------------------------
-- Q12. group_code 跨年漂移（解释为什么键用 school_name + group_number）
-- 目的：统计同一（归一院校名, 有效组号）在不同年份出现过多个 group_code 的情况。
-- 期望：少量漂移可解释（组号复用、代码重编）。
-- 失败判据：大面积漂移 → 不能用 group_code 做跨年合并；同时说明 code 列表 diff
--       必须以“逐年原始序列”为准，不能拿跨年 code 集合做比对。
-- ----------------------------------------------------------------------------
WITH normalized AS (
  SELECT
    year,
    btrim(
      regexp_replace(
        regexp_replace(school_name, '\([0-9]+\)', '', 'g'),
        '（[0-9]+）', '', 'g'
      ),
      E' \t\n\r\f\v'
    ) AS school_key,
    COALESCE(
      NULLIF(group_number, ''),
      (regexp_match(COALESCE(group_name, ''), '\([0-9]+\)'))[1],
      ''
    ) AS group_number_effective,
    group_code
  FROM admission_scores
  WHERE province = '海南'
    AND year BETWEEN 2023 AND 2026
    AND COALESCE(school_name, '') <> ''
)
SELECT
  school_key,
  group_number_effective,
  COUNT(DISTINCT group_code) AS code_cnt,
  COUNT(DISTINCT year) AS year_cnt,
  string_agg(DISTINCT group_code, ',' ORDER BY group_code) AS codes
FROM normalized
GROUP BY school_key, group_number_effective
HAVING COUNT(DISTINCT group_code) > 1
ORDER BY code_cnt DESC, year_cnt DESC
LIMIT 50;

ROLLBACK;

-- ============================================================================
-- 结果填写建议（脱敏后进入报告）：
--   admission.raw_rows[2023..2026] = Q1.raw_rows
--   admission.groups[year]         = Q3.groups
--   admission.G/M/D/A/K/F          = Q4
--   admission.distinctSchools      = Q4.distinct_schools
--   admission.codeSeqMd5[year]     = Q6.code_seq_md5
--   major.total_rows               = Q7 合计 / Q9 前的全省合计
--   major.year_coverage            = Q7 的 year 列表
--   major.duplicate_rows           = Q8 第一段
--   major.missing_schools[year]    = Q10.missing_in_major
-- ============================================================================
