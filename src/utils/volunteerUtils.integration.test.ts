import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

type Row = Record<string, unknown>;
type QueryCall = { table: string; ops: string[] };

// 用“假 Supabase”替换真实网络层（只替换 lib/supabase，服务层保持真实实现），
// 让 filterSchoolsAsync 走完整的生产代码路径：一分一段表加载、位次计算、
// 跨年等效分换算、专业分数查询与冲稳保分档。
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
    builder.ilike = (column: string, pattern: unknown) => {
      ops.push(`ilike:${column}=${String(pattern)}`);
      const needle = String(pattern).replace(/%/g, '').toLowerCase();
      rows = rows.filter(row => String(row[column] ?? '').toLowerCase().includes(needle));
      return builder;
    };
    builder.order = (column: string, options?: { ascending?: boolean }) => {
      const ascending = options?.ascending !== false;
      ops.push(`order:${column}=${ascending ? 'asc' : 'desc'}`);
      rows = [...rows].sort((a, b) =>
        ((Number(a[column]) || 0) - (Number(b[column]) || 0)) * (ascending ? 1 : -1)
      );
      return builder;
    };
    builder.limit = (count: number) => {
      ops.push(`limit:${count}`);
      rows = rows.slice(0, count);
      return builder;
    };
    builder.range = (start: number, end: number) => {
      ops.push(`range:${start}-${end}`);
      rows = rows.slice(start, end + 1);
      return builder;
    };
    // 链式查询在 await 时求值：记录本次查询并返回已经过滤/排序的数据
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

import { filterSchoolsAsync } from './volunteerUtils';
import type { SchoolScore } from './dataUtils';
import { cacheService } from '../services/cacheService';
import { getBatchLine } from '../config/batchLines';
import { REFERENCE_YEAR } from '../config/examYearConfig';
import { STRATEGY_CONFIGS } from '../config/strategyConfig';

// 一分一段表：三年同分布，便于把“等效分换算”单独隔离出来验证，
// 不影响位次/概率计算的真实路径。
const distributionRows = (year: number): Row[] =>
  [
    [700, 100],
    [650, 400],
    [620, 800],
    [600, 1200],
    [580, 1800],
    [560, 2600],
    [540, 3600],
    [520, 4800],
    [500, 6200],
    [480, 7800],
    [470, 8600],
    [460, 9500],
    [440, 11000],
    [400, 15000],
  ].map(([score, cumulative], index, all) => ({
    id: `${year}-${score}`,
    province: '海南',
    year,
    score,
    count: cumulative - (all[index + 1]?.[1] ?? 0),
    cumulative_count: cumulative,
    min_rank: (all[index + 1]?.[1] ?? 0) + 1,
    max_rank: cumulative,
    rank: (all[index + 1]?.[1] ?? 0) + 1,
    category: '普通类',
    created_at: '',
  }));

const majorRow = (
  schoolName: string,
  majorName: string,
  group: string,
  minScore: number
): Row => ({
  id: `${schoolName}-${group}-${majorName}`,
  school_name: schoolName,
  year: 2026,
  major_name: majorName,
  major_group: group,
  min_score: minScore,
  min_rank: null,
  person_count: 2,
  batch: '本科批',
  major_description: null,
  subject_requirement: '不限',
  province: '海南',
  school_code: null,
  level: '普通本科',
  nature: '公办',
  avg_score: null,
  batch_line: null,
  batch_line_diff: null,
  source: 'test',
  created_at: '',
  updated_at: '',
});

const schoolGroup = (
  name: string,
  code: string,
  scores: [number, number, number]
): SchoolScore => ({
  code,
  name,
  subject: 0,
  subject_requirement: null,
  province: '海南',
  level: '普通本科',
  nature: '公办',
  region: '海南',
  score2026: scores[0],
  score2025: scores[1],
  score2024: scores[2],
  score2023: null,
});

const majorCalls = () => h.calls.filter(call => call.table === 'major_scores');

