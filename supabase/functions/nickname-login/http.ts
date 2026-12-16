// ============================================================
// nickname-login · HTTP 封装：CORS / 响应 / 哈希 / 客户端 IP / 日志
// ============================================================
// 本文件是响应头与日志的**唯一出口**：
//   - 业务分支禁止直接 console.*，统一走 logEvent()；
//   - 所有响应（含 204/4xx/5xx）都由 jsonResponse/preflightResponse 生成，
//     保证 Vary: Origin 与 Cache-Control: no-store 不会漏。
// 不依赖任何远程模块，便于 `deno check` 离线执行。

import type { EnvReader } from './config.ts';
import { readTrustedClientIpHeaders } from './config.ts';

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

// ------------------------------------------------------------
// 超时（唯一网络出口）
// ------------------------------------------------------------
/** 单次上游调用超时（毫秒） */
export const DEFAULT_FETCH_TIMEOUT_MS = 5000;
/** 请求级总兜底（毫秒） */
export const DEFAULT_TOTAL_TIMEOUT_MS = 15000;

export class FetchTimeoutError extends Error {
  readonly timeoutMs: number;

  constructor(label: string, timeoutMs: number) {
    super(`fetch timeout after ${timeoutMs}ms: ${label}`);
    this.name = 'FetchTimeoutError';
    this.timeoutMs = timeoutMs;
  }
}

export function isFetchTimeoutError(error: unknown): boolean {
  return error instanceof FetchTimeoutError ||
    (typeof error === 'object' && error !== null && (error as { name?: string }).name === 'TimeoutError');
}

/**
 * 给任意 fetch 实现套上统一超时。
 *
 * 为什么不用裸 `AbortSignal.timeout()` 单打：某些运行环境/代理下 abort 不保证立刻 reject
 * （连接停在半开状态时尤其明显），会出现「请求进函数后永远挂住、日志停在 booted」。
 * 因此双保险：AbortController 主动 abort + 独立的超时 reject 参与 race，
 * 保证一定在 `timeoutMs` 后以 FetchTimeoutError 结束。
 */
export function createTimeoutFetch(base: FetchLike, timeoutMs: number = DEFAULT_FETCH_TIMEOUT_MS): FetchLike {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new TypeError(`invalid fetch timeout: ${timeoutMs}`);
  }
  return (input, init) => {
    const controller = new AbortController();
    const externalSignal = init?.signal ?? null;
    const onExternalAbort = () => controller.abort();
    if (externalSignal) {
      if (externalSignal.aborted) controller.abort();
      else externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }

    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeoutPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new FetchTimeoutError(String(input), timeoutMs));
      }, timeoutMs);
    });

    const requestPromise = base(input, { ...init, signal: controller.signal });
    return Promise.race([requestPromise, timeoutPromise]).finally(() => {
      if (timer !== undefined) clearTimeout(timer);
      externalSignal?.removeEventListener('abort', onExternalAbort);
    });
  };
}

// ------------------------------------------------------------
// 哈希（日志脱敏与限频桶键共用）
// ------------------------------------------------------------
export async function sha256Hex(input: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input));
  return Array.from(new Uint8Array(digest))
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('');
}

/** 日志里的哈希只取前 16 位十六进制，够区分、不算强指纹 */
export function shortHash(fullHash: string): string {
  return fullHash.slice(0, 16);
}

// ------------------------------------------------------------
// 客户端 IP 取信
// ------------------------------------------------------------
export interface ClientIp {
  /** 归一化后的 IP；取不到时为 'unknown' */
  readonly ip: string;
  /** 实际生效的头名，便于 S0 取证确认平台注入的是哪一个 */
  readonly source: string;
}

const IPV4_PATTERN = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;
const IPV6_PATTERN = /^[0-9a-f:]+$/i;

/** 校验并归一化单个 IP 字面量；非法返回 null（不做 DNS 解析、不接受域名） */
export function normalizeIp(raw: string | null | undefined): string | null {
  if (!raw) return null;
  let value = raw.trim();
  if (!value) return null;

  // 去掉 IPv6 方括号与端口：`[2001:db8::1]:443` / `2001:db8::1`
  if (value.startsWith('[')) {
    const end = value.indexOf(']');
    if (end > 0) value = value.slice(1, end);
  } else if (IPV4_PATTERN.test(value) === false && value.includes(':') && value.includes('.')) {
    // IPv4-mapped 形式 1.2.3.4:5678
    const lastColon = value.lastIndexOf(':');
    if (IPV4_PATTERN.test(value.slice(0, lastColon))) value = value.slice(0, lastColon);
  }

  const ipv4 = IPV4_PATTERN.exec(value);
  if (ipv4) {
    for (let i = 1; i <= 4; i += 1) {
      const octet = Number(ipv4[i]);
      if (!Number.isInteger(octet) || octet < 0 || octet > 255) return null;
    }
    return value;
  }

  if (value.includes(':') && IPV6_PATTERN.test(value) && value.length <= 45) {
    return value.toLowerCase();
  }

  return null;
}

/** 取 `x-forwarded-for` 的**末项**（最近一跳追加的值），首项一律忽略 */
export function lastForwardedFor(headers: Headers): string | null {
  const raw = headers.get('x-forwarded-for');
  if (!raw) return null;
  const parts = raw.split(',').map((part) => part.trim()).filter((part) => part.length > 0);
  if (parts.length === 0) return null;
  return parts[parts.length - 1] ?? null;
}

