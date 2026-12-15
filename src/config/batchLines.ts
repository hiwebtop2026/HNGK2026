/**
 * 各省普通类本科批 / 特殊类型招生控制线（官方公布值）
 *
 * 这是全站唯一的分数线真源：`dataUtils`（分数换算与位次参考）与
 * `volunteerUtils`（录取概率的批次线折减）都必须从这里取数，
 * 避免同一年的批次线在不同文件里各写一份、互相矛盾。
 *
 * 海南（标准分 900 分制，普通类不区分物理/历史）：
 * - 2026：本科批 479，特殊类型 568（海南省考试局 2026-06-25 公告）
 * - 2025：本科批 480，特殊类型 568（海南省考试局 2025-06-25 公告）
 * - 2024：本科批 483，特殊类型 568
 * - 2023：本科批 483，特殊类型 569
 *
 * 天津：仓库内历史遗留值，未能在仓库中找到官方出处，暂按原值保留，
 * 待有官方公告后再校正；只有海南数据参与当前产品口径。
 */
export interface ScoreLine {
  /** 本科批录取最低控制分数线 */
  batch: number;
  /** 特殊类型招生投档最低控制分数线（无则为 null） */
  special: number | null;
}

export const SCORE_LINES: Record<string, Record<number, ScoreLine>> = {
  '海南': {
    2026: { batch: 479, special: 568 },
    2025: { batch: 480, special: 568 },
    2024: { batch: 483, special: 568 },
    2023: { batch: 483, special: 569 },
  },
  '天津': {
    2026: { batch: 547, special: null },
    2025: { batch: 547, special: null },
    2024: { batch: 547, special: null },
    2023: { batch: 532, special: null },
  },
};

/** 取某省某年的本科批控制线，缺失返回 null */
export function getBatchLine(province: string, year: number): number | null {
  return SCORE_LINES[province]?.[year]?.batch ?? null;
}

/** 取某省某年的完整分数线（本科批 + 特殊类型），缺失返回 null */
export function getScoreLine(province: string, year: number): ScoreLine | null {
  return SCORE_LINES[province]?.[year] ?? null;
}
