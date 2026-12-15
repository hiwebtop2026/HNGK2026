# B1「昵称密码登录」接口契约 + `3c50058` 迁移补丁清单

- 文档版本：2026-12-16 / v1（**纯文档，不含任何可执行改动**）
- 范围：B1 = 新建 Edge Function `nickname-login`（昵称 + 密码进，session 出）；
  `send-otp` 保持死代码不动；`c28af01` 将被 revert。
- 输入依据：`3c50058.diff`（已签）、`c28af01.diff`（待 revert）、
  `docs` 上游方案《安全修复可评审方案（P2 / P1）》§1.5、当前仓库 `src/` 实现。
- 硬约束：本文档不改代码、不改 SQL；不引用任何密钥；`service_role` 只出现在
  Edge Function（服务端）设计里；客户端只持 `VITE_SUPABASE_ANON_KEY`。

---

## 0. 现状核对（读码结论，作为契约的基线）

| # | 事实 | 证据 |
|---|---|---|
| 1 | 现有昵称登录是**两步**：先 `rpc('get_email_by_nickname')` 拿邮箱，再 `signInWithPassword` | `src/store/authStore.ts` L399–L414 |
| 2 | 该 RPC 走 anon key、在**登录前**调用，函数为 `SECURITY DEFINER`，绕过 RLS | `profiles_table_setup.sql` L29–L38 |
| 3 | 昵称查不到直接提示「该昵称未注册，请检查昵称或使用邮箱登录」→ 存在性预言机 | `src/store/authStore.ts` L402–L406 |
| 4 | `findEmailByNickname` 是 `AuthState` 的**公开 API 且返回邮箱** | `src/store/authStore.ts` L26、L129–L149 |
| 5 | 登录成功后 `saveRememberEmail(email)` 写入 `localStorage.hngk_remember_email` | `src/store/authStore.ts` L442–L446 |
| 6 | 登录页输入框文案为「邮箱或昵称」，`AuthPage` 另有**前端图形验证码**（非安全控制） | `src/pages/AuthPage.tsx` L316–L338、L134–L147、L71–L78 |
| 7 | 前端全仓无 `functions.invoke`；`send-otp` 无任何调用点（死代码） | `grep -rn "functions.invoke\|sendOtp" src/` |
| 8 | `send-otp` 未处理 CORS/OPTIONS，非 POST 一律 405 | `supabase/functions/send-otp/index.ts` L6–L9 |
| 9 | `3c50058` 新增 `public.resolve_email_by_nickname(text)`，`SECURITY DEFINER` + `SET search_path = public, pg_temp`，执行权仅 `service_role` | `3c50058.diff` L49–L82 |
| 10 | `3c50058` 两个子查询均无 `ORDER BY`；验证块只查函数自身权限 | `3c50058.diff` L56–L73、L88–L100 |
| 11 | 迁移文件名/注释写死 `nickname_otp_lookup` / `send-otp`，与 B1 的 `nickname-login` 不符 | `3c50058.diff` L13、L77 |
| 12 | `origin/main` = `ca4b714`；`fix/p2-nickname-otp` = `c28af01`（已推送）；本迁移**未合入 main、未在任何环境执行** | `branch-info.txt` |

---

# 一、B1 接口契约

## 1.1 端点与部署形态

| 项 | 约定 |
|---|---|
| 函数名 | `nickname-login` |
| 路径 | `POST {SUPABASE_URL}/functions/v1/nickname-login` |
| 部署目录 | `supabase/functions/nickname-login/`（`index.ts`、`config.ts`、`rateLimit.ts`、`http.ts`） |
| 网关鉴权 | `verify_jwt = false`（登录前无 session，`functions.invoke` 不会带 `Authorization`；开启会在网关直接 401）。安全性由 §1.7 限频 + §1.8 Origin 白名单 + 服务端密码校验承担，`apikey` 不视为保密凭据 |
| 服务端密钥 | 仅 `SUPABASE_SERVICE_ROLE_KEY`（用于 `resolve_email_by_nickname` RPC 与限频表读写）与 `SUPABASE_ANON_KEY`（用于调用 GoTrue 密码授权，**不**用 service_role 伪造用户） |
| 幂等性 | 无副作用可重放；每次请求独立计数 |
| 传输 | 仅 HTTPS；`Cache-Control: no-store` |

## 1.2 请求体

```jsonc
POST /functions/v1/nickname-login
Content-Type: application/json

{ "nickname": "小明", "password": "Passw0rd" }
```

| 字段 | 类型 | 必填 | 规则 |
|---|---|---|---|
| `nickname` | string | 是 | `trim()` 后长度 2–20；禁止 C0 控制字符（`< 0x20`）与 `DEL(0x7f)`；与注册校验、`profiles.nickname` 语义一致 |
| `password` | string | 是 | 非空即可；长度上限 128（超限按 `INVALID_BODY` 处理，不单独区分，避免泄漏密码策略细节） |

- 请求体上限 4 KiB；`Content-Type` 必须是 `application/json`。
- 请求体中的 `email`、`code` 等字段**一律忽略**（不参与任何逻辑，也不进入日志）。
- 服务端不使用 `nickname` 做字符串拼接查询；只经参数化的 `rpc('resolve_email_by_nickname', { p_nickname })`。

## 1.3 成功响应（HTTP 200）

