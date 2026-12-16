import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { readFileSync } from 'node:fs';

type Row = Record<string, unknown>;

const h = vi.hoisted(() => ({
  calls: [] as Array<{ table: string; ops: string[] }>,
  rows: [] as Row[],
  error: null as null | { message: string },
}));

// 用假 Supabase 验证影子层只发 SELECT，且不依赖真实网络
vi.mock('../lib/supabase', () => {
  const makeBuilder = (table: string) => {
    let rows = [...h.rows];
    const ops: string[] = [];
    const builder: Record<string, unknown> = {};

    builder.select = (columns?: string) => {
      ops.push(`select:${columns ?? '*'}`);
      return builder;
    };
    builder.in = (column: string, values: unknown[]) => {
      ops.push(`in:${column}=${(values ?? []).join('|')}`);
      const allowed = new Set((values ?? []).map(value => String(value)));
      rows = rows.filter(row => allowed.has(String(row[column])));
      return builder;
    };
    builder.limit = (count: number) => {
      ops.push(`limit:${count}`);
      rows = rows.slice(0, count);
      return builder;
    };
    builder.then = (resolve: (value: unknown) => unknown) => {
      h.calls.push({ table, ops: [...ops] });
      return resolve(h.error ? { data: null, error: h.error } : { data: rows, error: null });
    };

    return builder;
  };

  return {
    supabase: { from: (table: string) => makeBuilder(table) },
    isSupabaseConfigured: true,
  };
});

import {
  SHADOW_ERROR_RATE_LIMIT,
  SHADOW_KILL_KEY,
  SHADOW_LOG_KEY,
  SHADOW_LOG_CURSOR_KEY,
  SHADOW_LOG_LIMIT,
  SHADOW_P95_DELTA_LIMIT_MS,
  SHADOW_VIEW_NAME,
  SHADOW_WINDOW_KEY,
  compareShadowGroup,
  evaluateShadowHealth,
  getOldShadowBaseline,
  getShadowLog,
  isAnnualDomainGroupUid,
  isShadowEnabled,
  isShadowFlagOn,
  isShadowGroupUid,
  isShadowGroupUidStatus,
  isShadowKillSwitchOn,
  recordShadowEntry,
  runShadowCompare,
  startShadowCompare,
  type ShadowCompareEntry,
  type ShadowGroupSnapshot,
  type ShadowGroupUidStatus,
} from './shadowCompareService';
import { V7_ANCHORED_UIDS, V7_ANNUAL_DOMAIN_UIDS } from './__fixtures__/v7GroupUids';

// 真实 v7 样本：939 个 unresolved 年度域 uid + 2,019 个锚定 uid
const G_UID_A = V7_ANCHORED_UIDS[0]; // g_b47e9b50a0e1e479（北京大学 2023 组 02）
const G_UID_B = V7_ANCHORED_UIDS[1];
const Y_UID = V7_ANNUAL_DOMAIN_UIDS[0]; // y_21250749f4d1883d（清华大学 2026 unresolved）

const group = (
  groupCode: string,
  schoolName: string,
  options: {
    uid?: string | null;
    status?: ShadowGroupUidStatus | string | null;
    s2026?: number | null;
    s2025?: number | null;
    s2024?: number | null;
    s2023?: number | null;
  } = {}
): ShadowGroupSnapshot => ({
  group_code: groupCode,
  school_name: schoolName,
  groupUid: options.uid ?? null,
  uidStatus: (options.status ?? null) as ShadowGroupUidStatus | null,
  score2026: options.s2026 ?? null,
  score2025: options.s2025 ?? null,
  score2024: options.s2024 ?? null,
  score2023: options.s2023 ?? null,
});

const viewCalls = () => h.calls.filter(call => call.table === SHADOW_VIEW_NAME);

const entry = (overrides: Partial<ShadowCompareEntry> = {}): ShadowCompareEntry => ({
  group_uid: G_UID_A,
  claim_source: 'uid',
  score_diff: 0,
  name_hit_2023: false,
  old_ms: 1,
  new_ms: 2,
  ok: true,
  error: null,
  request_id: 'req-test',
  skipped: false,
  queried: true,
  ...overrides,
});

