import { admissionScoreService, type AdmissionScore } from '../services/admissionScoreService';
import { cacheService } from '../services/cacheService';
import { extractSubjectCodes } from './dataUtils';
import type { SchoolScore } from './dataUtils';
import { getUniversityLevel, getUniversityNature } from '../data/universityLevels';
import {
  normalizeSchoolKey,
  resolveAdmissionSchoolName,
  toBaseSchoolName,
} from '../lib/schoolName';
import { ADMISSION_YEARS } from '../config/examYearConfig';

// 批次口径唯一归一映射：
// 入库 SQL 历史上写的是「本科批」，而建表默认值与前端过滤条件用的是「本科普通批」。
// 两种写法指向同一批次，必须在这里统一成 canonical 值，否则云端数据会被整批过滤掉。
export const CANONICAL_BATCH_TYPE = '本科普通批';

const ADMISSION_SCORES_TABLE = 'admission_scores';

// 缓存键版本：聚合口径变更后必须升版本，否则上线后 30 分钟 TTL 内仍可能返回旧结果。
// v3：键从「校区 + 组号」升级为「校区 + 组号 + 选科」严格键 + 按年 1:1 匹配，
//     并隔离 HL 占位 / 旧短码 / 非标准组号；v2 快照必须显式清掉。
export const SCHOOL_DATA_CACHE_VERSION = 'v3';
const SCHOOL_DATA_CACHE_PREFIX = 'loadSchoolData';
const LEGACY_CACHE_VERSIONS = ['v2'] as const;

const BATCH_TYPE_ALIASES: Record<string, string> = {
  [CANONICAL_BATCH_TYPE]: CANONICAL_BATCH_TYPE,
  本科批: CANONICAL_BATCH_TYPE,
};

/**
 * 投档表实际混有三种来源（同一张表、同一批次口径）：
 * - official：官方专业组线，6 位码，唯一可用于组级匹配；
 * - legacy_short：旧批次重复导入，3–5 位码，与官方行同分重复；
 * - hl_placeholder：`HL####` 占位家族，多年同分，不是年度投档线；
 * - nonstandard：`专业组（N）` 写法，组号不可与 `(NN)` 对齐。
 * 后三类一律不进组级方案，也不参与缺年归因与校级最低分。
 */
export type AdmissionSourceKind = 'official' | 'legacy_short' | 'hl_placeholder' | 'nonstandard';

/** 单个历史年份的匹配结果 */
export type YearMatchStatus = 'exact' | 'rebound' | 'match_failed' | 'source_missing';

/** 专业组整体的历史匹配状态（导出「匹配状态」列） */
export type AdmissionMatchStatus = 'exact' | 'rebound' | 'partial' | 'unavailable';

/**
 * 1:1 重排候选（非严格键）的分差上限（分）。
 * 2025 用 25 分、2024/2023 用 40 分：2024 存在成片采集缺口、2023 组号体系差异最大，
 * 收紧到 25 会让大量真实历史被误判不可用。数值与数据侧验收口径一致
 * （2025 命中 1,928 / 2024 1,732 / 2023 1,181）。
 * 严格键（同校区 + 同组号 + 同选科）不受该阈值限制：同一个组的热度跳变
 * （如华电北京 2025=671 / 2026=730）仍是真实历史，只在 |Δ|≥50 时标注 suspect。
 */
export const MATCH_TOLERANCE: Record<number, number> = {
  2023: 40,
  2024: 40,
  2025: 25,
};

export interface LegacyScoreConflict {
  year: number;
  schoolName: string;
  groupNumber: string;
  officialScore: number;
  legacyScore: number;
}

export interface AdmissionSourceReport {
  province: string;
  counts: Record<AdmissionSourceKind, number>;
  isolated: {
    hlPlaceholder: number;
    legacyShort: number;
    nonstandard: number;
    /** official 码但组号无法派生（理论上 0 行） */
    officialWithoutGroupNumber: number;
    /** 同年同严格键重复（理论上 0 行） */
    officialDuplicateKey: number;
  };
  legacyDuplicatesRemoved: number;
  legacyConflicts: LegacyScoreConflict[];
  matching: {
    displayYear: number;
    displayGroups: number;
    fallbackGroups: number;
    byYear: Record<number, { bound: number; exact: number; rebound: number }>;
    absDeltaGe50: number;
    matchFailed: number;
    sourceMissing: number;
    unmatchedNoCandidate: number;
    unmatchedSubjectTaken: number;
    unmatchedOverTolerance: number;
  };
}

