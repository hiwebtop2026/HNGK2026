import { describe, it, expect } from 'vitest';
import {
  STATS_FALLBACK_YEARS,
  aggregateSchoolMinScores,
  collectMinScoreDiffs,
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

describe('统计表优先（2023–2025）、明细仅核对，并记录差异', () => {
  it('统计表有值时以统计表为准，明细差异写入 delta', () => {
    const stats = aggregateSchoolMinScores([
      statsRow({ school_name: '大连理工大学', school_code: '0428', score_2023: 670 }),
      statsRow({ school_name: '大连理工大学', school_code: '0432', score_2024: 682 }),
      statsRow({ school_name: '大连理工大学', school_code: '0435', score_2025: 674 }),
    ]);

    const resolved = resolveYearlyMinScores({
      schoolName: '大连理工大学(02)',
      detail: { 2023: 717, 2024: 739, 2025: 745 },
      stats,
    });

    // 统计表优先：2023–2025 展示统计表值，明细值保留在 detailScore 供核对
    expect(resolved).toEqual([
      { year: 2023, score: 670, source: 'stats', detailScore: 717, delta: -47 },
      { year: 2024, score: 682, source: 'stats', detailScore: 739, delta: -57 },
      { year: 2025, score: 674, source: 'stats', detailScore: 745, delta: -71 },
    ]);
  });

  it('统计表缺该年时退回明细，并标注 detail', () => {
    const stats = aggregateSchoolMinScores([
      statsRow({ school_name: '华北电力大学', school_code: '0049', score_2023: 660 }),
      statsRow({ school_name: '华北电力大学', school_code: '0157', score_2024: 657 }),
    ]);

    const resolved = resolveYearlyMinScores({
      schoolName: '华北电力大学(北京)(04)',
      detail: { 2023: null, 2024: null, 2025: 671 },
      stats,
    });

    expect(resolved).toEqual([
      { year: 2023, score: 660, source: 'stats', detailScore: null, delta: null },
      { year: 2024, score: 657, source: 'stats', detailScore: null, delta: null },
      { year: 2025, score: 671, source: 'detail', detailScore: 671, delta: null },
    ]);
  });

  it('统计表与明细都没有时标 unavailable', () => {
    const resolved = resolveYearlyMinScores({
      schoolName: '不存在的大学',
      detail: { 2023: null, 2024: null, 2025: null },
      stats: new Map(),
    });

    expect(resolved.every(item => item.source === 'unavailable' && item.score === null)).toBe(true);
  });

  it('collectMinScoreDiffs 只收集两者都存在且不相等的年份', () => {
    const diffs = collectMinScoreDiffs([
      {
        name: '大连理工大学(02)',
        schoolMinScores: [
          { year: 2023, score: 670, source: 'stats', detailScore: 717, delta: -47 },
          { year: 2024, score: 682, source: 'stats', detailScore: 682, delta: 0 },
          { year: 2025, score: 671, source: 'detail', detailScore: 671, delta: null },
        ],
      },
    ]);

    expect(diffs).toEqual([
      { name: '大连理工大学(02)', year: 2023, stats: 670, detail: 717, delta: -47 },
    ]);
  });
});
