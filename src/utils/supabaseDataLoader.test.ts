import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

const h = vi.hoisted(() => ({
  getByProvinceAndYear: vi.fn(),
}));

vi.mock('../services/admissionScoreService', () => ({
  admissionScoreService: {
    getByProvinceAndYear: h.getByProvinceAndYear,
  },
}));

import { loadSchoolDataFromSupabase } from './supabaseDataLoader';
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
});
