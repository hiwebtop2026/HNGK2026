// ============================================================
// nickname-login · 限频（存储 = public.auth_login_attempts，PostgREST 访问）
// ============================================================
// 设计约束（契约 §1.7）：
//   * 只经 service_role 读写；表上 RLS 开启 + 零策略；
//   * 存储键一律 sha256 摘要，不落明文昵称 / IP；
//   * 判定顺序：先限频，再做任何昵称解析；
//   * 存储不可用 → 抛 RateLimitStorageError，由 handler 映射为 500 INTERNAL
//     （fail-closed：这是密码校验入口，失去限频等价于开放撞库）；
//   * 失败即计数（昵称不存在 / 密码错 / 上游拒绝同等计数），成功只写 IP 桶。
// 不依赖任何远程模块，便于 `deno check` 离线执行。

import {
  ATTEMPT_RETENTION_DAYS,
  PRUNE_SAMPLE_RATE,
  windowsForScope,
  type BucketScope,
  type RateWindow,
} from './config.ts';
import type { FetchLike } from './http.ts';
import { sha256Hex } from './http.ts';

export class RateLimitStorageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RateLimitStorageError';
  }
}

export interface StorageSettings {
  /** 形如 https://xxx.supabase.co（无末尾斜杠） */
  readonly supabaseUrl: string;
  readonly serviceRoleKey: string;
}

export interface Bucket {
  readonly scope: BucketScope;
  /** sha256 摘要（64 位十六进制） */
  readonly hash: string;
}

/**
 * 限频桶键的 domain separation 前缀。
 *
 * 三个维度的哈希输入必须各自带 scope 前缀，否则「同一个字面量分别作为昵称与 IP」
 * 会算出相同摘要，让两类配额互相污染（例如把昵称写成某个 IP 字面量即可复用 IP 桶的
 * 计数、或反之绕过窗口）。
 */
export const BUCKET_HASH_PREFIX: Record<BucketScope, string> = {
  'nl:np': 'nl:np|',
  'nl:n': 'nl:n|',
  'nl:ip': 'nl:ip|',
};

export interface LoginBuckets {
  /** 三个维度的桶（顺序：昵称+IP、昵称、IP） */
  readonly buckets: readonly Bucket[];
  /** sha256('nl:n|<nickname>')，同时用于日志 nickname_hash */
  readonly nicknameHash: string;
  /** sha256('nl:ip|<ip>')，同时用于日志 ip_hash 与成功计数 */
  readonly ipHash: string;
}

/**
 * 构造本次请求的三个限频桶。
 * 哈希输入：
 *   nl:np -> `nl:np|<nickname>|<ip>`
 *   nl:n  -> `nl:n|<nickname>`
 *   nl:ip -> `nl:ip|<ip>`
 */
export async function buildLoginBuckets(nickname: string, ip: string): Promise<LoginBuckets> {
  const [pairHash, nicknameHash, ipHash] = await Promise.all([
    sha256Hex(`${BUCKET_HASH_PREFIX['nl:np']}${nickname}|${ip}`),
    sha256Hex(`${BUCKET_HASH_PREFIX['nl:n']}${nickname}`),
    sha256Hex(`${BUCKET_HASH_PREFIX['nl:ip']}${ip}`),
  ]);

  return {
    buckets: [
      { scope: 'nl:np', hash: pairHash },
      { scope: 'nl:n', hash: nicknameHash },
      { scope: 'nl:ip', hash: ipHash },
    ],
    nicknameHash,
    ipHash,
  };
}

export interface RateLimitHit {
  /** 命中的桶（仅哈希前缀，可安全入日志） */
  readonly bucket: string;
  readonly retryAfterSec: number;
}

interface CountResult {
  readonly window: RateWindow;
  readonly bucket: Bucket;
  readonly count: number;
}

function restUrl(settings: StorageSettings, path: string): string {
  return `${settings.supabaseUrl}/rest/v1/${path}`;
}

function authHeaders(settings: StorageSettings, extra: Record<string, string> = {}): Record<string, string> {
  return {
    apikey: settings.serviceRoleKey,
    Authorization: `Bearer ${settings.serviceRoleKey}`,
    ...extra,
  };
}

function buildQuery(params: Record<string, string>): string {
  return Object.entries(params)
    .map(([key, value]) => `${key}=${encodeURIComponent(value)}`)
    .join('&');
}

/** 从 PostgREST 的 Content-Range（形如 `0-0/42` 或 `*\/42`）解析总行数 */
export function parseContentRangeTotal(raw: string | null): number | null {
  if (!raw) return null;
  const slash = raw.lastIndexOf('/');
  if (slash < 0) return null;
  const total = raw.slice(slash + 1).trim();
  if (!/^\d+$/.test(total)) return null;
  return Number(total);
}

async function countSince(
  settings: StorageSettings,
  bucket: Bucket,
  window: RateWindow,
  sinceIso: string,
  fetchImpl: FetchLike,
): Promise<number> {
  const query = buildQuery({
    select: 'id',
    bucket_hash: `eq.${bucket.hash}`,
    created_at: `gte.${sinceIso}`,
  });
  const response = await fetchImpl(restUrl(settings, `auth_login_attempts?${query}`), {
    method: 'GET',
    headers: authHeaders(settings, {
      Prefer: 'count=exact',
      'Range-Unit': 'items',
      Range: '0-0',
    }),
  });
  if (!response.ok) {
    throw new RateLimitStorageError(`count failed: ${response.status}`);
  }
  const total = parseContentRangeTotal(response.headers.get('content-range'));
  if (total === null) {
    // 取不到精确计数就无法判定窗口 → 按存储不可用处理（fail-closed）
    throw new RateLimitStorageError('count failed: missing content-range');
  }
  return total;
}

