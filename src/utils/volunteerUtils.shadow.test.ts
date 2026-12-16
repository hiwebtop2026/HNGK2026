import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

type Row = Record<string, unknown>;
type QueryCall = { table: string; ops: string[] };

// 假 Supabase：服务层保持真实实现，只替换网络边界。
// 额外记录每次查询的表名与操作，用于断言「flag off 不发新查询」与「影子只读」。
const h = vi.hoisted(() => ({
  calls: [] as QueryCall[],
  tables: {} as Record<string, Row[]>,
  viewError: null as null | { message: string },
}));

vi.mock('../lib/supabase', () => {
  const makeBuilder = (table: string) => {
    let rows: Row[] = [...(h.tables[table] ?? [])];
    const ops: string[] = [];
    const builder: Record<string, unknown> = {};

    builder.select = (columns?: string) => {
      ops.push(`select:${columns ?? '*'}`);
      return builder;
    };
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
      ops.push(`order:${column}:${ascending ? 'asc' : 'desc'}`);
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
    builder.in = (column: string, values: unknown[]) => {
      ops.push(`in:${column}=${(values ?? []).join('|')}`);
      const allowed = new Set((values ?? []).map(value => String(value)));
      rows = rows.filter(row => allowed.has(String(row[column])));
      return builder;
    };
    builder.then = (resolve: (value: unknown) => unknown) => {
      h.calls.push({ table, ops: [...ops] });
      if (table === 'v_major_scores_norm' && h.viewError) {
        return resolve({ data: null, error: h.viewError });
      }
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
import { getShadowLog } from '../services/shadowCompareService';
import { V7_ANCHORED_UIDS } from '../services/__fixtures__/v7GroupUids';
import { REFERENCE_YEAR } from '../config/examYearConfig';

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

const majorRow = (schoolName: string, majorName: string, group: string, minScore: number): Row => ({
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
  scores: [number, number, number],
  v7: { uid: string; status: 'anchored' | 'annual_domain' }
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
  groupUid: v7.uid,
  uidStatus: v7.status,
});

// 数据层下发的真实 v7 uid（来自 group-uid-map-v5.csv）
const G_UID_A = V7_ANCHORED_UIDS[0];
const G_UID_B = V7_ANCHORED_UIDS[1];

const fixtureSchools = (): SchoolScore[] => [
  schoolGroup('海南测试大学(01)', 'HL202', [610, 608, 606], { uid: G_UID_A, status: 'anchored' }),
  schoolGroup('另一测试大学(01)', 'HL303', [588, 586, 584], { uid: G_UID_B, status: 'anchored' }),
];

const runFilter = () =>
  filterSchoolsAsync(fixtureSchools(), 600, 10, 0, 2, [], [], [], [], '稳妥', [], [], [], '海南');

const viewCalls = () => h.calls.filter(call => call.table === 'v_major_scores_norm');

beforeEach(() => {
  cacheService.clear();
  localStorage.clear();
  sessionStorage.clear();
  h.calls.length = 0;
  h.viewError = null;
  h.tables = {
    score_distribution: [
      ...distributionRows(REFERENCE_YEAR),
      ...distributionRows(2025),
      ...distributionRows(2024),
    ],
    major_scores: [
      majorRow('海南测试大学', '计算机科学与技术', '(01)', 610),
      majorRow('另一测试大学', '电子信息工程', '(01)', 588),
    ],
    // staging 视图：group_uid 口径的历史线（真实 v7 uid，与 s.code 不同域）
    v_major_scores_norm: [
      { group_uid: G_UID_A, school_name: '海南测试大学', year: 2025, min_score: 600 },
      { group_uid: G_UID_B, school_name: '另一测试大学', year: 2025, min_score: 580 },
    ],
  };
  vi.stubEnv('VITE_SHADOW_GROUP_UID', '');
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'info').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('志愿生成路径接入 L2 影子双读', () => {
  it('flag off（未设置）时结果不变且不发新路径查询', async () => {
    const results = await runFilter();
    await new Promise(resolve => setTimeout(resolve, 0));

    expect(results.length).toBeGreaterThan(0);
    expect(viewCalls()).toEqual([]);
    expect(getShadowLog()).toEqual([]);
  });

  it('flag=1 时旧结果完全不变，同时发出影子只读查询', async () => {
    const baseline = await runFilter();
    expect(viewCalls()).toEqual([]);

    cacheService.clear();
    localStorage.clear();
    h.calls.length = 0;
    vi.stubEnv('VITE_SHADOW_GROUP_UID', '1');

    const withShadow = await runFilter();
    await vi.waitFor(() => expect(viewCalls().length).toBeGreaterThan(0));

    // 用户可见结果（含 refScore 聚合键、冲稳保口径）与 flag off 完全一致
    expect(withShadow).toEqual(baseline);

    // 影子日志写入 sessionStorage 环，且只含白名单字段
    const log = getShadowLog();
    expect(log.length).toBeGreaterThan(0);
    expect(log.every(item => item.request_id)).toBe(true);
    expect(log.some(item => item.group_uid === G_UID_A)).toBe(true);

    // .in('group_uid') 必须收到 v7 uid，不能是旧路径的 HLxxx group_code
    const uidOps = viewCalls().flatMap(call => call.ops).filter(op => op.startsWith('in:group_uid='));
    expect(uidOps.join('|')).toContain(G_UID_A);
    expect(uidOps.join('|')).not.toContain('HL202');
    expect(uidOps.join('|')).not.toContain('HL303');
  });

  it('数据层未下发 groupUid/uidStatus 时影子 no-op：不发视图请求', async () => {
    cacheService.clear();
    localStorage.clear();
    h.calls.length = 0;
    vi.stubEnv('VITE_SHADOW_GROUP_UID', '1');

    const schools = fixtureSchools().map(school => {
      const copy = { ...school };
      delete copy.groupUid;
      delete copy.uidStatus;
      return copy;
    });
    const results = await filterSchoolsAsync(schools, 600, 10, 0, 2, [], [], [], [], '稳妥', [], [], [], '海南');
    await new Promise(resolve => setTimeout(resolve, 0));

    expect(viewCalls()).toEqual([]);
    expect(results.length).toBeGreaterThan(0);
    // annual/skipped 不占日志环
    expect(getShadowLog()).toEqual([]);
  });

  it('新路径视图报错时旧结果正常，仅记 error 日志', async () => {
    const baseline = await runFilter();

    cacheService.clear();
    localStorage.clear();
    h.calls.length = 0;
    h.viewError = { message: 'relation "v_major_scores_norm" does not exist' };
    vi.stubEnv('VITE_SHADOW_GROUP_UID', '1');

    const results = await runFilter();
    await vi.waitFor(() => expect(getShadowLog().length).toBeGreaterThan(0));

    expect(results).toEqual(baseline);
    const log = getShadowLog();
    expect(log.every(item => item.ok === false)).toBe(true);
    expect(log[0].error).toContain('does not exist');
  });

  it('影子层只发 SELECT，没有 insert/update/delete/upsert/rpc', async () => {
    vi.stubEnv('VITE_SHADOW_GROUP_UID', '1');
    await runFilter();
    await vi.waitFor(() => expect(viewCalls().length).toBeGreaterThan(0));

    const shadowCalls = viewCalls();
    expect(shadowCalls.length).toBeGreaterThan(0);
    shadowCalls.forEach(call => {
      call.ops.forEach(op => {
        expect(op).toMatch(/^(select|in|limit):/);
      });
    });
  });
});
