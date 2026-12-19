import { describe, it, expect } from 'vitest';
import {
  PLAN_CONSTRAINTS,
  PLAN_EXPORT_HEADERS,
  PlanValidationError,
  assertPlanExportable,
  buildPlanExportRow,
  getDataYears,
  validatePlanForExport,
  type VolunteerResult,
} from './volunteerUtils';

/**
 * 导出补全字段（问题 4）与导出前约束校验（约束项 D）的回归测试。
 */

let seq = 0;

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
    dataYears: [2026, 2025, 2024],
    planIssues: [],
    missingYears: [],
    missingYearReasons: {},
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

describe('导出字段补全（位次/批次/选科/数据年份/校区/group_code）', () => {
  it('导出行包含校区、专业组代码、批次、选科、数据年份与位次', () => {
    const row = buildPlanExportRow(makeVolunteer());
    const pick = (header: string) => row[PLAN_EXPORT_HEADERS.indexOf(header as never)];

    expect(row).toHaveLength(PLAN_EXPORT_HEADERS.length);
    expect(pick('校区/地区')).toBe('大连理工大学');
    expect(pick('2026专业组代码（参考）')).toBe('043602');
    expect(pick('批次')).toBe('本科普通批');
    expect(pick('选科要求(原始)')).toBe('54');
    expect(pick('数据年份')).toBe('2026/2025/2024');
    expect(pick('数据年数')).toBe(3);
    expect(pick('考生位次')).toBe(3000);
    expect(pick('院校投档位次')).toBe(3120);
    expect(pick('位次差')).toBe(120);
    expect(pick('2027等效参考线')).toBe(748);
  });

  it('四列投档线标注为「院校最低分」口径，且与专业最低分互不混用', () => {
    const row = buildPlanExportRow(makeVolunteer({
      matchedMajors: [{
        id: 'm1',
        school_name: '大连理工大学',
        year: 2026,
        major_name: '计算机类',
        major_group: '(02)',
        min_score: 680,
        min_rank: null,
        person_count: null,
        batch: '本科批',
        major_description: null,
        subject_requirement: '不限',
        province: '海南',
        school_code: null,
        level: '985',
        nature: '公办',
        avg_score: null,
        batch_line: null,
        batch_line_diff: null,
        source: 'test',
        created_at: '',
        updated_at: '',
        admission_probability: 65,
        tier: '保',
      }],
    }));
    const pick = (header: string) => row[PLAN_EXPORT_HEADERS.indexOf(header as never)];

    // 院校最低分口径的四列取的是投档表（按校区+专业组）的院校最低分
    expect(pick('2026投档线（院校最低分）')).toBe(753);
    expect(pick('2025投档线（院校最低分）')).toBe(745);
    expect(pick('2024投档线（院校最低分）')).toBe(739);
    expect(pick('2023投档线（院校最低分）')).toBe(717);
    // 专业最低分只出现在专业列，不会覆盖院校最低分
    expect(String(pick('推荐专业（专业最低分口径）'))).toContain('680分');
    expect(PLAN_EXPORT_HEADERS).toContain('推荐专业（专业最低分口径）');
  });

  it('明细优先、统计表补充：导出标注来源与差异', () => {
    const row = buildPlanExportRow(makeVolunteer({
      schoolMinScores: [
        { year: 2023, score: 717, source: 'detail', detailScore: 717, delta: -47, excludedSpecialScore: 640 },
        { year: 2024, score: 682, source: 'stats', detailScore: null, delta: null },
        { year: 2025, score: 673, source: 'stats_excluding_special', detailScore: null, delta: null, excludedSpecialScore: 640 },
      ],
    }));
    const pick = (header: string) => row[PLAN_EXPORT_HEADERS.indexOf(header as never)];

    expect(pick('2023投档线（院校最低分）')).toBe(717);
    expect(pick('2024投档线（院校最低分）')).toBe(682);
    expect(pick('2025投档线（院校最低分）')).toBe(673);
    expect(String(pick('投档线来源（明细/统计表）'))).toContain('2023:明细');
    expect(String(pick('投档线来源（明细/统计表）'))).toContain('2024:统计表(校级)');
    expect(String(pick('投档线来源（明细/统计表）'))).toContain('2025:统计表(剔除特殊类型)');
    expect(String(pick('统计表与明细差异'))).toContain('2023年:明细717/统计670(差-47)');
    expect(String(pick('统计表与明细差异'))).toContain('2025年:已剔除特殊类型640');
  });

  it('中外合作 640 不污染组级院校最低分：明细 745 保留并标注剔除', () => {
    const row = buildPlanExportRow(makeVolunteer({
      score2025: 745,
      schoolMinScores: [
        { year: 2025, score: 745, source: 'detail', detailScore: 745, delta: -105, excludedSpecialScore: 640 },
      ],
    }));
    const pick = (header: string) => row[PLAN_EXPORT_HEADERS.indexOf(header as never)];

    expect(pick('2025投档线（院校最低分）')).toBe(745);
    expect(String(pick('统计表与明细差异'))).toContain('已剔除特殊类型640');
    // 组级等效线仍由明细决定，不由统计表校级 min 覆盖
    expect(pick('2027等效参考线')).toBe(748);
  });

  it('2026 没有统计表兜底，缺失时标「不可用」', () => {
    const row = buildPlanExportRow(makeVolunteer({
      score2026: null,
      schoolMinScores: [{ year: 2025, score: 671, source: 'stats', detailScore: 671, delta: 0 }],
    }));
    const pick = (header: string) => row[PLAN_EXPORT_HEADERS.indexOf(header as never)];

    expect(pick('2026投档线（院校最低分）')).toBe('不可用');
    expect(String(pick('投档线来源（明细/统计表）'))).toContain('2026:不可用');
  });

  it('数据源没有的字段写「不可用」，不编造', () => {
    const row = buildPlanExportRow(makeVolunteer({
      campusName: null,
      batchType: null,
      subjectRequirement: null,
      dataYears: [],
      candidateRank: null,
      schoolRank: null,
      rankDiff: null,
    }));
    const pick = (header: string) => row[PLAN_EXPORT_HEADERS.indexOf(header as never)];

    expect(pick('校区/地区')).toBe('不可用');
    expect(pick('批次')).toBe('不可用');
    expect(pick('选科要求(原始)')).toBe('不可用');
    expect(pick('数据年份')).toBe('不可用');
    expect(pick('考生位次')).toBe('不可用');
    expect(pick('院校投档位次')).toBe('不可用');
    expect(pick('位次差')).toBe('不可用');
  });

  it('getDataYears 只统计真实有值的年份', () => {
    expect(getDataYears({ score2026: 753, score2025: null, score2024: 739, score2023: null }))
      .toEqual([2026, 2024]);
    expect(getDataYears({ score2026: null, score2025: null, score2024: null, score2023: null }))
      .toEqual([]);
  });
});

