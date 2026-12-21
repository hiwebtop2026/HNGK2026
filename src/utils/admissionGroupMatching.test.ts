import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

/**
 * 院校专业组匹配键回归测试（问题 1 / 问题 2）
 *
 * 数据来源（均为仓库内已核实口径，非构造值）：
 * - 2023–2025 投档线：仓库根目录 admission_scores_data.json 中
 *   大连理工大学 / 华北电力大学 的原始记录。这两所校在 2023–2025 的
 *   school_name 都是不带校区的母体校名（「大连理工大学」「华北电力大学」），
 *   校区只写在 group_name 里（「大连理工大学(盘锦校区)(02)」）。
 * - 2026 投档线：scripts/importAdmissionScores2026.mjs 的 validateRow 明确把
 *   school_name 写成 group_name 剥离末尾组号后的结果（含校区），
 *   因此 2026 行的 school_name 是「华北电力大学(北京)」「大连理工大学(盘锦校区)」。
 *   本用例中的 2026 分值取自三份导出（730 分 / 697 分方案）里的 2026 投档线列。
 */

const h = vi.hoisted(() => ({
  getByProvinceAndYear: vi.fn(),
}));

vi.mock('../services/admissionScoreService', () => ({
  admissionScoreService: {
    getByProvinceAndYear: h.getByProvinceAndYear,
  },
}));

import { loadSchoolDataFromSupabase, getYearCoverage } from './supabaseDataLoader';
import { cacheService } from '../services/cacheService';
import { getRefScore } from './dataUtils';
import { filterSchoolsAsync } from './volunteerUtils';

type Row = {
  year: number;
  group_code: string;
  group_name: string;
  school_name: string;
  school_code: string;
  group_number: string;
  subject_requirement: string;
  score: number;
  plan_count: number | null;
  admission_count: number | null;
  batch_type: string;
  province: string;
};

const row = (
  year: number,
  groupCode: string,
  groupName: string,
  schoolName: string,
  groupNumber: string,
  score: number
): Row => ({
  year,
  group_code: groupCode,
  group_name: groupName,
  school_name: schoolName,
  school_code: groupCode.slice(0, 4),
  group_number: groupNumber,
  subject_requirement: '54',
  score,
  plan_count: null,
  admission_count: null,
  batch_type: '本科普通批',
  province: '海南',
});

// 口径说明：2023–2025 数值全部取自仓库根目录 admission_scores_data.json；
// 2026 数值只使用三份导出中可逐条核对的：大连理工(02)=753、盘锦(02)=675、
// 华电北京(04)=730、哈工程 04–07=722/730/720/717。
// 评审核对提到的“盘锦 674/662、保定 652/655”在本环境没有对应快照文件可校验，
// 因此未写入夹具（674/652 是 2025 年盘锦(01)/保定(01) 的真实值，与 2026 无关），
// 等提供权威 2026 快照后再校准。

// 大连理工：主校区与盘锦校区共用同一个 group_number「(02)」，
// 2023–2025 的 school_name 均为母体校名，2026 起 school_name 带校区。
const DALIAN_ROWS: Row[] = [
  row(2023, '042802', '大连理工大学(02)', '大连理工大学', '(02)', 717),
  row(2024, '043202', '大连理工大学(02)', '大连理工大学', '(02)', 739),
  row(2025, '043502', '大连理工大学(02)', '大连理工大学', '(02)', 745),
  row(2023, '054201', '大连理工大学(盘锦校区)(01)', '大连理工大学', '(01)', 670),
  row(2024, '054601', '大连理工大学(盘锦校区)(01)', '大连理工大学', '(01)', 682),
  row(2025, '054901', '大连理工大学(盘锦校区)(01)', '大连理工大学', '(01)', 674),
  row(2024, '054602', '大连理工大学(盘锦校区)(02)', '大连理工大学', '(02)', 670),
  row(2025, '054902', '大连理工大学(盘锦校区)(02)', '大连理工大学', '(02)', 673),
  row(2026, '043602', '大连理工大学(02)', '大连理工大学', '(02)', 753),
  row(2026, '054602', '大连理工大学(盘锦校区)(02)', '大连理工大学(盘锦校区)', '(02)', 675),
];