async function oldestSince(
  settings: StorageSettings,
  bucket: Bucket,
  sinceIso: string,
  fetchImpl: FetchLike,
): Promise<number | null> {
  const query = buildQuery({
    select: 'created_at',
    bucket_hash: `eq.${bucket.hash}`,
    created_at: `gte.${sinceIso}`,
    order: 'created_at.asc',
    limit: '1',
  });
  const response = await fetchImpl(restUrl(settings, `auth_login_attempts?${query}`), {
    method: 'GET',
    headers: authHeaders(settings),
  });
  if (!response.ok) {
    throw new RateLimitStorageError(`oldest failed: ${response.status}`);
  }
  const rows = (await response.json()) as Array<{ created_at?: string }>;
  const raw = Array.isArray(rows) && rows.length > 0 ? rows[0]?.created_at : null;
  if (!raw) return null;
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) ? parsed : null;
}

function computeRetryAfterSec(windowMs: number, oldestMs: number | null, nowMs: number): number {
  // 取不到最早一条时给窗口满额的一半，保证客户端拿到有意义的退避值
  const base = oldestMs === null ? Math.round(windowMs / 2000) : Math.ceil((windowMs - (nowMs - oldestMs)) / 1000);
  if (!Number.isFinite(base)) return 60;
  return Math.min(3600, Math.max(1, base));
}

/**
 * 检查所有窗口；命中任一时返回最早的 429 依据（取最大 retryAfter，客户端退避最保守）。
 * 任一存储请求失败都会抛 RateLimitStorageError。
 */
export async function checkLoginRateLimit(
  settings: StorageSettings,
  buckets: readonly Bucket[],
  fetchImpl: FetchLike,
  nowMs: number = Date.now(),
): Promise<RateLimitHit | null> {
  const checks: Array<Promise<CountResult>> = [];
  for (const bucket of buckets) {
    for (const window of windowsForScope(bucket.scope)) {
      const sinceIso = new Date(nowMs - window.windowMs).toISOString();
      checks.push(
        countSince(settings, bucket, window, sinceIso, fetchImpl).then((count) => ({ window, bucket, count })),
      );
    }
  }

  const results = await Promise.all(checks);
  const exceeded = results.filter((item) => item.count >= item.window.limit);
  if (exceeded.length === 0) return null;

  let best: RateLimitHit | null = null;
  for (const item of exceeded) {
    const sinceIso = new Date(nowMs - item.window.windowMs).toISOString();
    const oldestMs = await oldestSince(settings, item.bucket, sinceIso, fetchImpl);
    const retryAfterSec = computeRetryAfterSec(item.window.windowMs, oldestMs, nowMs);
    if (best === null || retryAfterSec > best.retryAfterSec) {
      best = { bucket: `${item.bucket.scope}:${item.bucket.hash.slice(0, 8)}`, retryAfterSec };
    }
  }
  return best;
}

/**
 * 写入一次尝试记录。失败即抛 RateLimitStorageError（fail-closed）。
 * created_at 由函数侧时钟显式写入，保证与 checkLoginRateLimit 的窗口计算同时钟域。
 */
export async function recordLoginAttempt(
  settings: StorageSettings,
  buckets: readonly Bucket[],
  outcome: 'auth_failed' | 'ok',
  fetchImpl: FetchLike,
  nowMs: number = Date.now(),
): Promise<void> {
  if (buckets.length === 0) return;
  const createdAt = new Date(nowMs).toISOString();
  const rows = buckets.map((bucket) => ({
    bucket_hash: bucket.hash,
    outcome,
    created_at: createdAt,
  }));

  const response = await fetchImpl(restUrl(settings, 'auth_login_attempts'), {
    method: 'POST',
    headers: authHeaders(settings, { 'Content-Type': 'application/json', Prefer: 'return=minimal' }),
    body: JSON.stringify(rows),
  });
  if (!response.ok) {
    throw new RateLimitStorageError(`record failed: ${response.status}`);
  }
}

/**
 * 惰性清理：按 PRUNE_SAMPLE_RATE 概率删除 7 天前的记录。
 * 纯 best effort——失败不影响登录主流程，也不抛错。
 */
export async function maybePruneAttempts(
  settings: StorageSettings,
  fetchImpl: FetchLike,
  nowMs: number = Date.now(),
  random: () => number = Math.random,
): Promise<void> {
  if (random() >= PRUNE_SAMPLE_RATE) return;
  const cutoff = new Date(nowMs - ATTEMPT_RETENTION_DAYS * 24 * 60 * 60_000).toISOString();
  const query = buildQuery({ created_at: `lt.${cutoff}` });
  try {
    await fetchImpl(restUrl(settings, `auth_login_attempts?${query}`), {
      method: 'DELETE',
      headers: authHeaders(settings, { Prefer: 'return=minimal' }),
    });
  } catch {
    // 清理失败可忽略：下一次采样重试，且不影响限频判定
  }
}
