import { normalizeSchoolKey, toBaseSchoolName } from '../lib/schoolName';
import type { SchoolScoreStats } from '../services/admissionScoreService';

/**
 * 院校最低分（2023–2025）的统计表兜底口径
 *
 * 背景：2023–2025 的院校最低分以视图 admission_score_stats 的 score_YYYY 为准
 * （评审确认的准确口径）；admission_scores 的组行明细只用于组级核对与差异留痕。
 * 两者不一致时统计表优先，差值写入 YearlyMinScore.delta。
 *
 * 视图定义（supabase_admission_scores.sql）：
 *   GROUP BY school_name, school_code
 *   MIN(score) FILTER (WHERE year = 2023/2024/2025) AS score_2023/2024/2025
 * 因此每行对应「一个 school_code + 一行」，而 school_code 逐年会变：
 * 同一所学校可能拆成多行，每行只有一个年份非空。跨年不能用 school_code 当键，
 * 必须按 school_name 逐年在多行之间聚合（取最低，符合“院校最低分”语义）。
 *
 * 边界：视图没有 province 维度与校区维度，取到的是“该校当年所有专业组的最低分”。
 * 因此它只用于补齐**明细缺失年份的展示值**，绝不参与组级投档线、等效线与档位计算；
 * 导出时会在「投档线来源」列标注「统计表(校级)」。
 */

export type MinScoreSource =
  | 'detail'
  | 'detail_excluding_special'
  | 'stats'
  | 'stats_excluding_special'
  | 'unavailable';

export interface YearlyMinScore {
  year: number;
  score: number | null;
  source: MinScoreSource;
  /** 明细（admission_scores 组行）中的同校同年值，仅用于来源核对 */
  detailScore?: number | null;
  /** 统计表值 - 明细值；两者都存在且不一致时用于导出/日志记录差异 */
  delta?: number | null;
  /** 被剔除出「院校最低分」的特殊类型最低分（如中外合作 640） */
  excludedSpecialScore?: number | null;
}

/**
 * 中外合作办学 / 特殊类型招生：这些组的分通常明显低于普通组，
 * 不能直接当作“院校最低分”，否则院校线会被 640 这类中外合作值拉低。
 */
const SPECIAL_TYPE_PATTERNS: RegExp[] = [
  /中外合作/,
  /合作办学/,
  /[（(]中外[）)]/,
  /国家专项/,
  /地方专项/,
  /高校专项/,
  /专项计划/,
  /预科/,
  /民族班/,
  /定向/,
  /高水平艺术团/,
  /高水平运动队/,
];

export function isSpecialAdmissionType(params: {
  groupName?: string | null;
  batchType?: string | null;
}): boolean {
  const text = `${params.groupName ?? ''} ${params.batchType ?? ''}`;
  return SPECIAL_TYPE_PATTERNS.some(pattern => pattern.test(text));
}

export interface SchoolYearlyScoreRow {
  school_name: string;
  year: number;
  score: number;
  group_name?: string | null;
  batch_type?: string | null;
}

export interface NormalSchoolMin {
  /** 剔除中外合作/特殊类型后的校级最低分 */
  normal: number | null;
  /** 被剔除的特殊类型最低分（用于导出标注，如中外合作 640） */
  special: number | null;
}

/**
 * 从 admission_scores 的组行按「校名 + 年份」聚合：
 * - normal：剔除中外合作/专项/预科等特殊类型后的最低分（真正的院校最低分）；
 * - special：被剔除的特殊类型最低分，仅用于标注。
 * 同样兼容校区名到母体校名的回退。
 */