describe('导出前约束校验', () => {
  it('档位单调时通过', () => {
    const validation = validatePlanForExport([
      makeVolunteer({ tier: '冲', refScore: 760, code: 'a1', name: 'A大学(01)' }),
      makeVolunteer({ tier: '稳', refScore: 735, code: 'b1', name: 'B大学(01)' }),
      makeVolunteer({ tier: '保', refScore: 700, code: 'c1', name: 'C大学(01)' }),
    ]);

    expect(validation.errors).toEqual([]);
  });

  it('档位回跳（保→稳）拒绝导出', () => {
    const validation = validatePlanForExport([
      makeVolunteer({ tier: '保', refScore: 700 }),
      makeVolunteer({ tier: '稳', refScore: 720 }),
    ]);

    expect(validation.errors.some(e => e.includes('档位不单调'))).toBe(true);
    expect(() => assertPlanExportable([
      makeVolunteer({ tier: '保', refScore: 700 }),
      makeVolunteer({ tier: '稳', refScore: 720 }),
    ])).toThrow(PlanValidationError);
  });

  it('档内等效线回跳（751→723→730）拒绝导出', () => {
    const validation = validatePlanForExport([
      makeVolunteer({ tier: '稳', refScore: 751 }),
      makeVolunteer({ tier: '稳', refScore: 723 }),
      makeVolunteer({ tier: '稳', refScore: 730 }),
    ]);

    expect(validation.errors.some(e => e.includes('等效线未降序'))).toBe(true);
  });

  it('同一专业组重复出现拒绝导出', () => {
    const validation = validatePlanForExport([
      makeVolunteer({ tier: '冲', refScore: 760 }),
      makeVolunteer({ tier: '稳', refScore: 750 }),
    ]);

    expect(validation.errors.some(e => e.includes('专业组重复'))).toBe(true);
  });

  it('后一档最高等效线高于前一档时只告警，不拒绝导出', () => {
    const validation = validatePlanForExport([
      makeVolunteer({ tier: '冲', refScore: 700, code: 'A', name: 'A大学(01)' }),
      makeVolunteer({ tier: '稳', refScore: 760, code: 'B', name: 'B大学(01)' }),
    ], { strategy: '稳妥', totalVolunteers: 2 });

    // 档位由综合概率决定，概率与等效线不严格单调，交叠只作为告警
    expect(validation.errors).toEqual([]);
    expect(validation.warnings.some(w => w.includes('档位与等效线交叠'))).toBe(true);
  });

  it('判重用「校区#组号」：不同年度 group_code 但同组不算重复', () => {
    const validation = validatePlanForExport([
      makeVolunteer({ tier: '冲', refScore: 760, code: '043602', name: '大连理工大学(02)' }),
      makeVolunteer({ tier: '稳', refScore: 750, code: '043502', name: '大连理工大学(02)' }),
    ], { strategy: '稳妥', totalVolunteers: 2 });

    expect(validation.errors.some(e => e.includes('专业组重复'))).toBe(true);
  });

  it('判重用「校区#组号」：同 code 不同组号不误判', () => {
    const validation = validatePlanForExport([
      makeVolunteer({ tier: '冲', refScore: 760, code: '043602', name: '大连理工大学(02)' }),
      makeVolunteer({ tier: '稳', refScore: 750, code: '043602', name: '大连理工大学(03)' }),
    ], { strategy: '稳妥', totalVolunteers: 2 });

    expect(validation.errors.some(e => e.includes('专业组重复'))).toBe(false);
  });

  it('保底数量低于下限时告警但不拒绝导出', () => {
    const volunteers: VolunteerResult[] = [
      makeVolunteer({ tier: '冲', refScore: 800, code: 'c1', name: 'A大学(01)' }),
      makeVolunteer({ tier: '冲', refScore: 790, code: 'c2', name: 'B大学(01)' }),
      makeVolunteer({ tier: '稳', refScore: 760, code: 'w1', name: 'C大学(01)' }),
      makeVolunteer({ tier: '保', refScore: 700, code: 'b1', name: 'D大学(01)' }),
    ];
    const validation = validatePlanForExport(volunteers, { strategy: '稳妥', totalVolunteers: 30 });

    expect(validation.errors).toEqual([]);
    expect(validation.stats.baoCount).toBe(1);
    expect(validation.warnings.some(w => w.includes('保底志愿仅 1 个'))).toBe(true);
  });

  it('单年数据占比超上限时告警', () => {
    const volunteers: VolunteerResult[] = [
      makeVolunteer({ tier: '冲', refScore: 760, code: 'a', name: 'A大学(01)', dataYears: [2026] }),
      makeVolunteer({ tier: '稳', refScore: 750, code: 'b', name: 'B大学(01)', dataYears: [2026] }),
      makeVolunteer({ tier: '稳', refScore: 740, code: 'c', name: 'C大学(01)', dataYears: [2026] }),
      makeVolunteer({ tier: '保', refScore: 700, code: 'd', name: 'D大学(01)', dataYears: [2026, 2025, 2024] }),
    ];
    const validation = validatePlanForExport(volunteers, { strategy: '保守', totalVolunteers: 4 });

    expect(validation.stats.singleYearCount).toBe(3);
    expect(validation.warnings.some(w => w.includes('单年数据志愿'))).toBe(true);
  });

  it('每校专业组超上限时告警（哈工程 4 组回归）', () => {
    const volunteers: VolunteerResult[] = [
      makeVolunteer({ tier: '冲', refScore: 760, code: 'h1', name: '哈尔滨工程大学(04)', schoolName: '哈尔滨工程大学' }),
      makeVolunteer({ tier: '稳', refScore: 755, code: 'h2', name: '哈尔滨工程大学(05)', schoolName: '哈尔滨工程大学' }),
      makeVolunteer({ tier: '稳', refScore: 750, code: 'h3', name: '哈尔滨工程大学(06)', schoolName: '哈尔滨工程大学' }),
      makeVolunteer({ tier: '保', refScore: 700, code: 'h4', name: '哈尔滨工程大学(07)', schoolName: '哈尔滨工程大学' }),
    ];
    const validation = validatePlanForExport(volunteers, { strategy: '稳妥', totalVolunteers: 4 });

    expect(validation.stats.maxGroupsOneSchool).toBe(4);
    expect(validation.warnings.some(w => w.includes('每校专业组上限'))).toBe(true);
    expect(PLAN_CONSTRAINTS.maxGroupsPerSchool).toBe(2);
  });

  it('生成期方案告警（候选不足放宽上限）会带入导出校验', () => {
    const validation = validatePlanForExport([
      makeVolunteer({ tier: '冲', refScore: 760, planIssues: ['候选院校不足，已放宽每校 2 个专业组的限制：哈尔滨工程大学'] }),
    ], { strategy: '稳妥', totalVolunteers: 1 });

    expect(validation.warnings.some(w => w.includes('已放宽每校 2 个专业组'))).toBe(true);
  });
});