beforeEach(() => {
  sessionStorage.clear();
  h.calls.length = 0;
  h.rows = [];
  h.error = null;
  vi.stubEnv('VITE_SHADOW_GROUP_UID', '');
  vi.spyOn(console, 'info').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('flag 读取（默认 off，写死 === "1"）', () => {
  it('未设置 flag 时为 off，且不发任何新路径请求', async () => {
    const entries = await runShadowCompare([
      group('029207', '太原师范学院(01)', { uid: G_UID_A, status: 'anchored', s2025: 600 }),
    ]);

    expect(isShadowFlagOn()).toBe(false);
    expect(isShadowEnabled()).toBe(false);
    expect(entries).toEqual([]);
    expect(viewCalls()).toEqual([]);
  });

  it.each(['0', 'true', 'yes', ' 1', 'on'])('flag=%s 时为 off', async value => {
    vi.stubEnv('VITE_SHADOW_GROUP_UID', value);
    const entries = await runShadowCompare([
      group('029207', '太原师范学院(01)', { uid: G_UID_A, status: 'anchored', s2025: 600 }),
    ]);

    expect(isShadowFlagOn()).toBe(false);
    expect(entries).toEqual([]);
    expect(viewCalls()).toEqual([]);
  });

  it('flag=1 但数据层未下发 groupUid/uidStatus 时 no-op：不发视图请求，只记 skipped', async () => {
    vi.stubEnv('VITE_SHADOW_GROUP_UID', '1');

    const entries = await runShadowCompare([group('029207', '太原师范学院(01)', { s2025: 608 })]);

    expect(isShadowEnabled()).toBe(true);
    expect(viewCalls()).toEqual([]);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      claim_source: 'none',
      score_diff: null,
      name_hit_2023: false,
      skipped: true,
      ok: true,
      queried: false,
    });
  });

  it('kill switch 优先于 flag：已 kill 后即使 flag=1 也不发请求', async () => {
    vi.stubEnv('VITE_SHADOW_GROUP_UID', '1');
    sessionStorage.setItem(SHADOW_KILL_KEY, '1');

    const entries = await runShadowCompare([
      group('029207', '太原师范学院(01)', { uid: G_UID_A, status: 'anchored', s2025: 600 }),
    ]);

    expect(isShadowKillSwitchOn()).toBe(true);
    expect(isShadowEnabled()).toBe(false);
    expect(entries).toEqual([]);
    expect(viewCalls()).toEqual([]);
  });

  it('startShadowCompare 在 flag off 时立即返回且不发请求', async () => {
    startShadowCompare([
      group('029207', '太原师范学院(01)', { uid: G_UID_A, status: 'anchored', s2025: 600 }),
    ]);
    await new Promise(resolve => setTimeout(resolve, 0));

    expect(viewCalls()).toEqual([]);
  });

  it('未注入（undefined，deploy.yml 默认）时为 off', async () => {
    vi.unstubAllEnvs();
    delete (import.meta.env as Record<string, unknown>).VITE_SHADOW_GROUP_UID;

    expect(import.meta.env.VITE_SHADOW_GROUP_UID).toBeUndefined();
    expect(isShadowFlagOn()).toBe(false);

    const entries = await runShadowCompare([group('029207', '太原师范学院(01)', { s2025: 600 })]);
    expect(entries).toEqual([]);
    expect(viewCalls()).toEqual([]);
  });

  it('只读 import.meta.env：运行时挂 window 变量不会开启影子', async () => {
    (window as unknown as Record<string, unknown>).__VITE_SHADOW_GROUP_UID = '1';
    (window as unknown as Record<string, unknown>).VITE_SHADOW_GROUP_UID = '1';

    expect(isShadowFlagOn()).toBe(false);
    const entries = await runShadowCompare([group('029207', '太原师范学院(01)', { s2025: 600 })]);
    expect(entries).toEqual([]);
    expect(viewCalls()).toEqual([]);

    delete (window as unknown as Record<string, unknown>).__VITE_SHADOW_GROUP_UID;
    delete (window as unknown as Record<string, unknown>).VITE_SHADOW_GROUP_UID;
  });

  it('flag 读取源码只用 import.meta.env，不读 process.env / window', () => {
    const source = readFileSync('src/services/shadowCompareService.ts', 'utf8');

    expect(source).toContain("import.meta.env.VITE_SHADOW_GROUP_UID === '1'");
    expect(source).not.toMatch(/process\.env/);
    expect(source).not.toMatch(/window\.__/);
    expect(source).not.toMatch(/globalThis\s*\[\s*['"]VITE_SHADOW_GROUP_UID/);
  });
});

describe('v7 uid 口径（真实样本）', () => {
  it('夹具来自 v7 映射：939 个 y_ + 2,019 个 g_ 且格式全部合法', () => {
    expect(V7_ANNUAL_DOMAIN_UIDS).toHaveLength(939);
    expect(V7_ANCHORED_UIDS).toHaveLength(2019);
    expect(V7_ANNUAL_DOMAIN_UIDS.every(uid => /^y_[0-9a-f]{16}$/.test(uid))).toBe(true);
    expect(V7_ANCHORED_UIDS.every(uid => /^g_[0-9a-f]{16}$/.test(uid))).toBe(true);
  });

  it('合法 uid 只接受 [gy]_ + 16 位 hex；6 位 group_code 不得当 uid', () => {
    expect(isShadowGroupUid(G_UID_A)).toBe(true);
    expect(isShadowGroupUid(Y_UID)).toBe(true);

    ['029207', 'HL202', '939001', '93901', 'G_961e64c2dba13d3c', 'g_961e64c2dba13d3', 'g_961e64c2dba13d3cff'].forEach(value => {
      expect(isShadowGroupUid(value)).toBe(false);
    });
  });

  it('939 个年度域 uid 全部命中格式；2,019 个 g_ 全部不命中', () => {
    expect(V7_ANNUAL_DOMAIN_UIDS.every(uid => isAnnualDomainGroupUid(uid))).toBe(true);
    expect(V7_ANCHORED_UIDS.some(uid => isAnnualDomainGroupUid(uid))).toBe(false);
  });

  it('状态只看 uidStatus，不由 y_/g_ 前缀推断', () => {
    // g_ 但数据层标 annual_domain → 按年度域处理
    const annualWithGPrefix = group('029207', '太原师范学院(01)', {
      uid: G_UID_A,
      status: 'annual_domain',
      s2023: 600,
    });
    expect(compareShadowGroup(annualWithGPrefix, [])).toMatchObject({
      claim_source: 'none',
      score_diff: null,
      name_hit_2023: false,
      skipped: false,
    });

    // y_ 但数据层标 anchored → 不因前缀被强制判为无历史
    const anchoredWithYPrefix = group('029207', '太原师范学院(01)', {
      uid: Y_UID,
      status: 'anchored',
      s2025: 600,
    });
    expect(compareShadowGroup(anchoredWithYPrefix, [
      { group_uid: Y_UID, school_name: '太原师范学院', year: 2025, min_score: 590 },
    ])).toMatchObject({ claim_source: 'uid', score_diff: 10, skipped: false });
  });

  it('uidStatus 缺失/未知时 no-op + skipped，不猜历史', () => {
    const target = group('029207', '太原师范学院(01)', { uid: G_UID_A, s2025: 608, s2023: 600 });
    const rows = [{ group_uid: G_UID_A, school_name: '太原师范学院', year: 2023, min_score: 590 }];

    expect(compareShadowGroup(target, rows)).toEqual({
      group_uid: G_UID_A,
      claim_source: 'none',
      score_diff: null,
      name_hit_2023: false,
      skipped: true,
    });

    expect(isShadowGroupUidStatus('unresolved')).toBe(false);
    expect(
      compareShadowGroup(group('029207', '太原师范学院(01)', { uid: G_UID_A, status: 'unresolved' }), rows).skipped
    ).toBe(true);
  });

  it('6 位 group_code 不得被当成 uid（回归）', () => {
    const target = group('004102', '北京大学(02)', { s2023: 800 });

    expect(isShadowGroupUid(target.group_code)).toBe(false);
    // 旧基准仍可计算，但没有数据层 uid 时不得参与对比
    expect(getOldShadowBaseline(target)).not.toBeNull();

    const result = compareShadowGroup(target, [
      { group_uid: '004102', school_name: '北京大学', year: 2023, min_score: 790 },
    ]);
    expect(result.claim_source).toBe('none');
    expect(result.name_hit_2023).toBe(false);
    expect(result.skipped).toBe(true);
    expect(result.score_diff).toBeNull();
  });

  it('939 个 y_ 全部 claim_source=none、L4=0', () => {
    const results = V7_ANNUAL_DOMAIN_UIDS.map(uid =>
      compareShadowGroup(
        group('029207', '太原师范学院(01)', { uid, status: 'annual_domain', s2023: 600 }),
        [
          { group_uid: uid, school_name: '太原师范学院', year: 2023, min_score: 590 },
          { group_uid: V7_ANCHORED_UIDS[0], school_name: '太原师范学院', year: 2023, min_score: 580 },
        ]
      )
    );

    expect(results).toHaveLength(939);
    expect(results.every(result => result.claim_source === 'none')).toBe(true);
    expect(results.every(result => result.name_hit_2023 === false)).toBe(true);
    expect(results.every(result => result.score_diff === null)).toBe(true);
  });

  it('年度域 uid 即使视图有行也不发查询', async () => {
    vi.stubEnv('VITE_SHADOW_GROUP_UID', '1');
    h.rows = [{ group_uid: Y_UID, school_name: '清华大学', year: 2026, min_score: 800 }];

    const entries = await runShadowCompare([
      group('000304', '清华大学(04)', { uid: Y_UID, status: 'annual_domain', s2026: 828 }),
    ]);

    expect(viewCalls()).toEqual([]);
    expect(entries[0]).toMatchObject({ claim_source: 'none', score_diff: null, skipped: false, queried: false });
  });
});

describe('影子对比口径（只读视图 + 真实 uid）', () => {
  beforeEach(() => {
    vi.stubEnv('VITE_SHADOW_GROUP_UID', '1');
  });

  it('按真实 g_ uid 认领并计算分差，in(group_uid) 只收到 uid', async () => {
    h.rows = [{ group_uid: G_UID_A, school_name: '太原师范学院', year: 2025, min_score: 600 }];

    const entries = await runShadowCompare(
      [group('029207', '太原师范学院(01)', { uid: G_UID_A, status: 'anchored', s2025: 608 })],
      { requestId: 'req-uid' }
    );

    expect(entries[0]).toMatchObject({
      group_uid: G_UID_A,
      claim_source: 'uid',
      score_diff: 8,
      name_hit_2023: false,
      skipped: false,
      ok: true,
      request_id: 'req-uid',
    });
    const uidOps = viewCalls().flatMap(call => call.ops).filter(op => op.startsWith('in:group_uid='));
    expect(uidOps).toEqual([`in:group_uid=${G_UID_A}`]);
    expect(uidOps.join('|')).not.toContain('029207');
  });

  it('同一 g_ uid 跨年对应不同 group_code 时，仍按 uid 对比', async () => {
    // 真实映射：g_961e64c2dba13d3c = 太原师范学院 2023/029207、2024/029604、2025/029704
    const crossYearUid = 'g_961e64c2dba13d3c';
    h.rows = [
      { group_uid: crossYearUid, school_name: '太原师范学院', year: 2025, min_score: 500 },
      { group_uid: crossYearUid, school_name: '太原师范学院', year: 2024, min_score: 490 },
      { group_uid: crossYearUid, school_name: '太原师范学院', year: 2023, min_score: 480 },
    ];

    const entries = await runShadowCompare(
      [
        group('029207', '太原师范学院(01)', { uid: crossYearUid, status: 'anchored', s2023: 480 }),
        group('029604', '太原师范学院(01)', { uid: crossYearUid, status: 'anchored', s2024: 490 }),
        group('029704', '太原师范学院(01)', { uid: crossYearUid, status: 'anchored', s2025: 500 }),
      ],
      { requestId: 'req-cross-year' }
    );

    expect(entries.map(item => item.score_diff)).toEqual([0, 0, 0]);
    expect(entries.every(item => item.group_uid === crossYearUid && item.claim_source === 'uid')).toBe(true);
    const uidOps = viewCalls().flatMap(call => call.ops).filter(op => op.startsWith('in:group_uid='));
    expect(uidOps).toEqual([`in:group_uid=${crossYearUid}`]);
    ['029207', '029604', '029704'].forEach(code => expect(uidOps.join('|')).not.toContain(code));
  });

  it('uid 查不到时按归一化校名认领，2023 年为 L4 命中', () => {
    const target = group('030503', '某某大学(02)', {
      uid: G_UID_A,
      status: 'anchored',
      s2023: 590,
    });
    const rows = [{ group_uid: G_UID_B, school_name: '某某大学', year: 2023, min_score: 585 }];

    expect(compareShadowGroup(target, rows)).toEqual({
      group_uid: G_UID_A,
      claim_source: 'name',
      score_diff: 5,
      name_hit_2023: true,
      skipped: false,
    });
  });

  it('新路径无对应行时 claim_source=none，不伪造分差', () => {
    const target = group('030503', '无数据大学(01)', { uid: G_UID_A, status: 'anchored', s2025: 600 });

    expect(compareShadowGroup(target, [])).toEqual({
      group_uid: G_UID_A,
      claim_source: 'none',
      score_diff: null,
      name_hit_2023: false,
      skipped: false,
    });
  });

  it('新路径报错时只记 error，不抛出异常（旧路径可继续）', async () => {
    h.error = { message: 'relation "v_major_scores_norm" does not exist' };

    const entries = await runShadowCompare(
      [group('029207', '太原师范学院(01)', { uid: G_UID_A, status: 'anchored', s2025: 608 })],
      { requestId: 'req-error' }
    );

    expect(entries[0]).toMatchObject({ ok: false, claim_source: 'none', score_diff: null, skipped: false });
    expect(entries[0].queried).toBe(true);
    expect(entries[0].error).toContain('does not exist');
  });

  it('查询同步抛异常也保留 queried=true，并计入失败', async () => {
    const entries = await runShadowCompare(
      [group('029207', '太原师范学院(01)', { uid: G_UID_A, status: 'anchored', s2025: 608 })],
      {
        query: () => {
          throw new Error('boom');
        },
      }
    );

    expect(entries[0]).toMatchObject({ ok: false, queried: true, skipped: false, claim_source: 'none' });
    expect(entries[0].error).toContain('boom');
  });

  it('新路径超时不阻塞旧路径，记为 error', async () => {
    const neverResolve = () => new Promise<never>(() => {});
    const entries = await runShadowCompare(
      [group('029207', '太原师范学院(01)', { uid: G_UID_A, status: 'anchored', s2025: 608 })],
      { query: neverResolve, timeoutMs: 5 }
    );

    expect(entries[0].ok).toBe(false);
    expect(entries[0].queried).toBe(true);
    expect(entries[0].error).toContain('shadow_timeout');
  });

  it('仅发 SELECT，没有任何写请求', async () => {
    h.rows = [{ group_uid: G_UID_A, school_name: '太原师范学院', year: 2025, min_score: 600 }];
    await runShadowCompare([
      group('029207', '太原师范学院(01)', { uid: G_UID_A, status: 'anchored', s2025: 608 }),
    ]);

    expect(h.calls.length).toBeGreaterThan(0);
    h.calls.forEach(call => {
      expect(call.table).toBe(SHADOW_VIEW_NAME);
      call.ops.forEach(op => {
        expect(op).toMatch(/^(select|in|limit):/);
      });
    });
  });

  it('491 个跨年复用 group_code 一个都不进 uid 查询、不混校', async () => {
    const source = readFileSync('src/data/schoolData.ts', 'utf8');
    const rowPattern = /\{ code: '([^']+)', name: '([^']+)'[^}]*score2025: ([^,]+), score2024: ([^,]+), score2023: ([^,]+)/g;
    const rows: Array<{ code: string; name: string }> = [];
    let matched: RegExpExecArray | null;
    while ((matched = rowPattern.exec(source)) !== null) {
      rows.push({ code: matched[1], name: matched[2] });
    }
    const counts = new Map<string, number>();
    rows.forEach(row => counts.set(row.code, (counts.get(row.code) ?? 0) + 1));
    const reusedCodes = [...counts].filter(([, count]) => count > 1).map(([code]) => code);
    expect(reusedCodes).toHaveLength(491);

    // ① 这些 code 都不是合法 uid
    expect(reusedCodes.every(code => !isShadowGroupUid(code))).toBe(true);

    // ② 数据层未下发 uid 时：完全不发请求，全部 skipped
    const snapshots = reusedCodes.map(code => group(code, `${code}测试大学(01)`, { s2025: 600 }));
    const entries = await runShadowCompare(snapshots, { requestId: 'req-reused' });
    expect(viewCalls()).toEqual([]);
    expect(entries).toHaveLength(491);
    expect(entries.every(item => item.skipped && item.claim_source === 'none')).toBe(true);

    // ③ 同一 group_code 对应两所学校时，必须按数据层 uid 分开对比，避免混校
    h.rows = [
      { group_uid: G_UID_A, school_name: '上海交通大学', year: 2025, min_score: 700 },
      { group_uid: G_UID_B, school_name: '上海海事大学', year: 2025, min_score: 600 },
    ];
    const mixed = await runShadowCompare(
      [
        group('HL70402', '上海交通大学(02)', { uid: G_UID_A, status: 'anchored', s2025: 710 }),
        group('HL70402', '上海海事大学(02)', { uid: G_UID_B, status: 'anchored', s2025: 610 }),
      ],
      { requestId: 'req-mixed' }
    );

    expect(mixed).toHaveLength(2);
    expect(mixed[0]).toMatchObject({ group_uid: G_UID_A, claim_source: 'uid', score_diff: 10 });
    expect(mixed[1]).toMatchObject({ group_uid: G_UID_B, claim_source: 'uid', score_diff: 10 });

    const uidOps = viewCalls().flatMap(call => call.ops).filter(op => op.startsWith('in:group_uid='));
    expect(uidOps.join('|')).not.toContain('HL70402');
    expect(uidOps.join('|')).toContain(G_UID_A);
    expect(uidOps.join('|')).toContain(G_UID_B);
  });
});

describe('日志字段与隐私', () => {
  beforeEach(() => {
    vi.stubEnv('VITE_SHADOW_GROUP_UID', '1');
  });

  it('console 日志只含约定字段，不含考生分数/选科/昵称', async () => {
    h.rows = [{ group_uid: G_UID_A, school_name: '太原师范学院', year: 2025, min_score: 600 }];
    await runShadowCompare([
      group('029207', '太原师范学院(01)', { uid: G_UID_A, status: 'anchored', s2025: 608 }),
    ]);

    const infoCalls = (console.info as unknown as { mock: { calls: unknown[][] } }).mock.calls;
    const payload = infoCalls.find(call => call[0] === '[shadow_compare_log]')?.[1] as Record<string, unknown>;
    expect(payload).toBeDefined();
    expect(Object.keys(payload).sort()).toEqual(
      [
        'group_uid',
        'claim_source',
        'score_diff',
        'name_hit_2023',
        'old_ms',
        'new_ms',
        'ok',
        'error',
        'request_id',
        'skipped',
        'queried',
      ].sort()
    );

    const serialized = JSON.stringify(payload);
    expect(serialized).not.toMatch(/baseScore|selectedSubjects|nickname|score2025|score2023/);
  });

  it('sessionStorage 环只保留最近 100 条，且不是整段数组覆盖', () => {
    for (let i = 0; i < 150; i += 1) {
      recordShadowEntry(entry({ group_uid: V7_ANCHORED_UIDS[i], request_id: `req-${i}` }));
    }

    const log = getShadowLog();
    expect(log).toHaveLength(SHADOW_LOG_LIMIT);
    expect(log[0].group_uid).toBe(V7_ANCHORED_UIDS[50]);
    expect(log[log.length - 1].group_uid).toBe(V7_ANCHORED_UIDS[149]);

    // 固定槽位：单条日志独立 key，不存在整段数组的 JSON 读写
    expect(sessionStorage.getItem(SHADOW_LOG_KEY)).toBeNull();
    expect(sessionStorage.getItem(SHADOW_LOG_CURSOR_KEY)).not.toBeNull();
    expect(sessionStorage.getItem(`${SHADOW_LOG_KEY}:0`)).not.toBeNull();
  });

  it('日志记录不含任何可定位个人的字段', () => {
    recordShadowEntry(entry({ group_uid: G_UID_A }));
    const raw = JSON.stringify(getShadowLog());

    expect(raw).not.toMatch(/baseScore|selectedSubjects|nickname|user|phone|email/i);
  });
});

describe('客户端自动关（kill switch 只停影子）', () => {
  beforeEach(() => {
    vi.stubEnv('VITE_SHADOW_GROUP_UID', '1');
  });

  it('100 次窗口内错误率 >1% 时写 kill switch 并停止影子', () => {
    for (let i = 0; i < 100; i += 1) {
      recordShadowEntry(
        entry({ group_uid: V7_ANCHORED_UIDS[i], ok: i >= 2, error: i < 2 ? 'shadow_view_query_failed' : null })
      );
    }

    expect(SHADOW_ERROR_RATE_LIMIT).toBe(0.01);
    expect(isShadowKillSwitchOn()).toBe(true);
    expect(isShadowEnabled()).toBe(false);
    expect(sessionStorage.getItem(SHADOW_WINDOW_KEY)).not.toBeNull();
  });

  it('100 次窗口内 P95 延迟增量 >50ms 时写 kill switch', () => {
    for (let i = 0; i < 100; i += 1) {
      recordShadowEntry(
        entry({ group_uid: V7_ANCHORED_UIDS[i], old_ms: 1, new_ms: 1 + SHADOW_P95_DELTA_LIMIT_MS + 5 })
      );
    }

    expect(isShadowKillSwitchOn()).toBe(true);
  });

  it('skipped 不计入错误率/P95，不会触发 kill switch', () => {
    for (let i = 0; i < 100; i += 1) {
      recordShadowEntry(
        entry({ group_uid: '', claim_source: 'none', skipped: true, queried: false, old_ms: 1, new_ms: 0 })
      );
    }

    expect(isShadowKillSwitchOn()).toBe(false);
    expect(isShadowEnabled()).toBe(true);
  });

  it('939 个年度域 uid 不进入健康分母', () => {
    V7_ANNUAL_DOMAIN_UIDS.forEach(uid => {
      recordShadowEntry(
        entry({ group_uid: uid, claim_source: 'none', skipped: false, queried: false, old_ms: 1, new_ms: 0 })
      );
    });

    const health = evaluateShadowHealth();
    expect(health.samples).toBe(0);
    expect(health.errorRate).toBe(0);
    expect(health.p95DeltaMs).toBe(0);
    expect(isShadowKillSwitchOn()).toBe(false);
  });

  it('年度域不稀释告警：939 条年度域 + 1 条查询失败仍按 100% 触发', () => {
    V7_ANNUAL_DOMAIN_UIDS.forEach(uid => {
      recordShadowEntry(
        entry({ group_uid: uid, claim_source: 'none', skipped: false, queried: false, old_ms: 1, new_ms: 0 })
      );
    });
    recordShadowEntry(entry({ group_uid: G_UID_A, ok: false, error: 'shadow_view_query_failed' }));

    // 失败条目必须保留 queried=true，才能进入健康分母
    const failed = getShadowLog().find(item => !item.ok);
    expect(failed?.queried).toBe(true);

    const health = evaluateShadowHealth();
    expect(health.samples).toBe(1);
    expect(health.errorRate).toBe(1);
    expect(health.killed).toBe(true);
    expect(isShadowKillSwitchOn()).toBe(true);
  });

  it('1 条失败先写、939 条年度域后写，失败不被挤出（samples=1 / killed=true）', () => {
    recordShadowEntry(entry({ group_uid: G_UID_A, ok: false, error: 'shadow_view_query_failed' }));
    V7_ANNUAL_DOMAIN_UIDS.forEach(uid => {
      recordShadowEntry(
        entry({ group_uid: uid, claim_source: 'none', skipped: false, queried: false, old_ms: 1, new_ms: 0 })
      );
    });

    const log = getShadowLog();
    expect(log).toHaveLength(1);
    expect(log[0]).toMatchObject({ group_uid: G_UID_A, ok: false, queried: true });

    const health = evaluateShadowHealth();
    expect(health.samples).toBe(1);
    expect(health.errorRate).toBe(1);
    expect(health.killed).toBe(true);
    expect(isShadowKillSwitchOn()).toBe(true);
  });

  it('健康窗口不触发 kill switch', () => {
    for (let i = 0; i < 100; i += 1) {
      recordShadowEntry(entry({ group_uid: V7_ANCHORED_UIDS[i], old_ms: 1, new_ms: 2 }));
    }

    expect(isShadowKillSwitchOn()).toBe(false);
    expect(isShadowEnabled()).toBe(true);
  });

  it('kill switch 只停影子，不影响旧路径（不抛异常、不发请求）', async () => {
    sessionStorage.setItem(SHADOW_KILL_KEY, '1');

    const entries = await runShadowCompare([
      group('029207', '太原师范学院(01)', { uid: G_UID_A, status: 'anchored', s2025: 608 }),
    ]);
    expect(entries).toEqual([]);
    expect(viewCalls()).toEqual([]);
  });
});
