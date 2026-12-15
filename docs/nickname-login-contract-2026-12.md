# B1「昵称密码登录」接口契约（v2）

- 文档版本：2026-12-16 / v2
- 状态：**已在 `feature/p2-b1-nickname-login` 实现**（未合并、未部署、未推 main）
- 范围：B1 = 新建 Edge Function `nickname-login`（昵称 + 密码进，session 出）；
  `send-otp` 保持死代码不动；`c28af01` 回退（本分支不含该提交）。
- 上游：v1 契约（2026-12-16）、`3c50058.diff`（已签迁移）、
  《安全修复可评审方案（P2 / P1）》§1.5。
- 硬约束：`service_role` 只出现在 Edge Function（服务端）；客户端只持
  `VITE_SUPABASE_ANON_KEY`；本文不含任何密钥。

## v2 相对 v1 的变更摘要

| # | 变更 | 位置 |
|---|---|---|
| 1 | `supabase/config.toml` 改为**逐函数**声明 `verify_jwt`，仅 `nickname-login` 为 `false`；`apikey` 不作鉴权 | §3 |
| 2 | 迁移新增**重复昵称 fail-closed**：两处来源先计数，`>1` 返回 `NULL` + 一条数据异常日志 | §2.4 |
| 3 | 固定延迟下限改为**校准口径**：50 组对照样本、接近生产负载；明确 floor 只作用于 `AUTH_FAILED` | §1.6 |
| 4 | 旧 RPC 撤权补充**观察期 7 天 + 30 天硬上限 + abuse 立即撤权 + 撤权日期与 owner** | §4 |
| 5 | IP 取信改为**不采信 XFF 首值**：平台头 `cf-connecting-ip` / `x-real-ip` 优先，XFF 只取末项 | §1.7.1 |
| 6 | `auth_login_attempts` 拆成**独立迁移**（RLS 开、零策略、仅 service_role） | §2.5 |
| 7 | 登录成功后**清理 `localStorage.hngk_remember_email`**，`AuthPage` 取消邮箱预填；`user.nickname` 用服务端 canonical 值 | §1.11.4、§1.3 |

---

## 0. 现状核对（改造前基线）

| # | 事实 | 证据 |
|---|---|---|
| 1 | 改造前昵称登录是**两步**：先 `rpc('get_email_by_nickname')` 拿邮箱，再 `signInWithPassword` | `src/store/authStore.ts`（改造前 L399–L414） |
| 2 | 该 RPC 走 anon key、在**登录前**调用，`SECURITY DEFINER`，绕过 RLS | `profiles_table_setup.sql` L29–L38 |
| 3 | 昵称查不到直接提示「该昵称未注册…」→ 存在性预言机 | 改造前 `authStore.ts` L402–L406 |
| 4 | `findEmailByNickname` 是 `AuthState` 的**公开 API 且返回邮箱** | 改造前 `authStore.ts` L26、L129–L149 |
| 5 | 登录成功后 `saveRememberEmail(email)` 写入 `localStorage.hngk_remember_email` | 改造前 `authStore.ts` L442–L446 |
| 6 | 登录页输入框文案「邮箱或昵称」，另有前端图形验证码（非安全控制） | `src/pages/AuthPage.tsx` |
| 7 | 改造前前端全仓无 `functions.invoke`；`send-otp` 无任何调用点（死代码） | `grep -rn "functions.invoke\|sendOtp" src/` |
| 8 | 仓库此前**没有** `supabase/config.toml`，函数 `verify_jwt` 只能靠命令行临时指定 | 仓库根目录 |
| 9 | `3c50058` 新增 `resolve_email_by_nickname(text)`，`SECURITY DEFINER` + 固定 `search_path`，执行权仅 `service_role` | `3c50058.diff` |
| 10 | `3c50058` 两个子查询无 `ORDER BY`；验证块只查函数自身权限 | `3c50058.diff` L56–L73、L88–L100 |
| 11 | `3c50058` 文件名/注释写死 `nickname_otp_lookup` / `send-otp` | `3c50058.diff` L13、L77 |
| 12 | 本分支基点：`main` 实际为 `f29ad05`（含 S1 RLS 归档提交），`ca4b714` 为其祖先；`origin/fix/p2-nickname-otp` = `c28af01` | `git log`、`branch-info.txt` |

> 与 v1 的差异：v1 记录「`origin/main` = `ca4b714`」。实施时 `main` 已前进 6 个提交
> （S1 归档不可执行的 RLS 脚本 + 数据批次口径修复），因此分支从**当前 main 尖端**
> `f29ad05` 拉出，`3c50058` 以 cherry-pick 方式落在此基点上（见 §6 偏离 1）。

---

# 一、B1 接口契约

## 1.1 端点与部署形态

