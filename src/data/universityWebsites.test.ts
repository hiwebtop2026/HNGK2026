import { describe, it, expect } from 'vitest';
import { getUniversityWebsite } from './universityWebsites';

/**
 * ①-0 特征测试（characterization test）
 *
 * 目的：在「学校名归一逻辑收敛」改造前，用当前实现冻结 getUniversityWebsite
 * 的命中结果。改造（①-6 只把内联的「去数字括号 + trim」表达式换成共享的
 * normalizeSchoolName）之后，本文件一个字都不许改，仍然全绿即为「行为未变」。
 */

describe('getUniversityWebsite', () => {
  it.each([
    // 精确命中
    ['清华大学', 'https://www.tsinghua.edu.cn'],
    ['海南大学', 'https://www.hainanu.edu.cn'],
    ['琼台师范学院', 'https://www.qttc.edu.cn'],
    // 带数字括号后缀：先归一再去查
    ['清华大学(03)', 'https://www.tsinghua.edu.cn'],
    ['海南大学(80)', 'https://www.hainanu.edu.cn'],
    ['海南大学（80）', 'https://www.hainanu.edu.cn'],
    ['天津医科大学(03)', 'https://www.tmu.edu.cn'],
    // 精确命中一个更长的键（含非数字括号）
    ['北京大学医学部', 'https://www.bjmu.edu.cn'],
    ['北京大学医学部(01)', 'https://www.bjmu.edu.cn'],
    ['中国石油大学(华东)', 'https://www.upc.edu.cn'],
    // 模糊命中（双向 includes）
    ['中国地质大学(武汉)(03)', 'https://www.cug.edu.cn'],
    ['中国地质大学(武汉)', 'https://www.cug.edu.cn'],
    ['海南', 'https://www.hainanu.edu.cn'],
    // 未命中
    ['某某不存在大学', null],
    ['某某不存在大学(01)', null],
  ])('getUniversityWebsite(%j) === %j', (schoolName, expected) => {
    expect(getUniversityWebsite(schoolName)).toBe(expected);
  });

  // 已知缺陷（本批不写断言锁死、也不修正）：
  // getUniversityWebsite('')（以及纯空白入参）归一后 cleanedName === ''，
  // 模糊匹配里 `name.includes('')` 恒为 true，于是返回字典「第一个」网址。
  // 空入参本应返回 null，属既有缺陷，计划由 X2 单独修复；
  // 届时在此补 `getUniversityWebsite('') === null` 的断言。
});