beforeEach(() => {
  cacheService.clear();
  localStorage.clear();
  h.calls.length = 0;
  h.tables = {
    score_distribution: [
      ...distributionRows(REFERENCE_YEAR),
      ...distributionRows(2025),
      ...distributionRows(2024),
    ],
    major_scores: [
      majorRow('海南测试大学', '计算机科学与技术', '(01)', 610),
      majorRow('海南测试大学', '软件工程', '(01)', 605),
      majorRow('海南测试大学', '会计学', '(02)', 585),
      majorRow('海南测试大学', '金融学', '(02)', 580),
      majorRow('另一测试大学', '电子信息工程', '(01)', 596),
      majorRow('另一测试大学', '自动化', '(02)', 586),
      majorRow('第三测试大学', '机械工程', '(01)', 561),
      majorRow('第三测试大学', '材料科学与工程', '(02)', 546),
    ],
  };
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

const fixtureSchools = (): SchoolScore[] => [
  schoolGroup('海南测试大学(01)', 'h1', [610, 608, 606]),
  schoolGroup('海南测试大学(02)', 'h2', [600, 598, 596]),
  schoolGroup('另一测试大学(01)', 'a1', [595, 593, 591]),
  schoolGroup('另一测试大学(02)', 'a2', [585, 583, 581]),
  schoolGroup('第三测试大学(01)', 'b1', [560, 558, 556]),
  schoolGroup('第三测试大学(02)', 'b2', [545, 543, 541]),
];

describe('filterSchoolsAsync（假 Supabase 集成测试）', () => {
  it('走完整生成路径并返回冲/稳/保方案', async () => {
    const results = await filterSchoolsAsync(fixtureSchools(), 600, 10, 0, 6, [], [], [], [], '稳妥', [], [], [], '海南');

    expect(results.length).toBe(6);
    expect(results.map(r => r.index)).toEqual([1, 2, 3, 4, 5, 6]);
    results.forEach(result => {
      expect(result.admissionProbability).toBeGreaterThanOrEqual(0);
      expect(result.admissionProbability).toBeLessThanOrEqual(100);
      expect(['冲', '稳', '保']).toContain(result.tier);
      expect(result.matchedMajors.length).toBeGreaterThan(0);
      expect(result.majorRecommendations).toEqual([]);
      expect(result.majorSuggestion.length).toBeGreaterThan(0);
    });
  });

  it('档位与录取概率使用同一套阈值（不改动冲稳保口径）', async () => {
    const results = await filterSchoolsAsync(fixtureSchools(), 600, 10, 0, 6, [], [], [], [], '稳妥', [], [], [], '海南');
    const { wenThreshold, baoThreshold } = STRATEGY_CONFIGS['稳妥'];

    results.forEach(result => {
      const expected = result.admissionProbability >= baoThreshold
        ? '保'
        : result.admissionProbability >= wenThreshold
        ? '稳'
        : '冲';
      expect(result.tier).toBe(expected);
    });
  });

  it('批次线统一取自 config/batchLines（2026 本科批 479）', async () => {
    const results = await filterSchoolsAsync(fixtureSchools(), 600, 10, 0, 6, [], [], [], [], '稳妥', [], [], [], '海南');

    expect(getBatchLine('海南', REFERENCE_YEAR)).toBe(479);
    results.forEach(result => {
      expect(result.batchLine).toBe(479);
      expect(result.scoreAboveBatch).toBe(result.refScore - 479);
    });
  });

  it('低于本科批线时给出风险提示并下调概率', async () => {
    const lowSchools: SchoolScore[] = [
      schoolGroup('压线测试大学(01)', 'l1', [470, 470, 470]),
      schoolGroup('压线测试大学(02)', 'l2', [460, 460, 460]),
    ];
    const results = await filterSchoolsAsync(lowSchools, 470, 10, 0, 2, [], [], [], [], '稳妥', [], [], [], '海南');

    expect(results.length).toBeGreaterThan(0);
    expect(results[0].batchLine).toBe(479);
    expect(results[0].warnings.some(w => w.includes('低于本科批线'))).toBe(true);
  });

  it('专业分数按专业组过滤，且不再用“专业组名”发起无效查询', async () => {
    const results = await filterSchoolsAsync(fixtureSchools(), 600, 10, 0, 6, [], [], [], [], '稳妥', [], [], [], '海南');

    // 回归断言：此前用 "西安邮电大学(80)" 这类专业组名去匹配 school_name，
    // 查询必然为空且每个志愿多一次请求（约 30 次 N+1 无效请求）。
    const groupNameQueries = majorCalls().filter(call =>
      call.ops.some(op => op.startsWith('ilike:school_name=') && op.includes('('))
    );
    expect(groupNameQueries).toEqual([]);

    const hainanGroup = results.find(r => r.name === '海南测试大学(01)');
    expect(hainanGroup).toBeDefined();
    const names = hainanGroup!.matchedMajors.map(m => m.major_name).sort();
    expect(names.every(name => ['计算机科学与技术', '软件工程'].includes(name))).toBe(true);
  });

  it('同一学校多个专业组并发查询只发一次请求（并发去重）', async () => {
    await filterSchoolsAsync(fixtureSchools(), 600, 10, 0, 6, [], [], [], [], '稳妥', [], [], [], '海南');

    const schoolNames = new Set(fixtureSchools().map(s => s.name.replace(/\(\d+\)/g, '')));
    expect(majorCalls()).toHaveLength(schoolNames.size);
    // 3 次一分一段表（2026/2025/2024）+ 3 次专业分数，无其他多余请求
    expect(h.calls).toHaveLength(3 + schoolNames.size);
  });

  it('一分一段表不可用时仍能生成方案（退回本地估算位次）', async () => {
    h.tables.score_distribution = [];

    const results = await filterSchoolsAsync(fixtureSchools(), 600, 10, 0, 6, [], [], [], [], '稳妥', [], [], [], '海南');

    expect(results.length).toBe(6);
    results.forEach(result => {
      expect(result.candidateRank).not.toBeNull();
      expect(result.admissionProbability).toBeGreaterThanOrEqual(0);
    });
  });
});

describe('R1a 校区校名回退母体校名（校级数据）', () => {
  // 2026 投档表把校区写进校名，major_scores 只有母体校名粒度
  const campusSchools = (): SchoolScore[] => [
    schoolGroup('电子科技大学(沙河校区)(01)', 'e1', [610, 608, 606]),
  ];

  const majorQueryNames = () =>
    majorCalls()
      .map(call => call.ops.find(op => op.startsWith('ilike:school_name=')))
      .filter((op): op is string => Boolean(op));

  const runFilter = (schools: SchoolScore[]) =>
    filterSchoolsAsync(schools, 600, 10, 0, 1, [], [], [], [], '稳妥', [], [], [], '海南');

  it('含校区校名查 0 行时回退母体校名命中，并标注母体校名', async () => {
    h.tables.major_scores = [
      majorRow('电子科技大学', '计算机科学与技术', '(01)', 610),
      majorRow('电子科技大学', '软件工程', '(01)', 605),
    ];

    const results = await runFilter(campusSchools());

    expect(results).toHaveLength(1);
    expect(results[0].majorDataScope).toBe('school');
    expect(results[0].majorDataParentName).toBe('电子科技大学');
    expect(results[0].matchedMajors.length).toBeGreaterThan(0);
    expect(results[0].matchedMajors.every(m => m.school_name === '电子科技大学')).toBe(true);
    // 先查含校区校名，0 行后再查母体校名
    expect(majorQueryNames()).toEqual([
      'ilike:school_name=%电子科技大学(沙河校区)%',
      'ilike:school_name=%电子科技大学%',
    ]);
  });

  it('母体校名也 0 行时保持原有空态，不伪造数据', async () => {
    h.tables.major_scores = [];

    const results = await runFilter(campusSchools());

    expect(results[0].matchedMajors).toEqual([]);
    expect(results[0].majorDataScope).toBe('campus');
    expect(results[0].majorDataParentName).toBeUndefined();
    expect(results[0].warnings.some(w => w.includes('该院校暂无分专业录取数据'))).toBe(true);
    expect(majorQueryNames()).toEqual([
      'ilike:school_name=%电子科技大学(沙河校区)%',
      'ilike:school_name=%电子科技大学%',
    ]);
  });

  it('母体校名本身不受影响：只查一次且不标注校级数据', async () => {
    h.tables.major_scores = [
      majorRow('电子科技大学', '计算机科学与技术', '(01)', 610),
      majorRow('电子科技大学', '软件工程', '(01)', 605),
    ];

    const results = await runFilter([schoolGroup('电子科技大学(01)', 'e0', [610, 608, 606])]);

    expect(results[0].majorDataScope).toBe('campus');
    expect(results[0].majorDataParentName).toBeUndefined();
    expect(results[0].matchedMajors.length).toBeGreaterThan(0);
    expect(majorQueryNames()).toEqual(['ilike:school_name=%电子科技大学%']);
  });

  it('全角括号校区后缀同样回退（北京师范大学（珠海校区））', async () => {
    h.tables.major_scores = [majorRow('北京师范大学', '教育学', '(01)', 600)];

    const results = await runFilter([schoolGroup('北京师范大学（珠海校区）(01)', 'b1', [600, 598, 596])]);

    expect(results[0].majorDataScope).toBe('school');
    expect(results[0].majorDataParentName).toBe('北京师范大学');
    expect(results[0].matchedMajors.map(m => m.school_name)).toEqual(['北京师范大学']);
    expect(majorQueryNames()).toEqual([
      'ilike:school_name=%北京师范大学（珠海校区）%',
      'ilike:school_name=%北京师范大学%',
    ]);
  });

  it('非括号附属实体（电子科技大学医学院）不影响回退，且结果只含母体同名行', async () => {
    // 医学院是独立办学实体但不是「括号校区变体」，strict 同名已把它排除；
    // 因此电子科技大学(沙河校区) 仍可回退到母体校级数据，且不混入医学院。
    h.tables.major_scores = [
      majorRow('电子科技大学', '计算机科学与技术', '(01)', 610),
      majorRow('电子科技大学', '软件工程', '(01)', 605),
      majorRow('电子科技大学医学院', '临床医学', '(01)', 660),
    ];

    const results = await runFilter(campusSchools());

    expect(results[0].majorDataScope).toBe('school');
    expect(results[0].majorDataParentName).toBe('电子科技大学');
    expect(results[0].matchedMajors.length).toBeGreaterThan(0);
    expect(results[0].matchedMajors.every(m => m.school_name === '电子科技大学')).toBe(true);
    expect(results[0].matchedMajors.map(m => m.major_name)).not.toContain('临床医学');
  });

  it('母体名只命中其他校区名时严格同名不命中，保持空态（不复用宽松收敛）', async () => {
    // 首查「沙河校区」0 行；母体名 ilike 只命中另一个校区名。
    // 旧实现用 pickSameSchoolRows：无精确同名时会原样返回 ilike 命中，
    // 会把别家校区的数据挂到当前院校下。严格查询必须返回空。
    h.tables.major_scores = [
      majorRow('电子科技大学(清水河校区)', '计算机科学与技术', '(01)', 610),
      majorRow('电子科技大学(清水河校区)', '软件工程', '(01)', 605),
    ];

    const results = await runFilter(campusSchools());

    expect(results[0].matchedMajors).toEqual([]);
    expect(results[0].majorDataScope).toBe('campus');
    expect(results[0].warnings.some(w => w.includes('该院校暂无分专业录取数据'))).toBe(true);
  });

  it('母体歧义（中国地质大学 北京/武汉 并存）时放弃回退，不混校', async () => {
    // 真实反例：中国地质大学（北京）首查 0 行，母体名 ilike 命中北京+武汉两校
    h.tables.major_scores = [
      majorRow('中国地质大学(北京)', '地质学', '(03)', 610),
      majorRow('中国地质大学(武汉)', '地质学', '(02)', 600),
      majorRow('中国地质大学(武汉)', '资源勘查工程', '(02)', 598),
    ];

    const results = await runFilter([schoolGroup('中国地质大学（北京）(03)', 'g1', [610, 608, 606])]);

    expect(results[0].matchedMajors).toEqual([]);
    expect(results[0].majorDataScope).toBe('campus');
    expect(results[0].majorDataParentName).toBeUndefined();
    // 回退查询确实发出过，但结果被歧义保护拦下
    expect(majorQueryNames()).toEqual([
      'ilike:school_name=%中国地质大学（北京）%',
      'ilike:school_name=%中国地质大学%',
    ]);
  });

  it('母体名下存在括号校区变体时放弃回退（非黑名单院校）', async () => {
    // 「母体名 + 括号校区后缀」说明库里按校区拆了多条，回退会把其他校区混进来
    h.tables.major_scores = [
      majorRow('北京师范大学(珠海校区)', '教育学', '(01)', 600),
      majorRow('北京师范大学(北京校区)', '教育学', '(01)', 610),
    ];

    const results = await runFilter([schoolGroup('北京师范大学（珠海校区）(01)', 'b1', [600, 598, 596])]);

    expect(results[0].matchedMajors).toEqual([]);
    expect(results[0].majorDataScope).toBe('campus');
    expect(results[0].majorDataParentName).toBeUndefined();
  });

  it('母体歧义（中国矿业大学 北京/本部 并存）时放弃回退，不混校', async () => {
    h.tables.major_scores = [
      majorRow('中国矿业大学(北京)', '采矿工程', '(02)', 600),
      majorRow('中国矿业大学', '采矿工程', '(01)', 590),
    ];

    const results = await runFilter([schoolGroup('中国矿业大学（北京）(02)', 'm1', [600, 598, 596])]);

    expect(results[0].matchedMajors).toEqual([]);
    expect(results[0].majorDataScope).toBe('campus');
    expect(majorQueryNames()).toEqual([
      'ilike:school_name=%中国矿业大学（北京）%',
      'ilike:school_name=%中国矿业大学%',
    ]);
  });

  it('异地校黑名单优先：中国矿业大学(北京) 即使库里只有母体同名行也放弃回退', async () => {
    // 库里只存了「中国矿业大学」，strict 同名能命中，但它与北京校是两所招生实体，
    // 黑名单规则必须优先拦截，避免把本部专业当成北京校区数据展示。
    h.tables.major_scores = [majorRow('中国矿业大学', '采矿工程', '(01)', 590)];

    const results = await runFilter([schoolGroup('中国矿业大学（北京）(02)', 'm1', [600, 598, 596])]);

    expect(results[0].matchedMajors).toEqual([]);
    expect(results[0].majorDataScope).toBe('campus');
    expect(results[0].majorDataParentName).toBeUndefined();
    expect(results[0].warnings.some(w => w.includes('该院校暂无分专业录取数据'))).toBe(true);
  });

  it.each([
    ['北京大学医学部(01)', '北京大学医学部', '北京大学', [605, 603, 601]],
    ['东北大学秦皇岛分校(01)', '东北大学秦皇岛分校', '东北大学', [595, 593, 591]],
  ])('无括号后缀的 %s 不回退母体校名，保持空态', async (groupName, ownName, parentName, scores) => {
    // 这类「医学部/分校」没有括号后缀，toParentSchoolName 应原样返回，
    // 不能把母体校（北京大学/东北大学）的专业挂上来。
    h.tables.major_scores = [majorRow(parentName, '临床医学', '(01)', 640)];

    const results = await runFilter([schoolGroup(groupName, 'x1', scores as [number, number, number])]);

    expect(results[0].matchedMajors).toEqual([]);
    expect(results[0].majorDataScope).toBe('campus');
    expect(results[0].majorDataParentName).toBeUndefined();
    expect(majorQueryNames()).toEqual([`ilike:school_name=%${ownName}%`]);
  });

  it('回退不改变 refScore 聚合（有/无专业数据结果一致）', async () => {
    h.tables.major_scores = [majorRow('电子科技大学', '计算机科学与技术', '(01)', 610)];
    const withMajorData = await runFilter(campusSchools());

    // 清空专业数据与缓存后重跑，确认投档线聚合结果不受专业回退影响
    h.tables.major_scores = [];
    cacheService.clear();
    localStorage.clear();
    const withoutMajorData = await runFilter(campusSchools());

    expect(withMajorData[0].refScore).toBe(withoutMajorData[0].refScore);
    expect(withMajorData[0].scoreAboveBatch).toBe(withoutMajorData[0].scoreAboveBatch);
  });
});
