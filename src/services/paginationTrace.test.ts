import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

// 特征测试（③-0）：把 9 段分页循环的「请求形态」冻结成可断言事实。
// 本文件在改造前写好并跑绿，改造后不得修改期望值——
// 期望不变即证明「页大小、过滤条件、排序字段、range 序列、日志条数」未被改写。
//
// 覆盖：#1 getByYear、#2 getByProvince、#3 getByProvinceAndYear、
//       #4 getByScoreRange（admission）；#5 getByProvince、#6/#7 getByScoreRange*（major）。
//
// 退化说明：#8/#9 位于 MajorScorePage 组件内（依赖 Router + Zustand 渲染），
// 组件级 trace 成本过高，本次退化处理——这两处的请求形态由 ③-4 的 diff 审查
// （整段查询链原样搬入 fetchPage，只换 from/to）保证，不在此文件断言。

interface TraceCall {
  table: string;
  ops: string[];
  range: [number, number] | null;
}
type Resolver = (call: TraceCall & { index: number }) => { data: unknown; error: unknown };

const h = vi.hoisted(() => ({
  calls: [] as TraceCall[],
  resolver: (null as unknown) as Resolver,
}));

// 用可编排的假 Supabase 客户端替换真实网络：记录整条链式调用的操作序列，
// 并按调用序号返回预设的分页数据（index 为 0 基的取数序号）。
vi.mock('../lib/supabase', () => {
  const makeBuilder = (table: string) => {
    const ops: string[] = [];
    let range: [number, number] | null = null;
    const builder: Record<string, unknown> = {};

    const chain = (name: string) => (column: string, value: unknown) => {
      ops.push(`${name}:${column}=${String(value)}`);
      return builder;
    };

    builder.select = (columns?: string) => {
      ops.push(`select:${columns ?? '*'}`);
      return builder;
    };
    builder.eq = chain('eq');
    builder.gte = chain('gte');
    builder.lte = chain('lte');
    builder.ilike = chain('ilike');
    builder.order = (column: string, options?: { ascending?: boolean }) => {
      ops.push(`order:${column}:${options && options.ascending === false ? 'desc' : 'asc'}`);
      return builder;
    };
    builder.limit = (count: number) => {
      ops.push(`limit:${count}`);
      return builder;
    };
    builder.range = (from: number, to: number) => {
      ops.push(`range:${from}-${to}`);
      range = [from, to];
      return builder;
    };
    builder.then = (resolve: (value: unknown) => unknown) => {
      const index = h.calls.length;
      const call: TraceCall = { table, ops: [...ops], range };
      h.calls.push(call);
      return Promise.resolve(h.resolver({ ...call, index })).then(resolve);
    };

    return builder;
  };

  return {
    supabase: { from: (table: string) => makeBuilder(table) },
    isSupabaseConfigured: true,
    TABLES: {
      ADMISSION_SCORES: 'admission_scores',
      SUBJECT_REQUIREMENTS: 'subject_requirements',
    },
  };
});

import { admissionScoreService } from './admissionScoreService';
import { majorScoreService } from './majorScoreService';
import { cacheService } from './cacheService';

const rows = (start: number, count: number) =>
  Array.from({ length: count }, (_, i) => ({ id: String(start + i), row_index: start + i }));

// plan[i] 描述第 i 次取数返回什么：数字 = 该页条数；'error' = 该页报错。
function respondWith(plan: Array<number | 'error'>) {
  h.resolver = (call) => {
    const step = plan[call.index];
    if (step === undefined) return { data: [], error: null };
    if (step === 'error') return { data: null, error: new Error('boom') };
    const from = call.range ? call.range[0] : 0;
    return { data: rows(from, step), error: null };
  };
}

const logs = () => (console.log as unknown as { mock: { calls: unknown[][] } }).mock.calls.map(args => String(args[0]));

