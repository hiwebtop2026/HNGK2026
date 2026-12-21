import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

/**
 * 第一阶段：admission_scores 源头隔离（R0）+ 严格键 + 按年 1:1 匹配。
 *
 * 数据事实来自数据侧只读方案（10,911 行 / 一表三源 / 470 组选科变化 / 2024 夹逼缺口），
 * 本文件用最小夹具逐条锁定行为，不连接数据库：
 * - HL 占位（含 640 的 HL0077）不得成组、不得进历史分；
 * - 旧短码与官方同分去重、异分进隔离清单；
 * - `专业组（N）` 一律隔离；
 * - 严格键含选科，选科变化不得直连（北大 03：827 而非 838）；
 * - 2024 夹逼缺口只标注、不插值；
 * - 2026 无组的校区身份按 R4' 回退历史年并标 refYear；
 * - 导出新增 sourceKind / matchStatus / refYear，非官方来源拒绝导出。
 */

const h = vi.hoisted(() => ({
  getByProvinceAndYear: vi.fn(),
}));

vi.mock('../services/admissionScoreService', () => ({
  admissionScoreService: {
    getByProvinceAndYear: h.getByProvinceAndYear,
  },
}));

import {
  classifyAdmissionSource,
  deriveGroupNumber,
  canonicalSubjectCode,
  getAdmissionSourceReport,
  loadSchoolDataFromSupabase,
} from './supabaseDataLoader';
import { cacheService } from '../services/cacheService';
import {
  PLAN_EXPORT_HEADERS,
  buildPlanExportRow,
  validatePlanForExport,
  type VolunteerResult,
} from './volunteerUtils';