export function buildNormalSchoolMinScores(
  rows: SchoolYearlyScoreRow[]
): Map<string, Partial<Record<number, NormalSchoolMin>>> {
  const aggregated = new Map<string, Partial<Record<number, NormalSchoolMin>>>();
  const keysOf = (schoolName: string): string[] => {
    const keys = [normalizeSchoolKey(schoolName)];
    const base = normalizeSchoolKey(toBaseSchoolName(schoolName));
    if (base && !keys.includes(base)) keys.push(base);
    return keys;
  };

  for (const row of rows) {
    if (typeof row.score !== 'number' || row.score <= 0) continue;
    const isSpecial = isSpecialAdmissionType({ groupName: row.group_name, batchType: row.batch_type });

    for (const key of keysOf(row.school_name ?? '')) {
      if (!key) continue;
      const perYear = aggregated.get(key) ?? {};
      const current = perYear[row.year] ?? { normal: null, special: null };
      if (isSpecial) {
        current.special = current.special === null ? row.score : Math.min(current.special, row.score);
      } else {
        current.normal = current.normal === null ? row.score : Math.min(current.normal, row.score);
      }
      perYear[row.year] = current;
      aggregated.set(key, perYear);
    }
  }

  return aggregated;
}

export function lookupNormalSchoolMin(
  aggregated: Map<string, Partial<Record<number, NormalSchoolMin>>>,
  schoolName: string
): Partial<Record<number, NormalSchoolMin>> {
  return (
    aggregated.get(normalizeSchoolKey(schoolName)) ??
    aggregated.get(normalizeSchoolKey(toBaseSchoolName(schoolName))) ??
    {}
  );
}

/** 统计表能兜底的年份（2026 没有 score_2026，只能走明细） */
export const STATS_FALLBACK_YEARS = [2023, 2024, 2025] as const;

function pickYearScore(row: SchoolScoreStats, year: number): number | null {
  const value = year === 2023 ? row.score_2023 : year === 2024 ? row.score_2024 : row.score_2025;
  return typeof value === 'number' && value > 0 ? value : null;
}

/**
 * 把统计表按「校名 + 年份」聚合为校级最低分。
 * 同一学校多个 school_code 行、每行只有一个年份时，逐年在可用行之间取最低。
 */
export function aggregateSchoolMinScores(
  rows: SchoolScoreStats[]
): Map<string, Partial<Record<number, number>>> {
  const aggregated = new Map<string, Partial<Record<number, number>>>();

  for (const row of rows) {
    const key = normalizeSchoolKey(row.school_name ?? '');
    if (!key) continue;

    const perYear = aggregated.get(key) ?? {};
    for (const year of STATS_FALLBACK_YEARS) {
      const score = pickYearScore(row, year);
      if (score === null) continue;
      const previous = perYear[year];
      perYear[year] = previous === undefined ? score : Math.min(previous, score);
    }
    aggregated.set(key, perYear);

    // 同时按母体校名建索引：明细里的校区名（大连理工大学(盘锦校区)）
    // 也能命中统计表里 2023–2025 的母体校名行。
    const baseKey = normalizeSchoolKey(toBaseSchoolName(row.school_name ?? ''));
    if (baseKey && baseKey !== key) {
      const basePerYear = aggregated.get(baseKey) ?? {};
      for (const year of STATS_FALLBACK_YEARS) {
        const score = pickYearScore(row, year);
        if (score === null) continue;
        const previous = basePerYear[year];
        basePerYear[year] = previous === undefined ? score : Math.min(previous, score);
      }
      aggregated.set(baseKey, basePerYear);
    }
  }

  return aggregated;
}

/** 取某校（含校区名回退到母体校名）的统计表校级最低分 */
export function lookupSchoolMinScores(
  aggregated: Map<string, Partial<Record<number, number>>>,
  schoolName: string
): Partial<Record<number, number>> {
  return (
    aggregated.get(normalizeSchoolKey(schoolName)) ??
    aggregated.get(normalizeSchoolKey(toBaseSchoolName(schoolName))) ??
    {}
  );
}

/**
 * 逐年给出院校最低分与来源。
 *
 * 口径（评审确认）：2023–2025 以 admission_score_stats 的 score_YYYY 为准，
 * 明细（admission_scores 组行）只用于组级核对；两者不一致时统计表优先，
 * 并把差值写进 delta，供导出与日志记录。
 * 统计表缺该年时退回明细；两者都没有记 unavailable（导出写「不可用」）。
 * 2026 没有 score_2026，不参与统计表口径，由调用方直接用明细。
 */
