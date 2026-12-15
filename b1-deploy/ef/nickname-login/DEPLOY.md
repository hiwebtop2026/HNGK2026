# Edge Function `nickname-login` · 部署说明（Supabase Dashboard 路径）

- 版本：2026-12-16
- 前置：本目录 `sql-editor/` 的两份 SQL 已执行成功（尤其 `auth_login_attempts` 表已存在），否则函数调用会 fail-closed 返回 500。
- 本目录**不含** `.env`、不含任何密钥。函数运行时所需的
  `SUPABASE_URL` / `SUPABASE_ANON_KEY` / `SUPABASE_SERVICE_ROLE_KEY` 由 Supabase 平台自动注入，**不需要**手工 `secrets set`。

## 0. 目录内容（4 个文件必须一起上传）

| 文件 | 作用 |
|---|---|
| `index.ts` | 入口，`export default createHandler()`；参数校验、固定延迟、canonical 昵称、响应封装 |
| `config.ts` | 常量（`AUTH_FAILED_FLOOR_MS`、窗口、白名单）、环境读取 |
| `http.ts` | CORS / 响应 / 哈希 / 客户端 IP / 日志（唯一出口） |
| `rateLimit.ts` | 限频读写（`public.auth_login_attempts`，仅 service_role） |

> `index.ts` 顶部有 `import { ... } from './config.ts' / './http.ts' / './rateLimit.ts'`。
> **只贴 `index.ts` 一定部署失败**（`Module not found`），必须把这 4 个文件按同名放到同一函数目录下。

> 仓库里的 `smoke_test.ts` 是本地 `deno test` 冒烟用例，**未**包含在本包中——它不是部署产物，
> 放进去只会增加编辑器里的无关文件；需要跑本地冒烟请从仓库分支取。

## 1. Dashboard 操作（推荐）

1. Dashboard → **Edge Functions**。
2. 若已有 `nickname-login`：选中它 → **Edit function**；若没有：**Deploy a new function** → 名称**必须**是
   `nickname-login`（与前端 `functions.invoke('nickname-login')` 必须一致）。
3. 在代码编辑器里建立 4 个文件并逐一粘贴本目录同名文件内容：
   - 先确认 `index.ts` 存在，再「新建文件」加入 `config.ts`、`http.ts`、`rateLimit.ts`；
   - 每个文件粘贴后确认保存（文件名大小写、`.ts` 后缀必须完全一致，路径不能加子目录）。
4. **关闭网关鉴权**：在函数设置里把 **Enforce JWT verification / Verify JWT** 关掉（等价 `verify_jwt = false`）。
   - 原因：登录前客户端没有 session，`functions.invoke` 不会带 `Authorization`，开着会在网关直接 401。
   - 安全性由函数内部承担：限频（`auth_login_attempts`）+ 服务端密码校验（GoTrue）+ CORS 白名单；
     `apikey` 不是保密凭据。
5. **Deploy**（Deploy updates）。
6. **不要**对 `send-otp` 做任何改动，它必须保持 JWT 校验开启。

### 可选 secrets（不设即用 `config.ts` 默认值）

| Secret | 默认 | 何时设置 |
|---|---|---|
| `ALLOWED_ORIGINS` | `https://hiwebtop2026.github.io,http://localhost:5173,http://127.0.0.1:5173` | 站点域名变化时 |
| `NICKNAME_LOGIN_MODE` | `edge` | 回滚开关 A：设为 `legacy` 后重新部署，函数返回 503 `NICKNAME_LOGIN_DISABLED` |
| `TRUSTED_CLIENT_IP_HEADERS` | `cf-connecting-ip,x-real-ip` | 平台 IP 头实测（G4）后按结论调整 |

`AUTH_FAILED_FLOOR_MS` **不是** secret，是代码常量（`config.ts`）；改它要改代码并重新部署。

## 2. CLI 路径（等价，二选一）

```bash
supabase link --project-ref <PROJECT_REF>
supabase functions deploy nickname-login --no-verify-jwt
```

- `--no-verify-jwt` 与仓库 `supabase/config.toml` 的 `[functions.nickname-login] verify_jwt = false` 一致。
- 整目录部署时不需要手工补文件，CLI 会上传该目录下的全部 `.ts`。
- **不要**给 `send-otp` 加这个参数。

## 3. 部署后自检（3 条命令）

```bash
# ① 网关不再拦：应为 400 INVALID_NICKNAME_FORMAT，不是 401 Invalid JWT
curl -i -X POST "https://<PROJECT_REF>.supabase.co/functions/v1/nickname-login" \
  -H "apikey: <ANON_KEY>" -H "content-type: application/json" \
  -d '{"nickname":"x","password":"y"}'

# ② CORS 白名单：应为 204，含 access-control-allow-origin 与 vary: Origin
curl -i -X OPTIONS "https://<PROJECT_REF>.supabase.co/functions/v1/nickname-login" \
  -H "Origin: https://hiwebtop2026.github.io" -H "Access-Control-Request-Method: POST"

# ③ 匿名失败：应为 401 AUTH_FAILED；重复 6 次内出现 429 + Retry-After
curl -i -X POST "https://<PROJECT_REF>.supabase.co/functions/v1/nickname-login" \
  -H "apikey: <ANON_KEY>" -H "content-type: application/json" \
  -d '{"nickname":"不存在的昵称","password":"Passw0rd"}'
```

## 4. 常见错误对照

| 现象 | 原因 | 处理 |
|---|---|---|
| 部署报 `Module not found "./config.ts"` 等 | 只上传了 `index.ts` | 补齐 `config.ts` / `http.ts` / `rateLimit.ts` |
| 调用返回 `401 {"message":"Invalid JWT"}` / `Missing authorization header` | 网关 verify JWT 仍开着 | 关闭 Enforce JWT verification 后重新部署 |
| 返回 `500` + `code=INTERNAL` | 缺 `SUPABASE_URL`/`SUPABASE_SERVICE_ROLE_KEY`（平台异常），或 `auth_login_attempts` 不可读写（迁移 ③ 未执行 / 权限被改） | 先确认迁移 ③ 的校验查询结果全绿；不要在前端仍调 EF 时删表 |
| 返回 `403` + `code=FORBIDDEN_ORIGIN` | 请求 Origin 不在白名单 | 用 `ALLOWED_ORIGINS` 覆盖（含协议、不带路径/末尾斜杠） |
| 昵称正确密码正确仍 `AUTH_FAILED` | `profiles.nickname` 与 `user_metadata.nickname` 跨来源重复（fail-closed） | 修数据（对齐两处昵称）后重跑 preflight |
| 返回 `503` + `code=NICKNAME_LOGIN_DISABLED` | `NICKNAME_LOGIN_MODE=legacy` | 回滚开关 A 生效中；恢复时设回 `edge` 并重新部署 |

## 5. 日志

首条请求日志为单行 JSON，字段白名单：
`ts, event, request_id, outcome, http_status, code, nickname_hash, ip_hash, ip_source, origin_host, latency_ms, gotrue_code, user_id, rate_limit_bucket`。

出现 password / 验证码 / 邮箱 / token 即视为缺陷：保留原始日志并上报，**不要**自行改代码。
