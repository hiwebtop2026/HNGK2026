import { describe, it, expect } from 'vitest';
import {
  STATS_FALLBACK_YEARS,
  aggregateSchoolMinScores,
  buildNormalSchoolMinScores,
  collectMinScoreDiffs,
  isSpecialAdmissionType,
  lookupNormalSchoolMin,
  lookupSchoolMinScores,
  resolveYearlyMinScores,
} from './schoolStatsFallback';
import type { SchoolScoreStats } from '../services/admissionScoreService';

/**
 * admission_score_stats 兜底口径回归。
 *
 * 视图定义（supabase_admission_scores.sql）：
 *   GROUP BY school_name, school_code
 *   MIN(score) FILTER (WHERE year = 2023/2024/2025)
 * → 每行一个 school_code（逐年会变），每行通常只有一个年份非空。
 * 因此聚合键必须是 school_name + year，不能是 school_code。
 */

const statsRow = (overrides: Partial<SchoolScoreStats>): SchoolScoreStats => ({
  school_name: '华中科技大学',
  school_code: '0000',
  years_count: 1,
  min_score: 0,
  max_score: 0,
  avg_score: 0,
  score_2023: undefined,
  score_2024: undefined,
  score_2025: undefined,
  ...overrides,
});

describe('华科四行：每行一个 school_code、每年一行', () => {
  const rows: SchoolScoreStats[] = [
    statsRow({ school_code: '1048', score_2023: 660, years_count: 1 }),
    statsRow({ school_code: '1102', score_2024: 664, years_count: 1 }),
    statsRow({ school_code: '1146', score_2025: 671, years_count: 1 }),
    // 第 4 行：2026 的 code，视图里三个年份都是空
    statsRow({ school_code: '1190', years_count: 0 }),
  ];

  it('按年聚合出 2023/2024/2025 三年最低分', () => {
    const aggregated = aggregateSchoolMinScores(rows);

    expect(lookupSchoolMinScores(aggregated, '华中科技大学')).toEqual({
      2023: 660,
      2024: 664,
      2025: 671,
    });
  });

  it('2026 不参与统计表兜底（视图没有 score_2026）', () => {
    expect([...STATS_FALLBACK_YEARS]).toEqual([2023, 2024, 2025]);
    const resolved = resolveYearlyMinScores({
      schoolName: '华中科技大学',
      detail: { 2023: null, 2024: null, 2025: null },
      stats: aggregateSchoolMinScores(rows),
    });

    expect(resolved.map(item => item.year)).toEqual([2023, 2024, 2025]);
  });
});

describe('同校多 code：同一年取最低，不能按 school_code 当跨年键', () => {
  it('同一年多个 code 时取最低分', () => {
    const rows: SchoolScoreStats[] = [
      statsRow({ school_code: 'A', score_2025: 655 }),
      statsRow({ school_code: 'B', score_2025: 640 }),
      statsRow({ school_code: 'C', score_2024: 648 }),
    ];
    const aggregated = aggregateSchoolMinScores(rows);

    expect(lookupSchoolMinScores(aggregated, '华中科技大学')).toEqual({ 2025: 640, 2024: 648 });
  });

  it('同一 school_code 跨年出现也不会互相覆盖', () => {
    const rows: SchoolScoreStats[] = [
      statsRow({ school_code: 'SAME', score_2023: 600, score_2024: 605 }),
      statsRow({ school_code: 'OTHER', score_2025: 610 }),
    ];
    const aggregated = aggregateSchoolMinScores(rows);

    expect(lookupSchoolMinScores(aggregated, '华中科技大学')).toEqual({
      2023: 600,
      2024: 605,
      2025: 610,
    });
  });

  it('校区名可以回退到母体校名的统计行', () => {
    const aggregated = aggregateSchoolMinScores([
      statsRow({ school_name: '大连理工大学', school_code: '0428', score_2023: 670 }),
    ]);

    expect(lookupSchoolMinScores(aggregated, '大连理工大学(盘锦校区)')).toEqual({ 2023: 670 });
  });
});