function emptyReport(province: string): AdmissionSourceReport {
  return {
    province,
    counts: { official: 0, legacy_short: 0, hl_placeholder: 0, nonstandard: 0 },
    isolated: {
      hlPlaceholder: 0,
      legacyShort: 0,
      nonstandard: 0,
      officialWithoutGroupNumber: 0,
      officialDuplicateKey: 0,
    },
    legacyDuplicatesRemoved: 0,
    legacyConflicts: [],
    matching: {
      displayYear: 0,
      displayGroups: 0,
      fallbackGroups: 0,
      byYear: {},
      absDeltaGe50: 0,
      matchFailed: 0,
      sourceMissing: 0,
      unmatchedNoCandidate: 0,
      unmatchedSubjectTaken: 0,
      unmatchedOverTolerance: 0,
    },
  };
}

// 最近一次加载的隔离/匹配清单：供控制台排查与测试断言使用。
// 不进入方案、不进导出文件；缓存命中时不会重建，保持上一次结果。
let lastSourceReport: AdmissionSourceReport | null = null;

export function getAdmissionSourceReport(): AdmissionSourceReport | null {
  return lastSourceReport;
}

const PROFESSIONAL_GROUP_TEXT = /专业组\s*[（(]\s*\d+\s*[）)]/;

/** R0：按结构特征判定数据来源，不依赖分数高低或组号段推断 */
export function classifyAdmissionSource(
  row: Pick<AdmissionScore, 'group_code' | 'group_name' | 'group_number'>
): AdmissionSourceKind {
  const groupCode = (row.group_code ?? '').trim();
  const rawGroupNo = `${row.group_number ?? ''} ${row.group_name ?? ''}`;
  // `专业组（N）` 与 `(NN)` 永远对不上，必须先于 HL 判定，单独统计
  if (PROFESSIONAL_GROUP_TEXT.test(rawGroupNo)) return 'nonstandard';
  if (/^HL/i.test(groupCode)) return 'hl_placeholder';
  if (/^\d{6}$/.test(groupCode)) return 'official';
  if (/^\d{3,5}$/.test(groupCode)) return 'legacy_short';
  return 'nonstandard';
}

/** 组号归一为纯数字字符串：`(02)` / `02` / `2` → `2`；无法派生返回 null */
export function deriveGroupNumber(
  row: Pick<AdmissionScore, 'group_number' | 'group_name'>
): string | null {
  const fromField = String(row.group_number ?? '').trim();
  const fieldMatch = fromField.match(/^[（(]?\s*(\d{1,3})\s*[）)]?$/);
  if (fieldMatch) return String(parseInt(fieldMatch[1], 10));

  const fromName = String(row.group_name ?? '').match(/[（(]\s*(\d{1,3})\s*[）)]\s*$/);
  if (fromName) return String(parseInt(fromName[1], 10));
  return null;
}

/**
 * 选科要求归一为身份码：数字码与文本码统一为「从小到大排序的科目码」。
 * `54` 与 `45` 都归为 `12`（物理+化学），`不限/000/空` 归为 `0`。
 * 与 dataUtils 的解析保持一致，不新造映射。
 */
export function canonicalSubjectCode(requirement: string | null | undefined): string {
  const codes = extractSubjectCodes(requirement ?? '');
  const normalized = [...new Set(codes)]
    .map(code => parseInt(code, 10))
    .filter(code => Number.isFinite(code) && code > 0)
    .sort((a, b) => a - b);
  return normalized.length > 0 ? normalized.join('') : '0';
}

// 返回 canonical 批次；未知批次（含空值、提前批/专项批等）返回 null，由调用方告警并计数。
function normalizeBatchType(rawBatchType: string | null | undefined): string | null {
  const key = (rawBatchType ?? '').trim();
  return BATCH_TYPE_ALIASES[key] ?? null;
}

function formatCountSummary(counts: Map<string, number>): string {
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([batchType, count]) => `${batchType}=${count}`)
    .join('，') || '无记录';
}

// 院校层次判断统一使用公共数据文件 src/data/universityLevels.ts
// 避免在每个地区的 schoolData 中冗余存储 level 字段
function getSchoolLevel(schoolName: string): string {
  return getUniversityLevel(schoolName);
}

