import { describe, it, expect, vi } from 'vitest';
import { fetchAllPages } from './paginatedQuery';

type Row = { id: number };

const rows = (count: number, offset = 0): Row[] =>
  Array.from({ length: count }, (_, i) => ({ id: offset + i }));

// 按 from 生成数据，同时记录每次请求的 from/to。
function pagedFetch(sizes: Array<number | 'error'>) {
  const calls: Array<[number, number]> = [];
  const fetchPage = vi.fn(async (from: number, to: number) => {
    const step = sizes[calls.length];
    calls.push([from, to]);
    if (step === 'error') return { data: null, error: new Error('boom') };
    return { data: rows(step ?? 0, from), error: null };
  });
  return { fetchPage, calls };
}

describe('fetchAllPages', () => {
  it('单页不足时只请求一次', async () => {
    const { fetchPage } = pagedFetch([3]);

    const result = await fetchAllPages<Row>({ pageSize: 500, fetchPage });

    expect(result.rows).toHaveLength(3);
    expect(result.error).toBeNull();
    expect(fetchPage).toHaveBeenCalledTimes(1);
  });

  it('恰好整页时继续请求，遇空页停止', async () => {
    const { fetchPage } = pagedFetch([500, 500, 0]);

    const result = await fetchAllPages<Row>({ pageSize: 500, fetchPage });

    expect(result.rows).toHaveLength(1000);
    expect(result.error).toBeNull();
    expect(fetchPage).toHaveBeenCalledTimes(3);
  });

  it('首页为空直接返回空数组', async () => {
    const { fetchPage } = pagedFetch([0]);

    const result = await fetchAllPages<Row>({ pageSize: 500, fetchPage });

    expect(result.rows).toEqual([]);
    expect(result.error).toBeNull();
    expect(fetchPage).toHaveBeenCalledTimes(1);
  });

  it('data 为 null 时不抛错，返回空数组', async () => {
    const fetchPage = vi.fn(async () => ({ data: null, error: null }));

    const result = await fetchAllPages<Row>({ pageSize: 500, fetchPage });

    expect(result.rows).toEqual([]);
    expect(result.error).toBeNull();
  });

  it('中途出错时保留已取部分并返回该错误', async () => {
    const { fetchPage } = pagedFetch([500, 'error']);

    const result = await fetchAllPages<Row>({ pageSize: 500, fetchPage });

    expect(result.rows).toHaveLength(500);
    expect(result.error).toBeInstanceOf(Error);
    expect((result.error as Error).message).toBe('boom');
    expect(fetchPage).toHaveBeenCalledTimes(2);
  });

  it('首页即出错时返回空数组与错误，且只请求一次', async () => {
    const { fetchPage } = pagedFetch(['error']);

    const result = await fetchAllPages<Row>({ pageSize: 500, fetchPage });

    expect(result.rows).toEqual([]);
    expect(result.error).toBeInstanceOf(Error);
    expect(fetchPage).toHaveBeenCalledTimes(1);
  });

  it('total 为页大小整数倍时，末页 416（PGRST103）按正常结束处理', async () => {
    // 仅旧版 PostgREST 越界返回 416；生产是 200 + []（空页终止，见上一组用例），此处为本地 mock。
    const rangeError = { code: 'PGRST103', message: 'Requested range not satisfiable' };
    const fetchPage = vi.fn(async (from: number) => {
      // 1000 条 = 500 × 2，第 3 次 range(1000, 1499) 越界，PostgREST 返回 416
      if (from < 1000) return { data: rows(500, from), error: null };
      return { data: null, error: rangeError };
    });

    const result = await fetchAllPages<Row>({ pageSize: 500, fetchPage });

    expect(result.rows).toHaveLength(1000);
    expect(result.error).toBeNull();
    expect(fetchPage).toHaveBeenCalledTimes(3);
  });

  it('仅 message 含 range not satisfiable 的 416 也按正常结束处理', async () => {
    const fetchPage = vi.fn(async (from: number) => {
      if (from === 0) return { data: rows(500), error: null };
      return { data: null, error: { code: 'XX000', message: 'Requested Range Not Satisfiable' } };
    });

    const result = await fetchAllPages<Row>({ pageSize: 500, fetchPage });

    expect(result.rows).toHaveLength(500);
    expect(result.error).toBeNull();
  });

  it('首页即 416 仍按错误返回，不吞掉首屏失败', async () => {
    const rangeError = { code: 'PGRST103', message: 'Requested range not satisfiable' };
    const fetchPage = vi.fn(async () => ({ data: null, error: rangeError }));

    const result = await fetchAllPages<Row>({ pageSize: 500, fetchPage });

    expect(result.rows).toEqual([]);
    expect(result.error).toBe(rangeError);
  });

  it('其它错误不会被 416 规则吞掉', async () => {
    const fetchPage = vi.fn(async (from: number) => {
      if (from === 0) return { data: rows(500), error: null };
      return { data: null, error: { code: '42501', message: 'permission denied' } };
    });

    const result = await fetchAllPages<Row>({ pageSize: 500, fetchPage });

    expect(result.rows).toHaveLength(500);
    expect(result.error).toEqual({ code: '42501', message: 'permission denied' });
  });

  it('from/to 序列随页大小变化（500 与 1000）', async () => {
    const small = pagedFetch([500, 500, 0]);
    await fetchAllPages<Row>({ pageSize: 500, fetchPage: small.fetchPage });
    expect(small.calls).toEqual([[0, 499], [500, 999], [1000, 1499]]);

    const large = pagedFetch([1000, 0]);
    await fetchAllPages<Row>({ pageSize: 1000, fetchPage: large.fetchPage });
    expect(large.calls).toEqual([[0, 999], [1000, 1999]]);
  });

  it('onPage 按页回调，total 为累计条数', async () => {
    const { fetchPage } = pagedFetch([500, 500, 100]);
    const onPage = vi.fn();

    await fetchAllPages<Row>({ pageSize: 500, fetchPage, onPage });

    expect(onPage).toHaveBeenCalledTimes(3);
    expect(onPage.mock.calls.map(call => call[0])).toEqual([0, 1, 2]);
    expect(onPage.mock.calls.map(call => (call[1] as Row[]).length)).toEqual([500, 500, 100]);
    expect(onPage.mock.calls.map(call => call[2])).toEqual([500, 1000, 1100]);
  });

  it('pageSize 为必填项，不提供默认值', () => {
    // 仅编译期断言（tsc -b 覆盖 src 下测试文件）：缺 pageSize 即类型错误。
    // 函数体故意不执行，避免运行时用 undefined 页大小发起请求。
    const callWithoutPageSize = async () => {
      // @ts-expect-error pageSize 必填：避免某处悄悄退回 500
      await fetchAllPages<Row>({ fetchPage: async () => ({ data: [] as Row[], error: null }) });
    };

    expect(typeof callWithoutPageSize).toBe('function');
  });
});