| 项 | 约定 |
|---|---|
| 函数名 | `nickname-login` |
| 路径 | `POST {SUPABASE_URL}/functions/v1/nickname-login` |
| 部署目录 | `supabase/functions/nickname-login/`（`index.ts`、`config.ts`、`rateLimit.ts`、`http.ts`、`smoke_test.ts`） |
| 网关鉴权 | `verify_jwt = false`，**只对本函数**（见 §3）。登录前无 session，`functions.invoke` 不带 `Authorization`；开启会在网关直接 401。安全性由 §1.7 限频 + §1.8 Origin 白名单 + 服务端密码校验承担，`apikey` 不视为保密凭据 |
| 服务端密钥 | 仅 `SUPABASE_SERVICE_ROLE_KEY`（`resolve_email_by_nickname` RPC、限频表、`profiles.nickname` 读取）与 `SUPABASE_ANON_KEY`（调用 GoTrue 密码授权，**不**用 service_role 伪造用户） |
| 依赖 | **零远程 import**（不使用 `@supabase/supabase-js`），全部走 `fetch`，因此 `deno check` 与本地 mock 冒烟可离线执行 |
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
| `nickname` | string | 是 | `trim()` 后长度 2–20；禁止 C0 控制字符（`< 0x20`）与 `DEL(0x7f)` |
| `password` | string | 是 | 非空；长度上限 128（超限按 `INVALID_BODY` 处理，不单独区分密码策略） |

- 请求体上限 4 KiB；`Content-Type` 必须含 `application/json`。
- 其余字段（`email`、`code` 等）一律忽略，不参与逻辑、不进入日志。
- 不使用昵称做字符串拼接查询；只经参数化的 `rpc('resolve_email_by_nickname', { p_nickname })`。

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

**响应体禁用字段**：`email`、`code`、`phone`、`raw_user_meta_data`、任何邮箱片段。
DTO 只允许 `id` 与 `nickname`。

`user.nickname` 为**服务端 canonical 值**，解析顺序：

1. `public.profiles.nickname`（按 `user.id`，service_role 读取）；
2. GoTrue 返回的 `user.user_metadata.nickname`；
3. `''`（空串，客户端自行降级展示，**绝不回显请求里的原始输入**）。

> 评审口径：`access_token` 是 Supabase Auth 签发的 JWT，其载荷按 Supabase 既有语义
> 含**登录者本人**的 `email` claim，属本人凭据，不是向调用方泄露他人邮箱。契约约束的是
> 「响应 **JSON 字段**不含邮箱与验证码」，JWT 载荷无法裁剪（裁剪即 session 失效）。
> 客户端 `User.email` 由 `setSession` 后的本地 session 填充（§1.11.2）。

响应头：`Content-Type: application/json; charset=utf-8`、`Cache-Control: no-store`、
`X-Request-Id: <uuid>`、`Vary: Origin`（命中白名单时另有 `Access-Control-Allow-Origin`）。

## 1.4 失败响应封套

```jsonc
{ "success": false, "code": "AUTH_FAILED", "error": "昵称或密码错误" }
```

- `code` 稳定机器码（客户端按它映射文案）；`error` 中文直显文案。
- 429 额外带 `retry_after`（整数秒），并同时设置 `Retry-After` 响应头，两者一致。
- 失败响应**不得**包含堆栈、SQL、表名、GoTrue 原始错误串、邮箱、验证码。
- **登录失败统一文案**：`AUTH_FAILED` /「昵称或密码错误」——昵称不存在、密码错误、
  账号禁用、邮箱未验证、重复昵称 fail-closed **必须完全同码同文案同状态码**。

## 1.5 完整错误码表

| HTTP | `code` | 中文文案 | 触发条件 |
|---|---|---|---|
| 204 | — | — | `OPTIONS` 预检 |
| 400 | `INVALID_BODY` | 请求参数有误 | 非 JSON / body 非对象 / 缺字段 / `password` 非字符串或空串或 > 128 |
| 400 | `INVALID_NICKNAME_FORMAT` | 昵称长度2-20个字符 | `trim()` 后长度 ∉ [2,20]，或含 C0/DEL |
| 401 | `AUTH_FAILED` | 昵称或密码错误 | ①昵称解析为 `NULL`（含重复昵称 fail-closed）；②GoTrue `400/401/403/422`（`invalid_grant`、`invalid_credentials`、未验证、封禁） |
| 403 | `FORBIDDEN_ORIGIN` | 非法请求来源 | `Origin` 存在且不在白名单 |
| 405 | `METHOD_NOT_ALLOWED` | 方法不允许 | 方法非 `POST` / `OPTIONS` |
| 413 | `PAYLOAD_TOO_LARGE` | 请求参数有误 | `Content-Length > 4096` 或 body > 4 KiB |
| 415 | `UNSUPPORTED_MEDIA_TYPE` | 请求参数有误 | `Content-Type` 不含 `application/json` |
| 429 | `RATE_LIMITED` | 请求过于频繁，请稍后再试 | 命中 §1.7 任一窗口；或 GoTrue 返回 429（`retry_after` 取上游 `Retry-After`，缺省 60） |
| 500 | `INTERNAL` | 服务器繁忙，请稍后再试 | 未捕获异常 / 限频存储不可用（fail-closed）/ 运行时密钥缺失 / 请求 ID 生成失败 |
| 502 | `UPSTREAM_ERROR` | 登录服务暂不可用，请稍后再试 | GoTrue 5xx、网络错误、响应非 JSON / 字段缺失 |
| 503 | `NICKNAME_LOGIN_DISABLED` | 昵称登录暂不可用，请使用邮箱登录 | 服务端回滚开关 `NICKNAME_LOGIN_MODE=legacy` |

