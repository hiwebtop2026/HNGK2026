// ============================================================
// nickname-login · Edge Function 入口
// ============================================================
// POST /functions/v1/nickname-login  { nickname, password } -> { session }
//
// 安全边界（详见 docs/nickname-login-contract-2026-12.md）：
//   * 网关 verify_jwt=false（登录前没有 session），真正的控制是限频 +
//     服务端密码校验；apikey 不是保密凭据；
//   * 昵称 → 邮箱只在服务端经 rpc('resolve_email_by_nickname') 完成，
//     响应 JSON 只含 id 与昵称；
//   * 所有 AUTH_FAILED 分支共用同一状态码 / 文案 / 字段集，并施加固定延迟下限；
//   * 日志只记哈希与结果，不记密码、验证码、邮箱与 token。
//
// 本文件不依赖任何远程模块（不用 @supabase/supabase-js），便于 `deno check`
// 与本地 mock 冒烟离线执行。

import {
  AUTH_FAILED_FLOOR_MS,
  MAX_BODY_BYTES,
  MAX_PASSWORD_LENGTH,
  NICKNAME_MAX_LENGTH,
  NICKNAME_MIN_LENGTH,
  readAllowedOrigins,
  readLoginMode,
  readRuntimeEnv,
  readRuntimeSettings,
  type EnvReader,
  type RuntimeSettings,
} from './config.ts';
import {
  createTimeoutFetch,
  DEFAULT_FETCH_TIMEOUT_MS,
  DEFAULT_TOTAL_TIMEOUT_MS,
  failure,
  isFetchTimeoutError,
  isOriginAllowed,
  jsonResponse,
  logEvent,
  originHost,
  preflightResponse,
  resolveClientIp,
  safeUuid,
  shortHash,
  sleep as defaultSleep,
  type FetchLike,
  type LogOutcome,
  type ResponseContext,
} from './http.ts';
import {
  buildLoginBuckets,
  checkLoginRateLimit,
  maybePruneAttempts,
  RateLimitStorageError,
  recordLoginAttempt,
  type StorageSettings,
} from './rateLimit.ts';

const AUTH_FAILED_MESSAGE = '昵称或密码错误';
const INVALID_BODY_MESSAGE = '请求参数有误';
const INTERNAL_MESSAGE = '服务器繁忙，请稍后再试';
const UPSTREAM_MESSAGE = '登录服务暂不可用，请稍后再试';
const TIMEOUT_MESSAGE = '登录服务响应超时，请稍后再试';
const RATE_LIMITED_MESSAGE = '请求过于频繁，请稍后再试';
const INVALID_NICKNAME_MESSAGE = '昵称长度2-20个字符';
const DISABLED_MESSAGE = '昵称登录暂不可用，请使用邮箱登录';

const SUCCESS_CACHE_CONTROL = 'no-store';

/**
 * 部署版本标记（诊断用，修改代码时请同步增号）。
 * 启动时打印一次，部署后可在 Logs 里确认线上跑的是哪一版：
 *   期望看到：EF_BUILD v3-diagnostics
 */
export const EF_BUILD = 'v3-diagnostics';

/**
 * 源码行数（构建时写入的常量，不读自身文件）。
 * 用途：Dashboard 粘贴后核对编辑器里的行数是否与仓库一致——不一致就是被截断。
 * 修改本文件后请同步该值（`wc -l`）。
 */
export const EF_SOURCE_LINES = 745;

// 模块级只做「打印常量 + 时间戳 + 配置存在性」：无网络、无 await、无动态 import，
// 保证 Deno.serve 注册 handler 之前不会被任何 IO 阻塞。
console.log(`BOOT ${new Date().toISOString()} EF_BUILD=${EF_BUILD} EF_SOURCE_LINES=${EF_SOURCE_LINES}`);
// 只打印「有没有」，绝不打印值：用于区分「配置缺失」与「handler 没被调用」
function envPresence(): string {
  try {
    const denoEnv = (globalThis as {
      Deno?: { env?: { get(key: string): string | undefined } };
    }).Deno?.env;
    if (!denoEnv) return 'no-deno-env';
    const has = (key: string): boolean => Boolean(denoEnv.get(key));
    return JSON.stringify({
      hasSupabaseUrl: has('SUPABASE_URL'),
      hasServiceRoleKey: has('SUPABASE_SERVICE_ROLE_KEY'),
      hasAnonKey: has('SUPABASE_ANON_KEY'),
    });
  } catch {
    return 'env-read-denied';
  }
}

