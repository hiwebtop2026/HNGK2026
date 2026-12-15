/**
 * 改造前基线行为锁定（#5 majorScoreService.getByProvince 的缓存闭包）。
 *
 * 运行：
 *   npm ci
 *   npx vitest run data-governance/p5-pagination/baseline_major_cache.test.ts
 *
 * 说明：
 *   * 这是“基线条目”，不是产品功能测试；其中第 3/4 条断言记录的是改造前缺陷，
 *     分页收编后应同步改写断言（而不是保留旧行为）。
 *   * mock 只替换 src/lib/supabase，不触网、不读写数据库。
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';

const h = vi.hoisted(() => {
  const state: {
    rows: Array<{ id: string }>;
    failAtCall: number;
    calls: number;
  } = {
    rows: [],
    failAtCall: -1,
    calls: 0,
  };

  const range = vi.fn(async (start: number, end: number) => {
    state.calls += 1;
    if (state.failAtCall === state.calls) {
      return { data: null, error: { message: 'mock failure' } };
    }
    return { data: state.rows.slice(start, end + 1), error: null };
  });

  const order = vi.fn(() => ({ range }));
  const eq = vi.fn(() => ({ order }));
  const select = vi.fn(() => ({ eq }));
  const from = vi.fn(() => ({ select }));

  return { state, from, select, eq, order, range };
});

vi.mock('../../src/lib/supabase', () => ({
  supabase: { from: h.from },
}));

import { majorScoreService } from '../../src/services/majorScoreService';
import { cacheService } from '../../src/services/cacheService';

const makeRows = (count: number): Array<{ id: string }> =>
  Array.from({ length: count }, (_, index) => ({
    id: String(index + 1).padStart(6, '0'),
  }));

beforeEach(() => {
  cacheService.clear();
  localStorage.clear();
  h.state.rows = makeRows(501);
  h.state.failAtCall = -1;
  h.state.calls = 0;
  h.from.mockClear();
  h.select.mockClear();
  h.eq.mockClear();
  h.order.mockClear();
  h.range.mockClear();
});

describe('改造前基线：majorScoreService.getByProvince 缓存闭包', () => {
  it('按 500 分页拉全 501 行；第二次调用不再发请求', async () => {
    const first = await majorScoreService.getByProvince('海南');

    expect(first).toHaveLength(501);
    expect(h.range.mock.calls).toEqual([
      [0, 499],
      [500, 999],
    ]);
    expect(h.from).toHaveBeenCalledWith('major_scores');

    const second = await majorScoreService.getByProvince('海南');

    expect(second).toHaveLength(501);
    // 缓存键 gaokao_cache:getByProvince:["海南"] 命中，零新增请求
    expect(h.range).toHaveBeenCalledTimes(2);
  });

  it('空结果不写缓存：两次调用各发一次请求', async () => {
    h.state.rows = [];

    expect(await majorScoreService.getByProvince('海南')).toEqual([]);
    expect(await majorScoreService.getByProvince('海南')).toEqual([]);

    // cacheService 的 isEmptyResult 规则：空数组视为“没拿到数据”，不缓存
    expect(h.range).toHaveBeenCalledTimes(2);
  });

  it('第 2 页出错时返回前 500 行部分数据，且部分结果被缓存（改造前风险）', async () => {
    h.state.failAtCall = 2;
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    const partial = await majorScoreService.getByProvince('海南');
    expect(partial).toHaveLength(500);

    // 部分数组非空 → cacheService 会写入缓存；第二次调用不会重试缺失页
    const again = await majorScoreService.getByProvince('海南');
    expect(again).toHaveLength(500);
    expect(h.range).toHaveBeenCalledTimes(2);

    errorSpy.mockRestore();
  });

  it('clearCache() 未覆盖 getByProvince：导入新数据后 30 分钟内仍可能命中旧缓存（改造前缺口）', async () => {
    await majorScoreService.getByProvince('海南');
    expect(h.range).toHaveBeenCalledTimes(2);

    majorScoreService.clearCache();

    // 改造前 clearCache 只清了 getBySchool*/getByScoreRange*/searchMajors* 等前缀，
    // 没有清 getByProvince / getBySchoolAndProvince，因此这里仍然命中旧缓存。
    await majorScoreService.getByProvince('海南');
    expect(h.range).toHaveBeenCalledTimes(2);
  });
});
