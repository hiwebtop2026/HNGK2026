import { supabase } from '../lib/supabase';
import { normalizeSchoolName } from '../lib/schoolName';

/**
 * L2 影子双读（shadow dual-read）。
 *
 * 目的：在保持旧路径（schoolData 内置投档线 + refScore 聚合）完全不变的前提下，
 * 只读对比 staging 视图 `v_major_scores_norm` 的 group_uid 口径，收集差异数据。
 *
 * 硬约束：
 * - 默认关闭：仅 `VITE_SHADOW_GROUP_UID === '1'` 开启，未设置/其他值一律 off；
 * - 只读：只发 SELECT，不建表、不写生产行、不缓存影子结果；
 * - 结果只进前端 console 与 sessionStorage 内存环，永不参与旧路径计算；
 * - 新路径失败/超时只记日志，旧路径结果不受影响；
 * - kill switch 优先于 flag，且只停影子，不影响主流程。
 *
 * v7 uid 口径（数据侧实测）：
 * - 合法 uid：`^[gy]_[0-9a-f]{16}$`（18 位）；
 * - 年度域 uid：`^y_[0-9a-f]{16}$`（无跨年历史）；
 * - 锚定 uid：`^g_[0-9a-f]{16}$`；
 * - 「939」是 unresolved 的**数量**，不是前缀；旧实现 `/^939\d{2}$/` 在 10,374 行里命中 0。
 *
 * 生产前置：`v_major_scores_norm` 尚未上线（anon GET 404 / PGRST205），
 * 本 PR 不建视图、不建表；在 L1 迁移放行前不得启用影子。
 */

/** 开关环境变量名（值为字符串 '1' 时开启） */
export const SHADOW_FLAG_KEY = 'VITE_SHADOW_GROUP_UID';
/** 影子日志内存环：sessionStorage 固定 100 槽位（键为 `<前缀>:<slot>`） */
export const SHADOW_LOG_KEY = 'hngk_shadow_compare_log';
/** 固定槽位游标：只保存 next/total，保证写入 O(1) */
export const SHADOW_LOG_CURSOR_KEY = 'hngk_shadow_compare_cursor';
/** 客户端自动关 kill switch：sessionStorage */
export const SHADOW_KILL_KEY = 'hngk_shadow_kill_switch';
/** 健康窗口元数据：sessionStorage（仅计数与起始时间，无个人数据） */
export const SHADOW_WINDOW_KEY = 'hngk_shadow_window';

export const SHADOW_LOG_LIMIT = 100;
export const SHADOW_WINDOW_MS = 5 * 60 * 1000;
/** 每累计 100 次影子调用评估一次健康度 */
export const SHADOW_EVAL_EVERY = 100;
export const SHADOW_ERROR_RATE_LIMIT = 0.01;
export const SHADOW_P95_DELTA_LIMIT_MS = 50;
export const SHADOW_TIMEOUT_MS = 2000;
export const SHADOW_VIEW_NAME = 'v_major_scores_norm';
const SHADOW_VIEW_COLUMNS = 'group_uid, school_name, year, min_score';
const SHADOW_YEARS = [2023, 2024, 2025, 2026];

export type ShadowClaimSource = 'uid' | 'name' | 'none';

/** 影子日志条目：字段白名单，禁止写入考生分数/选科/昵称等可定位个人的信息 */
export interface ShadowCompareEntry {
  group_uid: string;
  claim_source: ShadowClaimSource;
  score_diff: number | null;
  name_hit_2023: boolean;
  old_ms: number;
  new_ms: number;
  ok: boolean;
  error: string | null;
  request_id: string;
  /** 未拿到合法 group_uid（或 uid 格式未知）而跳过对比；不计入错误率/P95 */
  skipped: boolean;
  /** 是否真正发出了视图查询；健康度分母只统计 queried=true */
  queried: boolean;
}

/** sessionStorage 中额外保存 `ts`，仅用于 5 分钟窗口切分，不进入 console 日志 */
export type ShadowLogRecord = ShadowCompareEntry & { ts: number };