beforeEach(() => {
  cacheService.clearAll();
  localStorage.clear();
  h.calls.length = 0;
  respondWith([]);
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('admissionScoreService.getByProvinceAndYear（#3 投档线主链路）', () => {
  it('请求形态与 range 页序列不变（页大小 500）', async () => {
    respondWith([500, 500, 200]);

    const result = await admissionScoreService.getByProvinceAndYear('海南', 2025);

    expect(result).toHaveLength(1200);
    expect(h.calls).toHaveLength(3);
    expect(h.calls.map(c => c.table)).toEqual(['admission_scores', 'admission_scores', 'admission_scores']);
    expect(h.calls.map(c => c.ops)).toEqual([
      ['select:*', 'eq:province=海南', 'eq:year=2025', 'order:id:asc', 'range:0-499'],
      ['select:*', 'eq:province=海南', 'eq:year=2025', 'order:id:asc', 'range:500-999'],
      ['select:*', 'eq:province=海南', 'eq:year=2025', 'order:id:asc', 'range:1000-1499'],
    ]);
    expect(logs()).toContain('[DEBUG][admissionScoreService] 获取海南2025年投档分数线完成，总记录数: 1200');
  });

  it('中途出错时保留已取部分，并保留 error 日志与完成日志', async () => {
    respondWith([500, 'error']);

    const result = await admissionScoreService.getByProvinceAndYear('海南', 2025);

    expect(result).toHaveLength(500);
    expect(h.calls).toHaveLength(2);
    expect(logs()).toContain('[DEBUG][admissionScoreService] 获取海南2025年投档分数线完成，总记录数: 500');
    expect(console.error).toHaveBeenCalledWith('获取海南2025年投档分数线失败:', expect.anything());
  });

  it('total 为 500 整数倍时，末页 416 按成功处理且不打 error 日志', async () => {
    // 仅旧版 PostgREST 越界返回 416；生产是 200 + []（空页终止），此处为本地 mock。
    const rangeError = { code: 'PGRST103', message: 'Requested range not satisfiable' };
    h.resolver = (call) => {
      // 1000 条 = 500 × 2，第 3 次 range(1000, 1499) 越界，PostgREST 返回 416
      if (call.index < 2) return { data: rows(call.range![0], 500), error: null };
      return { data: null, error: rangeError };
    };

    const result = await admissionScoreService.getByProvinceAndYear('海南', 2025);

    expect(result).toHaveLength(1000);
    expect(h.calls).toHaveLength(3);
    expect(h.calls[2].ops).toEqual(['select:*', 'eq:province=海南', 'eq:year=2025', 'order:id:asc', 'range:1000-1499']);
    expect(console.error).not.toHaveBeenCalled();
    expect(logs()).toContain('[DEBUG][admissionScoreService] 获取海南2025年投档分数线完成，总记录数: 1000');
  });
});

describe('majorScoreService.getByProvince（#5 专业全量拉取）', () => {
  it('请求形态、range 页序列与每页日志不变（页大小 500）', async () => {
    respondWith([500, 300]);

    const result = await majorScoreService.getByProvince('海南');

    expect(result).toHaveLength(800);
    expect(h.calls).toHaveLength(2);
    expect(h.calls.map(c => c.ops)).toEqual([
      ['select:*', 'eq:province=海南', 'order:id:asc', 'range:0-499'],
      ['select:*', 'eq:province=海南', 'order:id:asc', 'range:500-999'],
    ]);
    const lines = logs();
    expect(lines).toContain('[DEBUG][majorScoreService] 获取海南数据 - 页面1: 500条, 累计500条');
    expect(lines).toContain('[DEBUG][majorScoreService] 获取海南数据 - 页面2: 300条, 累计800条');
    expect(lines).toContain('[DEBUG][majorScoreService] 获取海南数据完成，总记录数: 800');
  });

  it('第二次调用命中缓存，不再发请求', async () => {
    respondWith([500, 300]);

    await majorScoreService.getByProvince('海南');
    const firstCallCount = h.calls.length;
    await majorScoreService.getByProvince('海南');

    expect(firstCallCount).toBe(2);
    expect(h.calls).toHaveLength(2);
  });

  it('中途出错时保留已取部分', async () => {
    respondWith([500, 'error']);

    const result = await majorScoreService.getByProvince('海南');

    expect(result).toHaveLength(500);
    expect(console.error).toHaveBeenCalledWith('获取海南专业分数线失败:', expect.anything());
    expect(logs()).toContain('[DEBUG][majorScoreService] 获取海南数据完成，总记录数: 500');
  });
});

// 以下 5 个方法当前无业务调用方，仍锁定请求形态，防止「只改一半」。
describe('admissionScoreService.getByYear（#1）', () => {
  it('排序字段为 score desc，range 页序列为 0-499/500-999', async () => {
    respondWith([500, 100]);

    const result = await admissionScoreService.getByYear(2025);

    expect(result).toHaveLength(600);
    expect(h.calls.map(c => c.ops)).toEqual([
      ['select:*', 'eq:year=2025', 'order:score:desc', 'range:0-499'],
      ['select:*', 'eq:year=2025', 'order:score:desc', 'range:500-999'],
    ]);
  });
});

describe('admissionScoreService.getByProvince（#2）', () => {
  it('排序字段为 id asc，并保留每页 DEBUG 日志', async () => {
    respondWith([500, 100]);

    const result = await admissionScoreService.getByProvince('海南');

    expect(result).toHaveLength(600);
    expect(h.calls.map(c => c.ops)).toEqual([
      ['select:*', 'eq:province=海南', 'order:id:asc', 'range:0-499'],
      ['select:*', 'eq:province=海南', 'order:id:asc', 'range:500-999'],
    ]);
    expect(logs()).toContain('[DEBUG][admissionScoreService] 获取海南数据 - 页面1: 500条, 累计500条');
    expect(logs()).toContain('[DEBUG][admissionScoreService] 获取海南投档分数线完成，总记录数: 600');
  });
});

describe('admissionScoreService.getByScoreRange（#4）', () => {
  it('range 仍在 gte/lte 之后、order 之前（无 year 条件）', async () => {
    respondWith([100]);

    await admissionScoreService.getByScoreRange(600, 680);

    expect(h.calls.map(c => c.ops)).toEqual([
      ['select:*', 'gte:score=600', 'lte:score=680', 'range:0-499', 'order:score:desc'],
    ]);
  });

  it('传 year 时 eq 追加在 range 之后、order 之前', async () => {
    respondWith([100]);

    await admissionScoreService.getByScoreRange(600, 680, 2025);

    expect(h.calls.map(c => c.ops)).toEqual([
      ['select:*', 'gte:score=600', 'lte:score=680', 'range:0-499', 'eq:year=2025', 'order:score:desc'],
    ]);
  });
});

describe('majorScoreService.getByScoreRange（#6）', () => {
  it('页大小为 1000，range 序列为 0-999/1000-1999', async () => {
    respondWith([1000, 10]);

    const result = await majorScoreService.getByScoreRange(500, 620);

    expect(result).toHaveLength(1010);
    expect(h.calls.map(c => c.ops)).toEqual([
      ['select:*', 'gte:min_score=500', 'lte:min_score=620', 'order:min_score:desc', 'range:0-999'],
      ['select:*', 'gte:min_score=500', 'lte:min_score=620', 'order:min_score:desc', 'range:1000-1999'],
    ]);
  });
});

describe('majorScoreService.getByScoreRangeAndYear（#7）', () => {
  it('页大小为 1000，eq(year) 在 range 之前', async () => {
    respondWith([1000, 10]);

    const result = await majorScoreService.getByScoreRangeAndYear(500, 620, 2025);

    expect(result).toHaveLength(1010);
    expect(h.calls.map(c => c.ops)).toEqual([
      ['select:*', 'gte:min_score=500', 'lte:min_score=620', 'eq:year=2025', 'order:min_score:desc', 'range:0-999'],
      ['select:*', 'gte:min_score=500', 'lte:min_score=620', 'eq:year=2025', 'order:min_score:desc', 'range:1000-1999'],
    ]);
  });
});