export async function loadSchoolDataFromSupabase(province: string = '海南'): Promise<SchoolScore[]> {
  // 结果按省份缓存（30 分钟 TTL，内存 + localStorage 双层）。
  // 缓存键带数据版本：升版本即天然 miss；同时显式清掉旧版本键，
  // 避免旧快照残留在 localStorage / 内存里继续被读到。
  cacheService.invalidate(SCHOOL_DATA_CACHE_PREFIX, province);
  for (const version of LEGACY_CACHE_VERSIONS) {
    cacheService.invalidate(`${SCHOOL_DATA_CACHE_PREFIX}:${version}`, province);
  }
  return cacheService.get(
    `${SCHOOL_DATA_CACHE_PREFIX}:${SCHOOL_DATA_CACHE_VERSION}`,
    () => loadAndAggregateSchoolData(province),
    province
  );
}

async function loadAndAggregateSchoolData(province: string): Promise<SchoolScore[]> {
  if (import.meta.env.DEV) console.log(`[DEBUG] ==================== 开始加载${province}数据 ====================`);

  // 投档表按「院校专业组」加载：每个专业组有独立的投档线，
  // 若按学校合并取最低分，会把同一所学校最容易进的专业组当作整所学校的分数线，
  // 从而把大量实际需要冲的院校误判为“保”。
  const admissionData = await loadFromAdmissionScores(province);
  if (import.meta.env.DEV) console.log(`[DEBUG] admission_scores表加载了 ${admissionData.length} 个院校专业组`);
  if (import.meta.env.DEV) console.log(`[DEBUG] ==================== 加载${province}数据完成 ====================`);

  return admissionData;
}

/** 官方组级记录（已隔离 HL / 旧短码 / 非标准组号） */
interface OfficialGroup {
  year: number;
  /** 校区身份键（含校区/地区），用于同校对齐 */
  schoolKey: string;
  /** 展示用校区名 */
  campusName: string;
  /** 纯数字组号 */
  groupNumber: string;
  groupCode: string;
  groupName: string;
  schoolName: string;
  subjectCode: string;
  subjectRequirement: string | null;
  score: number;
  planCount: number | null;
  groupUid: string | null;
  uidStatus: string | null;
}

interface YearBinding {
  group: OfficialGroup;
  status: 'exact' | 'rebound';
  delta: number;
}

interface DisplayEntry {
  position: number;
  group: OfficialGroup;
}

/**
 * 某一年与展示集的 1:1 匹配。
 *
 * 顺序：① group_uid 锚定身份（数据层下发且 anchored）；② 严格键
 * （校区 + 组号 + 选科）优先，且不受分差阈值限制——同键同选科就是同一个组，
 * 分差大只代表“组内结构/热度变化”，不能因此丢掉真实历史（如华电北京
 * 2025=671 / 2026=730）；③ 剩余组用同校区 + 同选科的 1:1 候选补位，
 * 按 |Δ| 升序全局贪心占用，候选必须落在 MATCH_TOLERANCE 内。
 * 不使用 group_code 跨年，也不做链式继承（每一年都直接从展示集出发匹配）。
 */
