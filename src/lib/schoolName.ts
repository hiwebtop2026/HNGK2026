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

/** 专业组序号后缀：半角 `(02)` / 全角 `（02）`，只认结尾 */
const TRAILING_GROUP_NUMBER = /[（(]\s*\d{1,3}\s*[）)]\s*$/;

/**
 * 剥离「院校专业组名称」末尾的专业组序号，保留中间的校区/地区括号：
 * `大连理工大学(盘锦校区)(02)` → `大连理工大学(盘锦校区)`，
 * `华北电力大学(北京)（04）` → `华北电力大学(北京)`。
 *
 * 与 normalizeSchoolName 的区别：本函数**只剥结尾的组号**，
 * 不会像 normalizeSchoolName 那样把中间的数字括号一起剥掉。
 */
export function stripGroupNumberSuffix(groupName: string): string {
  return (groupName ?? '').replace(TRAILING_GROUP_NUMBER, '').trim();
}

/**
 * 投档记录的「院校（含校区/地区）」归属名。
 *
 * 库里两种写法的校名口径不一致（已核实）：
 * - 2023–2025 投档表的 school_name 是母体校名（`大连理工大学`、`华北电力大学`），
 *   校区/地区只出现在 group_name 里（`大连理工大学(盘锦校区)(02)`）；
 * - 2026 投档表（scripts/importAdmissionScores2026.mjs）把 school_name 写成
 *   group_name 剥离末尾组号后的结果，即带校区（`华北电力大学(北京)`）。
 *
 * 只按 school_name 聚合会把同一所校的不同校区混成一个专业组，
 * 且 2026 行与历史行对不上、历史整段丢失。这里统一以 group_name 为准，
 * 仅当 group_name 明显不含校名（如 `专业组（01）`）时才回退 school_name。
 *
 * 已知边界（宽松键，后续切 group_uid）：
 * 当前键 = 含校区校名 + 专业组序号，**不包含 subject_code / 选科要求**。
 * 若某院校同一校区在同一年调整了组号或选科要求（同组号换了选科），
 * 历史仍会被挂到新的专业组上。已知约 470 个组存在选科变化，
 * 在数据层下发稳定 `group_uid`（src/utils/dataUtils.ts 的 groupUid 字段）
 * 之前，这里只能保证“校区 + 组号”级别不串组，不保证选科维度不串。
 */
export function resolveAdmissionSchoolName(
  schoolName: string | null | undefined,
  groupName: string | null | undefined
): string {
  const fallback = (schoolName ?? '').trim();
  const fromGroup = stripGroupNumberSuffix(groupName ?? '');
  if (!fromGroup) return fallback;

  const normalizedFallback = normalizeSchoolName(fallback);
  const normalizedGroup = normalizeSchoolName(fromGroup);
  if (!normalizedFallback) return normalizedGroup;
  // group_name 必须以校名为前缀，否则是「专业组（01）」这类不含校名的写法
  return normalizedGroup.startsWith(normalizedFallback) ? fromGroup : fallback;
}

/**
 * 去掉院校名结尾的括号后缀，得到母体校名：
 * `大连理工大学(盘锦校区)` → `大连理工大学`，`华北电力大学（北京）` → `华北电力大学`。
 * 用于判断某年缺数据是不是“以别的校区/校名上报”导致的，不用于展示或去重。
 */
export function toBaseSchoolName(name: string): string {
  const stripped = (name ?? '').trim().replace(/(?:[（(][^（）()]*[）)])+$/, '').trim();
  return stripped || (name ?? '').trim();
}

/**
 * 匹配键专用的院校名归一：在半角/全角括号、空白上做统一，
 * 只用于 Map 键与跨年对齐，**不用于展示**。
 * 否则 `(北京)` 与 `（北京）` 会被当成两所学校，历史再次丢失。
 */
export function normalizeSchoolKey(name: string): string {
  return normalizeSchoolName(name ?? '')
    .replace(/（/g, '(')
    .replace(/）/g, ')')
    .replace(/\s+/g, '');
}
