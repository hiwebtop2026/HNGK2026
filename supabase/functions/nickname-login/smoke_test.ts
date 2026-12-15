// ============================================================
// nickname-login · 本地 mock 冒烟（Deno test，无网络、无真实 Supabase）
// ============================================================
// 运行：deno test --allow-none supabase/functions/nickname-login/smoke_test.ts
// 覆盖：CORS/OPTIONS、Origin 白名单、固定延迟下限、AUTH_FAILED 一致性、
//       限频 429、伪造 XFF 取信顺序、legacy 回滚开关、存储不可用 fail-closed、
//       成功响应不含邮箱、canonical 昵称。
// 文件名刻意用 `_test.ts`，避免被 vitest 的 *.test.ts 收集。

import { createHandler, registerServe, type HandlerDeps } from './index.ts';
import { sha256Hex, shortHash } from './http.ts';
import type { FetchLike } from './http.ts';

function assert(condition: boolean, message: string): void {
  if (!condition) throw new Error(`断言失败：${message}`);
}

function assertEqual<T>(actual: T, expected: T, message: string): void {
  if (actual !== expected) {
    throw new Error(`断言失败：${message}（期望 ${String(expected)}，实际 ${String(actual)}）`);
  }
}

interface RecordedCall {
  readonly url: string;
  readonly method: string;
  readonly body: string | null;
}

interface MockOptions {
  /** 限频计数（所有窗口统一返回该值） */
  readonly count?: number;
  /** 昵称解析结果；null 表示查不到（重复昵称 fail-closed 也走这里） */
  readonly email?: string | null;
  /** GoTrue 响应 */
  readonly gotrueStatus?: number;
  readonly gotrueBody?: unknown;
  /** profiles.nickname 的 canonical 值 */
  readonly profileNickname?: string | null;
  /** 限频存储故障 */
  readonly storageBroken?: boolean;
}

const BASE_ENV: Record<string, string> = {
  SUPABASE_URL: 'https://project.supabase.co',
  SUPABASE_ANON_KEY: 'anon-key',
  SUPABASE_SERVICE_ROLE_KEY: 'service-role-key',
  ALLOWED_ORIGINS: 'https://hiwebtop2026.github.io',
};