function bindYear(
  display: DisplayEntry[],
  targets: OfficialGroup[],
  year: number
): Map<number, YearBinding> {
  const tolerance = MATCH_TOLERANCE[year] ?? 25;
  const bindings = new Map<number, YearBinding>();
  const usedTargets = new Set<number>();

  const bucket = new Map<string, Array<{ target: OfficialGroup; index: number }>>();
  const strictIndex = new Map<string, Array<{ target: OfficialGroup; index: number }>>();
  const uidBucket = new Map<string, Array<{ target: OfficialGroup; index: number }>>();
  targets.forEach((target, index) => {
    const bucketKey = `${target.schoolKey}#${target.subjectCode}`;
    if (!bucket.has(bucketKey)) bucket.set(bucketKey, []);
    bucket.get(bucketKey)!.push({ target, index });

    const strictKey = `${target.schoolKey}#${target.groupNumber}#${target.subjectCode}`;
    if (!strictIndex.has(strictKey)) strictIndex.set(strictKey, []);
    strictIndex.get(strictKey)!.push({ target, index });

    if (target.groupUid) {
      if (!uidBucket.has(target.groupUid)) uidBucket.set(target.groupUid, []);
      uidBucket.get(target.groupUid)!.push({ target, index });
    }
  });

  // ① group_uid：唯一锚定才绑，歧义不绑（不猜测）
  for (const entry of display) {
    const { group } = entry;
    if (!group.groupUid || group.uidStatus !== 'anchored') continue;
    const candidates = (uidBucket.get(group.groupUid) ?? []).filter(item => !usedTargets.has(item.index));
    if (candidates.length !== 1) continue;
    const [candidate] = candidates;
    usedTargets.add(candidate.index);
    bindings.set(entry.position, {
      group: candidate.target,
      status: candidate.target.groupNumber === group.groupNumber ? 'exact' : 'rebound',
      delta: Math.abs(candidate.target.score - group.score),
    });
  }

  // ② 严格键：同校区 + 同组号 + 同选科，无条件绑定（唯一性由同年同键去重保证）
  for (const entry of display) {
    if (bindings.has(entry.position)) continue;
    const { group } = entry;
    const strictKey = `${group.schoolKey}#${group.groupNumber}#${group.subjectCode}`;
    const candidates = (strictIndex.get(strictKey) ?? []).filter(item => !usedTargets.has(item.index));
    if (candidates.length !== 1) continue;
    const [candidate] = candidates;
    usedTargets.add(candidate.index);
    bindings.set(entry.position, {
      group: candidate.target,
      status: 'exact',
      delta: Math.abs(candidate.target.score - group.score),
    });
  }

  // ③ 1:1 重排候选：|Δ| 小的先占用，且必须落在该年份的分差阈值内
  const pairs: Array<{ position: number; targetIndex: number; delta: number }> = [];
  for (const entry of display) {
    if (bindings.has(entry.position)) continue;
    const candidates = bucket.get(`${entry.group.schoolKey}#${entry.group.subjectCode}`) ?? [];
    for (const candidate of candidates) {
      if (usedTargets.has(candidate.index)) continue;
      const delta = Math.abs(candidate.target.score - entry.group.score);
      if (delta > tolerance) continue;
      pairs.push({ position: entry.position, targetIndex: candidate.index, delta });
    }
  }
  pairs.sort((a, b) =>
    a.delta - b.delta
    || a.position - b.position
    || a.targetIndex - b.targetIndex
  );

  const targetsByIndex = new Map<number, OfficialGroup>();
  targets.forEach((target, index) => targetsByIndex.set(index, target));

  for (const pair of pairs) {
    if (bindings.has(pair.position) || usedTargets.has(pair.targetIndex)) continue;
    usedTargets.add(pair.targetIndex);
    const target = targetsByIndex.get(pair.targetIndex);
    if (!target) continue;
    bindings.set(pair.position, {
      group: target,
      status: 'rebound',
      delta: pair.delta,
    });
  }

  return bindings;
}