刻意不设：`404 USER_NOT_FOUND`、`409 NICKNAME_NOT_REGISTERED`、`401 INVALID_PASSWORD`
——任何形态都会恢复枚举能力。「邮箱未验证」「账号禁用」不单独出码，只在日志里以
`outcome=auth_failed` + `gotrue_code` 记录。

## 1.6 固定延迟下限（AUTH_FAILED 时延均衡）

**目标**：使「昵称不存在」与「昵称存在但密码错」的端到端时延差 < 100 ms。

| 项 | 约定 |
|---|---|
| 常量 | `AUTH_FAILED_FLOOR_MS = 400`（`config.ts`） |
| 计量起点 `t0` | `handler()` 第一行，包含 body 解析与限频查询 |
| 作用范围 | **仅** `AUTH_FAILED`（401）分支；**不**作用于 429、参数错误（400/413/415）、403/405、成功路径 |
| 实现 | `rest = AUTH_FAILED_FLOOR_MS - (now() - t0)`；`rest > 0` 时 `await sleep(rest)` 后再返回 401 |
| 顺序 | 先写限频记录，再补延迟，最后返回；写记录失败直接 500（fail-closed），不再补延迟 |
| 日志 | `latency_ms` 记录**补延迟之后**的真实端到端值，供校准使用 |

### 400 ms 初始值的校准方法（上线前必做）

1. **样本量 50 组**：「昵称不存在」25 组 +「昵称存在但密码错」25 组，两组交替发送。
2. **负载**：接近生产——并发 ≥ 10（或线上日均 QPS 的 50%），与线上同区域、同函数实例规格，
   冷启动实例另计 5 组不计入统计。
3. **统计**：分别算两组 p50 / p95；令 `D = |p50_a − p50_b|`，`E = |p95_a − p95_b|`。
4. **判定**：`D < 50 ms` 且 `E < 100 ms` 为达标；`E ≥ 100 ms` 时把常量上调 100 ms 重测。
5. **下限复核**：若「真实密码校验 p95 + 50 ms」大于当前值，取较大值回填
   （避免下限低于真实路径本身导致延迟差反向暴露）。
6. **落档**：把样本数、环境、p50/p95、最终取值写入本文 §4.4 的校准记录表。

### 可选策略 B（等价假查询）

仅当策略 A 实测抖动 > 100 ms 时启用：昵称解析为 `NULL` 时对占位邮箱
（`deleted-user-<sha256前16位>@invalid.local`）执行一次同形态 GoTrue 密码授权并丢弃响应。
默认关闭（`USE_DUMMY_VERIFY = false`）。两条策略只允许一条为真。
**本分支未实现**（见 §6）。

## 1.7 限频

### 1.7.1 客户端 IP 取信（**不采信 XFF 首值**）

| 项 | 约定 |
|---|---|
| 取信顺序 | ①`cf-connecting-ip` → ②`x-real-ip` → ③`x-forwarded-for` 的**末项** → ④`unknown` |
| 为什么不用首值 | `X-Forwarded-For: 1.2.3.4` 由客户端自由填写；首值是「客户端自称」，可任意伪造以绕过 IP 桶 |
| 为什么取末项 | 每一跳代理在末尾追加自己看到的对端地址，末项离网关最近，伪造难度最高 |
| 可配置 | `TRUSTED_CLIENT_IP_HEADERS`（逗号分隔）可覆盖第 ①② 步的头名顺序 |
| 上线前取证（必做） | 在 Supabase 平台侧实测：直接 `curl` 且**只**伪造不同头，确认哪一个头被网关覆盖写入；把结论（头名 + 实测值）回填本节表格，必要时调整 `TRUSTED_CLIENT_IP_HEADERS` |
| 格式校验 | 只接受 IPv4 / IPv6 字面量（支持 `[v6]:port`），不接受域名；非法值跳过并继续下一来源 |
| 兜底 | 取不到时 `ip = 'unknown'`，仍保留昵称维度限频；日志字段 `ip_source` 记录实际生效来源 |

### 1.7.2 键与窗口

| 维度 | 桶键（存储为 sha256 摘要） | 窗口 / 上限 | 计数口径 |
|---|---|---|---|
| 昵称 + IP（主防线） | `sha256(nickname + "\|" + ip)`（scope `nl:np`） | 5 / 5 min；10 / 30 min | 仅失败 |
| 昵称（挡分布式撞库） | `sha256(nickname)`（scope `nl:n`） | 10 / 1 h；30 / 24 h | 仅失败 |
| IP（挡广撒网） | `sha256(ip)`（scope `nl:ip`） | 30 / 10 min | 全部（含成功） |

- 存储键一律哈希，**不落明文昵称/IP**。
- 失败即计数：昵称不存在 / 密码错 / 上游拒绝同等计数，避免用配额消耗速率反推存在性。
- 成功只写 IP 桶，不写昵称桶，正常用户反复登录不会被锁。
- `Retry-After`：命中窗口 W 时取该窗口内最早一条 `oldest`，
  `retry = ceil((W.ms − (now − oldest)) / 1000)`，钳制到 `[1, 3600]`；取不到最早一条时
  退化为 `W.ms / 2000`。命中多个窗口时取**最大** retry（退避最保守）。