console.log('BOOT_ENV', envPresence());

export interface HandlerDeps {
  /** 可注入的 fetch（本地冒烟用 mock） */
  readonly fetch?: FetchLike;
  /** 单调时钟，仅用于时延计量与固定延迟下限 */
  readonly now?: () => number;
  /** 墙钟，用于限频窗口与记录时间戳 */
  readonly wallNow?: () => number;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly env?: EnvReader;
  /** 日志出口（默认 console.log；测试可注入收集器） */
  readonly log?: (line: string) => void;
  readonly random?: () => number;
  /** 请求 ID 生成（默认 crypto.randomUUID） */
  readonly requestId?: () => string | null;
  /** 单次上游调用超时（默认 5000ms；测试可缩短） */
  readonly fetchTimeoutMs?: number;
  /** 请求级总兜底（默认 15000ms；测试可缩短） */
  readonly totalTimeoutMs?: number;
}

interface LoginPayload {
  readonly nickname: string;
  readonly password: string;
}

interface GoTrueSession {
  readonly accessToken: string;
  readonly refreshToken: string;
  readonly expiresIn: number;
  readonly tokenType: string;
  readonly userId: string;
  readonly metadataNickname: string | null;
}

type GoTrueOutcome =
  | { readonly kind: 'ok'; readonly session: GoTrueSession }
  | { readonly kind: 'auth_failed'; readonly gotrueCode: string }
  | { readonly kind: 'rate_limited'; readonly retryAfterSec: number }
  | { readonly kind: 'upstream_error'; readonly gotrueCode: string };

class BadPayloadError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'BadPayloadError';
    this.code = code;
  }
}

/**
 * 昵称规范化：trim 后长度 [2,20]，禁止 C0 控制字符与 DEL。
 * 与注册校验、profiles.nickname 语义保持一致；不做大小写折叠。
 */
export function normalizeNickname(raw: string): string | null {
  const value = raw.trim();
  if (value.length < NICKNAME_MIN_LENGTH || value.length > NICKNAME_MAX_LENGTH) return null;
  for (const char of value) {
    const code = char.codePointAt(0) ?? 0;
    if (code < 0x20 || code === 0x7f) return null;
  }
  return value;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 请求体解析 + 字段校验；失败抛 BadPayloadError（由调用方映射状态码） */
export function parseLoginPayload(rawBody: string): LoginPayload {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody);
  } catch {
    throw new BadPayloadError('INVALID_BODY', INVALID_BODY_MESSAGE);
  }
  if (!isPlainObject(parsed)) {
    throw new BadPayloadError('INVALID_BODY', INVALID_BODY_MESSAGE);
  }

  const password = parsed.password;
  if (typeof password !== 'string' || password.length === 0 || password.length > MAX_PASSWORD_LENGTH) {
    // 超长密码与缺失统一按 INVALID_BODY，不单独暴露密码策略细节
    throw new BadPayloadError('INVALID_BODY', INVALID_BODY_MESSAGE);
  }

  const nicknameRaw = parsed.nickname;
  if (typeof nicknameRaw !== 'string') {
    throw new BadPayloadError('INVALID_BODY', INVALID_BODY_MESSAGE);
  }
  const nickname = normalizeNickname(nicknameRaw);
  if (nickname === null) {
    throw new BadPayloadError('INVALID_NICKNAME_FORMAT', INVALID_NICKNAME_MESSAGE);
  }

  return { nickname, password };
}

/** GoTrue 返回的 error_code 只保留短 token，丢弃可能含邮箱的 msg / error_description */
function extractGotrueCode(body: unknown, status: number): string {
  if (isPlainObject(body)) {
    const candidate = body.error_code ?? body.error;
    if (typeof candidate === 'string' && /^[a-zA-Z0-9_]{1,64}$/.test(candidate)) return candidate;
  }
  return `http_${status}`;
}