```jsonc
{
  "success": true,
  "data": {
    "access_token": "<JWT>",
    "refresh_token": "<opaque>",
    "expires_in": 3600,
    "token_type": "bearer",
    "user": { "id": "<uuid>", "nickname": "小明" }
  }
}
```

**响应体禁用字段（硬约束）**：`email`、`code`（验证码）、`phone`、`raw_user_meta_data`、任何邮箱片段（含 `user_meta` 里的 `email`）。
DTO 只允许 `id` 与 `nickname`。

> **必须写进评审的一句话**：`access_token` 是 Supabase Auth 签发的 JWT，其载荷按 Supabase 既有语义含**登录者本人**的 `email` claim。这属于本人凭据，不是「向调用方泄露他人邮箱」。契约口径为「响应 **JSON 字段**不含邮箱与验证码」，不对 JWT 载荷另行裁剪（也无法裁剪，否则 session 失效）。
> 客户端 `User.email` 由 `setSession` 后的本地 session 填充（见 §1.11），不来自本函数响应体。

响应头：`Content-Type: application/json; charset=utf-8`、`Cache-Control: no-store`、`X-Request-Id: <uuid>`。

## 1.4 失败响应封套

```jsonc
{ "success": false, "code": "AUTH_FAILED", "error": "昵称或密码错误" }
```

- `code` 为稳定机器码（客户端按它映射文案）；`error` 为中文直显文案（前端兜底）。
- 429 额外带 `retry_after`（秒，整数），并同时设置 `Retry-After` 响应头，两者数值一致。
- 任何失败响应**不得**包含堆栈、SQL、表名、GoTrue 原始错误串、邮箱、验证码。
- **登录失败统一文案**：`AUTH_FAILED` / 「昵称或密码错误」——昵称不存在、密码错误、账号禁用、邮箱未验证**必须完全同码同文案同状态码**，否则仍是枚举预言机。

## 1.5 完整错误码表

| HTTP | `code` | 中文文案（`error`） | 触发条件 |
|---|---|---|---|
| 204 | —（无响应体） | — | `OPTIONS` 预检，见 §1.8 |
| 400 | `INVALID_BODY` | 请求参数有误 | 非 JSON / body 非对象 / 缺 `nickname` 或 `password` / `password` 非字符串或空串 / `password` 长度 > 128 |
| 400 | `INVALID_NICKNAME_FORMAT` | 昵称长度2-20个字符 | `trim()` 后长度 ∉ [2,20]，或含 C0/DEL 控制字符 |
| 401 | `AUTH_FAILED` | 昵称或密码错误 | ①昵称解析结果为 `NULL`；②GoTrue 返回 `invalid_grant` / `invalid_credentials`；③GoTrue 返回「Email not confirmed」「User is banned」；④GoTrue 返回 401 |
| 403 | `FORBIDDEN_ORIGIN` | 非法请求来源 | `Origin` 头存在且不在白名单（§1.8） |
| 405 | `METHOD_NOT_ALLOWED` | 方法不允许 | 方法非 `POST` / `OPTIONS` |
| 413 | `PAYLOAD_TOO_LARGE` | 请求参数有误 | `Content-Length > 4096` 或解析后 JSON 字符串 > 4 KiB |
| 415 | `UNSUPPORTED_MEDIA_TYPE` | 请求参数有误 | `Content-Type` 不含 `application/json` |
| 429 | `RATE_LIMITED` | 请求过于频繁，请稍后再试 | 命中 §1.7 任一窗口；带 `Retry-After` |
| 500 | `INTERNAL` | 服务器繁忙，请稍后再试 | 未捕获异常；限频存储不可用（**fail-closed**）；请求 ID 生成失败 |
| 502 | `UPSTREAM_ERROR` | 登录服务暂不可用，请稍后再试 | GoTrue 5xx / 网络错误 / 响应非 JSON |
| 503 | `NICKNAME_LOGIN_DISABLED` | 昵称登录暂不可用，请使用邮箱登录 | 服务端回滚开关 `NICKNAME_LOGIN_MODE=legacy`（§1.10） |

不设的码（刻意）：`404 USER_NOT_FOUND`、`409 NICKNAME_NOT_REGISTERED`、`401 INVALID_PASSWORD` —— 任何形态都会恢复枚举能力。
「邮箱未验证」与「账号禁用」不单独出码：客户端无法区分，服务端只在日志里以 `outcome=auth_failed` + `gotrue_code` 记录真实原因。

## 1.6 未知昵称的时延均衡

**目标**：使「昵称不存在」与「昵称存在但密码错」的端到端时延差 < 100 ms，且不受负载/计划变化影响。

### 策略 A（默认，确定性最强）：固定延迟下限

| 项 | 值 |
|---|---|
| 常量 | `AUTH_FAILED_FLOOR_MS = 400` |
| 计量起点 `t0` | `handler()` 第一行（`req.method` 判定之后、读 body **之前**），保证包含 body 解析与限频查询 |
| 作用范围 | 所有 `AUTH_FAILED` 分支；**不**作用于 `RATE_LIMITED` / 参数错误 / 成功 |
| 实现位置 | `supabase/functions/nickname-login/index.ts`，`handleLoginNickname()` 内统一出口 `async function failAuth(t0, origin)`；常量放 `supabase/functions/nickname-login/config.ts` |
| 实现方式 | `const rest = AUTH_FAILED_FLOOR_MS - (performance.now() - t0); if (rest > 0) await new Promise(r => setTimeout(r, rest));` 然后返回 401 |
| 校准 | 上线前用 20 组对照请求测 p50/p95：以「真实密码校验 p95 + 50 ms」与 400 ms 取**较大值**回填常量；差额必须 < 100 ms |