- 判定顺序：**先限频，再做任何昵称解析**。
- 存储不可用 → `500 INTERNAL`（fail-closed）。可用性优先的放行会把 P2 开回来。
  需配一条告警（`outcome=internal` + `rate_limit_bucket=storage`）。
- 成功路径的 `ok` 计数为 best effort：写入失败不阻断登录（此时上游密码校验已通过）。

## 1.8 CORS 白名单与 OPTIONS

| 项 | 约定 |
|---|---|
| 白名单来源 | `ALLOWED_ORIGINS`（逗号分隔、**精确匹配**、含协议、不带路径/末尾斜杠） |
| 默认（生产） | `https://hiwebtop2026.github.io` |
| 默认（开发） | `http://localhost:5173`、`http://127.0.0.1:5173` |
| 匹配 | 命中才回填 `Access-Control-Allow-Origin: <origin>`；**禁止**反射任意 Origin、**禁止** `*` |
| 无 `Origin` | 放行（curl/服务端），但不下发任何 `Access-Control-Allow-*` |
| `OPTIONS` | `204`、空体、不读 body、不查限频、不解析昵称；头含 `Access-Control-Allow-Methods: POST, OPTIONS`、`Access-Control-Allow-Headers: authorization, x-client-info, apikey, content-type`、`Access-Control-Max-Age: 600` |
| 所有响应 | 一律 `Vary: Origin`（含 204/4xx/5xx） |

> CORS 是浏览器语义下的能力限制，不是鉴权边界；curl 不受约束。

## 1.9 日志脱敏规则

| 类别 | 字段 |
|---|---|
| **可记录** | `request_id`、`ts`、`outcome`（`ok`/`auth_failed`/`rate_limited`/`bad_request`/`upstream_error`/`internal`/`disabled`）、`http_status`、`code`、`nickname_hash`（sha256 前 16 位）、`ip_hash`、`ip_source`、`origin_host`（只记 host）、`latency_ms`、`gotrue_code`（仅短 token）、`user_id`（仅成功）、`rate_limit_bucket`（哈希前缀） |
| **禁止记录** | 明文 `password` 及任何片段；验证码与 `auth_otps` 行；明文/部分邮箱；`access_token`/`refresh_token`/`apikey`/`Authorization`；完整请求/响应体；GoTrue 的 `msg`/`error_description`；`profiles` 行快照 |
| 实现 | `http.ts` 的 `logEvent()` 为唯一出口（字段白名单 + JSON 单行）；业务分支禁止直接 `console.*` |
| 兜底 | 顶层不打印异常对象；`gotrue_code` 只接受 `/^[a-zA-Z0-9_]{1,64}$/`，否则记 `http_<status>` |
| 保留期 | 30 天 |

## 1.10 回滚开关

| 开关 | 位置 | 取值 | 效果 | 生效 |
|---|---|---|---|---|
| A（服务端） | secret `NICKNAME_LOGIN_MODE` | `edge`（默认）/ `legacy` | `legacy` 时在**参数校验通过后**（限频与昵称解析之前）直接 503，不做解析、不发上游请求；`OPTIONS`/错误封套不受影响 | 需重新 deploy；契约约束实测 ≤ 10 分钟 |
| B（客户端） | 构建变量 `VITE_NICKNAME_LOGIN_MODE` | `edge`（默认）/ `legacy` | 昵称分支直接走旧路径（`get_email_by_nickname` + `signInWithPassword`） | 需重新构建 + 发布 gh-pages，新旧 bundle 并存一段时间 |

- 两级联动：客户端收到 `NICKNAME_LOGIN_DISABLED` 且自身模式非 `legacy` 时，
  **同一次点击内**自动降级旧路径重试一次。
- 回滚 = 恢复旧路径，因此**撤权必须晚于回滚能力下线**。

## 1.11 客户端接入点

### 1.11.1 `authStore.login` 昵称分支

- `identifier` 含 `@` → 邮箱分支（`signInWithPassword`），行为不变。
- 否则 → `loginWithNickname()`：
  1. 长度校验（2–20）失败直接提示，不发请求；
  2. `nicknameLoginMode() === 'legacy'` → `loginWithLegacyNickname()`；
  3. `invokeNicknameLogin()`：`functions.invoke('nickname-login', { body: { nickname, password } })`；
     非 2xx 时 `data === null`，从 `error.context.json()` 取 `code` / `error` / `retry_after`；
  4. `auth.setSession({ access_token, refresh_token })`，只传这两个字段；失败提示「登录失败，请稍后重试」；
  5. `auth.getSession()` 回读；`User.email` 取自本地 session，`User.nickname` 取 EF 返回的
     canonical 值（为空时再读一次 `profiles`）。
- 旧路径 `legacyLookupEmailByNickname()` 为**模块私有**；`findEmailByNickname`/
  `rememberEmail`/`setRememberEmail` 已从 `AuthState` 移除。

### 1.11.2 `setSession`