/**
 * 旧路径的院校专业组快照。
 *
 * 注意：`group_code` 来自 `s.code`，是**年度域 6 位 group_code**（如 029207），
 * 同一 group_uid 跨年可能对应不同 group_code，因此它**不是** v7 的 group_uid，
 * 禁止直接用于 `.in('group_uid', …)`，也禁止由它反推 uid。
 *
 * `groupUid` / `uidStatus` 只能由数据层下发（v7 映射/新视图），影子只读这两个字段；
 * 缺任意一个即 no-op 并记 skipped，不做任何正则推断。
 */
export interface ShadowGroupSnapshot {
  group_code: string;
  school_name: string;
  groupUid?: string | null;
  uidStatus?: ShadowGroupUidStatus | null;
  score2026?: number | null;
  score2025: number | null;
  score2024: number | null;
  score2023: number | null;
}

/** 数据层下发的 uid 状态：锚定（有跨年历史）/ 年度域（无历史） */
export type ShadowGroupUidStatus = 'anchored' | 'annual_domain';

export interface ShadowViewRow {
  group_uid: string;
  school_name?: string | null;
  year: number;
  min_score: number | null;
  [key: string]: unknown;
}

export interface ShadowQueryInput {
  group_uids: string[];
  school_names: string[];
}

export type ShadowQuery = (input: ShadowQueryInput) => Promise<ShadowViewRow[]>;

export interface ShadowCompareOptions {
  requestId?: string;
  timeoutMs?: number;
  /** 测试注入用；生产走 staging 视图只读查询 */
  query?: ShadowQuery;
}

export interface ShadowHealth {
  killed: boolean;
  reason: string | null;
  samples: number;
  errorRate: number;
  p95DeltaMs: number;
}

function nowMs(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();
}

function roundMs(value: number): number {
  return Math.round(value * 100) / 100;
}