### 策略 B（可选，等价假查询）：仅在 A 实测抖动 > 100 ms 时启用

- 昵称解析为 `NULL` 时，不直接返回，而是对**占位邮箱**（`deleted-user-<sha256前16位>@invalid.local`）执行一次与真实登录同形态的 GoTrue 密码授权 `POST /auth/v1/token?grant_type=password`，丢弃响应，再返回 401。
- 位置：同一 `failAuth()` 之前的 `resolveOrDummyVerify()`；常量 `USE_DUMMY_VERIFY = false` 默认关闭。
- 代价（须写进评审）：GoTrue 侧会多一条失败记录并计入其 IP 维度限频；占位邮箱不落库、不可登录。

两条策略**只允许存在一条为真**，否则两类失败的时延分布会分叉。

## 1.7 限频

### 键与窗口

| 维度 | 桶键（存储为哈希） | 窗口 / 上限 | 计数口径 |
|---|---|---|---|
| 昵称 + IP（主防线） | `nl:np:<sha256(nickname + "|" + ip)>` | 5 次 / 5 min；10 次 / 30 min | 仅失败 |
| 昵称（挡分布式对单账号撞库） | `nl:n:<sha256(nickname)>` | 10 次 / 1 h；30 次 / 24 h | 仅失败 |
| IP（挡广撒网，阈值放宽防 NAT 误伤） | `nl:ip:<sha256(ip)>` | 30 次 / 10 min | 全部（含成功） |

- `ip` 取 `x-forwarded-for` 第一个值并 `trim()`；为空/非法则退化为 `nl:ip:unknown`（仍能挡昵称维度）。
- 存储键一律哈希，**不落明文昵称/IP**（与 §1.9 一致）。
- 失败即计数：`auth_failed` 三种起因（昵称不存在 / 密码错 / 上游拒绝）同等计数，避免通过配额消耗速率反推昵称是否存在。
- 成功只写 IP 桶，不写昵称桶，避免正常用户反复登录被锁。
- `Retry-After` 计算：命中窗口 W 时取该窗口内最早一条记录 `oldest`，`retry = ceil((W.ms - (now - oldest)) / 1000)`，钳制到 `[1, 3600]`；同时写响应头与 `retry_after` 字段。
- 判定顺序：**先限频，再做任何昵称解析**（否则「已被限频」与「昵称不存在」的响应差异会成为侧信道）。
- 存储不可用 → `500 INTERNAL`（fail-closed）。理由：这是密码校验入口，失去限频等价于开放撞库；可用性优先的做法（放行）会把 P2 又开回来。需配一条告警。
- 存储：新表 `public.auth_login_attempts(id bigserial, bucket_hash text, outcome text, created_at timestamptz)` + `(bucket_hash, created_at desc)` 索引，启用 RLS 且**不建任何策略**（仅 service_role 可达）；保留 7 天，按 5% 采样惰性清理或 `pg_cron`。
- 实现位置：`supabase/functions/nickname-login/rateLimit.ts` 的 `checkLoginRateLimit()` / `recordLoginAttempt()`，在 `handleLoginNickname()` 的参数校验之后、RPC 解析之前调用（参数错误不消耗配额，也不泄漏任何存在性信息）。

## 1.8 CORS 白名单与 OPTIONS

| 项 | 约定 |
|---|---|
| 白名单来源 | 环境变量 `ALLOWED_ORIGINS`（逗号分隔，**精确匹配**，含协议，不带路径/末尾斜杠） |
| 默认值（生产） | `https://hiwebtop2026.github.io`（`vite base='/HNGK2026/'` 只影响路径，不影响 Origin） |
| 默认值（开发） | `http://localhost:5173`、`http://127.0.0.1:5173` |
| 匹配方式 | `origin && ALLOWED_ORIGINS.includes(origin)` 才回填 `Access-Control-Allow-Origin: <origin>`；**禁止**反射任意 Origin，**禁止** `*`（后续若带 cookie 会失效且放大风险） |
| 无 `Origin` 头 | 放行（curl/服务端调用），但**不下发**任何 `Access-Control-Allow-*` 头 |
| `OPTIONS` | `204`，空响应体，头：`Access-Control-Allow-Origin`（命中白名单时）、`Vary: Origin`、`Access-Control-Allow-Methods: POST, OPTIONS`、`Access-Control-Allow-Headers: authorization, x-client-info, apikey, content-type`、`Access-Control-Max-Age: 600` |
| `OPTIONS` 不计费 | 不读 body、不查限频、不解析昵称 |
| 所有响应 | 一律带 `Vary: Origin`（含 204/4xx/5xx），否则 CDN 可能把 A 站点的 ACAO 回给 B 站点 |

> CORS 是浏览器语义下的**能力限制**，不是鉴权边界：curl 与任何非浏览器客户端不受其约束。真正的控制是 §1.7 限频与服务端密码校验。