- 只传 `{ access_token, refresh_token }`；`expires_at` 由 SDK 依 JWT `exp` 计算。
- 调用后必须校验 `error`；成功用 `getSession()` 回读，不信任本地拼装。
- `setSession` 会触发 `onAuthStateChange('SIGNED_IN')`；`isLoading` 只在统一收尾
  `finishLogin()` 里置一次 `false`，避免与 `checkAuth` 竞态。
- `checkAuth()` 无需改动（读同一个持久化 session）。

### 1.11.3 失败处理

`mapLoginError(code)` 优先按 `code` 映射：

| `code` | 文案 |
|---|---|
| `AUTH_FAILED` | 昵称或密码错误 |
| `RATE_LIMITED` | 请求过于频繁，请稍后再试（有 `retry_after` 时追加「（N 秒后重试）」） |
| `INVALID_NICKNAME_FORMAT` | 昵称长度2-20个字符 |
| `INVALID_BODY` / `PAYLOAD_TOO_LARGE` / `UNSUPPORTED_MEDIA_TYPE` | 请求参数有误 |
| `UPSTREAM_ERROR` / `INTERNAL` | 服务器繁忙，请稍后再试 |
| `NICKNAME_LOGIN_DISABLED` | 不展示，直接降级旧路径 |
| 其他 | 登录失败，请稍后重试 |

- 邮箱分支保留 `translateSupabaseError`；其中 `'Invalid login credentials'` 文案已从
  「账号或密码错误」统一为「昵称或密码错误」。
- 网络异常沿用「网络异常，请检查网络后重试」。

### 1.11.4 邮箱缓存清理（v2 新增，替代 v1 的「昵称分支不写不清理」）

- 登录成功（昵称/邮箱两条分支）与 OTP 注册成功后，统一调用 `clearRememberedEmail()`
  删除 `localStorage.hngk_remember_email`。
- `AuthPage` 移除「记住邮箱」勾选与两处 `rememberEmail` 预填（`useEffect`、
  `handleModeSwitch`），不再把邮箱明文写回 localStorage。
- 理由：P2 的目标是客户端不持有邮箱；旧缓存既可能过期（导致误走邮箱分支失败），
  也是不必要的 PII 落盘。对既有用户的清理在下次登录成功时自然完成。
- 影响：`AuthState` 不再暴露 `rememberEmail` / `setRememberEmail`（见 §6 偏离 4）。

---

# 二、迁移

## 2.1 修正一：确定性排序（仅作兜底）

两处取行语句统一 `ORDER BY u.created_at, u.id LIMIT 1`，保证 `created_at` 相同
（批量导入/同秒注册）时结果仍确定。升序语义 = 最早注册优先，但**它不再是选人策略**：
重复昵称由 §2.4 直接 fail-closed，排序只保证「唯一命中」时的确定性。

## 2.2 修正二：验证块补 owner 与表级权限

迁移末尾验证块输出：`prosecdef`、`proconfig`、`function_owner`、
`owner_can_select_auth_users`、`owner_can_select_profiles`、`profiles_table_owner`、
`profiles_force_rls`，并写明判读规则：

- `function_owner <> profiles_table_owner` → **禁止上线**（超级用户的 `has_table_privilege`
  恒为 true，不能当作证据）；
- `owner_can_select_auth_users = false` → 调用必报 `42501`（硬失败，EF 返回 500）；
- `owner_can_select_profiles = false` 或 `profiles_force_rls = true` → 子查询静默 0 行
  （软失败，表现「所有昵称都提示昵称或密码错误」），必须先显式授权或取消 FORCE RLS。

第一段函数权限断言（`anon`/`authenticated` 不可执行、`service_role` 可执行）保留。

## 2.3 修正三：通用命名

- 文件改名 `20261216000000_nickname_otp_lookup.sql` → `20261216000000_nickname_lookup.sql`
  （时间戳不变；前置断言 `supabase_migrations.schema_migrations` 无该版本，迁移未在任何环境执行）。
- 头部注释去掉 `send-otp` 消费方假设，改为 `nickname-login`；`COMMENT ON FUNCTION` 同步。
- 部署顺序段改为「待 B1 客户端切换合并后再收缩执行权」。
- 补一句反枚举口径：查不到返回 `NULL`，调用方必须与密码错误合并为同一 `AUTH_FAILED`。

## 2.4 重复昵称 fail-closed（v2 新增）

函数由 `LANGUAGE sql` 改为 `plpgsql`，两处来源**先计数再取行**：

```sql
-- 首选来源（profiles.nickname，受 UNIQUE 约束保护）
SELECT count(*) INTO v_profile_hits FROM public.profiles p JOIN auth.users u ON u.id = p.id
 WHERE p.nickname = v_nickname;
IF v_profile_hits > 1 THEN
  RAISE LOG 'nickname_lookup: duplicate nickname in profiles, nickname_hash=%, matches=%', ...;
  RETURN NULL;
END IF;

-- 兜底来源（auth.users.raw_user_meta_data，无唯一性）
SELECT count(*) INTO v_metadata_hits FROM auth.users u
 WHERE u.raw_user_meta_data->>'nickname' = v_nickname;
IF v_metadata_hits > 1 THEN
  RAISE LOG 'nickname_lookup: duplicate nickname in auth.users metadata, nickname_hash=%, matches=%', ...;
  RETURN NULL;
END IF;
```

