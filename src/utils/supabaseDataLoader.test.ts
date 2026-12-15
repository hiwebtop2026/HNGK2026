import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

const h = vi.hoisted(() => ({
  getByProvinceAndYear: vi.fn(),
}));

vi.mock('../services/admissionScoreService', () => ({
  admissionScoreService: {
    getByProvinceAndYear: h.getByProvinceAndYear,
  },
}));

import { CANONICAL_BATCH_TYPE, loadSchoolDataFromSupabase } from './supabaseDataLoader';
import { cacheService } from '../services/cacheService';

const makeRow = (year: number, overrides: Record<string, unknown> = {}) => ({
  id: `${year}-1`,
  year,
  group_code: 'HL00101',
  group_name: '测试大学(01)',
  school_name: '测试大学',
  school_code: 'HL001',
  group_number: '01',
  subject_requirement: '54',
  score: 600 + (year - 2023),
  plan_count: 10,
  admission_count: 10,
  batch_type: '本科普通批',
  province: '海南',
  created_at: '',
  updated_at: '',
  ...overrides,
});

beforeEach(() => {
  cacheService.clear();
  localStorage.clear();
  h.getByProvinceAndYear.mockReset();
  h.getByProvinceAndYear.mockImplementation(async (_province: string, year: number) => [makeRow(year)]);
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'info').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('loadSchoolDataFromSupabase', () => {
  it('按专业组聚合各年投档线', async () => {
    const result = await loadSchoolDataFromSupabase('海南');

    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({
      code: 'HL00101',
      name: '测试大学(01)',
      province: '海南',
      groupNumber: '01',
      score2023: 600,
      score2024: 601,
      score2025: 602,
      score2026: 603,
    });
  });

  it('结果按省份缓存，二次调用不再分页拉取', async () => {
    await loadSchoolDataFromSupabase('海南');
    const callsAfterFirst = h.getByProvinceAndYear.mock.calls.length;
    expect(callsAfterFirst).toBe(4);

    await loadSchoolDataFromSupabase('海南');

    expect(h.getByProvinceAndYear.mock.calls.length).toBe(callsAfterFirst);
  });

  it('加载时不再清空已有缓存（用户偏好等其它缓存得以保留）', async () => {
    await cacheService.get('unrelated', async () => ({ keep: true }), 'k');

    await loadSchoolDataFromSupabase('海南');

    const value = await cacheService.get('unrelated', async () => {
      throw new Error('缓存被意外清空');
    }, 'k');
    expect(value).toEqual({ keep: true });
  });

  it('不同省份使用不同缓存键', async () => {
    await loadSchoolDataFromSupabase('海南');
    await loadSchoolDataFromSupabase('天津');

    expect(h.getByProvinceAndYear.mock.calls.length).toBe(8);
  });

  it('兼容「本科批」旧口径，归一为「本科普通批」后通过下游过滤', async () => {
    expect(CANONICAL_BATCH_TYPE).toBe('本科普通批');

    h.getByProvinceAndYear.mockImplementation(async (_province: string, year: number) => [
      makeRow(year, { batch_type: '本科批' }),
    ]);

    const result = await loadSchoolDataFromSupabase('海南');

    // 逐年数据都进入结果，说明下游过滤确实按 canonical 值放行，而不只是归一函数返回值正确
    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({
      code: 'HL00101',
      name: '测试大学(01)',
      score2023: 600,
      score2024: 601,
      score2025: 602,
      score2026: 603,
    });
    expect(console.warn).not.toHaveBeenCalledWith(expect.stringContaining('批次口径异常'));
    expect(console.warn).not.toHaveBeenCalledWith(expect.stringContaining('不在已知口径内'));
  });

  it('「本科普通批」canonical 口径原样通过下游过滤', async () => {
    expect(CANONICAL_BATCH_TYPE).toBe('本科普通批');

    const result = await loadSchoolDataFromSupabase('海南');

    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({ score2023: 600, score2024: 601, score2025: 602, score2026: 603 });
    expect(console.warn).not.toHaveBeenCalledWith(expect.stringContaining('批次口径异常'));
  });

  it('「本科批」与「本科普通批」归一为同一批次并聚合到同一专业组', async () => {
    h.getByProvinceAndYear.mockImplementation(async (_province: string, year: number) => [
      makeRow(year, { batch_type: year % 2 === 0 ? '本科批' : '本科普通批' }),
    ]);

    const result = await loadSchoolDataFromSupabase('海南');

    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({ score2023: 600, score2024: 601, score2025: 602, score2026: 603 });
  });

  it('未知批次被过滤并计数告警（含表名与原始批次计数），同时输出批次分布摘要', async () => {
    h.getByProvinceAndYear.mockImplementation(async (_province: string, year: number) => {
      if (year !== 2025) return [];
      return [
        makeRow(year, { group_code: 'HL00101' }),
        makeRow(year, { group_code: 'HL00201', group_number: '02', group_name: '测试大学(02)', school_name: '测试大学' }),
        makeRow(year, { group_code: 'HL00301', group_number: '03', batch_type: '本科提前批' }),
        makeRow(year, { group_code: 'HL00401', group_number: '04', batch_type: '本科提前批' }),
        makeRow(year, { group_code: 'HL00501', group_number: '05', batch_type: '本科提前批' }),
      ];
    });

    const result = await loadSchoolDataFromSupabase('海南');

    expect(result).toHaveLength(2);
    expect(console.warn).toHaveBeenCalledTimes(1);
    expect(console.warn).toHaveBeenCalledWith(
      expect.stringMatching(/admission_scores.*3 条记录的批次不在已知口径内.*原始批次计数：本科提前批=3/)
    );
    expect(console.info).toHaveBeenCalledWith(
      expect.stringMatching(/\[batch_type\]\[admission_scores\].*批次分布：.*本科提前批=3/)
    );
    expect(console.info).toHaveBeenCalledWith(expect.stringContaining('本科普通批=2'));
  });

  it('归一化后为 0 时明确告警「批次口径异常」，不静默当作无数据', async () => {
    h.getByProvinceAndYear.mockImplementation(async (_province: string, year: number) => [
      makeRow(year, { batch_type: '专科批' }),
    ]);

    const result = await loadSchoolDataFromSupabase('海南');

    expect(result).toHaveLength(0);
    expect(console.warn).toHaveBeenCalledTimes(1);
    expect(console.warn).toHaveBeenCalledWith(
      expect.stringMatching(/admission_scores.*批次口径异常.*原始批次计数：专科批=4/)
    );
    expect(console.warn).not.toHaveBeenCalledWith(expect.stringContaining('真无数据'));
    expect(console.info).toHaveBeenCalledWith(expect.stringContaining('归一为「本科普通批」后专业组数：0'));
  });

  it('未知批次与归一后为 0 同时出现时，仍只汇总为一条告警', async () => {
    h.getByProvinceAndYear.mockImplementation(async (_province: string, year: number) => [
      makeRow(year, { batch_type: '本科提前批' }),
    ]);

    const result = await loadSchoolDataFromSupabase('海南');

    expect(result).toHaveLength(0);
    expect(console.warn).toHaveBeenCalledTimes(1);
    expect(console.warn).toHaveBeenCalledWith(
      expect.stringMatching(/不在已知口径内.*；.*批次口径异常/)
    );
  });

  it('确实没有任何记录时告警「真无数据」，不误报为批次口径异常', async () => {
    h.getByProvinceAndYear.mockImplementation(async () => []);

    const result = await loadSchoolDataFromSupabase('海南');

    expect(result).toHaveLength(0);
    expect(console.warn).toHaveBeenCalledTimes(1);
    expect(console.warn).toHaveBeenCalledWith(expect.stringMatching(/admission_scores.*真无数据/));
    expect(console.warn).not.toHaveBeenCalledWith(expect.stringContaining('批次口径异常'));
  });

  it('group_number 前后空白被归一，同一专业组不会被拆成两个键', async () => {
    h.getByProvinceAndYear.mockImplementation(async (_province: string, year: number) => {
      if (year !== 2025) return [];
      return [
        makeRow(year, { group_number: '01' }),
        makeRow(year, { group_number: ' 01 ' }),
      ];
    });

    const result = await loadSchoolDataFromSupabase('海南');

    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({ groupNumber: '01', score2025: 602 });
  });

  it('group_number 仅含空白时按缺失处理，回退到专业组名后缀', async () => {
    h.getByProvinceAndYear.mockImplementation(async (_province: string, year: number) => {
      if (year !== 2025) return [];
      return [makeRow(year, { group_number: '   ' })];
    });

    const result = await loadSchoolDataFromSupabase('海南');

    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({ groupNumber: '(01)' });
  });
});