## 1.9 日志脱敏规则

| 类别 | 字段 |
|---|---|
| **可记录** | `request_id`（uuid）、`ts`（ISO8601）、`outcome`（`ok` / `auth_failed` / `rate_limited` / `bad_request` / `upstream_error` / `internal`）、`http_status`、`code`、`nickname_hash`（`sha256(nickname)` 前 16 位十六进制）、`ip_hash`（同上）、`origin_host`（只记 host，不记完整 URL）、`latency_ms`、`gotrue_code`（如 `invalid_grant`）、`user_id`（仅成功时）、`rate_limit_bucket`（哈希前缀，便于排查） |
| **禁止记录** | 明文 `password`、任何长度/字符集片段；`code`（验证码）与 `auth_otps` 行内容；明文或部分邮箱（含 `@` 前后缀）、`access_token` / `refresh_token` / `apikey` / `Authorization` 头；完整请求体与响应体；GoTrue 的 `msg` / `error_description`（可能回显邮箱）；`profiles` 行快照 |
| 实现位置 | `supabase/functions/nickname-login/http.ts` 的 `logEvent()`（唯一出口），禁止在业务分支里直接 `console.*` |
| 兜底 | 顶层 `catch` 只记 `error.name` + 内部错误码，绝不 `console.error(error)` 直接打印对象（其 message 可能含上游返回的请求体） |
| 保留期 | 30 天；与 §1.7 的 7 天限频记录分离 |

## 1.10 回滚开关与旧 RPC 撤权时点

### 双开关（互为备份）

| 开关 | 位置 | 取值 | 效果 | 生效时间 |
|---|---|---|---|---|
| A（服务端，快） | Edge Function secret `NICKNAME_LOGIN_MODE` | `edge`（默认）/ `legacy` | `legacy` 时函数在所有校验通过后直接返回 `503 NICKNAME_LOGIN_DISABLED`，不做任何解析、不发任何上游请求；`OPTIONS` 不受影响 | 更新 secret 后需重新部署该函数（`supabase functions deploy nickname-login`）；部署完成即对新实例生效，已热实例最迟在实例回收后切换。**契约约束：实测生效 ≤ 10 分钟**，超出则改用开关 B |
| B（客户端，稳） | Vite 构建变量 `VITE_NICKNAME_LOGIN_MODE` | `edge`（默认）/ `legacy` | 昵称分支直接走旧路径（`get_email_by_nickname` + `signInWithPassword`） | 需重新构建 + 发布 gh-pages；以新 `dist` 生效为起点，因 SPA 驻留与 CDN 缓存，旧/新 bundle 会并存一段时间 |

- 两级联动：客户端收到 `NICKNAME_LOGIN_DISABLED` 且自身 `NICKNAME_LOGIN_MODE !== 'legacy'` 时，**自动降级**到旧路径重试一次（同一次用户点击内完成，无需刷新）。
- 回滚是「恢复旧路径」，因此**撤权必须晚于回滚能力下线**：只要还保留回滚开关，旧 RPC 的 anon 执行权就必须保留。

### 旧 RPC 撤权时点（硬约束）

1. **T0** = 前端切 EF 的版本发布成功（`origin/main` 含 `authStore` 改造，Pages 部署完成）。
2. **观察期 ≥ 7 天**，且同时满足：
   - PostgREST 日志中 `rpc/get_email_by_nickname` 的调用量为 0（或仅剩内部只读探测，需逐条确认来源）；
   - 昵称登录成功率与 T0 前 7 天基线差 ≤ 0.5 个百分点；
   - 旧 bundle 的登录请求占比 < 0.5%。
3. 满足后执行撤权迁移（新建文件，**本次不落地**）：
   `supabase/migrations/2026122xxxxx_revoke_nickname_lookup_anon.sql`
   ```sql
   -- 语义：昵称解析已完全下沉到 Edge Function nickname-login
   revoke all on function public.get_email_by_nickname(text) from public;
   revoke all on function public.get_email_by_nickname(text) from anon, authenticated;
   grant execute on function public.get_email_by_nickname(text) to service_role;
   ```
4. 撤权后再观察一个发布周期，才允许 `DROP FUNCTION public.get_email_by_nickname(text)`（可选，独立迁移）。
5. 撤权后旧页面昵称登录必然失败 → 登录页需常驻「使用邮箱登录」提示（`AuthPage.tsx` L338 已有「支持使用邮箱登录」，语义需从「支持」改为「可用」）。
6. 内部建议上限：撤权不得晚于 T0 + 30 天（超期需架构师书面延期，因为窗口期每晚一天就多一天匿名枚举面）。

## 1.11 客户端接入点

### 1.11.1 `authStore.login` 昵称分支

现分支（`src/store/authStore.ts` L399–L408）改为：