| 项 | 约定 |
|---|---|
| 触发条件 | 任一来源匹配数 > 1 |
| 返回 | `NULL`（调用方与「昵称不存在」不可区分，统一 `AUTH_FAILED`） |
| 日志 | `RAISE LOG` 一条，含 `nickname_hash`（`md5` 前 16 位）与 `matches`；**不记明文昵称** |
| 正常路径 | `profiles.nickname` 有 UNIQUE 约束，`v_profile_hits ∈ {0,1}`，行为与改造前一致 |
| 为什么不选一个登进去 | 静默选「最早/最新」会让同名账号互登，属越权；宁可失败也不猜 |

## 2.5 限频表（独立迁移）

`supabase/migrations/20261216000100_auth_login_attempts.sql`：

| 项 | 约定 |
|---|---|
| 表 | `public.auth_login_attempts(id bigserial pk, bucket_hash text not null, outcome text not null, created_at timestamptz not null default now())` |
| 索引 | `(bucket_hash, created_at desc)`（窗口计数 + 最早一条）、`(created_at)`（惰性清理） |
| RLS | **启用 + 零策略** |
| 权限 | `REVOKE ALL FROM PUBLIC/anon/authenticated`；`GRANT SELECT, INSERT, DELETE TO service_role`（含序列） |
| 保留期 | 7 天；EF 每次请求 5% 采样惰性删除，注释给出 `pg_cron` 备选 |
| 回滚 | `DROP TABLE IF EXISTS public.auth_login_attempts;` |
| 为什么单独迁移 | 与 `nickname_lookup` 无依赖关系，可分别回滚；也避免函数迁移因表权限问题被一起阻塞 |

## 2.6 部署顺序

1. 执行 `20261216000000_nickname_lookup.sql`（只新增函数，不动旧 RPC）；
2. 执行 `20261216000100_auth_login_attempts.sql`；
3. 部署 `nickname-login`（`verify_jwt=false`，secret 配齐）；
4. 前端发布（T0）；
5. `send-otp` 不部署、不改动；`c28af01` 在其分支上 revert。

---

# 三、`supabase/config.toml`（逐函数 verify_jwt）

```toml
project_id = "hngk2026"

[functions.nickname-login]
enabled = true
verify_jwt = false   # 登录前无 session；不得改为 true

[functions.send-otp]
enabled = true
verify_jwt = true    # 保持现状（死代码）
```

| 规则 | 说明 |
|---|---|
| 逐函数声明 | 不使用全局 `verify_jwt`，避免新增函数继承 `false` |
| `apikey` | 不作为鉴权，也不视为保密凭据（前端可见） |
| 其余函数 | 沿用默认 `true`，不再依赖命令行 `--no-verify-jwt` 临时参数 |
| 校验 | `supabase functions deploy nickname-login` 时以本文件为准；部署后抽查网关：无 `Authorization` 的 POST 应返回本函数的 400/401 业务码，而不是网关 401 |

---

# 四、旧 RPC `get_email_by_nickname` 撤权计划

## 4.1 撤权时点

- **T0** = 前端切 EF 的版本发布成功（`origin/main` 含 `authStore` 改造，Pages 部署完成）。
- 观察期 **≥ 7 天**；硬上限 **T0 + 30 天**（超期需架构师书面延期）。

以 2026-12-16 为规划基准（T0 计划 2026-12-20）：

| 节点 | 日期 | 说明 |
|---|---|---|
| T0（前端发布） | 2026-12-20 | 见 §2.6 第 4 步 |
| 最早撤权日 | 2026-12-27 | T0 + 7 天，且 §4.2 三条件同时满足 |
| 撤权窗口 | 2026-12-27 ~ 2027-01-19 | 硬上限 2027-01-19 = T0 + 30 天 |
| 计划撤权日 | 2026-12-28 | 留 1 天缓冲核对证据；若条件未满足，逐日复核，最迟 2027-01-19 |
| 允许 `DROP FUNCTION` | 2027-02-01 之后 | 撤权后再观察一个发布周期，独立迁移 |
| 登录页文案 | 撤权同日 | 「支持使用邮箱或昵称登录」→「可使用邮箱或昵称登录」 |

T0 每延后一天，上表全部顺延一天；硬上限由 T0 重新计算，不写死日历日。

## 4.2 撤权条件（三条件同时满足）

1. PostgREST 日志中 `rpc/get_email_by_nickname` 调用量 = 0（或仅剩内部只读探测，
   且已逐条确认来源）；
2. 昵称登录成功率与 T0 前 7 天基线差 **≤ 0.5 个百分点**；
3. 旧 bundle 的登录请求占比 **< 0.5%**（按前端版本号/构建哈希区分）。

## 4.3 abuse 触发（立即撤权，不受观察期限制）

出现任一条即在 **24 小时内**执行撤权迁移，不受 §4.2 观察期约束：