async function loadFromAdmissionScores(province: string): Promise<SchoolScore[]> {
  const report = emptyReport(province);

  // 每年：官方组级记录 + 校区身份/母体校名覆盖年份（缺年归因用）
  const groupsByYear: Map<number, OfficialGroup[]> = new Map();
  const schoolYears: Map<string, Set<number>> = new Map();
  const parentYears: Map<string, Set<number>> = new Map();

  // 记录每年实际取到的记录数，用来判断“最近招生年”：
  // 2026 投档线尚未入库时自动回退到 2025，避免把在招专业组全部剔除。
  const yearRecordCount: Map<number, number> = new Map();
  // 批次口径统计：用于控制台输出批次分布摘要，以及未知批次告警
  const batchCounts: Map<string, number> = new Map();
  const unknownBatchCounts: Map<string, number> = new Map();
  let unknownBatchCount = 0;

  for (const year of ADMISSION_YEARS) {
    let scores: AdmissionScore[] = [];

    try {
      scores = await admissionScoreService.getByProvinceAndYear(province, year);
    } catch (error) {
      if (import.meta.env.DEV) console.warn(`按省份查询失败，跳过该年份:`, error);
      continue;
    }

    yearRecordCount.set(year, scores.length);
    if (import.meta.env.DEV) console.log(`[DEBUG] admission_scores ${year}年原始记录数: ${scores.length}`);

    const yearGroups: OfficialGroup[] = [];
    const seenStrictKeys = new Set<string>();
    // 旧短码去重参照：同年同校区同组号的官方分数（不区分选科，旧短码没有可靠选科）
    const officialScoreBySchoolGroup = new Map<string, number>();
    const legacyRows: Array<{ row: AdmissionScore; groupNumber: string | null; schoolKey: string; campusName: string }> = [];

    for (const score of scores) {
      if (!score.school_name || !score.score) continue;

      if (score.province !== province) continue;

      // 批次分布统计覆盖全部原始行（含 HL / 旧短码），便于排查“有数据但加载为 0”
      const rawBatchType = (score.batch_type ?? '').trim();
      const batchLabel = rawBatchType || '（空）';
      batchCounts.set(batchLabel, (batchCounts.get(batchLabel) ?? 0) + 1);

      const canonicalBatchType = normalizeBatchType(rawBatchType);
      if (canonicalBatchType === null) {
        unknownBatchCount++;
        unknownBatchCounts.set(batchLabel, (unknownBatchCounts.get(batchLabel) ?? 0) + 1);
        continue;
      }

      const sourceKind = classifyAdmissionSource(score);
      report.counts[sourceKind]++;

      if (sourceKind === 'hl_placeholder' || sourceKind === 'nonstandard') {
        // R0 隔离：占位行/非标准组号既不能建组，也不能参与缺年归因与校级统计
        if (sourceKind === 'hl_placeholder') report.isolated.hlPlaceholder++;
        else report.isolated.nonstandard++;
        continue;
      }

      const campusName = resolveAdmissionSchoolName(score.school_name, score.group_name);
      const schoolKey = normalizeSchoolKey(campusName);

      if (sourceKind === 'legacy_short') {
        // 旧短码稍后与同年官方行比对：同分去重，异分进隔离清单
        legacyRows.push({
          row: score,
          groupNumber: deriveGroupNumber(score),
          schoolKey,
          campusName,
        });
        continue;
      }

      // 以下仅 official：提前批/专项批不进入普通组级匹配
      if (canonicalBatchType !== CANONICAL_BATCH_TYPE) continue;

      const groupNumber = deriveGroupNumber(score);
      if (!groupNumber) {
        report.isolated.officialWithoutGroupNumber++;
        continue;
      }

      const subjectCode = canonicalSubjectCode(score.subject_requirement);
      const strictKey = `${schoolKey}#${groupNumber}#${subjectCode}`;
      if (seenStrictKeys.has(strictKey)) {
        // 同键同年多值：主键仅 (year, group_code)，这里只做防御，不静默覆盖
        report.isolated.officialDuplicateKey++;
        continue;
      }
      seenStrictKeys.add(strictKey);

      const officialKey = `${schoolKey}#${groupNumber}`;
      if (!officialScoreBySchoolGroup.has(officialKey)) {
        officialScoreBySchoolGroup.set(officialKey, score.score);
      }

      const parentKey = normalizeSchoolKey(toBaseSchoolName(campusName));
      if (!schoolYears.has(schoolKey)) schoolYears.set(schoolKey, new Set());
      schoolYears.get(schoolKey)!.add(year);
      if (!parentYears.has(parentKey)) parentYears.set(parentKey, new Set());
      parentYears.get(parentKey)!.add(year);

      yearGroups.push({
        year,
        schoolKey,
        campusName,
        groupNumber,
        groupCode: (score.group_code ?? '').trim(),
        groupName: score.group_name || score.school_name,
        schoolName: score.school_name,
        subjectCode,
        subjectRequirement: score.subject_requirement ?? null,
        score: score.score,
        planCount: score.plan_count ?? null,
        groupUid: score.group_uid ?? null,
        uidStatus: score.uid_status ?? null,
      });
    }

    // R0 去重：旧短码与同年官方行同分即丢弃；异分进隔离清单（不参与组级匹配）
    for (const legacy of legacyRows) {
      report.isolated.legacyShort++;
      const groupNumber = legacy.groupNumber;
      const officialScore = groupNumber
        ? officialScoreBySchoolGroup.get(`${legacy.schoolKey}#${groupNumber}`)
        : undefined;
      if (officialScore === undefined) {
        report.legacyConflicts.push({
          year,
          schoolName: legacy.campusName,
          groupNumber: groupNumber ?? '（无组号）',
          officialScore: -1,
          legacyScore: legacy.row.score,
        });
        continue;
      }
      if (officialScore === legacy.row.score) {
        report.legacyDuplicatesRemoved++;
      } else {
        report.legacyConflicts.push({
          year,
          schoolName: legacy.campusName,
          groupNumber: groupNumber ?? '（无组号）',
          officialScore,
          legacyScore: legacy.row.score,
        });
      }
    }

    groupsByYear.set(year, yearGroups);
  }

  const batchDistribution = formatCountSummary(batchCounts);

  // 批次分布摘要：排查云端“有数据但加载为 0”的批次口径问题时直接看这一行
  console.info(
    `[batch_type][${ADMISSION_SCORES_TABLE}] ${province} 批次分布：${batchDistribution}；` +
    `归一为「${CANONICAL_BATCH_TYPE}」后专业组数：${[...groupsByYear.values()].reduce((sum, list) => sum + list.length, 0)}`
  );

  // 告警每次 load 汇总为一条，不逐条/逐行打印
  const batchWarnings: string[] = [];
  if (unknownBatchCount > 0) {
    batchWarnings.push(
      `有 ${unknownBatchCount} 条记录的批次不在已知口径内（已知：本科批 / ${CANONICAL_BATCH_TYPE}），` +
      `原始批次计数：${formatCountSummary(unknownBatchCounts)}，已忽略`
    );
  }

  const totalOfficialGroups = [...groupsByYear.values()].reduce((sum, list) => sum + list.length, 0);
  if (totalOfficialGroups === 0) {
    if (batchCounts.size === 0) {
      // 真无数据：与批次口径异常区分开，避免误导排查方向
      batchWarnings.push('未取到任何投档记录（真无数据），需先完成数据导入');
    } else {
      // 明确告警，避免“整批被过滤”被当成“库里没数据”而静默回退静态数据
      batchWarnings.push(
        `批次口径异常：原始记录存在，但归一为「${CANONICAL_BATCH_TYPE}」后无可用的投档记录，` +
        `原始批次计数：${batchDistribution}。请检查数据导入的 batch_type 口径，勿直接当作无数据处理`
      );
    }
  }

  if (batchWarnings.length > 0) {
    console.warn(`[batch_type][${ADMISSION_SCORES_TABLE}] ${province} ${batchWarnings.join('；')}`);
  }

  // 隔离摘要：HL / 旧短码 / 非标准组号全部在组级方案之外
  console.info(
    `[admission_source] ${province} 分类：official=${report.counts.official}，` +
    `legacy_short=${report.counts.legacy_short}，hl_placeholder=${report.counts.hl_placeholder}，` +
    `nonstandard=${report.counts.nonstandard}；隔离 HL=${report.isolated.hlPlaceholder}、` +
    `旧短码=${report.isolated.legacyShort}、专业组(N)=${report.isolated.nonstandard}；` +
    `旧短码同分去重=${report.legacyDuplicatesRemoved}、异分隔离=${report.legacyConflicts.length}`
  );

  // 只保留最近一个有官方组级数据的年份作为展示年：
  // 早年出现过、最近未再招生的专业组，多数是合并、拆分或撤销，继续推荐会给出无法填报的方案。
  const yearsWithData = [...ADMISSION_YEARS]
    .filter(year => (groupsByYear.get(year)?.length ?? 0) > 0)
    .sort((a, b) => a - b);
  if (yearsWithData.length === 0) {
    lastSourceReport = report;
    return [];
  }

  const displayYear = yearsWithData[yearsWithData.length - 1];
  const displayGroups = groupsByYear.get(displayYear) ?? [];

  // R4' 校年回退：某校区身份在展示年完全无组时，用该身份最近一个有组的年份，
  // 并显式记录 refYear，避免“有历史但整校 0 展示”。
  const identitiesInDisplayYear = new Set(displayGroups.map(group => group.schoolKey));
  const fallbackYearBySchool = new Map<string, number>();
  for (const year of yearsWithData.filter(year => year < displayYear).reverse()) {
    for (const group of groupsByYear.get(year) ?? []) {
      if (identitiesInDisplayYear.has(group.schoolKey)) continue;
      if (fallbackYearBySchool.has(group.schoolKey)) continue;
      fallbackYearBySchool.set(group.schoolKey, year);
    }
  }
  const fallbackGroups: OfficialGroup[] = [];
  for (const [schoolKey, year] of fallbackYearBySchool.entries()) {
    for (const group of groupsByYear.get(year) ?? []) {
      if (group.schoolKey === schoolKey) fallbackGroups.push(group);
    }
  }

  const displayList: OfficialGroup[] = [...displayGroups, ...fallbackGroups];
  const refYearOf = (group: OfficialGroup): number =>
    fallbackYearBySchool.get(group.schoolKey) ?? displayYear;

  // 按 refYear 分组匹配：R4' 回退组只匹配 refYear 之前的历史年，
  // 不能占用展示年（2026）的候选。
  const bindingsByYear = new Map<number, Map<number, YearBinding>>();
  for (const year of ADMISSION_YEARS) {
    bindingsByYear.set(year, new Map());
  }
  const refYears = [...new Set(displayList.map(refYearOf))];
  for (const refYear of refYears) {
    const subset: DisplayEntry[] = [];
    displayList.forEach((group, position) => {
      if (refYearOf(group) === refYear) subset.push({ position, group });
    });
    for (const year of ADMISSION_YEARS) {
      if (year >= refYear) continue;
      const yearBindings = bindYear(subset, groupsByYear.get(year) ?? [], year);
      const merged = bindingsByYear.get(year)!;
      for (const [position, binding] of yearBindings.entries()) merged.set(position, binding);
    }
  }

  const SOURCE_MISSING = '源数据无该年记录';
  const PARENT_MISSING = '同年该院校以其他校区/校名上报（校区不匹配）';
  const NO_CANDIDATE = '匹配失败：该年无同选科候选组（组号已重排或选科已变）';
  const OVER_TOLERANCE = '匹配失败：同选科候选分差超过阈值，历史不可比（不插值）';
  const TAKEN = '匹配失败：同选科候选已被其他组 1:1 占用';
  const HOLE_2024 = '2024 年源数据缺口（该校当年未采集），不插值';

  const result: SchoolScore[] = [];

  displayList.forEach((group, position) => {
    const refYear = refYearOf(group);
    const parentKey = normalizeSchoolKey(toBaseSchoolName(group.campusName));
    const scoresByYear: Record<number, number | null> = {};
    const matchStatusByYear: Partial<Record<number, YearMatchStatus>> = {};
    const missingYearReasons: Record<number, string> = {};

    for (const year of ADMISSION_YEARS) {
      if (year === refYear) {
        scoresByYear[year] = group.score;
        continue;
      }
      const binding = bindingsByYear.get(year)?.get(position);
      if (binding) {
        scoresByYear[year] = binding.group.score;
        matchStatusByYear[year] = binding.status;
        report.matching.absDeltaGe50 += binding.delta >= 50 ? 1 : 0;
        continue;
      }

      scoresByYear[year] = null;
      const identityExists = schoolYears.get(group.schoolKey)?.has(year) ?? false;
      matchStatusByYear[year] = identityExists ? 'match_failed' : 'source_missing';

      if (!identityExists) {
        report.matching.sourceMissing++;
        if (
          year === 2024
          && (schoolYears.get(group.schoolKey)?.has(2023) ?? false)
          && (schoolYears.get(group.schoolKey)?.has(2025) ?? false)
        ) {
          // 被 2023/2025 夹逼的 2024 缺口属采集缺失，必须单列原因，禁止插值
          missingYearReasons[year] = HOLE_2024;
        } else if (year > refYear) {
          missingYearReasons[year] =
            `${year} 年该校/校区无组级投档线，按 ${refYear} 年参考`;
        } else if (parentYears.get(parentKey)?.has(year)) {
          missingYearReasons[year] = PARENT_MISSING;
        } else {
          missingYearReasons[year] = SOURCE_MISSING;
        }
        continue;
      }

      report.matching.matchFailed++;
      const tolerance = MATCH_TOLERANCE[year] ?? 25;
      const sameSubject = (groupsByYear.get(year) ?? [])
        .filter(candidate =>
          candidate.schoolKey === group.schoolKey && candidate.subjectCode === group.subjectCode
        );
      if (sameSubject.length === 0) {
        report.matching.unmatchedNoCandidate++;
        missingYearReasons[year] = NO_CANDIDATE;
      } else if (sameSubject.every(candidate => Math.abs(candidate.score - group.score) > tolerance)) {
        report.matching.unmatchedOverTolerance++;
        missingYearReasons[year] = OVER_TOLERANCE;
      } else {
        report.matching.unmatchedSubjectTaken++;
        missingYearReasons[year] = TAKEN;
      }
    }

    const historyYears = [...ADMISSION_YEARS].filter(year => year < refYear);
    const boundHistoryYears = historyYears.filter(year => typeof scoresByYear[year] === 'number');
    const hasUnmatchedHistory = historyYears.some(year => matchStatusByYear[year] === 'match_failed');
    const hasRebound = historyYears.some(year => matchStatusByYear[year] === 'rebound');

    let matchStatus: AdmissionMatchStatus;
    if (hasUnmatchedHistory) matchStatus = 'partial';
    else if (boundHistoryYears.length === 0) matchStatus = 'unavailable';
    else if (hasRebound) matchStatus = 'rebound';
    else matchStatus = 'exact';

    const missingYears = [...ADMISSION_YEARS].filter(year => scoresByYear[year] === null);

    result.push({
      code: group.groupCode || `${group.schoolKey}#${group.groupNumber}`,
      name: group.groupName,
      schoolName: group.campusName,
      batchType: CANONICAL_BATCH_TYPE,
      subject: parseSubjectRequirementToCode(group.subjectRequirement),
      subject_requirement: group.subjectRequirement,
      province,
      level: getSchoolLevel(group.schoolName),
      nature: getUniversityNature(group.schoolName),
      region: province,
      score2026: scoresByYear[2026] ?? null,
      score2025: scoresByYear[2025] ?? null,
      score2024: scoresByYear[2024] ?? null,
      score2023: scoresByYear[2023] ?? null,
      groupNumber: group.groupNumber,
      planCount: group.planCount,
      groupUid: group.groupUid,
      uidStatus: group.uidStatus as SchoolScore['uidStatus'],
      missingYears,
      missingYearReasons,
      sourceKind: 'official',
      matchStatus,
      refYear,
      matchStatusByYear,
    });
  });

  // 逐年命中摘要：验收口径（2025 1,928 / 2024 1,732 / 2023 1,181）直接对照这一行
  const byYear: Record<number, { bound: number; exact: number; rebound: number }> = {};
  for (const year of ADMISSION_YEARS) {
    const bindings = bindingsByYear.get(year);
    if (!bindings || bindings.size === 0) continue;
    let exact = 0;
    let rebound = 0;
    for (const binding of bindings.values()) {
      if (binding.status === 'exact') exact++;
      else rebound++;
    }
    byYear[year] = { bound: bindings.size, exact, rebound };
  }

  report.matching.displayYear = displayYear;
  report.matching.displayGroups = displayGroups.length;
  report.matching.fallbackGroups = fallbackGroups.length;
  report.matching.byYear = byYear;
  lastSourceReport = report;

  console.info(
    `[admission_match] ${province} 展示年=${displayYear}，组=${displayGroups.length}` +
    `（校年回退 ${fallbackGroups.length} 组）；` +
    Object.entries(byYear)
      .sort(([a], [b]) => Number(b) - Number(a))
      .map(([year, stat]) => `${year}命中=${stat.bound}（严格键 ${stat.exact}/1:1 ${stat.rebound}）`)
      .join('；') +
    `；同键分差≥50（仅标注）=${report.matching.absDeltaGe50}，匹配失败=${report.matching.matchFailed}` +
    `（无候选 ${report.matching.unmatchedNoCandidate}/超阈值 ${report.matching.unmatchedOverTolerance}/` +
    `已占用 ${report.matching.unmatchedSubjectTaken}），源数据无记录=${report.matching.sourceMissing}`
  );

  return result;
}