```ts
// 示意（B1 实施阶段写入，本次不改代码）
let email: string | null = null;

if (isEmail(identifier)) {
  email = identifier;                       // 邮箱分支完全不变
} else {
  const nickname = identifier.trim();
  if (nickname.length < 2 || nickname.length > 20) {
    set({ isLoading: false, error: '昵称长度2-20个字符' });
    return false;
  }
  if (NICKNAME_LOGIN_MODE === 'legacy') return loginViaLegacyRpc(nickname, password);

  try {
    const res = await invokeNicknameLogin(nickname, password);
    const { error: sessionError } = await supabase!.auth.setSession({
      access_token: res.data.access_token,
      refresh_token: res.data.refresh_token,
    });
    if (sessionError) {
      set({ isLoading: false, error: '登录失败，请稍后重试' });
      return false;
    }
    const { data: { session } } = await supabase!.auth.getSession();
    const user: User = {
      id: res.data.user.id,
      email: session?.user.email ?? '',                    // 只取自本地 session，不取自 EF 响应体
      nickname: res.data.user.nickname,
      registeredAt: session?.user.created_at ?? new Date().toISOString(),
    };
    // usage_logs 埋点沿用：email 用 session?.user.email ?? ''
    // 关键：昵称分支不调用 saveRememberEmail（客户端没有邮箱，且不能把昵称写进邮箱缓存）
    set({ isLoading: false, isAuthenticated: true, user, error: null });
    return true;
  } catch (err) {
    if ((err as { code?: string }).code === 'NICKNAME_LOGIN_DISABLED') {
      return loginViaLegacyRpc(nickname, password);
    }
    set({ isLoading: false, error: mapLoginError((err as { code?: string }).code) });
    return false;
  }
}
```

`invokeNicknameLogin` 的取值方式（supabase-js v2 的重要细节）：非 2xx 时 `data === null`，错误体在 `error.context`（`Response`），必须再 `json()` 一次才能拿到 `code`：

```ts
async function invokeNicknameLogin(nickname: string, password: string) {
  const { data, error } = await supabase!.functions.invoke('nickname-login', {
    body: { nickname, password },
  });
  if (error) {
    let payload: { code?: string; error?: string; retry_after?: number } = {};
    try { payload = (await (error as { context?: Response }).context?.json()) ?? {}; } catch { /* 保持空对象 */ }
    throw Object.assign(new Error(payload.error ?? 'NICKNAME_LOGIN_FAILED'), {
      code: payload.code ?? 'UPSTREAM_ERROR',
      retryAfter: payload.retry_after,
    });
  }
  return data as { success: true; data: {
    access_token: string; refresh_token: string; expires_in: number;
    token_type: string; user: { id: string; nickname: string };
  } };
}
```

### 1.11.2 `setSession`

- 入参只允许 `{ access_token, refresh_token }`；`expires_at` 由 SDK 依据 JWT `exp` 计算，不传。
- 调用后必须校验 `error`；成功后用 `getSession()` 回读，不信任本地拼装。
- `setSession` 会触发 `onAuthStateChange('SIGNED_IN')`，`isLoading` 只能置一次 `false`，避免与 `checkAuth` 竞态。
- `checkAuth()`（L493–L518）无需改动：它读的是同一个持久化 session。

### 1.11.3 失败处理

- `mapLoginError(code)` 优先按 `code` 映射，字符串匹配仅作兜底：

| `code` | 文案 |
|---|---|
| `AUTH_FAILED` | 昵称或密码错误 |
| `RATE_LIMITED` | 请求过于频繁，请稍后再试（有 `retryAfter` 时按钮倒计时） |
| `INVALID_NICKNAME_FORMAT` | 昵称长度2-20个字符 |
| `INVALID_BODY` / `PAYLOAD_TOO_LARGE` / `UNSUPPORTED_MEDIA_TYPE` | 请求参数有误 |
| `UPSTREAM_ERROR` / `INTERNAL` | 服务器繁忙，请稍后再试 |
| `NICKNAME_LOGIN_DISABLED` | 不展示，直接降级旧路径 |
| 其他 | 登录失败，请稍后重试 |

- 邮箱分支的 `translateSupabaseError`（L43–L81）保留；新增 `code` 分支时注意 `'Invalid login credentials'` 现有文案「账号或密码错误」与 B1 的「昵称或密码错误」不一致，需统一为后者（或按分支区分，但不得出现「该昵称未注册」）。
- 网络异常：沿用 L454–L460 的 `网络异常，请检查网络后重试`。

## 1.12 与现有实现的分歧点（B1 必须同批改，否则契约不成立）

| # | 位置 | 现状 | B1 要求 |
|---|---|---|---|
| 1 | `src/store/authStore.ts` L402–L406 | 昵称查不到提示「该昵称未注册，请检查昵称或使用邮箱登录」 | 删除；统一「昵称或密码错误」 |
| 2 | `src/store/authStore.ts` L26、L129–L149 | `findEmailByNickname` 是公开 API 且返回邮箱 | 从 `AuthState` 移除；降级为模块私有 `legacyLookupEmailByNickname()`，仅开关 B 为 `legacy` 时可达 |
| 3 | `src/store/authStore.ts` L411–L446 | 昵称分支先 RPC 再 `signInWithPassword`，成功后写 `rememberEmail` | 改 `functions.invoke` + `setSession`；昵称分支**不写不清理** `rememberEmail`（`email` 在昵称分支无值，写 `undefined` 会污染缓存） |
| 4 | `src/store/authStore.ts` L43–L81 | 按字符串匹配错误 | 增加 `code` 优先映射，字符串兜底 |
| 5 | `src/pages/AuthPage.tsx` L80–L84 | `rememberEmail` 预填到「邮箱或昵称」输入框；L142 `validateCaptcha` 在调用前 | 不改代码即可兼容；但需确认「预填的邮箱」不会被误当成昵称（含 `@` 走邮箱分支，正确）。前端图形验证码仅 UI 层，安全控制是 §1.7 限频 |
| 6 | `src/store/authStore.test.ts` | `supabase` mock 为 `null`，昵称分支零覆盖 | 新增用例文件，mock 出 `functions.invoke` 与 `auth.setSession`，覆盖 401 / 429 / 成功 / `NICKNAME_LOGIN_DISABLED` 四条路径 |
| 7 | `src/vite-env.d.ts` | 无 `VITE_NICKNAME_LOGIN_MODE` 声明 | 补 `ImportMetaEnv` 声明，避免 `tsc -b` 报错 |
| 8 | `src/utils/inputSanitizer.ts` | 现登录流程未对 identifier 做统一清洗 | 昵称分支以 `trim()` + 长度校验为准，不引入新的清洗规则，避免与 EF 的 `normalizeNickname` 语义分叉 |