| # | 触发条件 | 判定 |
|---|---|---|
| 1 | 旧 RPC 调用量出现**非零增量**且来源不明 | 与 T0 前日基线比较，增量 ≥ 1 且无法归因内部探测 |
| 2 | 单 IP 对 `get_email_by_nickname` 的调用 > 10 次/分钟 | PostgREST 访问日志 |
| 3 | 该 RPC 出现异常响应码（5xx/429）或延迟突增 | 5 分钟窗口内 p95 > 基线 3 倍 |
| 4 | 客户端日志/截图出现「该昵称未注册」类旧文案 | 枚举预言机回植 |

## 4.4 Owner 与执行

| 角色 | owner | 职责 |
|---|---|---|
| 撤权决策 / 条件核对 | **架构师** | 核对 §4.2 三条件与 §4.3 触发，签字确认撤权日 |
| 撤权迁移执行 | **开发工程师**（本分支实施人） | 新增 `supabase/migrations/2026122xxxxx_revoke_nickname_lookup_anon.sql`，执行并回填结果 |
| 回滚开关下线确认 | 开发工程师 | 确认客户端不再需要 `legacy` 路径（开关 B 删除需独立发布） |
| 告警配置 | 架构师 | 限频存储不可用、旧 RPC 调用量异常两条告警 |

撤权迁移（本次**不落地**）：

```sql
-- 语义：昵称解析已完全下沉到 Edge Function nickname-login
revoke all on function public.get_email_by_nickname(text) from public;
revoke all on function public.get_email_by_nickname(text) from anon, authenticated;
grant execute on function public.get_email_by_nickname(text) to service_role;
```

校准记录表（上线后回填）：

| 项 | 值 |
|---|---|
| 样本数 / 并发 / 环境 | 50 组 / ≥10 / 待填 |
| p50（不存在）/ p50（密码错） | 待填 |
| p95（不存在）/ p95（密码错） | 待填 |
| 最终 `AUTH_FAILED_FLOOR_MS` | 400（初值） |
| 记录人 / 日期 | 待填 |

---

# 五、验收与回归清单

| # | 场景 | 期望 | 本分支状态 |
|---|---|---|---|
| 1 | 昵称存在 + 密码正确 | 200；响应体无邮箱；客户端登录成功、`checkAuth` 仍为已登录 | ✅ 单测 + mock 冒烟 |
| 2 | 昵称不存在 | 401 `AUTH_FAILED`，与 #3 同码同文案同字段集 | ✅ 单测 + mock 冒烟 |
| 3 | 昵称存在 + 密码错 | 同 #2 | ✅ |
| 4 | 时延对照 | 50 组，#2 与 #3 的 p50 差 < 50 ms、p95 差 < 100 ms | ⏳ 需部署后实测 |
| 5 | 枚举探测 | 连续不存在昵称第 6 次起 429，`Retry-After ∈ [1,300]` | ⏳ 需部署后实测（mock 已覆盖 429 分支） |
| 6 | 成功不消耗昵称配额 | 同账号连续 5 次成功不被锁 | ✅ 代码保证（成功只写 IP 桶） |
| 7 | `OPTIONS` | 204、空体、含 `Max-Age`、`Vary: Origin` | ✅ mock 冒烟 |
| 8 | 非白名单 Origin | 403 且无 ACAO | ✅ mock 冒烟 |
| 9 | 无 Origin（curl） | 正常返回，无 ACAO | ⏳ 部署后验证 |
| 10 | 非 JSON / 缺字段 | 400 `INVALID_BODY` | ✅ mock 冒烟 |
| 11 | 回滚开关 A | 503 `NICKNAME_LOGIN_DISABLED`，客户端自动降级成功 | ✅ 双层单测 + mock 冒烟 |
| 12 | 回滚开关 B | `VITE_NICKNAME_LOGIN_MODE=legacy` 构建后全程不请求 `nickname-login` | ✅ 单测 |
| 13 | 日志抽查 | 24h 日志中 password / 验证码 / 邮箱 / token 命中 0 | ⏳ 部署后抽查（单测断言日志不含密码与邮箱） |
| 14 | 迁移断言 | owner 一致、两个 `owner_can_select_*`、`profiles_force_rls=false`、权限断言 | ⏳ 迁移未执行，需在 S0 取证阶段跑 |
| 15 | 确定性 / 重复昵称 | 同昵称 20 次结果一致；重复昵称返回 `NULL` | ⏳ 迁移未执行，需集成环境验证 |
| 16 | 伪造 XFF | 首值不生效，取末项/平台头 | ✅ mock 冒烟（两条） |
| 17 | 工程门禁 | `npm run test` / `npm run build` / `npm run lint` 全绿 | ✅ 见交付报告 |

---

# 六、未做项与偏离

## 6.1 未做项（本次刻意不做）

