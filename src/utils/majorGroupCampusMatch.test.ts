import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

/**
 * 专业最低分与投档专业组的对齐口径（用户补充口径 2）：
 * 专业录取数据必须按「同一校区 + 同一专业组编号」匹配，
 * 不允许跨校区取最低，也不允许把另一校区的专业挂到本组。
 *
 * 这里用假 Supabase 跑 filterSchoolsAsync 的真实路径（不 mock 服务层），
 * 因为串组问题正是发生在服务层的模糊匹配 + 组号过滤之间。
 */

type Row = Record<string, unknown>;
type QueryCall = { table: string; ops: string[] };

const h = vi.hoisted(() => ({
  calls: [] as QueryCall[],
  tables: {} as Record<string, Row[]>,
}));

vi.mock('../lib/supabase', () => {
  const makeBuilder = (table: string) => {
    let rows: Row[] = [...(h.tables[table] ?? [])];
    const ops: string[] = [];
    const builder: Record<string, unknown> = {};

    builder.select = () => builder;
    builder.eq = (column: string, value: unknown) => {
      ops.push(`eq:${column}=${String(value)}`);
      rows = rows.filter(row => String(row[column]) === String(value));
      return builder;
    };
    builder.in = (column: string, values: unknown[]) => {
      const allowed = (values ?? []).map(item => String(item));
      ops.push(`in:${column}=${allowed.length}`);
      rows = rows.filter(row => allowed.includes(String(row[column])));
      return builder;
    };
    builder.ilike = (column: string, pattern: unknown) => {
      ops.push(`ilike:${column}=${String(pattern)}`);
      const needle = String(pattern).replace(/%/g, '').toLowerCase();
      rows = rows.filter(row => String(row[column] ?? '').toLowerCase().includes(needle));
      return builder;
    };
    builder.order = (column: string, options?: { ascending?: boolean }) => {
      const ascending = options?.ascending !== false;
      rows = [...rows].sort((a, b) =>
        ((Number(a[column]) || 0) - (Number(b[column]) || 0)) * (ascending ? 1 : -1)
      );
      return builder;
    };
    builder.limit = (count: number) => {
      rows = rows.slice(0, count);
      return builder;
    };
    builder.range = (start: number, end: number) => {
      rows = rows.slice(start, end + 1);
      return builder;
    };
    builder.then = (resolve: (value: { data: Row[]; error: null }) => unknown) => {
      h.calls.push({ table, ops });
      return resolve({ data: rows, error: null });
    };

    return builder;
  };

  return {
    supabase: { from: (table: string) => makeBuilder(table) },
    isSupabaseConfigured: true,
  };
});

import { filterSchoolsAsync, validatePlanForExport } from './volunteerUtils';
import type { SchoolScore } from './dataUtils';
import { cacheService } from '../services/cacheService';

const group = (
  name: string,
  code: string,
  campusName: string,
  scores: [number, number, number]
): SchoolScore => ({
  code,
  name,
  schoolName: campusName,
  batchType: '本科普通批',
  subject: 54,
  subject_requirement: '54',
  province: '海南',
  level: '985',
  nature: '公办',
  region: '海南',
  score2026: scores[0],
  score2025: scores[1],
  score2024: scores[2],
  score2023: null,
});

const centralSouth = (): SchoolScore[] => [
  group('大连理工大学(02)', '043602', '大连理工大学', [753, 745, 739]),
  group('大连理工大学(盘锦校区)(02)', '054602', '大连理工大学(盘锦校区)', [675, 673, 670]),
];

const major = (schoolName: string, majorName: string, groupNumber: string, minScore: number): Row => ({
  id: `${schoolName}-${majorName}`,
  school_name: schoolName,
  school_code: null,
  province: '海南',
  level: '985',
  major_name: majorName,
  major_group: groupNumber,
  subject_requirement: '不限',
  year: 2026,
  min_score: minScore,
  min_rank: null,
  avg_score: null,
  batch: '本科批',
  batch_line: null,
  batch_line_diff: null,
  person_count: 2,
  source: 'test',
  created_at: '',
  updated_at: '',
});

