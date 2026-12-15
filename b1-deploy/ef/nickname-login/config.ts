// ============================================================
// nickname-login · 配置常量与环境读取
// ============================================================
// 所有可调参数集中在此文件，index.ts / rateLimit.ts 不得硬编码魔法数。
// 本文件不依赖任何远程模块，便于 `deno check` 离线执行。

/** Edge Function 名（部署目录名，也是客户端 functions.invoke 的名字） */
export const FUNCTION_NAME = 'nickname-login';

// ------------------------------------------------------------
// 校验边界（与注册校验、profiles.nickname 语义保持一致）
// ------------------------------------------------------------
export const NICKNAME_MIN_LENGTH = 2;
export const NICKNAME_MAX_LENGTH = 20;
export const MAX_PASSWORD_LENGTH = 128;
export const MAX_BODY_BYTES = 4096;

// ------------------------------------------------------------
// AUTH_FAILED 固定延迟下限
// ------------------------------------------------------------
/**
 * 所有 AUTH_FAILED 分支的端到端时延下限（毫秒）。
 *
 * 初始值 400 ms 来自 2026-12 的估算，必须在灰度后用真实数据校准：
 *   - 取 50 组对照样本：「昵称不存在」25 组 + 「昵称存在但密码错」25 组，
 *     在接近生产负载（并发 ≥ 10，与线上同区域、同函数实例规格）下采样；
 *   - 分别算两组 p50 / p95；令 D = |p50_a - p50_b| 与 E = |p95_a - p95_b|；
 *   - 目标 D < 50 ms 且 E < 100 ms；若 E ≥ 100 ms，向上加 100 ms 重测；
 *   - 若「真实密码校验 p95 + 50 ms」大于当前值，取较大值回填（避免下限低于
 *     真实路径本身，导致延迟差反向暴露）；
 *   - 校准结论（样本数、环境、p50/p95、最终取值）写入契约文档。
 * 只作用于 AUTH_FAILED（401），不作用于 429、参数错误与成功路径。
 */
export const AUTH_FAILED_FLOOR_MS = 400;

// ------------------------------------------------------------
// CORS 白名单
// ------------------------------------------------------------
/** 生产：GitHub Pages 站点；vite base='/HNGK2026/' 只影响路径，不影响 Origin */
export const DEFAULT_ALLOWED_ORIGINS: readonly string[] = [
  'https://hiwebtop2026.github.io',
  'http://localhost:5173',
  'http://127.0.0.1:5173',
];

/** ALLOWED_ORIGINS：逗号分隔、精确匹配、含协议、不带路径/末尾斜杠 */
export function readAllowedOrigins(env: EnvReader): readonly string[] {
  const raw = (env('ALLOWED_ORIGINS') ?? '').trim();
  if (!raw) return DEFAULT_ALLOWED_ORIGINS;
  const parsed = raw
    .split(',')
    .map((item) => item.trim().replace(/\/+$/, ''))
    .filter((item) => item.length > 0);
  return parsed.length > 0 ? parsed : DEFAULT_ALLOWED_ORIGINS;
}

// ------------------------------------------------------------
// 限频窗口
// ------------------------------------------------------------
export type BucketScope = 'nl:np' | 'nl:n' | 'nl:ip';

export interface RateWindow {
  readonly scope: BucketScope;
  /** 窗口长度（毫秒） */
  readonly windowMs: number;
  /** 窗口内允许的最大记录数 */
  readonly limit: number;
}

/**
 * 昵称 + IP（主防线）：5 次 / 5 min；10 次 / 30 min —— 仅失败计数
 */
export const NICKNAME_IP_WINDOWS: readonly RateWindow[] = [
  { scope: 'nl:np', windowMs: 5 * 60_000, limit: 5 },
  { scope: 'nl:np', windowMs: 30 * 60_000, limit: 10 },
];

/**
 * 昵称（挡分布式对单账号撞库）：10 次 / 1 h；30 次 / 24 h —— 仅失败计数
 */
export const NICKNAME_WINDOWS: readonly RateWindow[] = [
  { scope: 'nl:n', windowMs: 60 * 60_000, limit: 10 },
  { scope: 'nl:n', windowMs: 24 * 60 * 60_000, limit: 30 },
];