| # | 项 | 原因 |
|---|---|---|
| 1 | 旧 RPC 撤权迁移 `2026122xxxxx_revoke_nickname_lookup_anon.sql` | 契约 §4 明确「本次不落地」，需等 T0 + 观察期 |
| 2 | `DROP FUNCTION get_email_by_nickname` | 撤权后再观察一个发布周期 |
| 3 | 策略 B（等价假查询 `USE_DUMMY_VERIFY`） | 仅在策略 A 实测抖动 > 100 ms 时启用，当前无实测数据 |
| 4 | `auth.users` 上 `raw_user_meta_data->>'nickname'` 表达式索引 | Supabase 托管环境对 `auth` schema DDL 有约束，需单独评审 |
| 5 | `send-otp` 的任何改动（含 `nickname.ts` 复用） | 按指示保持死代码不动；`normalizeNickname` 在 `config.ts`/`index.ts` 内独立实现 |
| 6 | RATE_LIMITED 的按钮倒计时状态机 | 当前以文案「（N 秒后重试）」提示，避免引入新的 UI 状态 |
| 7 | 迁移实际执行与 `deno check` 之外的真机联调 | 本分支不部署、不连库 |

## 6.2 偏离

| # | 偏离 | 理由 | 影响 |
|---|---|---|---|
| 1 | 分支基点为 `main` 实际尖端 `f29ad05`，不是 v1 写的 `ca4b714` | 实施时 `main` 已前进 6 个提交（S1 归档 RLS 脚本、数据批次口径修复），从当前 `main` 拉分支才能不丢安全改动；`3c50058` 的父提交是 `ca4b714`，cherry-pick 到 `f29ad05` 无冲突 | 分支 diff 不含 S1 提交（它们在 main 上）；评审时以 `git diff main...HEAD` 为准 |
| 2 | `nickname_lookup` 函数由 `LANGUAGE sql` 改为 `plpgsql` | 契约新增「重复昵称 fail-closed + 记日志」，`sql` 语言无法条件分支与 `RAISE LOG` | 函数仍为 `STABLE SECURITY DEFINER`，权限与 `search_path` 不变 |
| 3 | GoTrue 429 映射为 429 `RATE_LIMITED` | v1 只定义「命中本地窗口」出 429；上游限频若映射为 502 会误导客户端重试策略 | 不消耗本地配额，`retry_after` 取上游 `Retry-After`（缺省 60） |
| 4 | 下线「记住邮箱」持久化（含 UI 勾选） | v2 第 7 条要求「登录成功后清理 `hngk_remember_email`」且「AuthPage 预填逻辑同步改」；若保留写入则清理与预填互相抵消，勾选成为无效控件 | 邮箱登录也需重新输入账号；`rememberEmail`/`setRememberEmail` 从 store 移除 |
| 5 | Edge Function 不使用 `@supabase/supabase-js`，改用裸 `fetch` | 契约要求 `deno check` + 本地 mock 冒烟；零远程 import 才能离线执行 | 代码量略增（手写 PostgREST/GoTrue 请求），但无版本漂移 |
| 6 | 成功路径 `ok` 计数为 best effort | 阻断开起来会把「限频记录故障」升级为「全体登录失败」；而失败路径仍严格 fail-closed | 极端情况下 IP 桶少计成功次数，昵称桶不受影响 |

---

# 七、实施落点

| 文件 | 说明 |
|---|---|
| `supabase/migrations/20261216000000_nickname_lookup.sql` | cherry-pick `3c50058` 后改名 + 三处修正 + 重复昵称 fail-closed |
| `supabase/migrations/20261216000100_auth_login_attempts.sql` | 限频表（RLS 开、零策略、仅 service_role） |
| `supabase/config.toml` | 逐函数 `verify_jwt` |
| `supabase/functions/nickname-login/config.ts` | 常量、窗口、Origin/IP 头/回滚开关读取 |
| `supabase/functions/nickname-login/http.ts` | CORS、响应封套、哈希、IP 取信、日志唯一出口 |
| `supabase/functions/nickname-login/rateLimit.ts` | 三桶五窗口、fail-closed、惰性清理 |
| `supabase/functions/nickname-login/index.ts` | 入口、参数校验、固定延迟、canonical 昵称 |
| `supabase/functions/nickname-login/smoke_test.ts` | 12 条 mock 冒烟（Deno test） |
| `src/store/authStore.ts` | 昵称分支改 EF、移除公开 API、错误码映射、邮箱缓存清理 |
| `src/pages/AuthPage.tsx` | 去掉邮箱预填与「记住邮箱」 |
| `src/vite-env.d.ts` | `VITE_NICKNAME_LOGIN_MODE` 声明 |
| `src/store/authStore.nicknameLogin.test.ts` | 昵称登录 9 条用例 |

## 附录 A：证据索引

| 主题 | 位置 |
|---|---|
| 已签迁移原样 | `3c50058.diff`（`supabase/migrations/20261216000000_nickname_otp_lookup.sql`） |
| 待 revert 的 EF 改造 | `c28af01.diff`（`send-otp/{index.ts,nickname.ts,config.json}`、`tests/sendOtpNickname.test.ts`） |
| 旧 RPC 定义（无 search_path） | `profiles_table_setup.sql` L29–L38 |
| RLS 单一真源（profiles 仅 authenticated） | `supabase/migrations/20261215000000_rls_single_source.sql` L100–L113 |
| 客户端改造 | `src/store/authStore.ts`、`src/pages/AuthPage.tsx` |
| Edge Function | `supabase/functions/nickname-login/` |
| 冒烟 | `deno test supabase/functions/nickname-login/` |
