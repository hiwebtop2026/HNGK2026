import { describe, it, expect } from 'vitest';
import { normalizeSchoolName } from './schoolName';

/**
 * 等价测试：锁定 normalizeSchoolName 与改造前 4 处重复实现（volunteerUtils /
 * supabaseDataLoader / universityLevels / universityWebsites）的输出逐字符一致。
 */
describe('normalizeSchoolName', () => {
  it.each([
    ['半角数字后缀', '清华大学(03)', '清华大学'],
    ['全角数字后缀', '清华大学（03）', '清华大学'],
    ['多个数字括号', '中国地质大学(武汉)(03)', '中国地质大学(武汉)'],
    ['非数字括号保留', '中国地质大学(武汉)', '中国地质大学(武汉)'],
    ['中间数字括号（锁定现有语义）', '某某(01)分校(02)', '某某分校'],
    ['首尾空白', '  海南大学(80)  ', '海南大学'],
    ['两位以上组号', '海南大学(100)', '海南大学'],
    ['空串', '', ''],
    ['无后缀', '海南大学', '海南大学'],
  ])('%s', (_label, input, expected) => {
    expect(normalizeSchoolName(input)).toBe(expected);
  });

  it('幂等：多次归一结果不变', () => {
    const once = normalizeSchoolName('  中国地质大学(武汉)(03)  ');
    expect(normalizeSchoolName(once)).toBe(once);
  });
});