function readSession(key: string): string | null {
  try {
    return typeof sessionStorage === 'undefined' ? null : sessionStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeSession(key: string, value: string): void {
  try {
    if (typeof sessionStorage !== 'undefined') sessionStorage.setItem(key, value);
  } catch {
    // 隐私模式/配额受限时退化为仅 console 日志，不影响主流程
  }
}

/**
 * flag 读取写死为严格等于 '1'，且**只读构建期注入的 import.meta.env**。
 *
 * - VITE_SHADOW_GROUP_UID 由构建时注入，Vite 会把该表达式内联为字面量；
 *   运行时再设置环境变量、或在全局对象上挂同名变量都不会生效，也不允许读取它们，
 *   避免生产环境被临时打开；
 * - deploy.yml 不注入该变量 → undefined → off；
 * - 在测试中通过 vi.stubEnv 修改 import.meta.env，因此按调用时读取，
 *   不做模块级常量快照。
 */
export function isShadowFlagOn(): boolean {
  return import.meta.env.VITE_SHADOW_GROUP_UID === '1';
}

export function isShadowKillSwitchOn(): boolean {
  return readSession(SHADOW_KILL_KEY) === '1';
}

/** kill switch 优先于 flag：任一关闭即整体关闭 */
export function isShadowEnabled(): boolean {
  if (isShadowKillSwitchOn()) return false;
  return isShadowFlagOn();
}

/** v7 合法 uid：锚定 `g_` 或年度域 `y_`，均为 16 位小写 hex（合计 18 位） */
export const SHADOW_GROUP_UID_PATTERN = /^[gy]_[0-9a-f]{16}$/;

export function isShadowGroupUid(value: unknown): value is string {
  return typeof value === 'string' && SHADOW_GROUP_UID_PATTERN.test(value);
}

/**
 * 年度域 uid 的**格式**校验：`y_` + 16 位小写 hex。
 *
 * 只做格式判断，不承担状态判定；是否有历史一律以数据层 `uidStatus === 'annual_domain'` 为准。
 * 「939」是 v7 payload 里 unresolved 的**数量**，不是前缀；
 * 旧实现 `/^939\d{2}$/` 在 10,374 行里命中 0，切勿再用 group_code 规则推断年度域。
 */
export function isAnnualDomainGroupUid(groupUid: string): boolean {
  return typeof groupUid === 'string' && /^y_[0-9a-f]{16}$/.test(groupUid);
}

/** 数据层状态是否可用（anchored / annual_domain 之外一律视为未知） */
export function isShadowGroupUidStatus(value: unknown): value is ShadowGroupUidStatus {
  return value === 'anchored' || value === 'annual_domain';
}

/** 旧路径的对比基准：取最新一个有值的年度线；数据层标记 annual_domain 的组视为无历史 */
export function getOldShadowBaseline(
  group: ShadowGroupSnapshot,
  uidStatus?: ShadowGroupUidStatus | null
): { year: number; score: number } | null {
  if ((uidStatus ?? group.uidStatus) === 'annual_domain') return null;
  const candidates: Array<[number, number | null | undefined]> = [
    [2026, group.score2026],
    [2025, group.score2025],
    [2024, group.score2024],
    [2023, group.score2023],
  ];
  for (const [year, score] of candidates) {
    if (typeof score === 'number' && Number.isFinite(score) && score > 0) {
      return { year, score };
    }
  }
  return null;
}

function minScoreForYear(rows: ShadowViewRow[], year: number): number | null {
  const scores = rows
    .filter(row => Number(row.year) === year && typeof row.min_score === 'number')
    .map(row => row.min_score as number);
  return scores.length > 0 ? Math.min(...scores) : null;
}

/**
 * 单组对比（纯函数）：只决定认领来源与分差，不读取任何考生信息。
 *
 * - `groupUid` 非合法 v7 uid，或 `uidStatus` 缺失/未知：no-op，claim_source=none + skipped；
 * - `uidStatus='annual_domain'`：无历史，claim_source=none / 无分差 / name_hit_2023=false；
 * - `uidStatus='anchored'`：视图有该 group_uid 的行 → uid 认领；
 *   否则归一化校名能对上 → name 认领（L4，仅 2023 置 name_hit_2023）。
 */
export function compareShadowGroup(
  group: ShadowGroupSnapshot,
  newRows: ShadowViewRow[]
): Pick<ShadowCompareEntry, 'group_uid' | 'claim_source' | 'score_diff' | 'name_hit_2023' | 'skipped'> {
  const groupUid = group.groupUid;
  const uidStatus = group.uidStatus;

  if (!isShadowGroupUid(groupUid) || !isShadowGroupUidStatus(uidStatus)) {
    return {
      group_uid: typeof groupUid === 'string' ? groupUid.slice(0, 64) : '',
      claim_source: 'none',
      score_diff: null,
      name_hit_2023: false,
      skipped: true,
    };
  }

  if (uidStatus === 'annual_domain') {
    return {
      group_uid: groupUid,
      claim_source: 'none',
      score_diff: null,
      name_hit_2023: false,
      skipped: false,
    };
  }

  const baseline = getOldShadowBaseline(group, uidStatus);
  const uidRows = newRows.filter(row => row.group_uid === groupUid);
  const targetName = normalizeSchoolName(group.school_name || '');
  const nameRows = targetName
    ? newRows.filter(row => normalizeSchoolName(row.school_name || '') === targetName)
    : [];

  const picked = uidRows.length > 0
    ? { source: 'uid' as const, rows: uidRows }
    : nameRows.length > 0
    ? { source: 'name' as const, rows: nameRows }
    : { source: 'none' as const, rows: [] as ShadowViewRow[] };

  const newScore = baseline ? minScoreForYear(picked.rows, baseline.year) : null;
  const scoreDiff = baseline && newScore !== null ? baseline.score - newScore : null;

  return {
    group_uid: groupUid,
    claim_source: picked.source,
    score_diff: scoreDiff,
    // 只有「按名称认领」且对比年度正好是 2023 时才算 L4 命中
    name_hit_2023: picked.source === 'name' && baseline?.year === 2023,
    skipped: false,
  };
}

/**
 * 固定槽位内存环（O(1) 写入）：
 * - 第 i 条日志写在 `hngk_shadow_compare_log:<slot>`，游标只保存 next/total 两个整数；
 * - 每次写入只 setItem 一个槽位 + 一个游标，不 JSON.parse/stringify 整段数组，
 *   避免日志本身把 5 分钟窗口的 P95 延迟抬高；
 * - 读取时才按游标拼装最近 100 条，且只在健康度评估时发生。
 */
function readRingCursor(): { next: number; total: number } {
  const raw = readSession(SHADOW_LOG_CURSOR_KEY);
  if (raw) {
    try {
      const parsed = JSON.parse(raw) as { next?: unknown; total?: unknown };
      if (Number.isInteger(parsed.next) && Number.isInteger(parsed.total)) {
        const next = ((parsed.next as number) % SHADOW_LOG_LIMIT + SHADOW_LOG_LIMIT) % SHADOW_LOG_LIMIT;
        return { next, total: Math.max(0, parsed.total as number) };
      }
    } catch {
      // 游标损坏时从 0 重新开始覆盖
    }
  }
  return { next: 0, total: 0 };
}

export function getShadowLog(): ShadowLogRecord[] {
  const { next, total } = readRingCursor();
  const count = Math.min(total, SHADOW_LOG_LIMIT);
  const records: ShadowLogRecord[] = [];
  for (let i = 0; i < count; i += 1) {
    const slot = (next - count + i + SHADOW_LOG_LIMIT) % SHADOW_LOG_LIMIT;
    const raw = readSession(`${SHADOW_LOG_KEY}:${slot}`);
    if (!raw) continue;
    try {
      records.push(JSON.parse(raw) as ShadowLogRecord);
    } catch {
      // 单槽损坏忽略，不影响其余日志
    }
  }
  return records;
}

function writeShadowSlot(record: ShadowLogRecord): void {
  const { next, total } = readRingCursor();
  const slot = next % SHADOW_LOG_LIMIT;
  writeSession(`${SHADOW_LOG_KEY}:${slot}`, JSON.stringify(record));
  writeSession(
    SHADOW_LOG_CURSOR_KEY,
    JSON.stringify({ next: (slot + 1) % SHADOW_LOG_LIMIT, total: total + 1 })
  );
}

function readWindowState(): { startedAt: number; samples: number } {
  const raw = readSession(SHADOW_WINDOW_KEY);
  if (raw) {
    try {
      const parsed = JSON.parse(raw) as { startedAt?: unknown; samples?: unknown };
      if (typeof parsed.startedAt === 'number' && typeof parsed.samples === 'number') {
        return { startedAt: parsed.startedAt, samples: parsed.samples };
      }
    } catch {
      // 状态损坏时直接重建窗口
    }
  }
  return { startedAt: Date.now(), samples: 0 };
}

/**
 * 记录一条影子日志：
 * 1) 写 sessionStorage 内存环（最多 100 条）；
 * 2) 写 console（仅字段白名单）；
 * 3) 按「100 次或 5 分钟」窗口评估健康度。
 */
export function recordShadowEntry(entry: ShadowCompareEntry): void {
  const record: ShadowLogRecord = { ...entry, ts: Date.now() };

  // 字段白名单：不含考生分数、选科、昵称、校名等任何可定位个人的信息
  console.info('[shadow_compare_log]', {
    group_uid: entry.group_uid,
    claim_source: entry.claim_source,
    score_diff: entry.score_diff,
    name_hit_2023: entry.name_hit_2023,
    old_ms: entry.old_ms,
    new_ms: entry.new_ms,
    ok: entry.ok,
    error: entry.error,
    request_id: entry.request_id,
    skipped: entry.skipped,
    queried: entry.queried,
  });

  // annual_domain / skipped 不占 100 槽日志环，避免把失败条目挤掉导致 kill 失效
  if (!record.queried) return;

  writeShadowSlot(record);

  const state = readWindowState();
  const samples = state.samples + 1;
  const windowExpired = Date.now() - state.startedAt >= SHADOW_WINDOW_MS;
  if (samples >= SHADOW_EVAL_EVERY || windowExpired) {
    evaluateShadowHealth();
  } else {
    writeSession(SHADOW_WINDOW_KEY, JSON.stringify({ startedAt: state.startedAt, samples }));
  }
}

/** 评估当前窗口：错误率 >1% 或 P95 延迟增量 >50ms 时写 kill switch 并停止影子 */
export function evaluateShadowHealth(now: number = Date.now()): ShadowHealth {
  const state = readWindowState();
  // 分母只含真正发查询的条目；annual_domain/skipped 不稀释告警
  const entries = getShadowLog().filter(entry => entry.queried && entry.ts >= state.startedAt);
  const samples = entries.length;

  if (samples === 0) {
    writeSession(SHADOW_WINDOW_KEY, JSON.stringify({ startedAt: now, samples: 0 }));
    return { killed: false, reason: null, samples: 0, errorRate: 0, p95DeltaMs: 0 };
  }

  const errors = entries.filter(entry => !entry.ok).length;
  const errorRate = errors / samples;
  const deltas = entries
    .map(entry => Math.max(0, (entry.new_ms || 0) - (entry.old_ms || 0)))
    .sort((a, b) => a - b);
  const p95Index = Math.min(deltas.length - 1, Math.max(0, Math.ceil(deltas.length * 0.95) - 1));
  const p95DeltaMs = deltas[p95Index] ?? 0;

  const reasons: string[] = [];
  if (errorRate > SHADOW_ERROR_RATE_LIMIT) {
    reasons.push(`error_rate=${errorRate.toFixed(4)}>${SHADOW_ERROR_RATE_LIMIT}`);
  }
  if (p95DeltaMs > SHADOW_P95_DELTA_LIMIT_MS) {
    reasons.push(`p95_delta_ms=${p95DeltaMs.toFixed(2)}>${SHADOW_P95_DELTA_LIMIT_MS}`);
  }

  if (reasons.length > 0) {
    // kill switch 只停影子：主流程调用方是 fire-and-forget，不受影响
    writeSession(SHADOW_KILL_KEY, '1');
    console.warn('[shadow_compare] auto kill switch:', reasons.join(','));
  }

  writeSession(SHADOW_WINDOW_KEY, JSON.stringify({ startedAt: now, samples: 0 }));

  return {
    killed: reasons.length > 0,
    reason: reasons.length > 0 ? reasons.join(',') : null,
    samples,
    errorRate,
    p95DeltaMs,
  };
}

function normalizeError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  // 只保留错误类型信息，截断避免把服务端返回的整段内容写进日志
  return message.slice(0, 120);
}

function createRequestId(): string {
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return crypto.randomUUID();
    }
  } catch {
    // 部分环境无 randomUUID，走下方回退
  }
  return `shadow-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * 默认新路径查询：只读 staging 视图。
 * 只接受由 v7 映射解析出的合法 group_uid；绝不把旧路径的 6 位 group_code 传进来。
 */
const defaultShadowQuery: ShadowQuery = async input => {
  if (!supabase) return [];

  const uids = Array.from(new Set(input.group_uids.filter(uid => isShadowGroupUid(uid))));
  const names = Array.from(new Set(input.school_names.filter(Boolean)));
  if (uids.length === 0) return [];

  const requests = [
    supabase
      .from(SHADOW_VIEW_NAME)
      .select(SHADOW_VIEW_COLUMNS)
      .in('group_uid', uids)
      .in('year', SHADOW_YEARS)
      .limit(2000),
    supabase
      .from(SHADOW_VIEW_NAME)
      .select(SHADOW_VIEW_COLUMNS)
      .in('school_name', names)
      .in('year', SHADOW_YEARS)
      .limit(2000),
  ];

  const results = await Promise.all(requests);
  const failed = results.find(result => result.error);
  if (failed?.error) {
    throw new Error(failed.error.message || 'shadow_view_query_failed');
  }

  const merged = new Map<string, ShadowViewRow>();
  for (const result of results) {
    for (const row of (result.data ?? []) as ShadowViewRow[]) {
      merged.set(`${row.group_uid}|${row.school_name ?? ''}|${row.year}|${row.min_score ?? ''}`, row);
    }
  }
  return Array.from(merged.values());
};

function withTimeout<T>(task: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<T>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`shadow_timeout_${timeoutMs}ms`)), timeoutMs);
  });
  return Promise.race([task, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  }) as Promise<T>;
}

/**
 * 执行一次影子对比。
 * 返回值为便于测试/调试的日志条目；调用方（旧路径）必须忽略它。
 *
 * 关键约束：`s.code` 是年度域 group_code，不是 v7 group_uid；
 * 影子只读数据层下发的 `groupUid` + `uidStatus`，缺任意一个即 no-op + skipped，
 * 绝不由 group_code 反推 uid，也不把 group_code 传进 `in('group_uid', …)`。
 */
export async function runShadowCompare(
  groups: ShadowGroupSnapshot[],
  options: ShadowCompareOptions = {}
): Promise<ShadowCompareEntry[]> {
  if (!isShadowEnabled()) return [];
  if (!supabase) return [];

  const validGroups = groups.filter(
    group => group && typeof group.group_code === 'string' && group.group_code
  );
  if (validGroups.length === 0) return [];

  const requestId = options.requestId ?? createRequestId();

  const oldStarted = nowMs();
  // 旧路径基准在内存中计算，这里只计量它本身的耗时，不改变任何旧逻辑
  const planned = validGroups.map(group => {
    getOldShadowBaseline(group); // 仅用于 old_ms 计量，结果不参与用户可见逻辑
    const uid = isShadowGroupUid(group.groupUid) ? group.groupUid : null;
    const status = isShadowGroupUidStatus(group.uidStatus) ? group.uidStatus : null;
    // queried 在请求发出前确定：只有「合法 uid + anchored」会进入查询；
    // 后面的 404/超时/异常路径一律保留该标记，只有 annual_domain / skipped 才为 false。
    const queried = uid !== null && status === 'anchored';
    return { group, uid, status, queried };
  });
  const oldMs = roundMs(nowMs() - oldStarted);

  // 只有「合法 uid + anchored」才查视图；年度域无历史、未知状态不查
  const queryable = planned.filter(item => item.queried);
  const newStarted = nowMs();
  let rows: ShadowViewRow[] = [];
  let error: string | null = null;
  if (queryable.length > 0) {
    try {
      const query = options.query ?? defaultShadowQuery;
      rows = await withTimeout(
        query({
          group_uids: Array.from(new Set(queryable.map(item => item.uid as string))),
          school_names: Array.from(
            new Set(queryable.map(item => normalizeSchoolName(item.group.school_name || '')).filter(Boolean))
          ),
        }),
        options.timeoutMs ?? SHADOW_TIMEOUT_MS
      );
    } catch (caught) {
      // 视图不存在/报错/超时：只记日志，继续旧路径
      error = normalizeError(caught);
    }
  }

  // 对比本身也计入 new_ms；日志写入在计时结束之后，避免日志抬高 P95
  const compared = planned.map(item => {
    if (item.uid === null || item.status === null) {
      // 无 uid / 状态未知：不下结论、不猜历史，不计入错误率
      return {
        group_uid: typeof item.group.groupUid === 'string' ? item.group.groupUid.slice(0, 64) : '',
        claim_source: 'none' as ShadowClaimSource,
        score_diff: null,
        name_hit_2023: false,
        skipped: true,
        queried: false,
      };
    }
    if (item.status === 'annual_domain') {
      // 年度域无历史：不查视图，也不算错误
      return { ...compareShadowGroup(item.group, rows), queried: false };
    }
    if (error) {
      // 请求已发出（404/超时/异常）：必须保留 queried=true，计入 errorRate
      return {
        group_uid: item.uid,
        claim_source: 'none' as ShadowClaimSource,
        score_diff: null,
        name_hit_2023: false,
        skipped: false,
        queried: item.queried,
      };
    }
    return { ...compareShadowGroup(item.group, rows), queried: item.queried };
  });
  const newMs = roundMs(nowMs() - newStarted);

  const entries: ShadowCompareEntry[] = compared.map(item => ({
    ...item,
    old_ms: oldMs,
    new_ms: item.queried ? newMs : 0,
    // 只有真正查了视图的 anchored 组才可能计入失败
    ok: item.queried ? error === null : true,
    error: item.queried ? error : null,
    request_id: requestId,
  }));

  entries.forEach(recordShadowEntry);
  return entries;
}

/**
 * fire-and-forget 入口：旧路径调用后立即返回，任何异常都在影子内部消化。
 */
export function startShadowCompare(
  groups: ShadowGroupSnapshot[],
  options: ShadowCompareOptions = {}
): void {
  if (!isShadowEnabled()) return;
  void runShadowCompare(groups, options).catch(() => {
    // 影子对比不允许影响旧路径
  });
}
