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
  getOldShadowBaseline,
  getShadowLog,
  isAnnualDomainGroupUid,
  isShadowEnabled,
  isShadowFlagOn,
  isShadowGroupUid,
  isShadowKillSwitchOn,
  recordShadowEntry,
  runShadowCompare,
  startShadowCompare,
  type ShadowCompareEntry,
  type ShadowGroupSnapshot,
} from './shadowCompareService';

const hex16 = (value: number): string => value.toString(16).padStart(16, '0');

// v7 真实口径的样本：939 个年度域 uid、2,019 个锚定 uid。
// （「939」是 unresolved 数量，不是前缀；这里不再使用 939001 之类的人造 group_code。）
const V7_ANNUAL_UIDS = Array.from({ length: 939 }, (_, index) => `y_${hex16(index + 1)}`);
const V7_ANCHORED_UIDS = Array.from({ length: 2019 }, (_, index) => `g_${hex16(index + 1)}`);

// 架构师给出的真实 uid 样本
const G_UID_A = 'g_961e64c2dba13d3c';
const G_UID_B = 'g_b3462accfe7ba251';

const group = (
  groupCode: string,
  schoolName: string,
  scores: { s2026?: number | null; s2025?: number | null; s2024?: number | null; s2023?: number | null } = {}
): ShadowGroupSnapshot => ({
  group_code: groupCode,
  school_name: schoolName,
  score2026: scores.s2026 ?? null,
  score2025: scores.s2025 ?? null,
  score2024: scores.s2024 ?? null,
  score2023: scores.s2023 ?? null,
});