/** 诊断用：解析 pathname 失败不抛错，避免日志分支本身把请求打挂 */
function safePathname(url: string): string {
  try {
    return new URL(url).pathname;
  } catch {
    return '<invalid-url>';
  }
}

export function createHandler(deps: HandlerDeps = {}) {
  // 所有网络调用都经这一个入口做超时，业务分支禁止直接调 fetch
  const fetchImpl: FetchLike = createTimeoutFetch(
    deps.fetch ?? ((input, init) => fetch(input, init)),
    deps.fetchTimeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS,
  );
  const totalTimeoutMs = deps.totalTimeoutMs ?? DEFAULT_TOTAL_TIMEOUT_MS;
  const now = deps.now ?? (() => performance.now());
  const wallNow = deps.wallNow ?? (() => Date.now());
  const sleep = deps.sleep ?? defaultSleep;
  const env: EnvReader = deps.env ?? readRuntimeEnv;
  const logSink = deps.log ?? ((line: string) => console.log(line));
  const random = deps.random ?? Math.random;

  const run = async function handleRequest(req: Request): Promise<Response> {
    // t0：包含 body 解析与限频查询，保证固定延迟下限覆盖全链路
    const startedAt = now();
    const requestId = (deps.requestId ?? safeUuid)();

    // ① handler 第一行日志：只要看到 ENTRY，就证明请求真的进了 handler
    //    （与网关的 booted/shutdown、546 终止区分开）
    logSink(
      `ENTRY ${req.method} ${safePathname(req.url)} request_id=${requestId ?? 'unavailable'} build=${EF_BUILD}`,
    );

    const origin = req.headers.get('origin');
    const allowedOrigins = readAllowedOrigins(env);
    const context: ResponseContext = { origin, allowedOrigins, requestId: requestId ?? 'unavailable' };
    const originHostValue = originHost(origin);

    const emit = (fields: {
      outcome: LogOutcome;
      httpStatus: number;
      code?: string | null;
      nicknameHash?: string | null;
      ipHash?: string | null;
      ipSource?: string | null;
      gotrueCode?: string | null;
      userId?: string | null;
      bucketPrefix?: string | null;
      latencyMs?: number | null;
    }) => {
      logEvent(
        {
          requestId: context.requestId,
          originHostValue,
          latencyMs: fields.latencyMs ?? now() - startedAt,
          ...fields,
        },
        logSink,
      );
    };

    const reject = (
      code: string,
      message: string,
      status: number,
      outcome: LogOutcome,
      retryAfterSec?: number,
      bucketPrefix?: string | null,
    ): Response => {
      emit({ outcome, httpStatus: status, code, bucketPrefix: bucketPrefix ?? null });
      return failure(code, message, status, context, retryAfterSec);
    };

    // 请求 ID 生成失败：不进入任何业务分支（契约 §1.5）
    if (!requestId) {
      return failure('INTERNAL', INTERNAL_MESSAGE, 500, context);
    }

    // 诊断：ENTRY 已在 handler 第一行打印，这里只定义节点 trace
    const trace = (stage: string, extra = ''): void => {
      logSink(`TRACE ${stage} request_id=${context.requestId}${extra ? ` ${extra}` : ''}`);
    };

    // 健康检查：GET/HEAD 直接 200（带 CORS + no-store），用于排除「handler 根本进不来」
    if (req.method === 'GET' || req.method === 'HEAD') {
      logSink(`HEALTH 200 request_id=${context.requestId} build=${EF_BUILD}`);
      return jsonResponse({ status: 'ok', build: EF_BUILD }, 200, context);
    }

    // OPTIONS 预检：不读 body、不查限频、不解析昵称
    if (req.method === 'OPTIONS') {
      return preflightResponse(context);
    }

    if (req.method !== 'POST') {
      return reject('METHOD_NOT_ALLOWED', '方法不允许', 405, 'bad_request');
    }

    if (!isOriginAllowed(origin, allowedOrigins)) {
      // 注意：不下发任何 ACAO 头（failure() 只在命中的 origin 回填）
      return reject('FORBIDDEN_ORIGIN', '非法请求来源', 403, 'bad_request');
    }

    // 运行期配置 fail-fast：缺 SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY 时立刻 500，
    // 不读 body、不发任何上游请求——避免把请求发到空 URL 上，前端只看到「一直转圈」。
    const settings = readRuntimeSettings(env);
    if (!settings) {
      return reject('INTERNAL', INTERNAL_MESSAGE, 500, 'internal');
    }

    const contentType = (req.headers.get('content-type') ?? '').toLowerCase();
    if (!contentType.includes('application/json')) {
      return reject('UNSUPPORTED_MEDIA_TYPE', INVALID_BODY_MESSAGE, 415, 'bad_request');
    }

    const rawContentLength = req.headers.get('content-length');
    const declaredLength = rawContentLength === null ? Number.NaN : Number(rawContentLength);
    if (Number.isFinite(declaredLength) && declaredLength > MAX_BODY_BYTES) {
      return reject('PAYLOAD_TOO_LARGE', INVALID_BODY_MESSAGE, 413, 'bad_request');
    }
    // 显式 0 字节：直接快速失败，不进入 req.text()（空 body 读取在各运行时行为不一致）
    if (declaredLength === 0) {
      return reject('INVALID_BODY', INVALID_BODY_MESSAGE, 400, 'bad_request');
    }

    trace('body_read_start');
    let rawBody: string;
    try {
      rawBody = await req.text();
    } catch {
      return reject('INVALID_BODY', INVALID_BODY_MESSAGE, 400, 'bad_request');
    }
    if (new TextEncoder().encode(rawBody).length > MAX_BODY_BYTES) {
      return reject('PAYLOAD_TOO_LARGE', INVALID_BODY_MESSAGE, 413, 'bad_request');
    }

    let payload: LoginPayload;
    try {
      payload = parseLoginPayload(rawBody);
    } catch (error) {
      if (error instanceof BadPayloadError) {
        return reject(error.code, error.message, 400, 'bad_request');
      }
      return reject('INVALID_BODY', INVALID_BODY_MESSAGE, 400, 'bad_request');
    }

    // 回滚开关 A：参数校验通过后即刻短路，不做解析、不发上游请求
    if (readLoginMode(env) === 'legacy') {
      return reject('NICKNAME_LOGIN_DISABLED', DISABLED_MESSAGE, 503, 'disabled');
    }

    const clientIp = resolveClientIp(req.headers, env);

    let loginBuckets: Awaited<ReturnType<typeof buildLoginBuckets>>;
    try {
      loginBuckets = await buildLoginBuckets(payload.nickname, clientIp.ip);
    } catch {
      return reject('INTERNAL', INTERNAL_MESSAGE, 500, 'internal', undefined, null);
    }
    trace('body_parsed');

    // 日志哈希直接复用带 scope 前缀的桶键摘要，避免跨维度同值
    const nicknameHash = shortHash(loginBuckets.nicknameHash);
    const ipHash = shortHash(loginBuckets.ipHash);

    const buckets = loginBuckets.buckets;
    const storage: StorageSettings = {
      supabaseUrl: settings.supabaseUrl,
      serviceRoleKey: settings.serviceRoleKey,
    };

    // 1) 先限频，再做任何昵称解析（否则响应差异构成侧信道）
    trace('rate_check_start');
    let rateHit: Awaited<ReturnType<typeof checkLoginRateLimit>> = null;
    try {
      rateHit = await checkLoginRateLimit(storage, buckets, fetchImpl, wallNow());
    } catch (error) {
      // 限频存储超时：仍然 fail-closed，但给客户端明确 504（可重试语义），不伪装成 500
      if (isFetchTimeoutError(error)) {
        return reject('UPSTREAM_TIMEOUT', TIMEOUT_MESSAGE, 504, 'upstream_error', undefined, 'storage');
      }
      // fail-closed：这是密码校验入口，失去限频等价于开放撞库
      const isStorageError = error instanceof RateLimitStorageError;
      return reject('INTERNAL', INTERNAL_MESSAGE, 500, 'internal', undefined, isStorageError ? 'storage' : null);
    }
    if (rateHit) {
      return reject('RATE_LIMITED', RATE_LIMITED_MESSAGE, 429, 'rate_limited', rateHit.retryAfterSec, rateHit.bucket);
    }
    trace('rate_check_done');

    const failAuth = async (gotrueCode: string | null): Promise<Response> => {
      try {
        await recordLoginAttempt(storage, buckets, 'auth_failed', fetchImpl, wallNow());
      } catch {
        return reject('INTERNAL', INTERNAL_MESSAGE, 500, 'internal', undefined, 'storage');
      }
      // 固定延迟下限：只作用于 AUTH_FAILED（401），不作用于 429 与参数错误
      const elapsed = now() - startedAt;
      const restMs = AUTH_FAILED_FLOOR_MS - elapsed;
      if (restMs > 0) await sleep(restMs);
      const totalLatency = now() - startedAt;
      emit({
        outcome: 'auth_failed',
        httpStatus: 401,
        code: 'AUTH_FAILED',
        nicknameHash,
        ipHash,
        ipSource: clientIp.source,
        gotrueCode,
        latencyMs: totalLatency,
      });
      return failure('AUTH_FAILED', AUTH_FAILED_MESSAGE, 401, context);
    };

    // 2) 昵称 → 邮箱（服务端解析；重复昵称在函数内 fail-closed 返回 NULL）
    trace('rpc_start');
    let email: string | null;
    try {
      email = await resolveEmailByNickname(settings, payload.nickname, fetchImpl);
    } catch (error) {
      if (isFetchTimeoutError(error)) {
        emit({
          outcome: 'upstream_error',
          httpStatus: 504,
          code: 'UPSTREAM_TIMEOUT',
          nicknameHash,
          ipHash,
          ipSource: clientIp.source,
        });
        return failure('UPSTREAM_TIMEOUT', TIMEOUT_MESSAGE, 504, context);
      }
      return reject('INTERNAL', INTERNAL_MESSAGE, 500, 'internal', undefined, 'rpc');
    }
    trace('rpc_done', `hit=${email ? 'yes' : 'no'}`);
    if (!email) {
      return failAuth(null);
    }

    // 3) GoTrue 密码授权
    trace('gotrue_start');
    const gotrue = await requestPasswordGrant(settings, email, payload.password, fetchImpl);
    trace('gotrue_done', `kind=${gotrue.kind}`);

    if (gotrue.kind === 'upstream_error') {
      emit({
        outcome: 'upstream_error',
        httpStatus: 502,
        code: 'UPSTREAM_ERROR',
        nicknameHash,
        ipHash,
        ipSource: clientIp.source,
        gotrueCode: gotrue.gotrueCode,
      });
      return failure('UPSTREAM_ERROR', UPSTREAM_MESSAGE, 502, context);
    }

    if (gotrue.kind === 'rate_limited') {
      emit({
        outcome: 'rate_limited',
        httpStatus: 429,
        code: 'RATE_LIMITED',
        nicknameHash,
        ipHash,
        ipSource: clientIp.source,
      });
      return failure('RATE_LIMITED', RATE_LIMITED_MESSAGE, 429, context, gotrue.retryAfterSec);
    }

    if (gotrue.kind === 'auth_failed') {
      return failAuth(gotrue.gotrueCode);
    }

    const session = gotrue.session;

    // 4) 昵称用服务端 canonical 值：profiles.nickname，其次 GoTrue 元数据，
    //    绝不回显请求里的原始输入
    const canonicalNickname = (await fetchCanonicalNickname(settings, session.userId, fetchImpl)) ??
      session.metadataNickname ??
      '';

    // 成功只写 IP 桶，避免正常用户反复登录被锁；写入失败不阻断登录
    try {
      await recordLoginAttempt(storage, [{ scope: 'nl:ip', hash: loginBuckets.ipHash }], 'ok', fetchImpl, wallNow());
    } catch {
      // 见契约 §1.7：成功路径的计数是可用性优先，失败只影响风控粒度
    }
    void maybePruneAttempts(storage, fetchImpl, wallNow(), random);

    emit({
      outcome: 'ok',
      httpStatus: 200,
      code: null,
      nicknameHash,
      ipHash,
      ipSource: clientIp.source,
      userId: session.userId,
    });

    trace('return_ok');
    return jsonResponse(
      {
        success: true,
        data: {
          access_token: session.accessToken,
          refresh_token: session.refreshToken,
          expires_in: session.expiresIn,
          token_type: session.tokenType,
          user: { id: session.userId, nickname: canonicalNickname },
        },
      },
      200,
      context,
      { 'Cache-Control': SUCCESS_CACHE_CONTROL },
    );
  };

  // ------------------------------------------------------------
  // 请求级总兜底（15s）：上游调用叠加或单次连接卡住（半开、代理不返回）时，
  // 不再无限等待，统一 504 UPSTREAM_TIMEOUT，响应仍带 CORS 头与 no-store。
  // 与 createTimeoutFetch(5s) 是「单闸 + 总闸」的关系。
  // ------------------------------------------------------------
  return async function handle(req: Request): Promise<Response> {
    if (!Number.isFinite(totalTimeoutMs) || totalTimeoutMs <= 0) {
      return run(req);
    }

    const context: ResponseContext = {
      origin: req.headers.get('origin'),
      allowedOrigins: readAllowedOrigins(env),
      requestId: (deps.requestId ?? safeUuid)() ?? 'unavailable',
    };

    let timer: ReturnType<typeof setTimeout> | undefined;
    const guard = new Promise<Response>((resolve) => {
      timer = setTimeout(() => {
        logEvent(
          {
            requestId: context.requestId,
            originHostValue: originHost(context.origin),
            latencyMs: totalTimeoutMs,
            outcome: 'upstream_error',
            httpStatus: 504,
            code: 'UPSTREAM_TIMEOUT',
          },
          logSink,
        );
        resolve(failure('UPSTREAM_TIMEOUT', TIMEOUT_MESSAGE, 504, context));
      }, totalTimeoutMs);
    });

    try {
      return await Promise.race([run(req), guard]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  };
}

/** rpc('resolve_email_by_nickname') —— 只经参数化 body，不做字符串拼接 */
async function resolveEmailByNickname(
  settings: RuntimeSettings,
  nickname: string,
  fetchImpl: FetchLike,
): Promise<string | null> {
  const response = await fetchImpl(`${settings.supabaseUrl}/rest/v1/rpc/resolve_email_by_nickname`, {
    method: 'POST',
    headers: {
      apikey: settings.serviceRoleKey,
      Authorization: `Bearer ${settings.serviceRoleKey}`,
      'Content-Type': 'application/json',
      Prefer: 'return=representation',
    },
    body: JSON.stringify({ p_nickname: nickname }),
  });
  if (!response.ok) {
    throw new Error(`rpc failed: ${response.status}`);
  }
  const body = (await response.json()) as unknown;
  return typeof body === 'string' && body.length > 0 ? body : null;
}

/** GoTrue 密码授权；用 anon key，不用 service_role 伪造用户 */
async function requestPasswordGrant(
  settings: RuntimeSettings,
  email: string,
  password: string,
  fetchImpl: FetchLike,
): Promise<GoTrueOutcome> {
  let response: Response;
  try {
    response = await fetchImpl(`${settings.supabaseUrl}/auth/v1/token?grant_type=password`, {
      method: 'POST',
      headers: {
        apikey: settings.anonKey,
        Authorization: `Bearer ${settings.anonKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ email, password }),
    });
  } catch (error) {
    return {
      kind: 'upstream_error',
      gotrueCode: isFetchTimeoutError(error) ? 'timeout' : 'network_error',
    };
  }

  const retryAfterHeader = Number(response.headers.get('retry-after') ?? '');
  const retryAfterSec = Number.isFinite(retryAfterHeader) && retryAfterHeader > 0
    ? Math.min(3600, Math.max(1, Math.round(retryAfterHeader)))
    : 60;

  if (response.status === 429) {
    return { kind: 'rate_limited', retryAfterSec };
  }

  let body: unknown = null;
  try {
    body = await response.json();
  } catch {
    body = null;
  }

  if (!response.ok) {
    if (response.status >= 500) {
      return { kind: 'upstream_error', gotrueCode: extractGotrueCode(body, response.status) };
    }
    if ([400, 401, 403, 422].includes(response.status)) {
      return { kind: 'auth_failed', gotrueCode: extractGotrueCode(body, response.status) };
    }
    return { kind: 'upstream_error', gotrueCode: extractGotrueCode(body, response.status) };
  }

  if (!isPlainObject(body)) {
    return { kind: 'upstream_error', gotrueCode: 'invalid_response' };
  }
  const accessToken = body.access_token;
  const refreshToken = body.refresh_token;
  const user = body.user;
  if (typeof accessToken !== 'string' || typeof refreshToken !== 'string' || !isPlainObject(user)) {
    return { kind: 'upstream_error', gotrueCode: 'invalid_response' };
  }
  const userId = user.id;
  if (typeof userId !== 'string' || userId.length === 0) {
    return { kind: 'upstream_error', gotrueCode: 'invalid_response' };
  }

  const expiresIn = typeof body.expires_in === 'number' ? body.expires_in : 3600;
  const tokenType = typeof body.token_type === 'string' ? body.token_type : 'bearer';
  const metadata = isPlainObject(user.user_metadata) ? user.user_metadata : null;
  const metadataNickname = metadata && typeof metadata.nickname === 'string' && metadata.nickname.length > 0
    ? metadata.nickname
    : null;

  return {
    kind: 'ok',
    session: {
      accessToken,
      refreshToken,
      expiresIn,
      tokenType,
      userId,
      metadataNickname,
    },
  };
}

/** 读 profiles.nickname（服务端 canonical 值），失败返回 null 由调用方兜底 */
async function fetchCanonicalNickname(
  settings: RuntimeSettings,
  userId: string,
  fetchImpl: FetchLike,
): Promise<string | null> {
  try {
    const query = `select=nickname&id=eq.${encodeURIComponent(userId)}&limit=1`;
    const response = await fetchImpl(`${settings.supabaseUrl}/rest/v1/profiles?${query}`, {
      method: 'GET',
      headers: {
        apikey: settings.serviceRoleKey,
        Authorization: `Bearer ${settings.serviceRoleKey}`,
      },
    });
    if (!response.ok) return null;
    const rows = (await response.json()) as unknown;
    if (!Array.isArray(rows) || rows.length === 0) return null;
    const row = rows[0];
    if (!isPlainObject(row)) return null;
    const nickname = row.nickname;
    return typeof nickname === 'string' && nickname.length > 0 ? nickname : null;
  } catch {
    return null;
  }
}

// ------------------------------------------------------------
// 运行时入口：显式 Deno.serve（唯一机制，不再用 default export）
// ------------------------------------------------------------
// 线上证据：BOOT 已打印，但 POST 从未进入 handler —— 说明 serve 注册没有发生
// （Dashboard 编辑器截断文件，或运行时不消费 default export）。
// 改为显式 Deno.serve，并在文件末尾留 MODULE_END 哨兵：
// 日志里缺 SERVE_REGISTERED / MODULE_END，就是文件被截断。

/** 注册 HTTP 服务；抽成函数便于测试 stub Deno.serve，避免「serve 缺失」再静默发生 */
export function registerServe(
  runtime: { serve?: (handler: (req: Request) => Promise<Response>) => unknown } | undefined,
  handler: (req: Request) => Promise<Response>,
  log: (line: string) => void = (line: string) => console.log(line),
): boolean {
  if (!runtime || typeof runtime.serve !== 'function') {
    log('SERVE_MISSING');
    return false;
  }
  runtime.serve(handler);
  log('SERVE_REGISTERED');
  return true;
}

const handler = createHandler();

// 仅作为入口模块执行时注册（被测试 import 时不监听端口）
if (import.meta.main) {
  registerServe(
    (globalThis as { Deno?: { serve?: (h: (req: Request) => Promise<Response>) => unknown } }).Deno,
    handler,
  );
} else {
  // 被其他模块 import（如测试）：不监听端口，但要留下可判定痕迹
  console.log('SERVE_SKIPPED reason=not-entry-module');
}

// 哨兵：文件被截断时这条日志不会出现
console.log(`MODULE_END EF_BUILD=${EF_BUILD} EF_SOURCE_LINES=${EF_SOURCE_LINES}`);