describe('明细优先：明细是组级唯一来源，统计表只补充缺年并记录差异', () => {
  it('两者都有时保留明细值，统计表差值写入 delta', () => {
    const stats = aggregateSchoolMinScores([
      statsRow({ school_name: '大连理工大学', school_code: '0428', score_2023: 640 }),
      statsRow({ school_name: '大连理工大学', school_code: '0432', score_2024: 682 }),
      statsRow({ school_name: '大连理工大学', school_code: '0435', score_2025: 674 }),
    ]);

    const resolved = resolveYearlyMinScores({
      schoolName: '大连理工大学(02)',
      detail: { 2023: 717, 2024: 739, 2025: 745 },
      stats,
    });

    // 明细值不被统计表覆盖（含 2023 的 640 中外合作极值），只记录差异
    expect(resolved).toEqual([
      { year: 2023, score: 717, source: 'detail', detailScore: 717, delta: -77, excludedSpecialScore: null },
      { year: 2024, score: 739, source: 'detail', detailScore: 739, delta: -57, excludedSpecialScore: null },
      { year: 2025, score: 745, source: 'detail', detailScore: 745, delta: -71, excludedSpecialScore: null },
    ]);
  });

  it('明细缺年时用统计表补充，并标注 stats', () => {
    const stats = aggregateSchoolMinScores([
      statsRow({ school_name: '华中科技大学', school_code: '1048', score_2023: 660 }),
      statsRow({ school_name: '华中科技大学', school_code: '1102', score_2024: 664 }),
    ]);

    const resolved = resolveYearlyMinScores({
      schoolName: '华中科技大学(03)',
      detail: { 2023: null, 2024: null, 2025: 671 },
      stats,
    });

    expect(resolved).toEqual([
      { year: 2023, score: 660, source: 'stats', detailScore: null, delta: null, excludedSpecialScore: null },
      { year: 2024, score: 664, source: 'stats', detailScore: null, delta: null, excludedSpecialScore: null },
      { year: 2025, score: 671, source: 'detail', detailScore: 671, delta: null, excludedSpecialScore: null },
    ]);
  });

  it('统计表 min 被中外合作拉低时，用普通类型最低分替代并标注剔除', () => {
    const stats = aggregateSchoolMinScores([
      statsRow({ school_name: '大连理工大学', school_code: '2025X', score_2025: 640 }),
    ]);
    const normalMin = buildNormalSchoolMinScores([
      { school_name: '大连理工大学', year: 2025, score: 745, group_name: '大连理工大学(02)', batch_type: '本科普通批' },
      { school_name: '大连理工大学', year: 2025, score: 673, group_name: '大连理工大学(盘锦校区)(02)', batch_type: '本科普通批' },
      { school_name: '大连理工大学', year: 2025, score: 640, group_name: '大连理工大学(中外合作办学)(05)', batch_type: '本科普通批' },
    ]);

    const resolved = resolveYearlyMinScores({
      schoolName: '大连理工大学(02)',
      detail: { 2023: null, 2024: null, 2025: null },
      stats,
      normalMin,
    });

    const y2025 = resolved.find(item => item.year === 2025)!;
    // 2025 普通类型最低是盘锦 673，不是主校区 745，也不是中外合作 640
    expect(y2025).toMatchObject({ score: 673, source: 'stats_excluding_special', excludedSpecialScore: 640 });
  });

  it('明细存在时即使统计表含 640 中外合作也保留组级值，并记录被剔除分数', () => {
    const stats = aggregateSchoolMinScores([
      statsRow({ school_name: '大连理工大学', school_code: '2025X', score_2025: 640 }),
    ]);
    const normalMin = buildNormalSchoolMinScores([
      { school_name: '大连理工大学', year: 2025, score: 640, group_name: '大连理工大学(中外合作办学)(05)', batch_type: '本科普通批' },
      { school_name: '大连理工大学', year: 2025, score: 745, group_name: '大连理工大学(02)', batch_type: '本科普通批' },
    ]);

    const y2025 = resolveYearlyMinScores({
      schoolName: '大连理工大学(02)',
      detail: { 2023: null, 2024: null, 2025: 745 },
      stats,
      normalMin,
    }).find(item => item.year === 2025)!;

    expect(y2025).toMatchObject({
      score: 745,
      source: 'detail',
      delta: -105,
      excludedSpecialScore: 640,
    });
  });

  it('明细与统计表都没有时标 unavailable', () => {
    const resolved = resolveYearlyMinScores({
      schoolName: '不存在的大学',
      detail: { 2023: null, 2024: null, 2025: null },
      stats: new Map(),
    });

    expect(resolved.every(item => item.source === 'unavailable' && item.score === null)).toBe(true);
  });

  it('collectMinScoreDiffs 记录明细/统计差异与剔除的特殊类型分数', () => {
    const diffs = collectMinScoreDiffs([
      {
        name: '大连理工大学(02)',
        schoolMinScores: [
          { year: 2025, score: 745, source: 'detail', detailScore: 745, delta: -105, excludedSpecialScore: 640 },
          { year: 2024, score: 682, source: 'detail', detailScore: 682, delta: 0, excludedSpecialScore: null },
        ],
      },
    ]);

    expect(diffs).toEqual([
      { name: '大连理工大学(02)', year: 2025, stats: 745, detail: 745, delta: -105, excludedSpecialScore: 640 },
    ]);
  });
});

describe('特殊类型识别（中外合作/专项/预科等不计入院校最低分）', () => {
  it('中外合作与专项批次被判为特殊类型', () => {
    expect(isSpecialAdmissionType({ groupName: '大连理工大学(中外合作办学)(05)' })).toBe(true);
    expect(isSpecialAdmissionType({ groupName: '某大学(01)', batchType: '国家专项计划' })).toBe(true);
    expect(isSpecialAdmissionType({ groupName: '某大学(少数民族预科班)(02)' })).toBe(true);
  });

  it('普通本科普通批组不算特殊类型', () => {
    expect(isSpecialAdmissionType({ groupName: '大连理工大学(02)', batchType: '本科普通批' })).toBe(false);
    expect(isSpecialAdmissionType({ groupName: '大连理工大学(盘锦校区)(02)', batchType: '本科普通批' })).toBe(false);
  });

  it('buildNormalSchoolMinScores 同时给出普通最低分与被剔除的特殊类型最低分', () => {
    const aggregated = buildNormalSchoolMinScores([
      { school_name: '大连理工大学', year: 2025, score: 745, group_name: '大连理工大学(02)', batch_type: '本科普通批' },
      { school_name: '大连理工大学', year: 2025, score: 673, group_name: '大连理工大学(盘锦校区)(02)', batch_type: '本科普通批' },
      { school_name: '大连理工大学', year: 2025, score: 640, group_name: '大连理工大学(中外合作办学)(05)', batch_type: '本科普通批' },
    ]);

    expect(lookupNormalSchoolMin(aggregated, '大连理工大学(02)')).toEqual({
      2025: { normal: 673, special: 640 },
    });
  });
});