const resolverFrom = (map: Record<string, string>) =>
  (input: { group_code: string; school_name: string; year: number }): string | null =>
    map[`${input.group_code}#${input.year}`] ?? null;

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
    const entries = await runShadowCompare([group('029207', '山东大学(01)', { s2025: 600 })]);

    expect(isShadowFlagOn()).toBe(false);
    expect(isShadowEnabled()).toBe(false);
    expect(entries).toEqual([]);
    expect(viewCalls()).toEqual([]);
  });

  it.each(['0', 'true', 'yes', ' 1', 'on'])('flag=%s 时为 off', async value => {
    vi.stubEnv('VITE_SHADOW_GROUP_UID', value);
    const entries = await runShadowCompare([group('029207', '山东大学(01)', { s2025: 600 })]);

    expect(isShadowFlagOn()).toBe(false);
    expect(entries).toEqual([]);
    expect(viewCalls()).toEqual([]);
  });

  it('flag=1 但 v7 映射未接入时 no-op：不发视图请求，只记 skipped', async () => {
    vi.stubEnv('VITE_SHADOW_GROUP_UID', '1');

    const entries = await runShadowCompare([group('029207', '山东大学(01)', { s2025: 608 })]);

    expect(isShadowEnabled()).toBe(true);
    expect(viewCalls()).toEqual([]);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      claim_source: 'none',
      score_diff: null,
      name_hit_2023: false,
      skipped: true,
      ok: true,
    });
  });

  it('kill switch 优先于 flag：已 kill 后即使 flag=1 也不发请求', async () => {
    vi.stubEnv('VITE_SHADOW_GROUP_UID', '1');
    sessionStorage.setItem(SHADOW_KILL_KEY, '1');

    const entries = await runShadowCompare([group('029207', '山东大学(01)', { s2025: 600 })]);

    expect(isShadowKillSwitchOn()).toBe(true);
    expect(isShadowEnabled()).toBe(false);
    expect(entries).toEqual([]);
    expect(viewCalls()).toEqual([]);
  });

  it('startShadowCompare 在 flag off 时立即返回且不发请求', async () => {
    startShadowCompare([group('029207', '山东大学(01)', { s2025: 600 })]);
    await new Promise(resolve => setTimeout(resolve, 0));

    expect(viewCalls()).toEqual([]);
  });

  it('未注入（undefined，deploy.yml 默认）时为 off', async () => {
    vi.unstubAllEnvs();
    delete (import.meta.env as Record<string, unknown>).VITE_SHADOW_GROUP_UID;

    expect(import.meta.env.VITE_SHADOW_GROUP_UID).toBeUndefined();
    expect(isShadowFlagOn()).toBe(false);

    const entries = await runShadowCompare([group('029207', '山东大学(01)', { s2025: 600 })]);
    expect(entries).toEqual([]);
    expect(viewCalls()).toEqual([]);
  });

  it('只读 import.meta.env：运行时挂 window 变量不会开启影子', async () => {
    (window as unknown as Record<string, unknown>).__VITE_SHADOW_GROUP_UID = '1';
    (window as unknown as Record<string, unknown>).VITE_SHADOW_GROUP_UID = '1';

    expect(isShadowFlagOn()).toBe(false);
    const entries = await runShadowCompare([group('029207', '山东大学(01)', { s2025: 600 })]);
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

describe('v7 uid 口径', () => {
  it('合法 uid 只接受 [gy]_ + 16 位 hex', () => {
    expect(isShadowGroupUid(G_UID_A)).toBe(true);
    expect(isShadowGroupUid(G_UID_B)).toBe(true);
    expect(isShadowGroupUid(V7_ANNUAL_UIDS[0])).toBe(true);

    // 6 位 group_code / 旧 HL 代码 / 大写 / 位数不符 一律不是 uid
    ['029207', 'HL202', '939001', '93901', 'G_961e64c2dba13d3c', 'g_961e64c2dba13d3', 'g_961e64c2dba13d3cff'].forEach(value => {
      expect(isShadowGroupUid(value)).toBe(false);
    });
  });

  it('939 个年度域 uid 全部命中；2,019 个 g_ 全部不命中', () => {
    expect(V7_ANNUAL_UIDS).toHaveLength(939);
    expect(V7_ANCHORED_UIDS).toHaveLength(2019);

    expect(V7_ANNUAL_UIDS.every(uid => isAnnualDomainGroupUid(uid))).toBe(true);
    expect(V7_ANCHORED_UIDS.some(uid => isAnnualDomainGroupUid(uid))).toBe(false);
  });

  it('未知格式不得当「有历史」：claim_source=none + skipped，即使视图有同名行', () => {
    const target = group('029207', '山东大学(01)', { s2025: 608, s2023: 600 });
    const rows = [
      { group_uid: '029207', school_name: '山东大学', year: 2023, min_score: 590 },
      { group_uid: 'g_0000000000000001', school_name: '山东大学', year: 2023, min_score: 590 },
    ];

    expect(compareShadowGroup(target, '029207', rows)).toEqual({
      group_uid: '029207',
      claim_source: 'none',
      score_diff: null,
      name_hit_2023: false,
      skipped: true,
    });
  });

  it('6 位 group_code 不得被当成 uid（回归）', () => {
    const target = group('004102', '北京大学(02)', { s2023: 800 });

    expect(isShadowGroupUid(target.group_code)).toBe(false);
    expect(getOldShadowBaseline(target)).not.toBeNull();
    // 即使视图里出现 group_code 形式的 group_uid，也不参与对比
    const result = compareShadowGroup(target, target.group_code, [
      { group_uid: '004102', school_name: '北京大学', year: 2023, min_score: 790 },
    ]);
    expect(result.claim_source).toBe('none');
    expect(result.skipped).toBe(true);
    expect(result.score_diff).toBeNull();
  });

  it('年度域 y_ ui：无历史、无分差、L4 命中为 0', () => {
    const target = group('029207', '山东大学(01)', { s2023: 641 });
    const annualUid = V7_ANNUAL_UIDS[0];
    const rows = [{ group_uid: annualUid, school_name: '山东大学', year: 2023, min_score: 620 }];

    expect(getOldShadowBaseline(target, annualUid)).toBeNull();
    expect(compareShadowGroup(target, annualUid, rows)).toEqual({
      group_uid: annualUid,
      claim_source: 'none',
      score_diff: null,
      name_hit_2023: false,
      skipped: false,
    });
  });
});

describe('影子对比口径（映射 + 只读视图）', () => {
  beforeEach(() => {
    vi.stubEnv('VITE_SHADOW_GROUP_UID', '1');
  });

  it('按 v7 uid 认领并计算分差（旧线 - 新线）', async () => {
    h.rows = [{ group_uid: G_UID_A, school_name: '山东大学', year: 2025, min_score: 600 }];

    const entries = await runShadowCompare([group('029207', '山东大学(01)', { s2025: 608 })], {
      resolveGroupUid: resolverFrom({ '029207#2025': G_UID_A }),
      requestId: 'req-uid',
    });

    expect(entries).toHaveLength(1);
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
    // 不能把 6 位 group_code 带进 group_uid 查询
    expect(uidOps.join('|')).not.toContain('029207');
  });

  it('uid 查不到时按归一化校名认领，2023 年为 L4 命中', () => {
    const target = group('029207', '某某大学(02)', { s2023: 590 });
    const rows = [{ group_uid: G_UID_B, school_name: '某某大学', year: 2023, min_score: 585 }];

    expect(compareShadowGroup(target, G_UID_A, rows)).toEqual({
      group_uid: G_UID_A,
      claim_source: 'name',
      score_diff: 5,
      name_hit_2023: true,
      skipped: false,
    });
  });

  it('新路径无对应行时 claim_source=none，不伪造分差', () => {
    const target = group('029207', '无数据大学(01)', { s2025: 600 });

    expect(compareShadowGroup(target, G_UID_A, [])).toEqual({
      group_uid: G_UID_A,
      claim_source: 'none',
      score_diff: null,
      name_hit_2023: false,
      skipped: false,
    });
  });

  it('新路径报错时只记 error，不抛出异常（旧路径可继续）', async () => {
    h.error = { message: 'relation "v_major_scores_norm" does not exist' };

    const entries = await runShadowCompare([group('029207', '山东大学(01)', { s2025: 608 })], {
      resolveGroupUid: resolverFrom({ '029207#2025': G_UID_A }),
      requestId: 'req-error',
    });

    expect(entries).toHaveLength(1);
    expect(entries[0].ok).toBe(false);
    expect(entries[0].claim_source).toBe('none');
    expect(entries[0].score_diff).toBeNull();
    expect(entries[0].error).toContain('does not exist');
    expect(entries[0].skipped).toBe(false);
  });

  it('新路径超时不阻塞旧路径，记为 error', async () => {
    const neverResolve = () => new Promise<never>(() => {});
    const entries = await runShadowCompare([group('029207', '山东大学(01)', { s2025: 608 })], {
      resolveGroupUid: resolverFrom({ '029207#2025': G_UID_A }),
      query: neverResolve,
      timeoutMs: 5,
    });

    expect(entries[0].ok).toBe(false);
    expect(entries[0].error).toContain('shadow_timeout');
  });

  it('仅发 SELECT，没有任何写请求', async () => {
    h.rows = [{ group_uid: G_UID_A, school_name: '山东大学', year: 2025, min_score: 600 }];
    await runShadowCompare([group('029207', '山东大学(01)', { s2025: 608 })], {
      resolveGroupUid: resolverFrom({ '029207#2025': G_UID_A }),
    });

    expect(h.calls.length).toBeGreaterThan(0);
    h.calls.forEach(call => {
      expect(call.table).toBe(SHADOW_VIEW_NAME);
      call.ops.forEach(op => {
        expect(op).toMatch(/^(select|in|limit):/);
      });
    });
  });

  it('491 个跨年复用 group_code 不会进入 group_uid 查询、不会混校', async () => {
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

    // ② 无 v7 映射时：影子完全不发请求，全部 skipped
    const snapshots = reusedCodes.map(code => group(code, `${code}测试大学(01)`, { s2025: 600 }));
    const entries = await runShadowCompare(snapshots, { requestId: 'req-reused' });
    expect(viewCalls()).toEqual([]);
    expect(entries).toHaveLength(491);
    expect(entries.every(item => item.skipped && item.claim_source === 'none')).toBe(true);

    // ③ 同一 code 对应两所学校时必须各自映射到不同 uid，避免混校
    h.rows = [
      { group_uid: G_UID_A, school_name: '上海交通大学', year: 2024, min_score: 700 },
      { group_uid: G_UID_B, school_name: '上海海事大学', year: 2024, min_score: 600 },
    ];
    const mixed = await runShadowCompare(
      [
        group('HL70402', '上海交通大学(02)', { s2025: 710, s2024: 705 }),
        group('HL70402', '上海海事大学(02)', { s2025: 610, s2024: 605 }),
      ],
      {
        // 同一 group_code，按 (school_name, year) 解析出不同 uid
        resolveGroupUid: input =>
          input.school_name.includes('交通')
            ? G_UID_A
            : input.school_name.includes('海事')
            ? G_UID_B
            : null,
        requestId: 'req-mixed',
      }
    );

    expect(mixed).toHaveLength(2);
    expect(mixed[0]).toMatchObject({ group_uid: G_UID_A, claim_source: 'uid', score_diff: 5 });
    expect(mixed[1]).toMatchObject({ group_uid: G_UID_B, claim_source: 'uid', score_diff: 5 });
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
    h.rows = [{ group_uid: G_UID_A, school_name: '山东大学', year: 2025, min_score: 600 }];
    await runShadowCompare([group('029207', '山东大学(01)', { s2025: 608 })], {
      resolveGroupUid: resolverFrom({ '029207#2025': G_UID_A }),
    });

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
      ].sort()
    );

    const serialized = JSON.stringify(payload);
    expect(serialized).not.toMatch(/baseScore|selectedSubjects|nickname|score2025|score2023/);
  });

  it('sessionStorage 环只保留最近 100 条，且不是整段数组覆盖', () => {
    for (let i = 0; i < 150; i += 1) {
      recordShadowEntry(entry({ group_uid: `g_${hex16(i)}`, request_id: `req-${i}` }));
    }

    const log = getShadowLog();
    expect(log).toHaveLength(SHADOW_LOG_LIMIT);
    expect(log[0].group_uid).toBe(`g_${hex16(50)}`);
    expect(log[log.length - 1].group_uid).toBe(`g_${hex16(149)}`);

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
        entry({ group_uid: `g_${hex16(i)}`, ok: i >= 2, error: i < 2 ? 'shadow_view_query_failed' : null })
      );
    }

    expect(SHADOW_ERROR_RATE_LIMIT).toBe(0.01);
    expect(isShadowKillSwitchOn()).toBe(true);
    expect(isShadowEnabled()).toBe(false);
    expect(sessionStorage.getItem(SHADOW_WINDOW_KEY)).not.toBeNull();
  });

  it('100 次窗口内 P95 延迟增量 >50ms 时写 kill switch', () => {
    for (let i = 0; i < 100; i += 1) {
      recordShadowEntry(entry({ group_uid: `g_${hex16(i)}`, old_ms: 1, new_ms: 1 + SHADOW_P95_DELTA_LIMIT_MS + 5 }));
    }

    expect(isShadowKillSwitchOn()).toBe(true);
  });

  it('skipped 不计入错误率/P95，不会触发 kill switch', () => {
    for (let i = 0; i < 100; i += 1) {
      recordShadowEntry(entry({ group_uid: '', claim_source: 'none', skipped: true, old_ms: 1, new_ms: 0 }));
    }

    expect(isShadowKillSwitchOn()).toBe(false);
    expect(isShadowEnabled()).toBe(true);
  });

  it('健康窗口不触发 kill switch', () => {
    for (let i = 0; i < 100; i += 1) {
      recordShadowEntry(entry({ group_uid: `g_${hex16(i)}`, old_ms: 1, new_ms: 2 }));
    }

    expect(isShadowKillSwitchOn()).toBe(false);
    expect(isShadowEnabled()).toBe(true);
  });

  it('kill switch 只停影子，不影响旧路径（不抛异常、不发请求）', async () => {
    sessionStorage.setItem(SHADOW_KILL_KEY, '1');

    const entries = await runShadowCompare([group('029207', '山东大学(01)', { s2025: 608 })]);
    expect(entries).toEqual([]);
    expect(viewCalls()).toEqual([]);
  });
});
