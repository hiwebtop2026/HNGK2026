import { describe, it, expect, beforeEach, vi } from 'vitest';

type QueryResult = { data: unknown; error: unknown };
type Resolver = (table: string, ops: string[]) => QueryResult;

// 可编排的假 Supabase 客户端：记录链式调用，由 resolver 决定返回什么，
// 用于覆盖「ilike 子串命中多所院校」这类真实数据形态。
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
    builder.ilike = chain('ilike');
    builder.eq = chain('eq');
    builder.gte = chain('gte');
    builder.lte = chain('lte');
    builder.order = chain('order');
    builder.range = chain('range');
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

import { majorScoreService } from './majorScoreService';

const row = (overrides: Record<string, unknown> = {}) => ({
  id: 'id-1',
  school_name: '北京大学',
  year: 2025,
  major_name: '计算机科学与技术',
  major_group: '专业组（02）',
  min_score: 800,
  min_rank: 100,
  person_count: 2,
  batch: '本科批',
  subject_requirement: '不限',
  province: '海南',
  ...overrides,
});

beforeEach(() => {
  majorScoreService.clearCache();
  localStorage.clear();
  h.calls.length = 0;
  h.resolver = () => ({ data: [], error: null });
});

describe('majorScoreService.getBySchoolAndProvince', () => {
  it('按院校名 ilike + 省份过滤查询 major_scores', async () => {
    h.resolver = () => ({ data: [row()], error: null });

    const result = await majorScoreService.getBySchoolAndProvince('北京大学', '海南');

    expect(result).toHaveLength(1);
    const call = h.calls.at(-1)!;
    expect(call.table).toBe('major_scores');
    expect(call.ops).toContain('ilike:school_name=%北京大学%');
    expect(call.ops).toContain('eq:province=海南');
  });

  it('ilike 命中「北京大学医学部」时只保留同名院校，避免跨校串数据', async () => {
    h.resolver = () => ({
      data: [
        row({ id: 'a', school_name: '北京大学', major_name: '计算机科学与技术' }),
        row({ id: 'b', school_name: '北京大学医学部', major_name: '临床医学' }),
      ],
      error: null,
    });

    const result = await majorScoreService.getBySchoolAndProvince('北京大学', '海南');

    expect(result.map(r => r.school_name)).toEqual(['北京大学']);
  });

  it('没有精确同名记录时保留 ilike 结果（别名/校区院校不能被清空）', async () => {
    h.resolver = () => ({
      data: [row({ id: 'c', school_name: '北京大学医学部', major_name: '临床医学' })],
      error: null,
    });

    const result = await majorScoreService.getBySchoolAndProvince('北京大学医学部', '海南');

    expect(result).toHaveLength(1);
    expect(result[0].school_name).toBe('北京大学医学部');
  });

  it('查询报错时返回空数组而不是抛错', async () => {
    h.resolver = () => ({ data: null, error: { message: 'boom' } });

    await expect(majorScoreService.getBySchoolAndProvince('北京大学', '海南')).resolves.toEqual([]);
  });

  it('空结果不写缓存：数据刚导入后重试能拿到新数据', async () => {
    h.resolver = () => ({ data: [], error: null });
    await majorScoreService.getBySchoolAndProvince('北京大学', '海南');

    h.resolver = () => ({ data: [row()], error: null });
    const result = await majorScoreService.getBySchoolAndProvince('北京大学', '海南');

    expect(result).toHaveLength(1);
  });
});

describe('majorScoreService.getStrictSameSchoolMajors', () => {
  it('只保留归一化后同名的记录（严格同名，不做宽松兜底）', async () => {
    h.resolver = () => ({
      data: [
        row({ id: 'a', school_name: '北京大学', major_name: '计算机科学与技术' }),
        row({ id: 'b', school_name: '北京大学医学部', major_name: '临床医学' }),
      ],
      error: null,
    });

    const result = await majorScoreService.getStrictSameSchoolMajors('北京大学', '海南');

    expect(result.rows.map(r => r.school_name)).toEqual(['北京大学']);
    // 供调用方做母体歧义判断：北大与北大医学部是两所招生实体
    expect(result.distinctSchoolNames).toEqual(['北京大学', '北京大学医学部']);
  });

  it('没有精确同名记录时返回空数组，而不是把 ilike 命中原样返回', async () => {
    h.resolver = () => ({
      data: [row({ id: 'c', school_name: '中国地质大学(北京)', major_name: '地质学' })],
      error: null,
    });

    const result = await majorScoreService.getStrictSameSchoolMajors('中国地质大学', '海南');

    expect(result.rows).toEqual([]);
    expect(result.distinctSchoolNames).toEqual(['中国地质大学(北京)']);
  });

  it('查询报错时返回空结果而不是抛错', async () => {
    h.resolver = () => ({ data: null, error: { message: 'boom' } });

    await expect(majorScoreService.getStrictSameSchoolMajors('北京大学', '海南')).resolves.toEqual({
      rows: [],
      distinctSchoolNames: [],
    });
  });

  it('空结果不写缓存：数据刚导入后重试能拿到新数据', async () => {
    h.resolver = () => ({ data: [], error: null });
    await majorScoreService.getStrictSameSchoolMajors('电子科技大学', '海南');

    h.resolver = () => ({ data: [row({ school_name: '电子科技大学' })], error: null });
    const result = await majorScoreService.getStrictSameSchoolMajors('电子科技大学', '海南');

    expect(result.rows).toHaveLength(1);
  });
});