---

# 二、`3c50058` 的三处修正清单

> 全部为**对 `supabase/migrations/20261216000000_nickname_otp_lookup.sql` 的补丁**，B1 开工前完成。
> 分支 `fix/p2-nickname-otp` 已推送（`origin` = `c28af01`），因此建议**新增一个修正提交**而不是 rebase/force-push；`3c50058.diff` 保留作为评审取证。

## 2.1 修正一：两个子查询补确定性排序

**问题**：两处 `SELECT ... LIMIT 1` 均无 `ORDER BY`。第一处虽有 `profiles.nickname` 的 UNIQUE 约束兜底，但约束一旦被历史脚本或线上手工操作移除、或出现跨大小写/空白的历史脏数据，结果即不确定；第二处（`auth.users.raw_user_meta_data->>'nickname'`）**完全无唯一性**，同一昵称可能对应多个账号。`LIMIT 1` 无排序时结果取决于扫描计划与并行度，同一昵称可能在不同时刻解析到不同账号 → 表现为「偶发 AUTH_FAILED」或更糟的「偶发登录到他人账号」。

**改法（逐语句）**：把 `LANGUAGE sql` 函数体整体替换为：

```sql
AS $$
  SELECT COALESCE(
    (
      SELECT u.email
      FROM public.profiles p
      JOIN auth.users u ON u.id = p.id
      WHERE p.nickname = btrim(p_nickname)
      ORDER BY u.created_at, u.id
      LIMIT 1
    ),
    (
      SELECT u.email
      FROM auth.users u
      WHERE u.raw_user_meta_data->>'nickname' = btrim(p_nickname)
      ORDER BY u.created_at, u.id
      LIMIT 1
    )
  );
$$;
```

**语义声明（需架构师确认）**：升序 = **最早注册的账号优先**。`auth.users.id` 作为第二排序键，保证 `created_at` 相同（批量导入/同秒注册）时仍确定。若产品要求「最新账号优先」，改为 `ORDER BY u.created_at DESC, u.id`，但两处必须同步，且要在函数注释里写明。

**验收**：同一昵称连续调用 20 次结果完全一致；`EXPLAIN (ANALYZE, COSTS OFF)` 中出现 `Sort` 或 `Incremental Sort` 且 `Sort Key: u.created_at, u.id`。

## 2.2 修正二：验证块补 owner 与表级 SELECT 权限

**问题**：`SECURITY DEFINER` 函数以 **owner** 身份执行，能否读到 `auth.users` / `public.profiles` 取决于 owner 是否持有表 `SELECT` 权限、以及 RLS 是否会把 owner 挡住。现有验证只查了函数自身的 `EXECUTE` 权限（`3c50058.diff` L88–L100），无法发现下列两类上线即失效的情形：

1. **owner 有权限但被 RLS 过滤**：`public.profiles` 已启用 RLS，策略只对 `authenticated` 开放「本人行」（`20261215000000_rls_single_source.sql` L100–L113）。若函数 owner 恰好是 `authenticated` / `anon` 这类非表 owner 角色，`SECURITY DEFINER` 仍会走 RLS → 子查询**静默返回 0 行**，`COALESCE` 退到第二个子查询；若 `auth.users` 也读不到，则函数恒返回 `NULL`。外部表现是「所有昵称都提示昵称或密码错误」，且**没有任何报错**，排障成本极高。
2. **owner 无表权限**：`auth.users` 的 `SELECT` 通常只授给 `postgres` / `supabase_auth_admin` / `service_role`。若迁移被执行角色创建为 `supabase_admin`，可能与表 owner 不一致，调用时直接 `42501 permission denied for table users`。
3. **表 owner 自身也可能被 RLS 约束**：PG15+ 支持 `ALTER TABLE ... FORCE ROW LEVEL SECURITY`，此时连表 owner 也受策略限制。因此必须同时核对 `relforcerowsecurity`，不能只看 owner 身份。

**改法（逐语句）**：把迁移末尾的第二段验证 `SELECT`（原 `3c50058.diff` L94–L100）替换为：