// 华北电力：2023–2025 school_name 为「华北电力大学」，2026 起带校区；
// 北京(04) 与保定(04) 共用 group_number「(04)」。
const NCEPU_ROWS: Row[] = [
  row(2023, '004904', '华北电力大学(北京)(04)', '华北电力大学', '(04)', 660),
  row(2024, '004904', '华北电力大学(北京)(04)', '华北电力大学', '(04)', 664),
  row(2025, '004904', '华北电力大学(北京)(04)', '华北电力大学', '(04)', 671),
  row(2026, '015704', '华北电力大学(保定)(04)', '华北电力大学(保定)', '(04)', 667),
  row(2026, '004904', '华北电力大学(北京)(04)', '华北电力大学(北京)', '(04)', 730),
];

// 哈工程：730 分投产后导出里同一院校进了 4 个专业组（04–07），且都只有 2026 一年数据。
// 2026 投档线取自该导出（722/730/720/717）；组代码未在导出中提供，
// 这里用 202604…202607 作为夹具唯一键，不代表真实 group_code。
const HARBIN_ROWS: Row[] = [
  row(2026, '202604', '哈尔滨工程大学(04)', '哈尔滨工程大学', '(04)', 722),
  row(2026, '202605', '哈尔滨工程大学(05)', '哈尔滨工程大学', '(05)', 730),
  row(2026, '202606', '哈尔滨工程大学(06)', '哈尔滨工程大学', '(06)', 720),
  row(2026, '202607', '哈尔滨工程大学(07)', '哈尔滨工程大学', '(07)', 717),
];

const ALL_ROWS = [...DALIAN_ROWS, ...NCEPU_ROWS, ...HARBIN_ROWS];

const byYear = (year: number) => ALL_ROWS.filter(r => r.year === year);

const findGroup = (
  groups: Array<{
    name: string;
    code: string;
    score2023: number | null;
    score2024: number | null;
    score2025: number | null;
    score2026?: number | null;
    missingYears?: number[];
    missingYearReasons?: Record<number, string>;
    sourceKind?: string | null;
    matchStatus?: string | null;
    refYear?: number | null;
  }>,
  name: string
) => groups.find(g => g.name === name);

const refScoreOf = (g: { score2026?: number | null; score2025: number | null; score2024: number | null }) =>
  getRefScore(g.score2026 ?? null, g.score2025, g.score2024);