export interface YearCoverage {
  total: number;
  full: number;
  ratio: number;
  incomplete: Array<{
    name: string;
    campusName: string | null;
    missingYears: number[];
    reasons: Record<number, string>;
  }>;
}

/**
 * 按院校/专业组统计 2023–2026 四年覆盖率。
 * 空年份不应被当作“数据缺失”默认接受：调用方应结合 missingYearReasons
 * 判断是源数据确实没有，还是组号/校区匹配缺陷。
 */
export function getYearCoverage(
  groups: SchoolScore[],
  years: number[] = [...ADMISSION_YEARS]
): YearCoverage {
  const incomplete: YearCoverage['incomplete'] = [];
  let full = 0;

  for (const group of groups) {
    const missingYears = years.filter(year => {
      if (year === 2026) return (group.score2026 ?? null) === null;
      if (year === 2025) return group.score2025 === null;
      if (year === 2024) return group.score2024 === null;
      return group.score2023 === null;
    });
    if (missingYears.length === 0) {
      full++;
      continue;
    }
    incomplete.push({
      name: group.name,
      campusName: group.schoolName ?? null,
      missingYears,
      reasons: group.missingYearReasons ?? {},
    });
  }

  return {
    total: groups.length,
    full,
    ratio: groups.length > 0 ? full / groups.length : 0,
    incomplete,
  };
}

function parseSubjectRequirementToCode(requirement: string | null): number {
  if (!requirement) return 0;

  const codes = extractSubjectCodes(requirement);
  if (codes.length === 0) return 0;

  const sortedCodes = [...codes].sort((a, b) => parseInt(b) - parseInt(a));
  return parseInt(sortedCodes.join('')) || 0;
}

export async function loadSchoolDataFromSupabaseByScoreRange(
  minScore: number,
  maxScore: number,
  province: string = '海南'
): Promise<SchoolScore[]> {
  const allData = await loadSchoolDataFromSupabase(province);
  return allData.filter(s => {
    const scores = [s.score2026, s.score2025, s.score2024, s.score2023]
      .filter((score): score is number => score !== null && score !== undefined);
    if (scores.length === 0) return false;
    const avgScore = scores.reduce((a, b) => a + b, 0) / scores.length;
    return avgScore >= minScore && avgScore <= maxScore;
  });
}

// extractProvince 函数已删除：未被任何地方调用，属于冗余代码
// 如需根据院校名称提取省份，可从 schoolData 的 province 字段直接获取