type Row = {
  id: string;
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

let seq = 0;
const row = (overrides: Partial<Row> & Pick<Row, 'year' | 'score'>): Row => {
  seq += 1;
  return {
    id: `row-${seq}`,
    group_code: '000101',
    group_name: '测试大学(01)',
    school_name: '测试大学',
    school_code: '0001',
    group_number: '(01)',
    subject_requirement: '54',
    plan_count: null,
    admission_count: null,
    batch_type: '本科普通批',
    province: '海南',
    ...overrides,
  };
};

const byYear = (rows: Row[]) => async (_province: string, year: number) =>
  rows.filter(item => item.year === year);

beforeEach(() => {
  cacheService.clear();
  localStorage.clear();
  h.getByProvinceAndYear.mockReset();
  seq = 0;
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'info').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('R0 来源分类', () => {
  it('按结构特征分类，不按分数/组号段推断', () => {
    expect(classifyAdmissionSource({ group_code: '043602', group_name: '大连理工大学(02)', group_number: '(02)' }))
      .toBe('official');
    expect(classifyAdmissionSource({ group_code: '123', group_name: '大连理工大学(02)', group_number: '' }))
      .toBe('legacy_short');
    expect(classifyAdmissionSource({ group_code: 'HL0077', group_name: '大连理工大学', group_number: '' }))
      .toBe('hl_placeholder');
    expect(classifyAdmissionSource({ group_code: 'HL0101', group_name: '中国石油大学(专业组（1）)', group_number: '专业组（1）' }))
      .toBe('nonstandard');
  });

  it('组号归一只认纯数字，`专业组（N）` 不可派生', () => {
    expect(deriveGroupNumber({ group_number: '(02)', group_name: '甲大学(02)' })).toBe('2');
    expect(deriveGroupNumber({ group_number: '', group_name: '甲大学(02)' })).toBe('2');
    expect(deriveGroupNumber({ group_number: '专业组（1）', group_name: '甲大学(专业组（1）)' })).toBeNull();
  });

  it('选科归一：54 与 45 同为 12，不限/000/空 为 0', () => {
    expect(canonicalSubjectCode('54')).toBe('12');
    expect(canonicalSubjectCode('45')).toBe('12');
    expect(canonicalSubjectCode('物+化(2科必选)')).toBe('12');
    expect(canonicalSubjectCode('000')).toBe('0');
    expect(canonicalSubjectCode('不限')).toBe('0');
    expect(canonicalSubjectCode(null)).toBe('0');
  });
});

describe('HL0077（大连理工 640）不得污染组级线', () => {
  it('占位行隔离，组级线仍取官方 753/745/739/717', async () => {
    h.getByProvinceAndYear.mockImplementation(byYear([
      row({ year: 2023, group_code: 'HL0077', group_name: '大连理工大学', school_name: '大连理工大学', school_code: 'HL00', group_number: '', subject_requirement: '物+化(2科必选)', score: 640, batch_type: '本科批' }),
      row({ year: 2024, group_code: 'HL0077', group_name: '大连理工大学', school_name: '大连理工大学', school_code: 'HL00', group_number: '', subject_requirement: '物+化(2科必选)', score: 640, batch_type: '本科批' }),
      row({ year: 2025, group_code: 'HL0077', group_name: '大连理工大学', school_name: '大连理工大学', school_code: 'HL00', group_number: '', subject_requirement: '物+化(2科必选)', score: 640, batch_type: '本科批' }),
      row({ year: 2023, group_code: '042802', group_name: '大连理工大学(02)', school_name: '大连理工大学', score: 717 }),
      row({ year: 2024, group_code: '043202', group_name: '大连理工大学(02)', school_name: '大连理工大学', score: 739 }),
      row({ year: 2025, group_code: '043502', group_name: '大连理工大学(02)', school_name: '大连理工大学', score: 745 }),
      row({ year: 2026, group_code: '043602', group_name: '大连理工大学(02)', school_name: '大连理工大学', score: 753 }),
    ]));

    const groups = await loadSchoolDataFromSupabase('海南');

    expect(groups).toHaveLength(1);
    expect(groups[0]).toMatchObject({
      name: '大连理工大学(02)',
      score2026: 753,
      score2025: 745,
      score2024: 739,
      score2023: 717,
      sourceKind: 'official',
      matchStatus: 'exact',
      refYear: 2026,
    });

    const report = getAdmissionSourceReport()!;
    expect(report.counts.hl_placeholder).toBe(3);
    expect(report.isolated.hlPlaceholder).toBe(3);
  });
});

describe('旧短码：同分去重、异分隔离', () => {
  it('与官方同分的短码被丢弃，组数不增加；无官方对应的短码进隔离清单', async () => {
    h.getByProvinceAndYear.mockImplementation(byYear([
      row({ year: 2025, group_code: '123', group_name: '甲大学(01)', school_name: '甲大学', school_code: '', group_number: '', score: 690, batch_type: '本科批' }),
      row({ year: 2025, group_code: '124', group_name: '乙大学(01)', school_name: '乙大学', school_code: '', group_number: '', score: 680, batch_type: '本科批' }),
      row({ year: 2025, group_code: '000101', group_name: '甲大学(01)', school_name: '甲大学', score: 690 }),
      row({ year: 2026, group_code: '000102', group_name: '甲大学(01)', school_name: '甲大学', score: 700 }),
    ]));

    const groups = await loadSchoolDataFromSupabase('海南');

    expect(groups).toHaveLength(1);
    expect(groups[0].score2025).toBe(690);

    const report = getAdmissionSourceReport()!;
    expect(report.isolated.legacyShort).toBe(2);
    expect(report.legacyDuplicatesRemoved).toBe(1);
    expect(report.legacyConflicts).toHaveLength(1);
    expect(report.legacyConflicts[0]).toMatchObject({
      year: 2025,
      schoolName: '乙大学',
      officialScore: -1,
      legacyScore: 680,
    });
  });
});

describe('专业组（N）隔离', () => {
  it('`专业组（1）` 行不建组，正常 official 组不受影响', async () => {
    h.getByProvinceAndYear.mockImplementation(byYear([
      row({ year: 2026, group_code: '000101', group_name: '甲大学(01)', school_name: '甲大学', score: 700 }),
      row({ year: 2026, group_code: 'HL0101', group_name: '乙大学(专业组（1）)', school_name: '乙大学', school_code: 'HL01', group_number: '专业组（1）', score: 660, batch_type: '本科批' }),
    ]));

    const groups = await loadSchoolDataFromSupabase('海南');

    expect(groups).toHaveLength(1);
    expect(groups[0].name).toBe('甲大学(01)');
    expect(getAdmissionSourceReport()!.isolated.nonstandard).toBe(1);
  });
});

describe('严格键：同组号但选科变化不得直连（北大 03）', () => {
  it('2026 组 3（827/不限）绑 2025 组 2（827/不限），不绑 838/物理+化学', async () => {
    h.getByProvinceAndYear.mockImplementation(byYear([
      row({ year: 2026, group_code: '000103', group_name: '北京大学(03)', school_name: '北京大学', group_number: '(03)', subject_requirement: '000', score: 827 }),
      row({ year: 2025, group_code: '000103', group_name: '北京大学(03)', school_name: '北京大学', group_number: '(03)', subject_requirement: '54', score: 838 }),
      row({ year: 2025, group_code: '000102', group_name: '北京大学(02)', school_name: '北京大学', group_number: '(02)', subject_requirement: '000', score: 827 }),
      row({ year: 2024, group_code: '000102', group_name: '北京大学(02)', school_name: '北京大学', group_number: '(02)', subject_requirement: '000', score: 825 }),
    ]));

    const groups = await loadSchoolDataFromSupabase('海南');
    const beida = groups.find(group => group.name === '北京大学(03)')!;

    expect(beida.score2025).toBe(827);
    expect(beida.score2024).toBe(825);
    expect(beida.matchStatus).toBe('rebound');
    expect(beida.matchStatusByYear?.[2025]).toBe('rebound');
  });

  it('同选科无候选时标记匹配失败，并把 838 组作为另一条独立记录', async () => {
    h.getByProvinceAndYear.mockImplementation(byYear([
      row({ year: 2025, group_code: '000103', group_name: '北京大学(03)', school_name: '北京大学', group_number: '(03)', subject_requirement: '54', score: 838 }),
      row({ year: 2026, group_code: '000104', group_name: '北京大学(04)', school_name: '北京大学', group_number: '(04)', subject_requirement: '87', score: 820 }),
    ]));

    const groups = await loadSchoolDataFromSupabase('海南');
    const group04 = groups.find(group => group.name === '北京大学(04)')!;

    expect(group04.score2025).toBeNull();
    expect(group04.missingYearReasons?.[2025]).toContain('无同选科候选');
    expect(group04.matchStatus).toBe('partial');
  });
});

describe('按年直接匹配：2024 夹逼缺口只标注、不插值', () => {
  it('2023/2025 有、2024 整校未采集时，2024 标源数据缺口且不插值', async () => {
    h.getByProvinceAndYear.mockImplementation(byYear([
      row({ year: 2023, group_code: '000101', group_name: '甲大学(01)', school_name: '甲大学', score: 680 }),
      row({ year: 2025, group_code: '000101', group_name: '甲大学(01)', school_name: '甲大学', score: 690 }),
      row({ year: 2026, group_code: '000101', group_name: '甲大学(01)', school_name: '甲大学', score: 700 }),
    ]));

    const groups = await loadSchoolDataFromSupabase('海南');
    const group = groups[0];

    expect(group.score2024).toBeNull();
    expect(group.missingYears).toContain(2024);
    expect(group.missingYearReasons?.[2024]).toBe('2024 年源数据缺口（该校当年未采集），不插值');
    expect(group.matchStatus).toBe('exact');
  });
});

describe("R4' 校年回退：2026 无组的校区身份按历史年展示", () => {
  it('中山大学(民族班) 2026 无组时保留 2025 组并标 refYear=2025', async () => {
    h.getByProvinceAndYear.mockImplementation(byYear([
      row({ year: 2025, group_code: '000201', group_name: '中山大学(民族班)(01)', school_name: '中山大学', score: 590 }),
      row({ year: 2024, group_code: '000201', group_name: '中山大学(民族班)(01)', school_name: '中山大学', score: 585 }),
      row({ year: 2026, group_code: '000101', group_name: '甲大学(01)', school_name: '甲大学', score: 700 }),
    ]));

    const groups = await loadSchoolDataFromSupabase('海南');
    const minority = groups.find(group => group.name === '中山大学(民族班)(01)')!;

    expect(minority).toBeDefined();
    expect(minority.refYear).toBe(2025);
    expect(minority.score2026).toBeNull();
    expect(minority.score2025).toBe(590);
    expect(minority.score2024).toBe(585);
    expect(minority.missingYearReasons?.[2026]).toBe('2026 年该校/校区无组级投档线，按 2025 年参考');
    expect(getAdmissionSourceReport()!.matching.fallbackGroups).toBe(1);
  });
});

function makeVolunteer(overrides: Partial<VolunteerResult> = {}): VolunteerResult {
  seq += 1;
  return {
    index: seq,
    tier: '稳',
    code: '043602',
    name: '大连理工大学(02)',
    schoolName: '大连理工大学',
    campusName: '大连理工大学',
    batchType: '本科普通批',
    subjectRequirement: '54',
    dataYears: [2026, 2025, 2024, 2023],
    planIssues: [],
    missingYears: [],
    missingYearReasons: {},
    sourceKind: 'official',
    matchStatus: 'exact',
    refYear: 2026,
    website: null,
    subject: 54,
    subjectText: '化学+物理(均须选考)',
    province: '海南',
    level: '985',
    nature: '公办',
    score2026: 753,
    score2025: 745,
    score2024: 739,
    score2023: 717,
    refScore: 748,
    majorSuggestion: '请参考院校招生章程选择专业',
    majorRecommendations: [],
    reason: '测试数据',
    admissionProbability: 42,
    scoreTrend: 'stable',
    trendValue: 0,
    volatility: 1,
    matchedMajors: [],
    rankDiff: 120,
    rankPercentage: 1,
    candidateRank: 3000,
    schoolRank: 3120,
    batchLine: 479,
    scoreAboveBatch: 269,
    warnings: [],
    riskLevel: 'low',
    riskFactors: [],
    majorSpread: null,
    admissionGap: null,
    ...overrides,
  };
}

describe('导出与校验：sourceKind / matchStatus / refYear', () => {
  it('导出行带数据来源、匹配状态与参考年份', () => {
    const rowValues = buildPlanExportRow(makeVolunteer());
    const pick = (header: string) => rowValues[PLAN_EXPORT_HEADERS.indexOf(header as never)];

    expect(rowValues).toHaveLength(PLAN_EXPORT_HEADERS.length);
    expect(pick('数据来源')).toBe('官方组级线');
    expect(pick('匹配状态')).toBe('严格键匹配');
    expect(pick('参考年份')).toBe('2026年');
  });

  it('数据源缺失时三列写「不可用」', () => {
    const rowValues = buildPlanExportRow(makeVolunteer({
      sourceKind: null,
      matchStatus: null,
      refYear: null,
    }));
    const pick = (header: string) => rowValues[PLAN_EXPORT_HEADERS.indexOf(header as never)];

    expect(pick('数据来源')).toBe('不可用');
    expect(pick('匹配状态')).toBe('不可用');
    expect(pick('参考年份')).toBe('不可用');
  });

  it('非官方来源进入方案时拒绝导出（R0 断言）', () => {
    const validation = validatePlanForExport([
      makeVolunteer({ sourceKind: 'hl_placeholder', name: '大连理工大学（HL0077）' }),
    ]);

    expect(validation.errors.some(error => error.includes('不得进入组级方案'))).toBe(true);
  });

  it('参考年份回退（2025）会写入告警', () => {
    const validation = validatePlanForExport([
      makeVolunteer({ refYear: 2026, code: 'a', name: '甲大学(01)' }),
      makeVolunteer({ refYear: 2025, code: 'b', name: '乙大学(01)', score2026: null, dataYears: [2025, 2024] }),
    ], { strategy: '稳妥', totalVolunteers: 2 });

    expect(validation.warnings.some(warning => warning.includes('参考年份回退'))).toBe(true);
  });
});
