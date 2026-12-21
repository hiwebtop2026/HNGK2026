import type { VolunteerResult } from '../utils/volunteerUtils';
import type { StrategyType } from '../config/strategyConfig';

/**
 * 志愿方案快照持久化（sessionStorage）
 *
 * 目的：解决结果页刷新后方案丢失的问题。刷新只重建应用内存，不会重建
 * sessionStorage，因此把「生成方案时的输入 + 结果」落一份快照即可恢复。
 *
 * 约束：
 * - 只写白名单字段，严禁把 schoolData 等大对象写进存储；
 * - 快照带 schemaVersion 与过期时间（TTL 7 天），版本不符/过期/缺失一律丢弃；
 * - 快照归属当前登录用户，换账号读取时直接判为 owner_mismatch，避免串数据。
 */

/** sessionStorage 键（带版本号，便于后续 schema 演进） */
export const PLAN_STORAGE_KEY = 'hngk:plan:v1';

/** 当前快照结构版本；读取时版本不一致直接丢弃 */
// v2：方案结果新增 campusName / batchType / subjectRequirement / dataYears /
// missingYears / missingYearReasons / planIssues（导出复核与四年覆盖率所需）。
// v3：再新增 sourceKind / matchStatus / refYear（源头隔离与按年 1:1 匹配口径）。
// v2 及更早快照携带修复前的宽松键错绑历史（group_code 跨年直连），
// 且缺少来源/匹配状态，恢复后无法复核，必须在读取阶段判为 version_mismatch。
export const PLAN_SCHEMA_VERSION = 3;

/** 快照有效期：7 天 */
export const PLAN_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * 方案输入快照（白名单）。
 * 字段与生成志愿所需的输入一一对应，禁止追加 schoolData 等大对象。
 */
export interface PlanInputSnapshot {
  baseScore: number;
  scoreRange: number;
  subject: number;
  selectedSubjects: string[];
  totalVolunteers: number;
  strategy: StrategyType;
  currentRegion: string;
  selectedLevels: string[];
  selectedProvinces: string[];
  selectedMajorCategories: string[];
  selectedNatures: string[];
  selectedMajors: string[];
  excludedMajors: string[];
}

/** 落盘的方案结构 */
export interface PersistedPlan {
  schemaVersion: number;
  /** 方案 id，便于排查与后续「我的方案」能力接入 */
  planId: string;
  /** 归属用户 id；null 表示未配置 Supabase 的本地模式 */
  ownerId: string | null;
  /** 生成时间（ISO 字符串） */
  generatedAt: string;
  /** 过期时间（epoch ms） */
  expiresAt: number;
  input: PlanInputSnapshot;
  results: VolunteerResult[];
}

export type PlanRestoreFailure =
  | 'missing'
  | 'expired'
  | 'version_mismatch'
  | 'invalid'
  | 'owner_mismatch';

export type PlanRestoreStatus = 'ok' | PlanRestoreFailure;

export type PlanRestoreResult =
  | { status: 'ok'; plan: PersistedPlan }
  | { status: PlanRestoreFailure };

export interface SavePlanParams {
  input: PlanInputSnapshot;
  results: VolunteerResult[];
  ownerId: string | null;
  /** 便于测试注入时间 */
  now?: number;
}

/**
 * 当前内存中的方案归属。
 * 刷新后模块重新加载会回到 undefined，此时只能依赖 sessionStorage；
 * 登出时 clearPersistedPlan 会把它复位，避免换账号后把上一账号的方案当成自己的。
 */
let inMemoryPlanOwnerId: string | null | undefined;

function toStringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
}

/**
 * 从任意状态对象中抽取白名单字段，未列出的字段（如 schoolData）会被丢弃。
 */
export function extractPlanInput(source: PlanInputSnapshot): PlanInputSnapshot {
  return {
    baseScore: source.baseScore,
    scoreRange: source.scoreRange,
    subject: source.subject,
    selectedSubjects: toStringArray(source.selectedSubjects),
    totalVolunteers: source.totalVolunteers,
    strategy: source.strategy,
    currentRegion: source.currentRegion,
    selectedLevels: toStringArray(source.selectedLevels),
    selectedProvinces: toStringArray(source.selectedProvinces),
    selectedMajorCategories: toStringArray(source.selectedMajorCategories),
    selectedNatures: toStringArray(source.selectedNatures),
    selectedMajors: toStringArray(source.selectedMajors),
    excludedMajors: toStringArray(source.excludedMajors),
  };
}

