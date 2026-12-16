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
  isShadowKillSwitchOn,
  recordShadowEntry,
  runShadowCompare,
  startShadowCompare,
  type ShadowCompareEntry,
  type ShadowGroupSnapshot,
} from './shadowCompareService';

const group = (
  groupUid: string,
  schoolName: string,
  scores: { s2026?: number | null; s2025?: number | null; s2024?: number | null; s2023?: number | null } = {}
): ShadowGroupSnapshot => ({
  group_uid: groupUid,
  school_name: schoolName,
  score2026: scores.s2026 ?? null,
  score2025: scores.s2025 ?? null,
  score2024: scores.s2024 ?? null,
  score2023: scores.s2023 ?? null,
});

const viewRows = () => h.calls.filter(call => call.table === SHADOW_VIEW_NAME);

const entry = (overrides: Partial<ShadowCompareEntry> = {}): ShadowCompareEntry => ({
  group_uid: 'HL202',
  claim_source: 'uid',
  score_diff: 0,
  name_hit_2023: false,
  old_ms: 1,
  new_ms: 2,
  ok: true,
  error: null,
  request_id: 'req-test',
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
    const entries = await runShadowCompare([group('HL202', '海南测试大学(01)', { s2025: 600 })]);

    expect(isShadowFlagOn()).toBe(false);
    expect(isShadowEnabled()).toBe(false);
    expect(entries).toEqual([]);
    expect(viewRows()).toEqual([]);
  });

  it.each(['0', 'true', 'yes', ' 1', 'on'])('flag=%s 时为 off', async value => {
    vi.stubEnv('VITE_SHADOW_GROUP_UID', value);
    const entries = await runShadowCompare([group('HL202', '海南测试大学(01)', { s2025: 600 })]);

    expect(isShadowFlagOn()).toBe(false);
    expect(entries).toEqual([]);
    expect(viewRows()).toEqual([]);
  });

  it('flag=1 时开启并发起只读视图查询', async () => {
    vi.stubEnv('VITE_SHADOW_GROUP_UID', '1');
    h.rows = [
      { group_uid: 'HL202', school_name: '海南测试大学', year: 2025, min_score: 600 },
    ];

    const entries = await runShadowCompare([group('HL202', '海南测试大学(01)', { s2025: 608 })]);

    expect(isShadowEnabled()).toBe(true);
    expect(viewRows().length).toBeGreaterThan(0);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      group_uid: 'HL202',
      claim_source: 'uid',
      score_diff: 8,
      name_hit_2023: false,
      ok: true,
      error: null,
    });
  });

  it('kill switch 优先于 flag：已 kill 后即使 flag=1 也不发请求', async () => {
    vi.stubEnv('VITE_SHADOW_GROUP_UID', '1');
    sessionStorage.setItem(SHADOW_KILL_KEY, '1');

    const entries = await runShadowCompare([group('HL202', '海南测试大学(01)', { s2025: 600 })]);

    expect(isShadowKillSwitchOn()).toBe(true);
    expect(isShadowEnabled()).toBe(false);
    expect(entries).toEqual([]);
    expect(viewRows()).toEqual([]);
  });

  it('startShadowCompare 在 flag off 时立即返回且不发请求', async () => {
    startShadowCompare([group('HL202', '海南测试大学(01)', { s2025: 600 })]);
    await new Promise(resolve => setTimeout(resolve, 0));

    expect(viewRows()).toEqual([]);
  });

  it('未注入（undefined，deploy.yml 默认）时为 off', async () => {
    vi.unstubAllEnvs();
    delete (import.meta.env as Record<string, unknown>).VITE_SHADOW_GROUP_UID;

    expect(import.meta.env.VITE_SHADOW_GROUP_UID).toBeUndefined();
    expect(isShadowFlagOn()).toBe(false);

    const entries = await runShadowCompare([group('HL202', '海南测试大学(01)', { s2025: 600 })]);
    expect(entries).toEqual([]);
    expect(viewRows()).toEqual([]);
  });

  it('只读 import.meta.env：运行时挂 window 变量不会开启影子', async () => {
    (window as unknown as Record<string, unknown>).__VITE_SHADOW_GROUP_UID = '1';
    (window as unknown as Record<string, unknown>).VITE_SHADOW_GROUP_UID = '1';

    expect(isShadowFlagOn()).toBe(false);
    const entries = await runShadowCompare([group('HL202', '海南测试大学(01)', { s2025: 600 })]);
    expect(entries).toEqual([]);
    expect(viewRows()).toEqual([]);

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

describe('影子对比口径', () => {
  beforeEach(() => {
    vi.stubEnv('VITE_SHADOW_GROUP_UID', '1');
  });

  it('按 uid 认领并计算分差（旧线 - 新线），2023 名称认领才置 name_hit_2023', () => {
    const target = group('HL202', '海南测试大学(01)', { s2025: 608 });
    const rows = [{ group_uid: 'HL202', school_name: '海南测试大学', year: 2025, min_score: 600 }];

    expect(compareShadowGroup(target, rows)).toEqual({
      group_uid: 'HL202',
      claim_source: 'uid',
      score_diff: 8,
      name_hit_2023: false,
    });
  });

  it('uid 查不到时按归一化校名认领，2023 年即为 L4 命中（非 939 组）', () => {
    const target = group('HL303', '某某大学(02)', { s2023: 590 });
    const rows = [{ group_uid: 'HL999', school_name: '某某大学', year: 2023, min_score: 585 }];

    expect(compareShadowGroup(target, rows)).toEqual({
      group_uid: 'HL303',
      claim_source: 'name',
      score_diff: 5,
      name_hit_2023: true,
    });
  });

  it('新路径无对应行时 claim_source=none，不伪造分差', () => {
    const target = group('HL404', '无数据大学(01)', { s2025: 600 });

    expect(compareShadowGroup(target, [])).toEqual({
      group_uid: 'HL404',
      claim_source: 'none',
      score_diff: null,
      name_hit_2023: false,
    });
  });

  it('939 年度域 uid 一律按无历史处理：不按名称认领、L4 命中为 0', async () => {
    expect(isAnnualDomainGroupUid('HL93901')).toBe(true);
    expect(isAnnualDomainGroupUid('93902')).toBe(true);
    expect(isAnnualDomainGroupUid('HL193903')).toBe(false);
    expect(isAnnualDomainGroupUid('HL202')).toBe(false);

    const annual = group('HL93901', '浙江工业大学(01)', { s2023: 641 });
    expect(getOldShadowBaseline(annual)).toBeNull();

    const rows = [
      // 故意同时提供 uid 行与同名行，939 组仍必须视为无历史
      { group_uid: 'HL93901', school_name: '浙江工业大学', year: 2023, min_score: 620 },
      { group_uid: 'HL93999', school_name: '浙江工业大学', year: 2023, min_score: 630 },
    ];
    expect(compareShadowGroup(annual, rows)).toEqual({
      group_uid: 'HL93901',
      claim_source: 'none',
      score_diff: null,
      name_hit_2023: false,
    });

    const entries = await runShadowCompare([
      annual,
      group('HL93902', '浙江工业大学(02)', { s2023: 636 }),
    ]);
    const l4Hits = entries.filter(item => item.claim_source === 'name' || item.name_hit_2023);
    expect(l4Hits).toEqual([]);
    expect(entries.every(item => item.claim_source === 'none')).toBe(true);
    expect(entries.every(item => item.score_diff === null)).toBe(true);
  });

  it('新路径报错时只记 error，不抛出异常（旧路径可继续）', async () => {
    h.error = { message: 'relation "v_major_scores_norm" does not exist' };

    const entries = await runShadowCompare([group('HL202', '海南测试大学(01)', { s2025: 608 })]);

    expect(entries).toHaveLength(1);
    expect(entries[0].ok).toBe(false);
    expect(entries[0].claim_source).toBe('none');
    expect(entries[0].score_diff).toBeNull();
    expect(entries[0].error).toContain('does not exist');
    expect(entries[0].request_id).toEqual(expect.any(String));
  });

  it('新路径超时不阻塞旧路径，记为 error', async () => {
    const neverResolve = () => new Promise<never>(() => {});
    const entries = await runShadowCompare(
      [group('HL202', '海南测试大学(01)', { s2025: 608 })],
      { query: neverResolve, timeoutMs: 5 }
    );

    expect(entries[0].ok).toBe(false);
    expect(entries[0].error).toContain('shadow_timeout');
  });

  it('仅发 SELECT，没有任何写请求', async () => {
    h.rows = [{ group_uid: 'HL202', school_name: '海南测试大学', year: 2025, min_score: 600 }];
    await runShadowCompare([group('HL202', '海南测试大学(01)', { s2025: 608 })]);

    expect(h.calls.length).toBeGreaterThan(0);
    h.calls.forEach(call => {
      expect(call.table).toBe(SHADOW_VIEW_NAME);
      call.ops.forEach(op => {
        expect(op).toMatch(/^(select|in|limit):/);
      });
    });
  });
});

describe('日志字段与隐私', () => {
  beforeEach(() => {
    vi.stubEnv('VITE_SHADOW_GROUP_UID', '1');
  });

  it('console 日志只含约定字段，不含考生分数/选科/昵称', async () => {
    h.rows = [{ group_uid: 'HL202', school_name: '海南测试大学', year: 2025, min_score: 600 }];
    await runShadowCompare([group('HL202', '海南测试大学(01)', { s2025: 608 })]);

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
      ].sort()
    );

    const serialized = JSON.stringify(payload);
    expect(serialized).not.toMatch(/baseScore|selectedSubjects|nickname|score2025|score2023/);
  });

  it('sessionStorage 环只保留最近 100 条，且不是整段数组覆盖', () => {
    for (let i = 0; i < 150; i += 1) {
      recordShadowEntry(entry({ group_uid: `g${i}`, request_id: `req-${i}` }));
    }

    const log = getShadowLog();
    expect(log).toHaveLength(SHADOW_LOG_LIMIT);
    expect(log[0].group_uid).toBe('g50');
    expect(log[log.length - 1].group_uid).toBe('g149');

    // 固定槽位：单条日志独立 key，不存在整段数组的 JSON 读写
    expect(sessionStorage.getItem(SHADOW_LOG_KEY)).toBeNull();
    expect(sessionStorage.getItem(SHADOW_LOG_CURSOR_KEY)).not.toBeNull();
    expect(sessionStorage.getItem(`${SHADOW_LOG_KEY}:0`)).not.toBeNull();
  });

  it('日志记录不含任何可定位个人的字段', () => {
    recordShadowEntry(entry({ group_uid: 'HL202' }));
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
        entry({ group_uid: `g${i}`, ok: i >= 2, error: i < 2 ? 'shadow_view_query_failed' : null })
      );
    }

    expect(SHADOW_ERROR_RATE_LIMIT).toBe(0.01);
    expect(isShadowKillSwitchOn()).toBe(true);
    expect(isShadowEnabled()).toBe(false);
    expect(sessionStorage.getItem(SHADOW_WINDOW_KEY)).not.toBeNull();
  });

  it('100 次窗口内 P95 延迟增量 >50ms 时写 kill switch', () => {
    for (let i = 0; i < 100; i += 1) {
      recordShadowEntry(entry({ group_uid: `g${i}`, old_ms: 1, new_ms: 1 + SHADOW_P95_DELTA_LIMIT_MS + 5 }));
    }

    expect(isShadowKillSwitchOn()).toBe(true);
  });

  it('健康窗口不触发 kill switch', () => {
    for (let i = 0; i < 100; i += 1) {
      recordShadowEntry(entry({ group_uid: `g${i}`, old_ms: 1, new_ms: 2 }));
    }

    expect(isShadowKillSwitchOn()).toBe(false);
    expect(isShadowEnabled()).toBe(true);
  });

  it('kill switch 只停影子，不影响旧路径（不抛异常、不发请求）', async () => {
    sessionStorage.setItem(SHADOW_KILL_KEY, '1');

    const entries = await runShadowCompare([group('HL202', '海南测试大学(01)', { s2025: 608 })]);
    expect(entries).toEqual([]);
    expect(viewRows()).toEqual([]);
  });
});