export function resolveYearlyMinScores(params: {
  schoolName: string;
  detail: Partial<Record<number, number | null | undefined>>;
  stats: Map<string, Partial<Record<number, number>>>;
  /** 剔除特殊类型后的校级最低分（由 admission_scores 组行聚合） */
  normalMin?: Map<string, Partial<Record<number, NormalSchoolMin>>>;
}): YearlyMinScore[] {
  const statsScores = lookupSchoolMinScores(params.stats, params.schoolName);
  const normalScores = params.normalMin
    ? lookupNormalSchoolMin(params.normalMin, params.schoolName)
    : {};

  return STATS_FALLBACK_YEARS.map(year => {
    const rawDetail = params.detail[year];
    const detailScore = typeof rawDetail === 'number' && rawDetail > 0 ? rawDetail : null;
    const statsScore = statsScores[year];
    const statsValue = typeof statsScore === 'number' && statsScore > 0 ? statsScore : null;
    const normalEntry = normalScores[year];
    const normalScore = normalEntry?.normal ?? null;
    const specialScore = normalEntry?.special ?? null;

    // 口径：明细（admission_scores 组行）是唯一组级来源，两者冲突时保留明细值，
    // 只把统计表差值记录下来（delta = 统计 - 明细），不静默覆盖。
    if (detailScore !== null) {
      return {
        year,
        score: detailScore,
        source: 'detail' as const,
        detailScore,
        delta: statsValue === null ? null : statsValue - detailScore,
        excludedSpecialScore: specialScore,
      };
    }

    // 明细缺该年时才用校级补充，并优先剔除中外合作/专项等特殊类型：
    // 统计表 min 若低于“普通类型最低分”，说明它来自特殊类型，不能直接当院校最低分。
    if (statsValue !== null && normalScore !== null && statsValue < normalScore) {
      return {
        year,
        score: normalScore,
        source: 'stats_excluding_special' as const,
        detailScore: null,
        delta: null,
        excludedSpecialScore: statsValue,
      };
    }
    if (statsValue !== null) {
      return {
        year,
        score: statsValue,
        source: 'stats' as const,
        detailScore: null,
        delta: null,
        excludedSpecialScore: specialScore,
      };
    }
    if (normalScore !== null) {
      return {
        year,
        score: normalScore,
        source: 'detail_excluding_special' as const,
        detailScore: null,
        delta: null,
        excludedSpecialScore: specialScore,
      };
    }

    return { year, score: null, source: 'unavailable' as const, detailScore: null, delta: null, excludedSpecialScore: null };
  });
}

/**
 * 汇总「统计表 vs 明细」的差异，供导出日志留痕。
 * 只统计两者都存在且不相等的年份。
 */
export function collectMinScoreDiffs(
  items: Array<{ name: string; schoolMinScores?: YearlyMinScore[] }>
): Array<{
  name: string;
  year: number;
  stats: number | null;
  detail: number | null;
  delta: number;
  excludedSpecialScore: number | null;
}> {
  const diffs: Array<{
    name: string;
    year: number;
    stats: number | null;
    detail: number | null;
    delta: number;
    excludedSpecialScore: number | null;
  }> = [];

  for (const item of items) {
    for (const entry of item.schoolMinScores ?? []) {
      if (entry.source === 'unavailable') continue;
      const hasDelta = typeof entry.delta === 'number' && entry.delta !== 0;
      const hasExclusion = typeof entry.excludedSpecialScore === 'number';
      if (!hasDelta && !hasExclusion) continue;
      diffs.push({
        name: item.name,
        year: entry.year,
        stats: entry.score,
        detail: entry.detailScore ?? null,
        delta: entry.delta ?? 0,
        excludedSpecialScore: entry.excludedSpecialScore ?? null,
      });
    }
  }
  return diffs;
}