beforeEach(() => {
  cacheService.clear();
  localStorage.clear();
  h.calls.length = 0;
  h.tables = {
    score_distribution: [],
    // 统计表：每行一个 school_code（逐年变化），用于导出院校最低分兜底
    admission_score_stats: [
      // 统计表 2023 min=640：来自中外合作，需要被剔除后才能当院校最低分
      { school_name: '大连理工大学', school_code: '0428', years_count: 1, min_score: 640, max_score: 640, avg_score: 640, score_2023: 640, score_2024: null, score_2025: null },
      { school_name: '大连理工大学', school_code: '0432', years_count: 1, min_score: 682, max_score: 682, avg_score: 682, score_2023: null, score_2024: 682, score_2025: null },
      { school_name: '大连理工大学', school_code: '0435', years_count: 1, min_score: 674, max_score: 674, avg_score: 674, score_2023: null, score_2024: null, score_2025: 674 },
    ],
    // 组行明细：用于剔除中外合作/特殊类型，以及核对统计表差异
    admission_scores: [
      { school_name: '大连理工大学', year: 2023, score: 717, group_name: '大连理工大学(02)', batch_type: '本科普通批' },
      { school_name: '大连理工大学', year: 2023, score: 670, group_name: '大连理工大学(盘锦校区)(01)', batch_type: '本科普通批' },
      { school_name: '大连理工大学', year: 2023, score: 640, group_name: '大连理工大学(中外合作办学)(05)', batch_type: '本科普通批' },
      { school_name: '大连理工大学', year: 2024, score: 739, group_name: '大连理工大学(02)', batch_type: '本科普通批' },
      { school_name: '大连理工大学', year: 2024, score: 670, group_name: '大连理工大学(盘锦校区)(02)', batch_type: '本科普通批' },
      { school_name: '大连理工大学', year: 2025, score: 745, group_name: '大连理工大学(02)', batch_type: '本科普通批' },
      { school_name: '大连理工大学', year: 2025, score: 673, group_name: '大连理工大学(盘锦校区)(02)', batch_type: '本科普通批' },
      { school_name: '大连理工大学', year: 2025, score: 640, group_name: '大连理工大学(中外合作办学)(05)', batch_type: '本科普通批' },
    ],
    major_scores: [
      major('大连理工大学', '计算机类', '(02)', 750),
      major('大连理工大学(盘锦校区)', '电子信息类', '(02)', 680),
      major('大连理工大学(盘锦校区)', '化学工程与工艺', '(02)', 672),
    ],
  };
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('专业最低分按「校区 + 专业组」对齐', () => {
  it('主校区 (02) 与盘锦校区 (02) 共用组号时，各自只拿本校区的专业分', async () => {
    const results = await filterSchoolsAsync(centralSouth(), 730, 15, 54, 2, [], [], [], [], '稳妥', [], [], [], '海南');
    const main = results.find(r => r.name === '大连理工大学(02)');
    const panjin = results.find(r => r.name === '大连理工大学(盘锦校区)(02)');

    expect(main).toBeDefined();
    expect(panjin).toBeDefined();

    expect(main!.matchedMajors.map(m => m.major_name)).toEqual(['计算机类']);
    expect(main!.matchedMajors.every(m => m.min_score === 750)).toBe(true);

    const panjinNames = panjin!.matchedMajors.map(m => m.major_name).sort();
    expect(panjinNames).toEqual(['化学工程与工艺', '电子信息类'].sort());
    expect(panjin!.matchedMajors.some(m => m.min_score === 750)).toBe(false);
  });

  it('明细优先：组级线与等效线只用 admission_scores，统计表只补充缺年并剔除中外合作', async () => {
    const results = await filterSchoolsAsync(centralSouth(), 730, 15, 54, 2, [], [], [], [], '稳妥', [], [], [], '海南');
    const main = results.find(r => r.name === '大连理工大学(02)')!;

    // 组级等效线仍由明细的 753/745/739 决定，不受统计表 640/682/674 影响
    expect(main.refScore).toBe(748);

    const byYear = Object.fromEntries((main.schoolMinScores ?? []).map(item => [item.year, item]));
    // 明细有值的年份保留明细值，只记录与统计表的差异
    expect(byYear[2024]).toMatchObject({ score: 739, source: 'detail', delta: -57 });
    expect(byYear[2025]).toMatchObject({ score: 745, source: 'detail', delta: -71, excludedSpecialScore: 640 });
    // 明细缺 2023 → 用统计表补充，但 640 是中外合作，必须剔除后取普通最低 670
    expect(byYear[2023]).toMatchObject({
      score: 670,
      source: 'stats_excluding_special',
      excludedSpecialScore: 640,
    });
  });

  it('本校区没有专业数据时宁可为空，也不跨校区借用盘锦的专业分', async () => {
    // 模糊匹配会把「大连理工大学(盘锦校区)」的行带进来（ilike 命中），
    // 但主校区自己没有同名专业行，必须保持空态而不是挂上盘锦的专业。
    h.tables.major_scores = [
      major('大连理工大学(盘锦校区)', '电子信息类', '(02)', 680),
    ];

    const results = await filterSchoolsAsync(centralSouth(), 730, 15, 54, 2, [], [], [], [], '稳妥', [], [], [], '海南');
    const main = results.find(r => r.name === '大连理工大学(02)');

    expect(main).toBeDefined();
    expect(main!.matchedMajors).toHaveLength(0);
    expect(main!.warnings.some(w => w.includes('暂无分专业录取数据'))).toBe(true);
  });

  it('组号不同则不互相借用专业分（同校区 01 组不取 02 组）', async () => {
    h.tables.major_scores = [
      major('大连理工大学', '计算机类', '(02)', 750),
      major('大连理工大学', '数学类', '(01)', 745),
    ];
    const schools: SchoolScore[] = [
      group('大连理工大学(01)', '043601', '大连理工大学', [752, 744, 738]),
    ];

    const results = await filterSchoolsAsync(schools, 730, 15, 54, 1, [], [], [], [], '稳妥', [], [], [], '海南');

    expect(results[0].matchedMajors.map(m => m.major_name)).toEqual(['数学类']);
  });
});

describe('每校专业组上限（哈工程 4 组回归）', () => {
  const manySchools = (): SchoolScore[] => {
    const names = [
      '甲大学', '乙大学', '丙大学', '丁大学', '戊大学',
      '己大学', '庚大学', '辛大学', '壬大学', '癸大学',
      '子大学', '丑大学', '寅大学', '卯大学', '辰大学',
    ];
    return names.flatMap((name, schoolIndex) =>
      [1, 2, 3].map(groupIndex =>
        group(
          `${name}(${String(groupIndex).padStart(2, '0')})`,
          `${schoolIndex}-${groupIndex}`,
          name,
          // 全部落在基准分 730 附近的稳/保区间，保证每个档位的候选池都够大
          [736 - schoolIndex - groupIndex, 734 - schoolIndex - groupIndex, 732 - schoolIndex - groupIndex]
        )
      )
    );
  };

  it('候选院校充足时同一院校最多 2 个专业组', async () => {
    const schools = manySchools();
    const results = await filterSchoolsAsync(schools, 730, 15, 54, 6, [], [], [], [], '稳妥', [], [], [], '海南');

    const counts = new Map<string, number>();
    results.forEach(r => counts.set(r.schoolName, (counts.get(r.schoolName) ?? 0) + 1));

    expect(results.length).toBe(6);
    counts.forEach((count, school) => {
      expect(count, `${school} 选入 ${count} 个专业组`).toBeLessThanOrEqual(2);
    });
    expect(results.every(r => r.planIssues.length === 0)).toBe(true);
  });

  it('候选院校确实不足时才放宽上限，并在方案告警里明确写出', async () => {
    const onlyOne = [1, 2, 3, 4].map(groupIndex =>
      group(
        `单校大学(${String(groupIndex).padStart(2, '0')})`,
        `s${groupIndex}`,
        '单校大学',
        [740 - groupIndex, 735 - groupIndex, 730 - groupIndex]
      )
    );

    const results = await filterSchoolsAsync(onlyOne, 730, 15, 54, 4, [], [], [], [], '稳妥', [], [], [], '海南');

    expect(results.length).toBeGreaterThan(0);
    expect(results[0].planIssues.some(issue => issue.includes('已放宽每校 2 个专业组'))).toBe(true);
  });
});

describe('730 分 30 志愿方案约束验收（合成数据，仅验证约束不验证真实投档线）', () => {
  const scaleSchools = (): SchoolScore[] => {
    const groups: SchoolScore[] = [];
    for (let schoolIndex = 0; schoolIndex < 100; schoolIndex += 1) {
      const name = `规模${String(schoolIndex).padStart(2, '0')}大学`;
      for (let groupIndex = 1; groupIndex <= 3; groupIndex += 1) {
        const base = 760 - schoolIndex - groupIndex;
        groups.push(group(
          `${name}(${String(groupIndex).padStart(2, '0')})`,
          `${schoolIndex}-${groupIndex}`,
          name,
          [base, base - 1, base - 2]
        ));
      }
    }
    return groups;
  };

  it('30 个志愿满足：保底下限、每校≤2 组、档位单调、档内等效线降序、无重复组', async () => {
    const results = await filterSchoolsAsync(scaleSchools(), 730, 15, 54, 30, [], [], [], [], '稳妥', [], [], [], '海南');

    expect(results).toHaveLength(30);

    const validation = validatePlanForExport(results, { strategy: '稳妥', totalVolunteers: 30 });
    expect(validation.errors).toEqual([]);
    expect(validation.stats.baoCount).toBeGreaterThanOrEqual(validation.stats.minBaoCount);
    expect(validation.stats.maxGroupsOneSchool).toBeLessThanOrEqual(2);
    expect(validation.stats.distinctSchools).toBeGreaterThanOrEqual(15);

    // 档位按 冲 → 稳 → 保 排列，且档内等效线不回升
    const rank = { 冲: 0, 稳: 1, 保: 2 } as const;
    for (let i = 1; i < results.length; i += 1) {
      expect(rank[results[i].tier]).toBeGreaterThanOrEqual(rank[results[i - 1].tier]);
      if (results[i].tier === results[i - 1].tier) {
        expect(results[i].refScore).toBeLessThanOrEqual(results[i - 1].refScore);
      }
    }
  });
});

describe('真实哈工程 4 组夹具：同校多组不得超限', () => {
  // 2026 投档线取自 730 分投产后导出（04–07 = 722/730/720/717），
  // 组代码未在导出中提供，使用 HL2026-04…07 作为夹具唯一键。
  const harbinGroups = (): SchoolScore[] =>
    [
      ['(04)', 'HL2026-04', 722],
      ['(05)', 'HL2026-05', 730],
      ['(06)', 'HL2026-06', 720],
      ['(07)', 'HL2026-07', 717],
    ].map(([groupNumber, code, score]) => ({
      code: code as string,
      name: `哈尔滨工程大学${groupNumber}`,
      schoolName: '哈尔滨工程大学',
      batchType: '本科普通批',
      subject: 54,
      subject_requirement: '54',
      province: '海南',
      level: '211',
      nature: '公办',
      region: '海南',
      score2026: score as number,
      score2025: null,
      score2024: null,
      score2023: null,
      groupNumber: groupNumber as string,
      missingYears: [2023, 2024, 2025],
      missingYearReasons: { 2023: '源数据无该年记录', 2024: '源数据无该年记录', 2025: '源数据无该年记录' },
    }));

  const otherSchools = (): SchoolScore[] =>
    [0, 1, 2, 3, 4, 5, 6, 7].map(index => group(
      `对照${index}大学(01)`,
      `CTRL-${index}`,
      `对照${index}大学`,
      [752 - index * 6, 748 - index * 6, 744 - index * 6]
    ));

  it('候选充足时哈工程最多入选 2 个专业组', async () => {
    const results = await filterSchoolsAsync(
      [...harbinGroups(), ...otherSchools()],
      730, 15, 54, 6, [], [], [], [], '稳妥', [], [], [], '海南'
    );

    const harbinCount = results.filter(r => r.schoolName === '哈尔滨工程大学').length;
    expect(harbinCount).toBeLessThanOrEqual(2);
    expect(results.length).toBe(6);
    expect(results.every(r => r.planIssues.length === 0)).toBe(true);
  });
});