beforeEach(() => {
  cacheService.clear();
  localStorage.clear();
  h.getByProvinceAndYear.mockReset();
  h.getByProvinceAndYear.mockImplementation(async (_province: string, year: number) => byYear(year));
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'info').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('问题 1：同校不同校区不得串组（大连理工 02 主校区 / 盘锦校区）', () => {
  it('主校区 (02) 的 2025 投档线应取 745，而不是盘锦校区的 673', async () => {
    const groups = await loadSchoolDataFromSupabase('海南');
    const main = findGroup(groups, '大连理工大学(02)');

    expect(main).toBeDefined();
    expect(main!.score2026).toBe(753);
    expect(main!.score2025).toBe(745);
    expect(main!.score2024).toBe(739);
    expect(main!.score2023).toBe(717);
  });

  it('主校区 (02) 等效参考线应为 748（bug 版本为 727）', async () => {
    const groups = await loadSchoolDataFromSupabase('海南');
    const main = findGroup(groups, '大连理工大学(02)');

    expect(refScoreOf(main!)).toBe(748);
  });

  it('盘锦校区 (02) 独立成组，保留自己的 673', async () => {
    const groups = await loadSchoolDataFromSupabase('海南');
    const panjin = findGroup(groups, '大连理工大学(盘锦校区)(02)');

    expect(panjin).toBeDefined();
    expect(panjin!.score2026).toBe(675);
    expect(panjin!.score2025).toBe(673);
    expect(panjin!.code).toBe('054602');
    expect(mainAndPanjinAreDistinct(groups)).toBe(true);
  });

  const mainAndPanjinAreDistinct = (groups: Array<{ name: string; code: string }>) => {
    const main = groups.find(g => g.name === '大连理工大学(02)');
    const panjin = groups.find(g => g.name === '大连理工大学(盘锦校区)(02)');
    return Boolean(main && panjin && main.code !== panjin.code);
  };
});

describe('问题 2：校名带不带校区后缀都必须接上历史（华北电力 北京 04）', () => {
  it('北京 (04) 应恢复 2026/2025/2024/2023 = 730/671/664/660', async () => {
    const groups = await loadSchoolDataFromSupabase('海南');
    const beijing = findGroup(groups, '华北电力大学(北京)(04)');

    expect(beijing).toBeDefined();
    expect(beijing!.score2026).toBe(730);
    expect(beijing!.score2025).toBe(671);
    expect(beijing!.score2024).toBe(664);
    expect(beijing!.score2023).toBe(660);
  });

  it('北京 (04) 等效参考线应为 699（bug 版本为 730）', async () => {
    const groups = await loadSchoolDataFromSupabase('海南');
    const beijing = findGroup(groups, '华北电力大学(北京)(04)');

    expect(refScoreOf(beijing!)).toBe(699);
  });

  it('北京 (04) 与保定 (04) 共用组号但不得互相覆盖', async () => {
    const groups = await loadSchoolDataFromSupabase('海南');
    const beijing = findGroup(groups, '华北电力大学(北京)(04)');
    const baoding = findGroup(groups, '华北电力大学(保定)(04)');

    expect(beijing).toBeDefined();
    expect(baoding).toBeDefined();
    // 保定 (04) 2026 投档线 667（取自 697 分导出），不得覆盖北京 (04) 的 730
    expect(baoding!.score2026).toBe(667);
    expect(beijing!.score2026).toBe(730);
    expect(beijing!.score2025).toBe(671);
  });

  it('同一专业组不得重复出现（2026 与历史年份必须合并为一条）', async () => {
    const groups = await loadSchoolDataFromSupabase('海南');
    const beijing = groups.filter(g => g.name === '华北电力大学(北京)(04)');

    expect(beijing).toHaveLength(1);
  });
});

describe('P0：缓存键版本化（上线后不得继续返回修复前聚合结果）', () => {
  it('旧版 loadSchoolData 键会被清掉，读取不命中 673 的旧快照', async () => {
    const legacyKey = 'gaokao_cache:loadSchoolData:["海南"]';
    const stale = [{
      code: '043502',
      name: '大连理工大学(02)',
      subject: 54,
      subject_requirement: '54',
      province: '海南',
      level: '985',
      nature: '公办',
      region: '海南',
      score2026: 753,
      score2025: 673,
      score2024: 670,
      score2023: 717,
      groupNumber: '(02)',
      planCount: null,
    }];
    localStorage.setItem(legacyKey, JSON.stringify({ data: stale, timestamp: Date.now() }));

    const groups = await loadSchoolDataFromSupabase('海南');
    const main = groups.find(g => g.name === '大连理工大学(02)')!;

    expect(main.score2025).toBe(745);
    expect(localStorage.getItem(legacyKey)).toBeNull();
    expect(localStorage.getItem('gaokao_cache:loadSchoolData:v2:["海南"]')).toBeNull();
    expect(localStorage.getItem('gaokao_cache:loadSchoolData:v3:["海南"]')).not.toBeNull();
  });
});

describe('四年覆盖率（2023–2026）验收项', () => {
  it('大连理工 (02) 与华电北京 (04) 修复后四年齐全，无缺失年份', async () => {
    const groups = await loadSchoolDataFromSupabase('海南');
    const dalian = findGroup(groups, '大连理工大学(02)')!;
    const ncepu = findGroup(groups, '华北电力大学(北京)(04)')!;

    expect(dalian.missingYears).toEqual([]);
    expect(ncepu.missingYears).toEqual([]);
    expect(getDataYearsOf(dalian)).toEqual([2026, 2025, 2024, 2023]);
    expect(getDataYearsOf(ncepu)).toEqual([2026, 2025, 2024, 2023]);
  });

  it('getYearCoverage 能统计四年齐全的比例并列出缺年原因', async () => {
    const groups = await loadSchoolDataFromSupabase('海南');
    const coverage = getYearCoverage(groups);

    expect(coverage.total).toBe(groups.length);
    expect(coverage.full).toBeGreaterThan(0);
    // 盘锦 (02) 2023 年只有 (01) 组，按「同校区 + 同选科 1:1」认领为 670，
    // 因此四年齐全，不再以「组号不匹配」丢历史。
    const panjin02 = findGroup(groups, '大连理工大学(盘锦校区)(02)')!;
    expect(panjin02.score2023).toBe(670);
    expect(panjin02.matchStatus).toBe('rebound');
    expect(panjin02.missingYears).toEqual([]);
    expect(coverage.incomplete.find(item => item.name === '大连理工大学(盘锦校区)(02)')).toBeUndefined();
  });

  it('缺年原因可区分「同选科候选被占用」与「校区不匹配」', async () => {
    h.getByProvinceAndYear.mockImplementation(async (_province: string, year: number) => {
      if (year === 2026) {
        return [
          row(2026, '000105', '甲大学(北京)(05)', '甲大学(北京)', '(05)', 690),
          row(2026, '000106', '甲大学(北京)(06)', '甲大学(北京)', '(06)', 680),
        ];
      }
      if (year === 2025) {
        // 北京校区当年只有 03 组：05 组按 1:1 认领，06 组只能标记“已被占用”
        return [row(2025, '000103', '甲大学(北京)(03)', '甲大学(北京)', '(03)', 695)];
      }
      if (year === 2024) {
        // 2024 只有保定校区上报 → 北京校区各组属于“校区不匹配”
        return [row(2024, '000206', '甲大学(保定)(06)', '甲大学', '(06)', 655)];
      }
      return [];
    });

    const groups = await loadSchoolDataFromSupabase('海南');
    const group05 = findGroup(groups, '甲大学(北京)(05)')!;
    const group06 = findGroup(groups, '甲大学(北京)(06)')!;

    expect(group05.score2025).toBe(695);
    expect(group05.matchStatus).toBe('rebound');
    expect(group06.score2025).toBeNull();
    expect(group06.missingYearReasons?.[2025]).toBe('匹配失败：同选科候选已被其他组 1:1 占用');
    expect(group06.missingYearReasons?.[2024]).toBe('同年该院校以其他校区/校名上报（校区不匹配）');
    expect(group05.missingYearReasons?.[2023]).toBe('源数据无该年记录');
  });
});

/** 与 volunteerUtils.getDataYears 同口径：只统计真实有值的年份 */
function getDataYearsOf(group: {
  score2026?: number | null;
  score2025: number | null;
  score2024: number | null;
  score2023: number | null;
}): number[] {
  return [
    [2026, group.score2026],
    [2025, group.score2025],
    [2024, group.score2024],
    [2023, group.score2023],
  ]
    .filter(([, score]) => typeof score === 'number' && (score as number) > 0)
    .map(([year]) => year as number);
}

describe('真实哈工程 4 组夹具（单年数据、同校多组）', () => {
  it('4 个专业组各自独立，且缺年原因均为「源数据无该年记录」', async () => {
    const groups = await loadSchoolDataFromSupabase('海南');
    const harbin = groups.filter(g => g.schoolName === '哈尔滨工程大学');

    expect(harbin.map(g => g.groupNumber).sort()).toEqual(['4', '5', '6', '7']);
    expect(harbin.map(g => g.score2026).sort((a, b) => (b ?? 0) - (a ?? 0))).toEqual([730, 722, 720, 717]);

    for (const group of harbin) {
      expect(group.missingYears).toEqual([2023, 2024, 2025]);
      expect(group.missingYearReasons?.[2023]).toBe('源数据无该年记录');
    }
  });

  it('覆盖率统计把 4 个组都算作不完整，并给出缺年年份', async () => {
    const groups = await loadSchoolDataFromSupabase('海南');
    const coverage = getYearCoverage(groups);
    const harbinIncomplete = coverage.incomplete.filter(item => item.name.startsWith('哈尔滨工程大学'));

    expect(harbinIncomplete).toHaveLength(4);
    expect(harbinIncomplete.every(item => item.missingYears.length === 3)).toBe(true);
  });
});

describe('730 分下两条症状志愿的档位结果（等效线口径一致后）', () => {
  it('华电北京 (04)：等效线 699，档位「保」；大连理工 (02)：等效线 748', async () => {
    const groups = await loadSchoolDataFromSupabase('海南');
    const dalian = findGroup(groups, '大连理工大学(02)')!;
    const ncepu = findGroup(groups, '华北电力大学(北京)(04)')!;

    const results = await filterSchoolsAsync(
      [dalian as never, ncepu as never],
      730,
      15,
      0,
      2,
      [],
      [],
      [],
      [],
      '稳妥',
      [],
      [],
      [],
      '海南'
    );

    const ncepuResult = results.find(r => r.name === '华北电力大学(北京)(04)')!;
    const dalianResult = results.find(r => r.name === '大连理工大学(02)')!;

    expect(ncepuResult.refScore).toBe(699);
    expect(ncepuResult.tier).toBe('保');
    expect(ncepuResult.admissionProbability).toBeGreaterThanOrEqual(80);

    // 748 > 730，按现有阈值应为「冲」；任务书写的「稳」与等效线口径不一致，
    // 这里按实际计算结果锁定，避免为了满足预期而改动分档阈值。
    expect(dalianResult.refScore).toBe(748);
    expect(dalianResult.tier).toBe('冲');
  });
});