```sql
-- 期望：
--   function_settings 含 search_path=public, pg_temp
--   function_owner = profiles_table_owner（通常为 postgres）
--   owner_can_select_auth_users = true
--   owner_can_select_profiles = true
--   profiles_force_rls = false
--   anon_can_execute / authenticated_can_execute = false
--   service_role_can_execute = true
SELECT
  p.prosecdef                                            AS security_definer,
  p.proconfig                                            AS function_settings,
  pg_get_userbyid(p.proowner)                            AS function_owner,
  has_table_privilege(pg_get_userbyid(p.proowner), 'auth.users', 'SELECT')
                                                         AS owner_can_select_auth_users,
  has_table_privilege(pg_get_userbyid(p.proowner), 'public.profiles', 'SELECT')
                                                         AS owner_can_select_profiles,
  (
    SELECT pg_get_userbyid(c.relowner)
    FROM pg_class c
    JOIN pg_namespace n2 ON n2.oid = c.relnamespace
    WHERE n2.nspname = 'public' AND c.relname = 'profiles'
  )                                                      AS profiles_table_owner,
  (
    SELECT c.relforcerowsecurity
    FROM pg_class c
    JOIN pg_namespace n2 ON n2.oid = c.relnamespace
    WHERE n2.nspname = 'public' AND c.relname = 'profiles'
  )                                                      AS profiles_force_rls
FROM pg_proc p
JOIN pg_namespace n ON n.oid = p.pronamespace
WHERE n.nspname = 'public'
  AND p.proname = 'resolve_email_by_nickname';
```

**判读规则（写进迁移注释）**：

- `function_owner <> profiles_table_owner` → **禁止上线**：先统一函数 owner（迁移以表 owner 身份执行），或改为 `SECURITY INVOKER` + 显式授权；不得用「`has_table_privilege` 为 true」当作可以上线的证据（超级用户恒为 true）。
- `owner_can_select_auth_users = false` → 调用必报 `42501`（不是空结果），表现为 EF 返回 `500 INTERNAL`，属硬失败。
- `owner_can_select_profiles = false` 或 `profiles_force_rls = true` → 调用返回空结果（软失败），**最危险**：昵称登录 100% 失败但不报错。此时必须在迁移里显式 `GRANT SELECT ON public.profiles TO <owner>` 并确认未 `FORCE RLS`，或在函数体内改为 `public.profiles` 之外的可靠来源。
- 该组检查为**只读**，不改动任何对象；建议在 S0 取证阶段对**线上**再跑一次，把实际 owner 回填到评审记录。

**补充（同一验证块必须先通过）**：现有第一段函数权限断言（`3c50058.diff` L88–L91）保留不动。

## 2.3 修正三：迁移文件名与注释改为通用命名

**问题**：文件名 `20261216000000_nickname_otp_lookup.sql` 与注释里的 `send-otp` 把迁移绑死在一条**未接线的死代码**上；B1 的实际消费方是 `nickname-login`，`send-otp` 保持不动。命名耦合会让后续维护者误以为「部署 send-otp 才有意义」，并在 revert `c28af01` 后产生「迁移对应代码已不存在」的错误认知。

**改法（逐语句）**：

1. 文件重命名（迁移未在任何环境执行，先确认再改名）：
   ```bash
   # 前置断言：期望返回 0 行，否则说明该迁移已被应用，改名会让 db push 重新执行
   select version from supabase_migrations.schema_migrations
   where version = '20261216000000';

   git mv supabase/migrations/20261216000000_nickname_otp_lookup.sql \
          supabase/migrations/20261216000000_nickname_lookup.sql
   ```
   时间戳保持不变（仍早于后续 `20261216*` 迁移，满足 `db push` 单调递增）。函数名 `resolve_email_by_nickname` **不改**（已被评审与 B1 契约引用）。

2. 头部注释第 3 行（`3c50058.diff` L4）：
   - 原：`-- P2 登录链路安全修复 · 步骤 1/3：昵称 → 邮箱 服务端查询函数`
   - 改：`-- P2 登录链路安全修复 · nickname_lookup：昵称 → 邮箱 服务端查询函数`

3. 背景段（`3c50058.diff` L5–L6）：
   - 原：`-- 背景：客户端不再获取、也不再传递邮箱。验证码改由 Edge Function send-otp 按「昵称」在服务端解析出邮箱后发送，客户端全程接触不到邮箱。`
   - 改：
     ```sql
     -- 背景：客户端不再获取、也不再传递邮箱。邮箱解析只在服务端发生，由
     --   Edge Function nickname-login（昵称 + 密码登录）调用本函数完成；
     --   send-otp 保持现状（未接线的死代码），不在本改造范围内，也不得
     --   引用本函数的「唯一消费方」身份。
     ```

4. 部署顺序段（`3c50058.diff` L41–L46）中的「待第 3 步客户端改造合并」：
   - 改：`--   待 B1 客户端切换（昵称登录改走 Edge Function nickname-login）合并、前端不再调用后，再新增一个"收缩"迁移把它的 anon / authenticated 执行权收回。`

5. `COMMENT ON FUNCTION`（`3c50058.diff` L76–L77）：
   - 原：`IS 'P2 登录链路：仅供 service_role（Edge Function send-otp）按昵称解析邮箱，禁止客户端调用'`
   - 改：`IS 'P2 登录链路：仅供 service_role（Edge Function nickname-login）按昵称解析邮箱，禁止客户端调用'`