/**
 * IP（挡广撒网）：30 次 / 10 min —— 全部请求计数（含成功），阈值放宽防 NAT 误伤
 */
export const IP_WINDOWS: readonly RateWindow[] = [
  { scope: 'nl:ip', windowMs: 10 * 60_000, limit: 30 },
];

export function windowsForScope(scope: BucketScope): readonly RateWindow[] {
  switch (scope) {
    case 'nl:np':
      return NICKNAME_IP_WINDOWS;
    case 'nl:n':
      return NICKNAME_WINDOWS;
    case 'nl:ip':
      return IP_WINDOWS;
  }
}

/** 限频记录保留期（天），仅 nickname-login 的惰性清理使用 */
export const ATTEMPT_RETENTION_DAYS = 7;

/** 惰性清理的触发概率（每次请求），避免每次请求都扫表 */
export const PRUNE_SAMPLE_RATE = 0.05;

// ------------------------------------------------------------
// 回滚开关 A（服务端）
// ------------------------------------------------------------
export type LoginMode = 'edge' | 'legacy';

/**
 * NICKNAME_LOGIN_MODE=legacy 时，函数在参数校验通过后直接返回 503，
 * 不做昵称解析、不发任何上游请求；OPTIONS 与错误封装不受影响。
 */
export function readLoginMode(env: EnvReader): LoginMode {
  return (env('NICKNAME_LOGIN_MODE') ?? '').trim().toLowerCase() === 'legacy' ? 'legacy' : 'edge';
}

// ------------------------------------------------------------
// 可信客户端 IP 头
// ------------------------------------------------------------
/**
 * 取信顺序（**绝不使用 `x-forwarded-for` 的首值**，首值由客户端自由伪造）：
 *   1. 平台注入的头（默认 `cf-connecting-ip`、`x-real-ip`），可用
 *      TRUSTED_CLIENT_IP_HEADERS 覆盖（逗号分隔）——上线前必须在 Supabase
 *      平台侧实测确认哪一个头由网关覆盖写入，并把结论回填到契约文档；
 *   2. 兜底 `x-forwarded-for` 的**末项**（离网关最近一跳追加的值）。
 */
export const DEFAULT_TRUSTED_CLIENT_IP_HEADERS: readonly string[] = ['cf-connecting-ip', 'x-real-ip'];

export function readTrustedClientIpHeaders(env: EnvReader): readonly string[] {
  const raw = (env('TRUSTED_CLIENT_IP_HEADERS') ?? '').trim();
  if (!raw) return DEFAULT_TRUSTED_CLIENT_IP_HEADERS;
  const parsed = raw
    .split(',')
    .map((item) => item.trim().toLowerCase())
    .filter((item) => item.length > 0);
  return parsed.length > 0 ? parsed : DEFAULT_TRUSTED_CLIENT_IP_HEADERS;
}

// ------------------------------------------------------------
// 环境读取
// ------------------------------------------------------------
export type EnvReader = (key: string) => string | undefined;

/** Deno / Node 通用：读不到 Deno 时返回 undefined（便于本地单测） */
export function readRuntimeEnv(key: string): string | undefined {
  const runtime = (globalThis as {
    Deno?: { env?: { get: (k: string) => string | undefined } };
  }).Deno;
  try {
    return runtime?.env?.get(key);
  } catch {
    return undefined;
  }
}

export interface RuntimeSettings {
  readonly supabaseUrl: string;
  readonly anonKey: string;
  readonly serviceRoleKey: string;
}

/** 读取运行时必需配置；缺失返回 null，由调用方映射为 500 INTERNAL */
export function readRuntimeSettings(env: EnvReader): RuntimeSettings | null {
  const supabaseUrl = (env('SUPABASE_URL') ?? '').trim().replace(/\/+$/, '');
  const anonKey = (env('SUPABASE_ANON_KEY') ?? '').trim();
  const serviceRoleKey = (env('SUPABASE_SERVICE_ROLE_KEY') ?? '').trim();
  if (!supabaseUrl || !anonKey || !serviceRoleKey) return null;
  return { supabaseUrl, anonKey, serviceRoleKey };
}
