/**
 * 院校名归一（school name normalization）。
 *
 * 改造前，同一段「去掉纯数字括号后缀（半角/全角）+ 去除首尾空白」被复制在 4 处：
 * - src/utils/volunteerUtils.ts        extractSchoolNameKey（导出）
 * - src/utils/supabaseDataLoader.ts    extractSchoolNameKey（模块私有）
 * - src/data/universityLevels.ts       extractBaseName（模块私有）
 * - src/data/universityWebsites.ts     getUniversityWebsite 内联表达式
 * 本模块是它们收敛后的唯一实现，函数体与上述 4 处逐字符等价。
 *
 * 约束：本节只做纯搬运，请勿在此新增其他清洗规则（如去中间空格、繁简转换、
 * 统一括号写法），否则会改变志愿去重、同校限额、层次/性质判定与官网匹配结果。
 */

/**
 * 去掉院校名中的纯数字括号后缀（半角 `(01)` 与全角 `（01）`），并去除首尾空白。
 *
 * 注意：本函数会剥掉**所有**位置的数字括号，而非只剥结尾，例如
 * `某某(01)分校(02)` → `某某分校`。这与 volunteerUtils 中的
 * `extractSchoolName`（只剥结尾数字括号，结果 `某某(01)分校`）语义不同，
 * 两者本批不合并（见方案文档 X1）。
 */
export function normalizeSchoolName(schoolName: string): string {
  return schoolName.replace(/\(\d+\)/g, '').replace(/（\d+）/g, '').trim();
}