function createPlanId(): string {
  const cryptoObj = typeof globalThis !== 'undefined' ? globalThis.crypto : undefined;
  if (cryptoObj && typeof cryptoObj.randomUUID === 'function') {
    return cryptoObj.randomUUID();
  }
  return `plan-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

/** v3 结果条目必须携带的字段（导出复核与四年覆盖率依赖，缺一不可） */
function isVolunteerResultShape(value: unknown): boolean {
  if (!value || typeof value !== 'object') return false;
  const result = value as Record<string, unknown>;
  const validSourceKind =
    result.sourceKind === null
    || result.sourceKind === 'official'
    || result.sourceKind === 'legacy_short'
    || result.sourceKind === 'hl_placeholder'
    || result.sourceKind === 'nonstandard';
  const validMatchStatus =
    result.matchStatus === null
    || result.matchStatus === 'exact'
    || result.matchStatus === 'rebound'
    || result.matchStatus === 'partial'
    || result.matchStatus === 'unavailable';
  return (
    typeof result.index === 'number' &&
    (result.tier === '冲' || result.tier === '稳' || result.tier === '保') &&
    typeof result.name === 'string' &&
    typeof result.code === 'string' &&
    typeof result.refScore === 'number' &&
    (result.campusName === null || typeof result.campusName === 'string') &&
    (result.batchType === null || typeof result.batchType === 'string') &&
    (result.subjectRequirement === null || typeof result.subjectRequirement === 'string') &&
    Array.isArray(result.dataYears) &&
    result.dataYears.every(year => typeof year === 'number') &&
    Array.isArray(result.missingYears) &&
    result.missingYears.every(year => typeof year === 'number') &&
    Boolean(result.missingYearReasons) &&
    typeof result.missingYearReasons === 'object' &&
    Array.isArray(result.planIssues) &&
    validSourceKind &&
    validMatchStatus &&
    (result.refYear === null || typeof result.refYear === 'number')
  );
}

/** 最小信封校验：只确认能读到 schemaVersion，便于先按版本丢弃再校验形状 */
function isPersistedPlanEnvelope(value: unknown): value is PersistedPlan {
  if (!value || typeof value !== 'object') return false;
  const plan = value as Record<string, unknown>;
  return typeof plan.schemaVersion === 'number';
}

function isPersistedPlanShape(value: unknown): value is PersistedPlan {
  if (!value || typeof value !== 'object') return false;
  const plan = value as Record<string, unknown>;
  return (
    typeof plan.schemaVersion === 'number' &&
    typeof plan.planId === 'string' &&
    (typeof plan.ownerId === 'string' || plan.ownerId === null) &&
    typeof plan.generatedAt === 'string' &&
    typeof plan.expiresAt === 'number' &&
    Boolean(plan.input) &&
    typeof plan.input === 'object' &&
    Array.isArray(plan.results) &&
    plan.results.length > 0 &&
    plan.results.every(isVolunteerResultShape)
  );
}

/**
 * 写入方案快照。
 * @returns 落盘成功返回快照；结果为空或存储不可用时返回 null（不影响主流程）。
 */
export function savePlan({ input, results, ownerId, now = Date.now() }: SavePlanParams): PersistedPlan | null {
  if (!Array.isArray(results) || results.length === 0) return null;

  // 即使存储写入失败（隐私模式/配额已满），也标记内存中的方案归属，
  // 保证本次会话内从首页跳回结果页时不会误判为「无方案」。
  inMemoryPlanOwnerId = ownerId ?? null;

  try {
    const plan: PersistedPlan = {
      schemaVersion: PLAN_SCHEMA_VERSION,
      planId: createPlanId(),
      ownerId: ownerId ?? null,
      // new Date(now).toISOString() 在 now 非法时会抛 RangeError，
      // 放入 try 内与存储写入一并兜底，savePlan 对外永不抛出。
      generatedAt: new Date(now).toISOString(),
      expiresAt: now + PLAN_TTL_MS,
      input: extractPlanInput(input),
      results,
    };
    sessionStorage.setItem(PLAN_STORAGE_KEY, JSON.stringify(plan));
    return plan;
  } catch {
    return null;
  }
}

/**
 * 读取并校验方案快照。版本不匹配、过期、损坏、归属不符时都会删除该 key。
 */
export function readPlan(ownerId: string | null, now: number = Date.now()): PlanRestoreResult {
  let raw: string | null;
  try {
    raw = sessionStorage.getItem(PLAN_STORAGE_KEY);
  } catch {
    return { status: 'missing' };
  }
  if (!raw) return { status: 'missing' };

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    clearPersistedPlan();
    return { status: 'invalid' };
  }

  // 先按版本丢弃：v1 快照（修复前保存，7 天内仍可能残留）即使字段“看起来够用”，
  // 也可能带着串组聚合结果，必须判为 version_mismatch 而不是恢复。
  if (!isPersistedPlanEnvelope(parsed)) {
    clearPersistedPlan();
    return { status: 'invalid' };
  }

  if (parsed.schemaVersion !== PLAN_SCHEMA_VERSION) {
    clearPersistedPlan();
    return { status: 'version_mismatch' };
  }

  if (!isPersistedPlanShape(parsed)) {
    clearPersistedPlan();
    return { status: 'invalid' };
  }

  if (parsed.ownerId !== (ownerId ?? null)) {
    clearPersistedPlan();
    return { status: 'owner_mismatch' };
  }

  if (!Number.isFinite(parsed.expiresAt) || parsed.expiresAt <= now) {
    clearPersistedPlan();
    return { status: 'expired' };
  }

  inMemoryPlanOwnerId = parsed.ownerId;
  return { status: 'ok', plan: parsed };
}

/** 清理方案快照（登出、数据损坏、版本不符时调用） */
export function clearPersistedPlan(): void {
  inMemoryPlanOwnerId = undefined;
  try {
    sessionStorage.removeItem(PLAN_STORAGE_KEY);
  } catch {
    // sessionStorage 不可用时静默降级
  }
}

/** 当前内存中的方案是否属于该用户（用于避免换账号后展示上一账号的方案） */
export function isInMemoryPlanOwnedBy(ownerId: string | null): boolean {
  return inMemoryPlanOwnerId !== undefined && inMemoryPlanOwnerId === (ownerId ?? null);
}

/** 恢复失败时给用户看的提示文案 */
export function getPlanRestoreMessage(status: PlanRestoreFailure): string {
  switch (status) {
    case 'expired':
      return '已保存的志愿方案已超过 7 天有效期，请重新生成';
    case 'version_mismatch':
      return '已保存的志愿方案版本不兼容，请重新生成';
    case 'owner_mismatch':
      return '检测到账号变更，已清除上一账号的志愿方案，请重新生成';
    case 'invalid':
      return '已保存的志愿方案数据损坏，请重新生成';
    case 'missing':
    default:
      return '未找到可恢复的志愿方案，请先填写信息并生成';
  }
}