/**
 * 解析可信客户端 IP。
 *
 * 安全约束：**不得**直接采信 `x-forwarded-for` 首值——任何客户端都能自己写
 * `X-Forwarded-For: 1.2.3.4`。取信顺序：
 *   1. 配置的可信平台头（默认 cf-connecting-ip → x-real-ip）；
 *   2. x-forwarded-for 末项；
 *   3. 'unknown'（仍能靠昵称维度限频）。
 */
export function resolveClientIp(headers: Headers, env: EnvReader): ClientIp {
  for (const headerName of readTrustedClientIpHeaders(env)) {
    const ip = normalizeIp(headers.get(headerName));
    if (ip) return { ip, source: headerName };
  }

  const forwarded = normalizeIp(lastForwardedFor(headers));
  if (forwarded) return { ip: forwarded, source: 'x-forwarded-for(last)' };

  return { ip: 'unknown', source: 'unknown' };
}

// ------------------------------------------------------------
// CORS
// ------------------------------------------------------------
/**
 * 命中白名单才回填 Access-Control-Allow-Origin: <origin>；
 * 禁止反射任意 Origin，禁止 `*`。所有响应一律带 Vary: Origin。
 */
export function corsHeaders(origin: string | null, allowedOrigins: readonly string[]): Record<string, string> {
  const headers: Record<string, string> = { Vary: 'Origin' };
  if (origin && allowedOrigins.includes(origin)) {
    headers['Access-Control-Allow-Origin'] = origin;
  }
  return headers;
}

export function isOriginAllowed(origin: string | null, allowedOrigins: readonly string[]): boolean {
  // 无 Origin（curl / 服务端调用）放行，但不下发任何 ACAO 头
  if (!origin) return true;
  return allowedOrigins.includes(origin);
}

export function originHost(origin: string | null): string | null {
  if (!origin) return null;
  try {
    return new URL(origin).host;
  } catch {
    return 'invalid';
  }
}

// ------------------------------------------------------------
// 响应
// ------------------------------------------------------------
export interface ResponseContext {
  readonly origin: string | null;
  readonly allowedOrigins: readonly string[];
  readonly requestId: string;
}

function baseHeaders(context: ResponseContext): Record<string, string> {
  return {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Request-Id': context.requestId,
    ...corsHeaders(context.origin, context.allowedOrigins),
  };
}

export function jsonResponse(
  body: unknown,
  status: number,
  context: ResponseContext,
  extraHeaders: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...baseHeaders(context), ...extraHeaders },
  });
}

export interface FailurePayload {
  readonly success: false;
  readonly code: string;
  readonly error: string;
  readonly retry_after?: number;
}

export function failure(
  code: string,
  error: string,
  status: number,
  context: ResponseContext,
  retryAfterSec?: number,
): Response {
  const payload: FailurePayload =
    retryAfterSec === undefined
      ? { success: false, code, error }
      : { success: false, code, error, retry_after: retryAfterSec };
  const extra: Record<string, string> = {};
  if (retryAfterSec !== undefined) extra['Retry-After'] = String(retryAfterSec);
  return jsonResponse(payload, status, context, extra);
}

/** OPTIONS 预检：204、空响应体、不读 body、不查限频、不解析昵称 */
export function preflightResponse(context: ResponseContext): Response {
  return new Response(null, {
    status: 204,
    headers: {
      ...corsHeaders(context.origin, context.allowedOrigins),
      'Access-Control-Allow-Methods': 'POST, OPTIONS',
      'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
      'Access-Control-Max-Age': '600',
      'X-Request-Id': context.requestId,
      'Cache-Control': 'no-store',
    },
  });
}

// ------------------------------------------------------------
// 日志（唯一出口，字段白名单）
// ------------------------------------------------------------
export type LogOutcome =
  | 'ok'
  | 'auth_failed'
  | 'rate_limited'
  | 'bad_request'
  | 'upstream_error'
  | 'internal'
  | 'disabled';

/**
 * 允许记录的字段（硬约束）：request_id / ts / outcome / http_status / code /
 * nickname_hash / ip_hash / ip_source / origin_host / latency_ms / gotrue_code /
 * user_id / rate_limit_bucket。
 *
 * 禁止记录：密码及任何片段、验证码、明文或部分邮箱、access_token /
 * refresh_token / apikey / Authorization、完整请求/响应体、GoTrue 的 msg 与
 * error_description（可能回显邮箱）、profiles 行快照。
 */
export interface LogFields {
  readonly requestId: string;
  readonly outcome: LogOutcome;
  readonly httpStatus: number;
  readonly code?: string | null;
  readonly nicknameHash?: string | null;
  readonly ipHash?: string | null;
  readonly ipSource?: string | null;
  readonly originHostValue?: string | null;
  readonly latencyMs?: number | null;
  readonly gotrueCode?: string | null;
  readonly userId?: string | null;
  readonly bucketPrefix?: string | null;
}

export function logEvent(fields: LogFields, sink: (line: string) => void = console.log): void {
  const record = {
    ts: new Date().toISOString(),
    event: 'nickname_login',
    request_id: fields.requestId,
    outcome: fields.outcome,
    http_status: fields.httpStatus,
    code: fields.code ?? null,
    nickname_hash: fields.nicknameHash ?? null,
    ip_hash: fields.ipHash ?? null,
    ip_source: fields.ipSource ?? null,
    origin_host: fields.originHostValue ?? null,
    latency_ms: fields.latencyMs === undefined || fields.latencyMs === null
      ? null
      : Math.round(fields.latencyMs),
    gotrue_code: fields.gotrueCode ?? null,
    user_id: fields.userId ?? null,
    rate_limit_bucket: fields.bucketPrefix ?? null,
  };
  sink(JSON.stringify(record));
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function safeUuid(): string | null {
  try {
    return crypto.randomUUID();
  } catch {
    return null;
  }
}