function mockFetch(options: MockOptions = {}): { fetchImpl: FetchLike; calls: RecordedCall[] } {
  const calls: RecordedCall[] = [];
  const count = options.count ?? 0;

  const fetchImpl: FetchLike = async (input, init) => {
    const url = String(input);
    const method = (init?.method ?? 'GET').toUpperCase();
    calls.push({ url, method, body: typeof init?.body === 'string' ? init.body : null });

    if (url.includes('/rest/v1/auth_login_attempts')) {
      if (options.storageBroken) return new Response('boom', { status: 500 });
      if (method === 'GET' && url.includes('order=created_at.asc')) {
        return new Response('[]', { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (method === 'GET') {
        return new Response('[]', { status: 200, headers: { 'content-range': `0-0/${count}` } });
      }
      return new Response(null, { status: method === 'POST' ? 201 : 204 });
    }

    if (url.includes('/rest/v1/rpc/resolve_email_by_nickname')) {
      return new Response(JSON.stringify(options.email ?? null), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }

    if (url.includes('/auth/v1/token')) {
      return new Response(JSON.stringify(options.gotrueBody ?? {}), {
        status: options.gotrueStatus ?? 200,
        headers: { 'content-type': 'application/json' },
      });
    }

    if (url.includes('/rest/v1/profiles')) {
      const nickname = options.profileNickname;
      return new Response(JSON.stringify(nickname ? [{ nickname }] : []), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }

    return new Response('unexpected', { status: 404 });
  };

  return { fetchImpl, calls };
}

interface Harness {
  readonly handler: (req: Request) => Promise<Response>;
  readonly calls: RecordedCall[];
  readonly logs: string[];
  readonly slept: number[];
}

function createHarness(options: MockOptions = {}, envOverrides: Record<string, string> = {}): Harness {
  const { fetchImpl, calls } = mockFetch(options);
  const logs: string[] = [];
  const slept: number[] = [];
  const env = { ...BASE_ENV, ...envOverrides };

  const deps: HandlerDeps = {
    fetch: fetchImpl,
    now: () => 0,
    wallNow: () => Date.parse('2026-12-16T00:00:00.000Z'),
    sleep: (ms: number) => {
      slept.push(ms);
      return Promise.resolve();
    },
    env: (key: string) => env[key],
    log: (line: string) => logs.push(line),
    random: () => 1,
    requestId: () => 'test-request-id',
  };

  return { handler: createHandler(deps), calls, logs, slept };
}

const SUCCESS_GOTRUE_BODY = {
  access_token: 'access-token',
  refresh_token: 'refresh-token',
  expires_in: 3600,
  token_type: 'bearer',
  user: { id: '11111111-1111-1111-1111-111111111111', user_metadata: { nickname: '元数据昵称' } },
};

function loginRequest(body: unknown, headers: Record<string, string> = {}): Request {
  return new Request('https://project.supabase.co/functions/v1/nickname-login', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      origin: 'https://hiwebtop2026.github.io',
      ...headers,
    },
    body: JSON.stringify(body),
  });
}

Deno.test('OPTIONS 预检：204、空体、含 Max-Age 与 Vary', async () => {
  const harness = createHarness();
  const response = await harness.handler(
    new Request('https://project.supabase.co/functions/v1/nickname-login', {
      method: 'OPTIONS',
      headers: { origin: 'https://hiwebtop2026.github.io' },
    }),
  );

  assertEqual(response.status, 204, 'OPTIONS 状态码');
  assertEqual(await response.text(), '', 'OPTIONS 响应体为空');
  assertEqual(response.headers.get('access-control-max-age'), '600', 'Max-Age');
  assertEqual(response.headers.get('vary'), 'Origin', 'Vary: Origin');
  assertEqual(
    response.headers.get('access-control-allow-origin'),
    'https://hiwebtop2026.github.io',
    'ACAO 命中白名单',
  );
  assertEqual(harness.calls.length, 0, 'OPTIONS 不触发任何上游调用');
});

Deno.test('非白名单 Origin：403 且不下发 ACAO', async () => {
  const harness = createHarness();
  const response = await harness.handler(loginRequest({ nickname: '小明', password: 'Passw0rd' }, {
    origin: 'https://evil.example',
  }));

  assertEqual(response.status, 403, '状态码');
  const body = await response.json() as { code?: string };
  assertEqual(body.code, 'FORBIDDEN_ORIGIN', '错误码');
  assertEqual(response.headers.get('access-control-allow-origin'), null, '不下发 ACAO');
  assertEqual(harness.calls.length, 0, '不进入限频与解析');
});

Deno.test('成功：返回 session，昵称用服务端 canonical 值，响应不含邮箱', async () => {
  const harness = createHarness({
    email: 'real-user@example.com',
    gotrueStatus: 200,
    gotrueBody: SUCCESS_GOTRUE_BODY,
    profileNickname: '服务端昵称',
  });

  const response = await harness.handler(loginRequest({ nickname: '客户端输入昵称', password: 'Passw0rd' }));
  assertEqual(response.status, 200, '状态码');

  const raw = await response.text();
  const body = JSON.parse(raw) as {
    success: boolean;
    data: { access_token: string; refresh_token: string; user: { id: string; nickname: string } };
  };

  assertEqual(body.success, true, 'success');
  assertEqual(body.data.access_token, 'access-token', 'access_token 透传');
  assertEqual(body.data.refresh_token, 'refresh-token', 'refresh_token 透传');
  assertEqual(body.data.user.nickname, '服务端昵称', 'canonical 昵称优先 profiles');
  assert(raw.includes('@') === false, '响应体不含任何邮箱');
  assert(raw.includes('客户端输入昵称') === false, '不回显原始输入昵称');
  assertEqual(response.headers.get('cache-control'), 'no-store', 'Cache-Control');
  assertEqual(response.headers.get('x-request-id'), 'test-request-id', 'X-Request-Id');
  assert(harness.logs.every((line) => !line.includes('Passw0rd')), '日志不写密码');
  assert(harness.logs.every((line) => !line.includes('@')), '日志不写邮箱');
});

Deno.test('昵称不存在与密码错误：同状态码、同文案、同字段集，且都触发 400ms 下限', async () => {
  const notFound = createHarness({ email: null });
  const wrongPassword = createHarness({
    email: 'real-user@example.com',
    gotrueStatus: 400,
    gotrueBody: { error: 'invalid_grant', error_description: 'Invalid login credentials' },
  });

  const notFoundResponse = await notFound.handler(loginRequest({ nickname: '不存在昵称', password: 'Passw0rd' }));
  const wrongPasswordResponse = await wrongPassword.handler(
    loginRequest({ nickname: '存在昵称', password: 'BadPassw0rd' }),
  );

  assertEqual(notFoundResponse.status, 401, '昵称不存在状态码');
  assertEqual(wrongPasswordResponse.status, 401, '密码错误状态码');
  assertEqual(await notFoundResponse.text(), await wrongPasswordResponse.text(), '两个分支响应体完全一致');
  assertEqual(notFound.slept[0], 400, '昵称不存在触发固定延迟下限');
  assertEqual(wrongPassword.slept[0], 400, '密码错误触发固定延迟下限');
});

Deno.test('昵称不存在时不请求 GoTrue，不泄漏上游错误文案', async () => {
  const harness = createHarness({ email: null });
  await harness.handler(loginRequest({ nickname: '不存在昵称', password: 'Passw0rd' }));

  assert(
    harness.calls.every((call) => !call.url.includes('/auth/v1/token')),
    '昵称解析为 NULL 时不应调用 GoTrue',
  );
  assert(harness.logs.every((line) => !line.includes('email')), '日志不含邮箱字段');
});

Deno.test('限频命中：429 + Retry-After，且不施加固定延迟下限', async () => {
  const harness = createHarness({ count: 5, email: 'real-user@example.com' });
  const response = await harness.handler(loginRequest({ nickname: '小明', password: 'Passw0rd' }));

  assertEqual(response.status, 429, '状态码');
  const body = await response.json() as { code?: string; retry_after?: number };
  assertEqual(body.code, 'RATE_LIMITED', '错误码');
  assert(typeof body.retry_after === 'number' && body.retry_after >= 1 && body.retry_after <= 3600, 'retry_after 取值范围');
  assertEqual(response.headers.get('retry-after'), String(body.retry_after), '响应头与字段一致');
  assertEqual(harness.slept.length, 0, '429 不施加延迟下限');
  assert(
    harness.calls.every((call) => !call.url.includes('/rest/v1/rpc/')),
    '先限频，命中后不解析昵称',
  );
});

Deno.test('伪造 X-Forwarded-For 首值无效：取末项而非首值', async () => {
  const harness = createHarness({ email: null });
  await harness.handler(loginRequest({ nickname: '小明', password: 'Passw0rd' }, {
    'x-forwarded-for': '1.2.3.4, 203.0.113.9',
  }));

  const rows = harness.calls
    .filter((call) => call.method === 'POST' && call.url.includes('/rest/v1/auth_login_attempts'))
    .flatMap((call) => JSON.parse(call.body ?? '[]') as Array<{ bucket_hash: string }>);

  const forgedHash = await sha256Hex('nl:ip|1.2.3.4');
  const trustedHash = await sha256Hex('nl:ip|203.0.113.9');

  assert(rows.length > 0, '应写入限频记录');
  assert(rows.every((row) => row.bucket_hash !== forgedHash), '不得采信 XFF 首值');
  assert(rows.some((row) => row.bucket_hash === trustedHash), '应采信 XFF 末项');
});

Deno.test('平台可信头优先于 X-Forwarded-For', async () => {
  const harness = createHarness({ email: null });
  await harness.handler(loginRequest({ nickname: '小明', password: 'Passw0rd' }, {
    'x-real-ip': '198.51.100.7',
    'x-forwarded-for': '1.2.3.4',
    'cf-connecting-ip': '192.0.2.10',
  }));

  const rows = harness.calls
    .filter((call) => call.method === 'POST' && call.url.includes('/rest/v1/auth_login_attempts'))
    .flatMap((call) => JSON.parse(call.body ?? '[]') as Array<{ bucket_hash: string }>);

  const expected = await sha256Hex('nl:ip|192.0.2.10');
  const xffFirst = await sha256Hex('nl:ip|1.2.3.4');
  assert(rows.some((row) => row.bucket_hash === expected), 'cf-connecting-ip 优先');
  assert(rows.every((row) => row.bucket_hash !== xffFirst), '忽略 XFF 首值');
});

Deno.test('限频桶 domain separation：同一字面量当昵称与当 IP 时桶哈希必须不同', async () => {
  // 昵称与 IP 都取同一个字面量 203.0.113.9（长度合法、无控制字符）
  const harness = createHarness({ email: null });
  await harness.handler(loginRequest({ nickname: '203.0.113.9', password: 'Passw0rd' }, {
    'cf-connecting-ip': '203.0.113.9',
  }));

  const rows = harness.calls
    .filter((call) => call.method === 'POST' && call.url.includes('/rest/v1/auth_login_attempts'))
    .flatMap((call) => JSON.parse(call.body ?? '[]') as Array<{ bucket_hash: string }>);
  const hashes = rows.map((row) => row.bucket_hash);

  const nicknameBucket = await sha256Hex('nl:n|203.0.113.9');
  const ipBucket = await sha256Hex('nl:ip|203.0.113.9');
  const pairBucket = await sha256Hex('nl:np|203.0.113.9|203.0.113.9');
  const unprefixed = await sha256Hex('203.0.113.9');

  assert(hashes.includes(nicknameBucket), '应写入带 nl:n| 前缀的昵称桶');
  assert(hashes.includes(ipBucket), '应写入带 nl:ip| 前缀的 IP 桶');
  assert(hashes.includes(pairBucket), '应写入带 nl:np| 前缀的昵称+IP 桶');
  assert(nicknameBucket !== ipBucket, '昵称桶与 IP 桶哈希必须不同');
  assert(nicknameBucket !== pairBucket && ipBucket !== pairBucket, '三个桶哈希两两不同');
  assert(hashes.every((hash) => hash !== unprefixed), '不得出现无前缀摘要');

  // 日志里的 nickname_hash / ip_hash 也来自带前缀的桶键，不会互相撞成同值
  const logLine = harness.logs.find((line) => line.includes('"outcome":"auth_failed"'));
  if (logLine === undefined) throw new Error('断言失败：应有一条 auth_failed 日志');
  const record = JSON.parse(logLine) as { nickname_hash: string; ip_hash: string };
  assert(record.nickname_hash === shortHash(nicknameBucket), '日志 nickname_hash 取昵称桶前缀摘要');
  assert(record.ip_hash === shortHash(ipBucket), '日志 ip_hash 取 IP 桶前缀摘要');
  assert(record.nickname_hash !== record.ip_hash, '日志两个哈希不得相同');
});

Deno.test('legacy 回滚开关：503，且不做解析、不发上游请求', async () => {
  const harness = createHarness({ email: 'real-user@example.com' }, { NICKNAME_LOGIN_MODE: 'legacy' });
  const response = await harness.handler(loginRequest({ nickname: '小明', password: 'Passw0rd' }));

  assertEqual(response.status, 503, '状态码');
  const body = await response.json() as { code?: string };
  assertEqual(body.code, 'NICKNAME_LOGIN_DISABLED', '错误码');
  assertEqual(harness.calls.length, 0, 'legacy 模式零上游调用');
});

Deno.test('参数错误：400 且不消耗配额、不施加延迟', async () => {
  const harness = createHarness();
  const response = await harness.handler(loginRequest({ nickname: '小', password: 'Passw0rd' }));

  assertEqual(response.status, 400, '短昵称状态码');
  const body = await response.json() as { code?: string };
  assertEqual(body.code, 'INVALID_NICKNAME_FORMAT', '错误码');
  assertEqual(harness.slept.length, 0, '参数错误不施加延迟');
  assertEqual(harness.calls.length, 0, '参数错误不写限频记录');
});

Deno.test('限频存储不可用：fail-closed 500', async () => {
  const harness = createHarness({ storageBroken: true, email: 'real-user@example.com' });
  const response = await harness.handler(loginRequest({ nickname: '小明', password: 'Passw0rd' }));

  assertEqual(response.status, 500, '状态码');
  const body = await response.json() as { code?: string };
  assertEqual(body.code, 'INTERNAL', '错误码');
});

Deno.test('GoTrue 5xx：502 UPSTREAM_ERROR', async () => {
  const harness = createHarness({
    email: 'real-user@example.com',
    gotrueStatus: 503,
    gotrueBody: { error: 'server_error' },
  });
  const response = await harness.handler(loginRequest({ nickname: '小明', password: 'Passw0rd' }));

  assertEqual(response.status, 502, '状态码');
  const body = await response.json() as { code?: string };
  assertEqual(body.code, 'UPSTREAM_ERROR', '错误码');
});

// ------------------------------------------------------------
// 超时（单点 5s）+ 请求级总兜底（15s）+ 配置 fail-fast
// mock fetch 永不 resolve，验证「不会挂住整个请求」
// ------------------------------------------------------------
function stubFetch(plan: { rate?: 'hang'; rpc?: 'hang'; gotrue?: 'hang' }): {
  impl: FetchLike;
  calls: string[];
  signals: boolean[];
} {
  const calls: string[] = [];
  const signals: boolean[] = [];
  const impl: FetchLike = (input, init) => {
    const url = String(input);
    calls.push(url);
    // 记录是否带超时信号（统一入口的证伪点：裸 fetch 不会带 signal）
    signals.push(init?.signal !== null && init?.signal !== undefined);
    // 永不 resolve、也不理会 abort：模拟连接半开（正是线上现象）
    const hang = new Promise<Response>(() => {});

    if (url.includes('/rest/v1/auth_login_attempts')) {
      if (plan.rate === 'hang') return hang;
      return Promise.resolve(
        new Response('[]', {
          status: 200,
          headers: { 'content-type': 'application/json', 'content-range': '0-0/0' },
        }),
      );
    }
    if (url.includes('/rpc/resolve_email_by_nickname')) {
      if (plan.rpc === 'hang') return hang;
      return Promise.resolve(
        new Response(JSON.stringify('someone@example.com'), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      );
    }
    if (url.includes('/auth/v1/token')) {
      if (plan.gotrue === 'hang') return hang;
      return Promise.resolve(
        new Response(JSON.stringify(SUCCESS_GOTRUE_BODY), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      );
    }
    if (url.includes('/rest/v1/profiles')) {
      return Promise.resolve(
        new Response(JSON.stringify([{ nickname: '规范昵称' }]), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      );
    }
    return Promise.resolve(new Response('{}', { status: 404 }));
  };
  return { impl, calls, signals };
}

function handlerWith(
  fetchImpl: FetchLike,
  extra: Partial<HandlerDeps> = {},
  env: Record<string, string> = BASE_ENV,
) {
  return createHandler({
    fetch: fetchImpl,
    now: () => 0,
    wallNow: () => Date.parse('2026-12-16T00:00:00.000Z'),
    sleep: () => Promise.resolve(),
    env: (key: string) => env[key],
    log: () => {},
    random: () => 1,
    requestId: () => 'timeout-test',
    totalTimeoutMs: 0,
    ...extra,
  });
}

Deno.test('超时：RPC 挂住 → 504 UPSTREAM_TIMEOUT（带 CORS 与 no-store）', async () => {
  const { impl } = stubFetch({ rpc: 'hang' });
  const handler = handlerWith(impl, { fetchTimeoutMs: 20 });

  const response = await handler(loginRequest({ nickname: '小明', password: 'Passw0rd' }));
  const body = (await response.json()) as { success: boolean; code: string };

  assertEqual(response.status, 504, 'RPC 超时应返回 504');
  assertEqual(body.code, 'UPSTREAM_TIMEOUT', '错误码应为 UPSTREAM_TIMEOUT');
  assertEqual(
    response.headers.get('access-control-allow-origin'),
    'https://hiwebtop2026.github.io',
    '504 仍须带 ACAO',
  );
  assertEqual(response.headers.get('cache-control'), 'no-store', '504 仍须 no-store');
});

Deno.test('超时：限频表读写挂住 → 504（fail-closed 但不挂整请求）', async () => {
  const { impl } = stubFetch({ rate: 'hang' });
  const handler = handlerWith(impl, { fetchTimeoutMs: 20 });

  const response = await handler(loginRequest({ nickname: '小明', password: 'Passw0rd' }));
  const body = (await response.json()) as { code: string; error: string };

  assertEqual(response.status, 504, '限频存储超时应返回 504');
  assertEqual(body.code, 'UPSTREAM_TIMEOUT', '错误码应为 UPSTREAM_TIMEOUT');
});

Deno.test('超时：GoTrue 挂住 → 502 UPSTREAM_ERROR（不泄露账号是否存在）', async () => {
  const { impl } = stubFetch({ gotrue: 'hang' });
  const handler = handlerWith(impl, { fetchTimeoutMs: 20 });

  const response = await handler(loginRequest({ nickname: '小明', password: 'Passw0rd' }));
  const body = (await response.json()) as { code: string; error: string };

  assertEqual(response.status, 502, 'GoTrue 超时应返回 502');
  assertEqual(body.code, 'UPSTREAM_ERROR', '错误码应为 UPSTREAM_ERROR');
  assertEqual(body.error, '登录服务暂不可用，请稍后再试', '文案须与契约一致');
});

Deno.test('总兜底：单点未超时但总时长超过 15s 阈值 → 504 UPSTREAM_TIMEOUT', async () => {
  const { impl } = stubFetch({ rpc: 'hang' });
  // 单点超时设得比总兜底大，确保是「总闸」先触发
  const handler = handlerWith(impl, { fetchTimeoutMs: 5000, totalTimeoutMs: 30 });

  const began = performance.now();
  const response = await handler(loginRequest({ nickname: '小明', password: 'Passw0rd' }));
  const elapsed = performance.now() - began;
  const body = (await response.json()) as { code: string };

  assertEqual(response.status, 504, '总兜底应返回 504');
  assertEqual(body.code, 'UPSTREAM_TIMEOUT', '总兜底错误码应为 UPSTREAM_TIMEOUT');
  assert(elapsed < 1000, `总兜底应在阈值附近返回，实际 ${Math.round(elapsed)}ms`);
  assertEqual(
    response.headers.get('access-control-allow-origin'),
    'https://hiwebtop2026.github.io',
    '总兜底 504 仍须带 ACAO',
  );
  assertEqual(response.headers.get('cache-control'), 'no-store', '总兜底 504 仍须 no-store');
});

Deno.test('配置 fail-fast：缺 SUPABASE_URL / SERVICE_ROLE_KEY → 500 INTERNAL 且零网络调用', async () => {
  const { impl, calls } = stubFetch({});
  const handler = handlerWith(impl, { fetchTimeoutMs: 20 }, {
    ALLOWED_ORIGINS: 'https://hiwebtop2026.github.io',
  });

  const response = await handler(loginRequest({ nickname: '小明', password: 'Passw0rd' }));
  const body = (await response.json()) as { code: string };

  assertEqual(response.status, 500, '缺配置应返回 500');
  assertEqual(body.code, 'INTERNAL', '错误码应为 INTERNAL');
  assertEqual(calls.length, 0, '缺配置时不得发出任何网络请求（否则会打到空 URL 挂住）');
});

// ------------------------------------------------------------
// 诊断可观测性（546 排查）：健康检查、入口日志、统一超时入口、空 body 快速失败
// ------------------------------------------------------------
Deno.test('健康检查：GET 直接 200（带 CORS、no-store、build 标记）', async () => {
  const { impl, calls } = stubFetch({});
  const logs: string[] = [];
  const handler = handlerWith(impl, { log: (line: string) => logs.push(line) });

  const response = await handler(
    new Request('https://p.supabase.co/functions/v1/nickname-login', {
      method: 'GET',
      headers: { origin: 'https://hiwebtop2026.github.io' },
    }),
  );
  const body = (await response.json()) as { status: string; build: string };

  assertEqual(response.status, 200, 'GET 健康检查应 200');
  assertEqual(body.status, 'ok', '健康检查应为 ok');
  assertEqual(body.build, 'v3-diagnostics', '应回带构建标记');
  assertEqual(
    response.headers.get('access-control-allow-origin'),
    'https://hiwebtop2026.github.io',
    '健康检查须带 ACAO',
  );
  assertEqual(response.headers.get('cache-control'), 'no-store', '健康检查须 no-store');
  assertEqual(calls.length, 0, '健康检查不得发起任何上游调用');
  assert(logs.some((line) => line.startsWith('ENTRY GET ')), '应有 ENTRY 日志');
  assert(logs.some((line) => line.includes('HEALTH 200')), '应有 HEALTH 200 日志');
  assert(logs.some((line) => line.includes('build=v3-diagnostics')), 'HEALTH 日志应含 build');
});

Deno.test('入口日志：POST 请求带上 ENTRY 与 requestId', async () => {
  const { impl } = stubFetch({});
  const logs: string[] = [];
  const handler = handlerWith(impl, { log: (line: string) => logs.push(line) });

  await handler(loginRequest({ nickname: '小明', password: 'Passw0rd' }));

  const entry = logs.find((line) => line.startsWith('ENTRY POST '));
  assert(entry !== undefined, '应有 ENTRY POST 日志');
  assert(entry!.includes('/functions/v1/nickname-login'), 'ENTRY 应含 pathname');
  assert(entry!.includes('request_id=timeout-test'), 'ENTRY 应含 requestId');
  assert(entry!.includes('build=v3-diagnostics'), 'ENTRY 应含构建标记');
});

Deno.test('所有上游调用都经统一超时入口（每个请求都带 AbortSignal）', async () => {
  const { impl, signals, calls } = stubFetch({});
  const handler = handlerWith(impl, { fetchTimeoutMs: 50 });

  await handler(loginRequest({ nickname: '小明', password: 'Passw0rd' }));

  assert(calls.length > 0, '应至少调用一次上游');
  assertEqual(signals.length, calls.length, 'signal 记录数应与调用数一致');
  assert(signals.every(Boolean), '每次上游调用都必须带超时 signal（禁止裸 fetch）');
});

Deno.test('空 body 快速失败：content-length=0 直接 400，不进入 req.text()', async () => {
  const { impl, calls } = stubFetch({});
  const handler = handlerWith(impl, { fetchTimeoutMs: 50 });

  const request = new Request('https://p.supabase.co/functions/v1/nickname-login', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'content-length': '0',
      origin: 'https://hiwebtop2026.github.io',
    },
    body: '',
  });
  const response = await handler(request);
  const body = (await response.json()) as { code: string };

  assertEqual(response.status, 400, '空 body 应 400');
  assertEqual(body.code, 'INVALID_BODY', '错误码应为 INVALID_BODY');
  assertEqual(calls.length, 0, '快速失败不得发起上游调用');
});

Deno.test('模块无加载期网络副作用：全局 fetch 抛错时构造与健康检查仍正常', async () => {
  const originalFetch = globalThis.fetch;
  const calls: string[] = [];
  globalThis.fetch = ((input: string | URL | Request) => {
    calls.push(String(input));
    throw new Error('加载期/健康检查不得发起网络请求');
  }) as typeof fetch;

  try {
    // 本文件顶层已 import 过 index.ts，能走到这里说明模块加载未被顶层 await/网络阻塞；
    // 这里再验证「构造 handler + 健康检查」不触碰全局 fetch。
    const handler = createHandler({
      env: (key: string) => BASE_ENV[key],
      log: () => {},
      requestId: () => 'boot-test',
    });
    const response = await handler(
      new Request('https://p.supabase.co/functions/v1/nickname-login', { method: 'GET' }),
    );
    assertEqual(response.status, 200, '健康检查应 200');
    assertEqual(calls.length, 0, '构造与健康检查不得调用全局 fetch');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

Deno.test('总兜底：body 永远读不完（req.text 不 settle）→ 仍 504 UPSTREAM_TIMEOUT', async () => {
  const { impl, calls } = stubFetch({});
  const handler = handlerWith(impl, { fetchTimeoutMs: 5000, totalTimeoutMs: 40 });

  // 永不 enqueue、永不 close 的请求体：模拟上游/客户端把 body 挂住
  const body = new ReadableStream<Uint8Array>({ start() {} });
  const request = new Request('https://p.supabase.co/functions/v1/nickname-login', {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: 'https://hiwebtop2026.github.io' },
    body,
    duplex: 'half',
  } as unknown as RequestInit);

  const began = performance.now();
  const response = await handler(request);
  const elapsed = performance.now() - began;
  const payload = (await response.json()) as { code: string };

  assertEqual(response.status, 504, 'body 卡住时总兜底应 504');
  assertEqual(payload.code, 'UPSTREAM_TIMEOUT', '应为 UPSTREAM_TIMEOUT 而非网关 546');
  assert(elapsed < 1000, `应在总兜底阈值附近返回，实际 ${Math.round(elapsed)}ms`);
  assertEqual(
    response.headers.get('access-control-allow-origin'),
    'https://hiwebtop2026.github.io',
    '仍须带 ACAO',
  );
  assertEqual(response.headers.get('cache-control'), 'no-store', '仍须 no-store');
  assertEqual(calls.length, 0, '不应发起任何上游调用');
});

Deno.test('SERVE_REGISTERED：stub Deno.serve 必须被调用并打印哨兵', () => {
  const logs: string[] = [];
  const served: Array<(req: Request) => Promise<Response>> = [];

  const ok = registerServe(
    { serve: (h: (req: Request) => Promise<Response>) => { served.push(h); } },
    createHandler({ env: (key: string) => BASE_ENV[key], log: () => {} }),
    (line: string) => logs.push(line),
  );

  assertEqual(ok, true, 'registerServe 应返回 true');
  assertEqual(served.length, 1, 'Deno.serve 应被调用一次');
  assert(logs.includes('SERVE_REGISTERED'), '应打印 SERVE_REGISTERED');
  assertEqual(typeof served[0], 'function', '注册的应是可调用 handler');
});

Deno.test('SERVE_MISSING：运行时没有 Deno.serve 时明确报错而不是静默', () => {
  const logs: string[] = [];
  const ok = registerServe(undefined, createHandler({ log: () => {} }), (line: string) => logs.push(line));

  assertEqual(ok, false, '缺少 serve 应返回 false');
  assert(logs.includes('SERVE_MISSING'), '应打印 SERVE_MISSING');
});

Deno.test('EF_SOURCE_LINES 与 EF_BUILD 已导出（便于核对粘贴是否截断）', async () => {
  const mod = await import('./index.ts');
  assertEqual(mod.EF_BUILD, 'v3-diagnostics', 'EF_BUILD 应为 v3-diagnostics');
  assert(mod.EF_SOURCE_LINES > 600, `EF_SOURCE_LINES 应为真实行数，实际 ${mod.EF_SOURCE_LINES}`);
  assertEqual(mod.EF_SOURCE_LINES, 745, 'EF_SOURCE_LINES 应与 index.ts 实际行数一致（745）');
});
