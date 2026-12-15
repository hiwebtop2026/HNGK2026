import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

type QueryResult = { data: unknown; error: unknown };
type Resolver = (table: string, ops: string[]) => QueryResult;
type Ops = string[];

// 用可编排的假 Supabase 客户端替换真实网络访问：
// 每次查询把链式调用的操作记录到 ops，交给 resolver 决定返回什么。
const h = vi.hoisted(() => ({
  calls: [] as Array<{ table: string; ops: string[] }>,
  resolver: (null as unknown) as Resolver,
}));

vi.mock('../lib/supabase', () => {
  const makeBuilder = (table: string) => {
    const ops: string[] = [];
    const builder: Record<string, unknown> = {};
    const chain = (name: string) => (column?: string, value?: unknown) => {
      ops.push(column === undefined ? name : `${name}:${column}=${String(value)}`);
      return builder;
    };
    builder.select = chain('select');
    builder.eq = chain('eq');
    builder.gte = chain('gte');
    builder.lte = chain('lte');
    builder.order = chain('order');
    builder.limit = chain('limit');
    builder.then = (resolve: (value: unknown) => unknown) => {
      h.calls.push({ table, ops });
      return resolve(h.resolver(table, ops));
    };
    return builder;
  };

  return {
    supabase: { from: (table: string) => makeBuilder(table) },
    isSupabaseConfigured: true,
  };
});

import { scoreDistributionService } from './scoreDistributionService';

const row = (overrides: Record<string, unknown> = {}) => ({
  min_rank: 100,
  max_rank: 200,
  count: 10,
  cumulative_count: 200,
  score: 600,
  category: '普通类',
  ...overrides,
});

const hasOp = (ops: Ops, prefix: string) => ops.some(op => op.startsWith(prefix));

beforeEach(() => {
  scoreDistributionService.clearCache();
  localStorage.clear();
  h.calls.length = 0;
  h.resolver = () => ({ data: [], error: null });
  vi.spyOn(console, 'debug').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('scoreDistributionService.getRankByScore', () => {
  it('精确命中分数段时返回该段位次', async () => {
    h.resolver = () => ({ data: [row()], error: null });

    const result = await scoreDistributionService.getRankByScore('海南', 600, 2025, '普通类');

    expect(result).toEqual({ minRank: 100, maxRank: 200, count: 10, cumulativeCount: 200 });
    expect(h.calls[0].table).toBe('score_distribution');
    expect(hasOp(h.calls[0].ops, 'eq:score=600')).toBe(true);
  });

  it('精确未命中时回退到分数更高的最近一段', async () => {
    h.resolver = (_table, ops) => {
      if (hasOp(ops, 'gte:')) {
        return { data: [row({ score: 601, min_rank: 90, max_rank: 110, cumulative_count: 110 })], error: null };
      }
      return { data: [], error: null };
    };

    const result = await scoreDistributionService.getRankByScore('海南', 600, 2025, '普通类');

    expect(result).toEqual({ minRank: 90, maxRank: 110, count: 10, cumulativeCount: 110 });
    expect(h.calls.some(call => hasOp(call.ops, 'gte:score=600'))).toBe(true);
  });

  it('高分与低分方向都未命中时回退到分数更低的最近一段', async () => {
    h.resolver = (_table, ops) => {
      if (hasOp(ops, 'lte:')) {
        return { data: [row({ score: 599, min_rank: 210, max_rank: 260, cumulative_count: 260 })], error: null };
      }
      return { data: [], error: null };
    };

    const result = await scoreDistributionService.getRankByScore('海南', 600, 2025, '普通类');

    expect(result).toEqual({ minRank: 210, maxRank: 260, count: 10, cumulativeCount: 260 });
    expect(h.calls.some(call => hasOp(call.ops, 'lte:score=600'))).toBe(true);
  });

  it('位次明显超出该省考生规模时判定数据异常并返回 null', async () => {
    // 海南考生规模约 7 万，maxRank 20 万属于异常数据
    h.resolver = () => ({ data: [row({ min_rank: 190000, max_rank: 200000, cumulative_count: 200000 })], error: null });

    const result = await scoreDistributionService.getRankByScore('海南', 600, 2025, '普通类');

    expect(result).toBeNull();
  });

  it('minRank 大于 maxRank 时判定数据异常并返回 null', async () => {
    h.resolver = () => ({ data: [row({ min_rank: 300, max_rank: 200 })], error: null });

    const result = await scoreDistributionService.getRankByScore('海南', 600, 2025, '普通类');

    expect(result).toBeNull();
  });

  it('查询结果按省份/分数/年份缓存，重复调用不再发起查询', async () => {
    h.resolver = () => ({ data: [row()], error: null });

    await scoreDistributionService.getRankByScore('海南', 600, 2025, '普通类');
    const callsAfterFirst = h.calls.length;
    await scoreDistributionService.getRankByScore('海南', 600, 2025, '普通类');

    expect(h.calls.length).toBe(callsAfterFirst);
  });
});

describe('scoreDistributionService.getByProvinceAndYear', () => {
  it('按省份与年份读取并支持类别过滤', async () => {
    const rows = [row(), row({ score: 599 })];
    h.resolver = () => ({ data: rows, error: null });

    const result = await scoreDistributionService.getByProvinceAndYear('海南', 2025, '普通类');

    expect(result).toEqual(rows);
    expect(h.calls[0].ops).toContain('eq:province=海南');
    expect(h.calls[0].ops).toContain('eq:year=2025');
    expect(h.calls[0].ops).toContain('eq:category=普通类');
  });

  it('查询出错时返回空数组而不是抛出异常', async () => {
    h.resolver = () => ({ data: null, error: { message: 'boom' } });

    const result = await scoreDistributionService.getByProvinceAndYear('海南', 2025);

    expect(result).toEqual([]);
  });
});

describe('scoreDistributionService.getScoreByRank', () => {
  it('按位次下限返回对应分数', async () => {
    h.resolver = () => ({ data: [{ score: 612 }], error: null });

    const score = await scoreDistributionService.getScoreByRank('海南', 1200, 2025);

    expect(score).toBe(612);
    expect(h.calls[0].ops).toContain('gte:min_rank=1200');
  });
});