6. 安全要点段补一句反枚举口径（与 §1.5 对齐，避免后续维护者把「昵称不存在」改成显式报错）：
   ```sql
   --   * 本函数语义是「查不到就返回 NULL」，调用方（nickname-login）必须把
   --     NULL 与密码错误合并为同一个 AUTH_FAILED 响应，禁止向客户端区分。
   ```

7. 若同时落入 §2.1 / §2.2 的改动，建议**一个提交**完成三处修正，提交信息：
   `fix(db): 修正 nickname_lookup 迁移的排序确定性、owner 验证与通用命名`

---

# 三、验收与回归清单（B1 合并前必须全绿）

| # | 场景 | 期望 |
|---|---|---|
| 1 | 昵称存在 + 密码正确 | 200；响应体无 `email` / `code`；客户端登录成功、`checkAuth` 仍为已登录 |
| 2 | 昵称不存在 | 401 `AUTH_FAILED`「昵称或密码错误」，与 #3 **同状态码/同文案/同字段集** |
| 3 | 昵称存在 + 密码错 | 同 #2 |
| 4 | 时延对照 | #2 与 #3 各 20 次，p50/p95 差 < 100 ms |
| 5 | 枚举探测 | 连续 20 个不存在昵称：第 6 次起 429（5/5min 窗口），`Retry-After` ∈ [1, 300] |
| 6 | 成功不消耗昵称配额 | 同一账号连续 5 次成功登录不被锁 |
| 7 | `OPTIONS` | 204、空体、含 `Access-Control-Max-Age`、`Vary: Origin` |
| 8 | 非白名单 Origin | 403 `FORBIDDEN_ORIGIN`，且响应**无** ACAO 头 |
| 9 | 无 Origin（curl） | 正常返回，无 ACAO 头 |
| 10 | 非 JSON / 缺字段 | 400 `INVALID_BODY`，不泄漏内部结构 |
| 11 | 回滚开关 A | `NICKNAME_LOGIN_MODE=legacy` → 503 `NICKNAME_LOGIN_DISABLED`，客户端自动降级旧 RPC 并登录成功 |
| 12 | 回滚开关 B | `VITE_NICKNAME_LOGIN_MODE=legacy` 构建 → 全程不请求 `nickname-login` |
| 13 | 日志抽查 | 24h 日志中 `password` / `code` / 邮箱 / token 命中数为 0 |
| 14 | 迁移断言 | §2.2 的 `function_owner = profiles_table_owner`、两个 `owner_can_select_* = true`、`profiles_force_rls = false`、`anon/authenticated_can_execute = false`、`service_role_can_execute = true` |
| 15 | 确定性 | 同一昵称 20 次解析结果一致 |
| 16 | 撤权前兼容 | 撤权迁移执行后，`curl POST /rest/v1/rpc/get_email_by_nickname` 返回 401/403 |
| 17 | 工程门禁 | `npm run test` / `npm run build` / `npm run lint` 全绿（含新增 `authStore` 昵称分支用例） |

---

# 四、已知观察（不在本次修正范围，仅登记）

1. `3c50058` 的兜底子查询 `raw_user_meta_data->>'nickname' = btrim(p_nickname)` 无表达式索引，`auth.users` 规模增长后为顺序扫描；若昵称登录 QPS 上升，需评估在 `auth.users` 上建表达式索引（Supabase 托管环境对 `auth` schema 的 DDL 有约束，须单独评审）。
2. 函数返回 `text` 而非 `(uuid, email)`，调用方拿到邮箱后无法核对该邮箱属于哪个 `user.id`；B1 的 session 由 GoTrue 再签发，身份以 GoTrue 为准，当前不构成问题，但后续若要做「解析即绑定」需改返回结构。
3. `c28af01` 的 `send-otp` 改造（昵称解析、`crypto.getRandomValues`、`escapeHtml`、`normalizeNickname` 与单测）在 revert 前，其纯函数部分（`nickname.ts`）可评估是否迁到 `nickname-login` 复用；`normalizeNickname` 的规则与 §1.2 完全一致，建议复用而不是重写。

---

## 附录 A：本文档的证据索引

| 主题 | 位置 |
|---|---|
| 现有昵称登录两步链路 | `src/store/authStore.ts` L381–L461（尤其 L399–L446） |
| 公开返回邮箱的 API | `src/store/authStore.ts` L26、L129–L149 |
| 登录页输入与前端验证码 | `src/pages/AuthPage.tsx` L80–L84、L134–L147、L316–L338 |
| 错误文案翻译 | `src/store/authStore.ts` L43–L81 |
| 旧 RPC 定义（无 search_path） | `profiles_table_setup.sql` L29–L38 |
| RLS 单一真源（profiles 仅 authenticated） | `supabase/migrations/20261215000000_rls_single_source.sql` L100–L113 |
| 已签迁移 | `3c50058.diff`（`supabase/migrations/20261216000000_nickname_otp_lookup.sql`） |
| 待 revert 的 EF 改造 | `c28af01.diff`（`send-otp/{index.ts,nickname.ts,config.json}`、`tests/sendOtpNickname.test.ts`） |
| 分支与提交关系 | `branch-info.txt`（`origin/main` = `ca4b714`，`origin/fix/p2-nickname-otp` = `c28af01`） |
| 上游安全方案 | `security-plan-p2-p1-2026-12.md` §1.5（M2/M3、错误码、限频表、客户端改造点） |
