> 参考材料；与 `00-先读我.md` 冲突时以 00 为准

# B1 昵称登录 · 部署清单（P2 / `nickname-login`）

- 版本：2026-12-16 / v1
- 对应 PR：**#11**（`feature/p2-b1-nickname-login` → `main`，保持 open，**本清单不代表合并**）
- 契约：`docs/nickname-login-contract-2026-12.md` v2.1（仓库内）
- 本目录不含任何密钥；所有命令里的凭据均为占位符，需在执行环境内注入。

## 0. 凭据与权限（先读，硬约束）

| 操作 | 只读凭据能做吗 | 需要的凭据/权限 |
|---|---|---|
| 跑 preflight 脚本 | ✅ 可以（只读） | 只读 DB 连接或 SQL Editor |
| 执行两个迁移（建函数 / 建表 / REVOKE / GRANT） | ❌ **不能** | `SUPABASE_DB_URL`（可写的服务端连接串）或 Dashboard SQL Editor（项目管理员）；等价 CLI：`supabase db push`（需已 login + link） |
| 部署 / 更新 Edge Function | ❌ **不能** | `supabase` CLI 登录态 + `PROJECT_REF`，或 Dashboard 的 Edge Functions 写权限 |
| 修改函数 secret | ❌ **不能** | Dashboard / CLI secrets 写权限 |
| 读取函数日志与 PostgREST 日志 | ✅ 可以（只读面板） | Dashboard 只读角色 |

**明确写死**：`anon key` 是**公开只读凭据**，配合只读 SQL / 只读 DB 角色**不能用于迁移或部署**。
迁移（DDL）与函数部署（写）必须使用 `service_role` / 可写 `SUPABASE_DB_URL` / Dashboard 管理权限，
并且**需要项目所有者或架构师明确授权**后才可执行。

- `service_role` 密钥只允许在**服务端运行时**与**运维命令环境变量**中出现：不得写入前端代码、不得贴进 PR / 文档 / 日志 / 截图。
- 本清单所有示例用 `<ANON_KEY>`、`<SERVICE_ROLE_KEY>`、`<PROJECT_REF>`、`$SUPABASE_DB_URL` 等占位符，执行时由环境注入，**不要 echo**。

## 0.1 已关闭：`auth_login_attempts` 注释字面量语法

原问题：CLI 版 `comment on column ... is 'a' || 'b' || 'c';` 属 SQL 语法错误
（`COMMENT ON ... IS` 只接受**字符串字面量**，不接受表达式），执行会报 `syntax error at or near "||"`。

**状态：已关闭（2026-12-16）**。仓库已修复，单独一个 commit：

```
7750bb9 fix(db): 修正 auth_login_attempts 注释字面量语法
```

- 仅把该条注释改成单个多行字面量，**不动表结构 / RLS / 索引 / 权限**（`git show --stat 7750bb9` → 1 file changed, 3 insertions(+), 3 deletions(-)）。
- SQL Editor 版与 CLI 版现已一致，**两条路径均可直接使用**，不再有阻塞项。

复核命令与实测输出（在仓库根目录执行）：

```bash
D=<本目录>/sql-editor
diff <(sed '1d;$d' "$D/20261216000000_nickname_lookup.sql") \
     supabase/migrations/20261216000000_nickname_lookup.sql
diff <(sed '1d;$d' "$D/20261216000100_auth_login_attempts.sql") \
     supabase/migrations/20261216000100_auth_login_attempts.sql
```

**输出：两条命令均无输出（diff 为空）** —— 两份 SQL Editor 文件与 CLI 版除 `BEGIN;` / `COMMIT;`
两行外逐字一致。若第二条 diff 又出现 `comment on column ... ||` 片段，说明仓库该修复被回退。

## 1. 执行顺序总览

```
① preflight（只读，必跑，留证 G1）
      ↓ 通过
② 20261216000000_nickname_lookup.sql        （建函数 + fail-fast 自检，留证 G2）
      ↓ 成功
③ 20261216000100_auth_login_attempts.sql    （建限频表 + 校验，留证 G2）
      ↓ 成功
④ 部署 Edge Function nickname-login（verify_jwt=false，留证 G6/G7）
      ↓ 成功
⑤ 后端验证（§4 全部通过）+ 平台 IP 头实测（G4/G5）
      ↓
⑥ 50 组延迟校准（G3，**发布前端之前**直连 EF，用 config.ts 初始值 400 ms）
      ↓ 达标后把最终值写回代码常量 AUTH_FAILED_FLOOR_MS 并重新部署函数（不是 secret）
⑦ 前端发布（Pages 部署成功 = T0）→ 进入 post-deploy 监控（M1–M4，非门禁）
```

- 顺序不可颠倒：② 依赖 `public.profiles` / `auth.users`，③ 与 ② 无依赖但函数运行时限频表必须就绪（否则登录会 500）。
- ② 与 ③ 都是**纯新增**，各自可独立回滚（§5）。
- 用 CLI 时等价命令（按时间戳升序应用）：
  ```bash
  supabase link --project-ref <PROJECT_REF>
  supabase db push          # 会按 20261216000000 → 20261216000100 顺序执行
  ```
  SQL Editor 路径见 §2 / §3；**两条路径只需选一条**，不要各跑一遍（`CREATE OR REPLACE` / `IF NOT EXISTS` 幂等，但重复执行会重复触发 ② 的 fail-fast 自检）。

## 2. 步骤 ①：preflight（只读，必跑）

```bash
psql "$SUPABASE_DB_URL" -v ON_ERROR_STOP=1 \
  -f supabase/preflight/20261216_nickname_lookup_preflight.sql
```

或在 SQL Editor 整段执行 `supabase/preflight/20261216_nickname_lookup_preflight.sql`。

**预期输出（成功）**

```
NOTICE:  PREFLIGHT: profiles_owner=postgres, profiles_force_rls=f, nickname_unique=t
NOTICE:  PREFLIGHT: 函数尚不存在，本次将新建（owner 应为 postgres）
NOTICE:  PREFLIGHT PASSED：可执行 20261216000000_nickname_lookup.sql
```

（若函数已存在，第二行变为 `PREFLIGHT: 函数已存在，owner=...（与表 owner 一致）`。）

**预期失败（任一出现即停止，不得继续）**

| 报错片段 | 含义 |
|---|---|
| `public.profiles 不存在` / `auth.users 不存在` / `角色 service_role 不存在` | 连错库或非 Supabase 托管库 |
| `public.profiles.nickname 缺少唯一索引/约束` | 数据模型漂移 |
| `public.profiles 启用了 FORCE ROW LEVEL SECURITY` | 函数会静默返回 0 行 |
| `函数 owner(...) 与 profiles 表 owner(...) 不一致` | 需改以表 owner 身份执行 |
| `昵称跨来源重复（nickname_hash=..., matches=...）` | 先修数据再上线 |

留证：命令输出原样存档（G1）。

## 3. 步骤 ②③：执行两个迁移（SQL Editor 版）

### 3.1 文件与事务

| SQL Editor 文件 | 对应 CLI 迁移 | 事务 |
|---|---|---|
| `sql-editor/20261216000000_nickname_lookup.sql` | `supabase/migrations/20261216000000_nickname_lookup.sql` | 首行 `BEGIN;`、末行 `COMMIT;` |
| `sql-editor/20261216000100_auth_login_attempts.sql` | `supabase/migrations/20261216000100_auth_login_attempts.sql` | 首行 `BEGIN;`、末行 `COMMIT;` |

**逐字一致性**：两份 SQL Editor 文件 = CLI 版原文，仅在首行加 `BEGIN;`、末行加 `COMMIT;`，
其余逐字一致（COMMENT 语法修正已合入仓库 `7750bb9`，无其他差异）。

复核方法（在仓库根目录执行）：

```bash
D=<本目录>/sql-editor
diff <(sed '1d;$d' "$D/20261216000000_nickname_lookup.sql") \
     supabase/migrations/20261216000000_nickname_lookup.sql
diff <(sed '1d;$d' "$D/20261216000100_auth_login_attempts.sql") \
     supabase/migrations/20261216000100_auth_login_attempts.sql
```

**实测结果（2026-12-16，仓库 HEAD 含 `7750bb9`）**：两条命令**均无输出**，即除去掉事务行后
两份文件与 CLI 版逐字相同；行数 `315 = 313 + 2`、`77 = 74 + 2`（COMMENT 已为多行字面量）。

`BEGIN; … COMMIT;` 的意义：迁移中途任一断言失败（`RAISE EXCEPTION`）会整体回滚，
不会留下「函数建好了但权限没收」的半成品（实测：FORCE RLS 破坏态下中止后残留函数数 = 0）。

### 3.2 执行顺序与预期输出

**② `20261216000000_nickname_lookup.sql`（整段粘贴执行一次）**

预期：

```
Success. No rows returned
```

若 SQL Editor 面板显示 notices，应可见：

```
NOTICE:  nickname_lookup: prosecdef=t, search_path={search_path=public, pg_temp}, owner=postgres,
         profiles_owner=postgres, owner_can_select_auth_users=t, owner_can_select_profiles=t,
         profiles_force_rls=f, anon_execute=f, authenticated_execute=f, service_role_execute=t
NOTICE:  nickname_lookup: 去重语义回归通过（same_user=1, two_users=2, no_match=0）
```

> SQL Editor 不显示 NOTICE 时，用 §4.1 的查询复核——查询结果必须与上面 NOTICE 中的值一致。

**③ `20261216000100_auth_login_attempts.sql`（整段粘贴执行一次）**

预期：返回 **1 行**校验结果

| rls_enabled | policy_count | anon_can_select | authenticated_can_insert | service_role_can_insert |
|---|---|---|---|---|
| `t` | `0` | `f` | `f` | `t` |

任一项不符 → 停止，不要继续部署函数。

> 若执行 ③ 时报 `syntax error at or near "||"`：说明贴的是**仓库 CLI 版**而不是本目录的 `sql-editor/` 版，
> 或仓库尚未合入 §0.1 的修正。改用本目录文件，或先修仓库。

### 3.3 事务内失败如何处理

- 报错即整段回滚：修掉根因（多为 owner / FORCE RLS / 重复昵称）后**整段重跑**，不要手工补执行其中几条语句。
- 若执行到一半会话中断：先执行 `ROLLBACK;` 确认无残留，再重跑整段。

## 4. 步骤 ④：部署 Edge Function

### 4.1 CLI（推荐）

```bash
supabase link --project-ref <PROJECT_REF>
supabase functions deploy nickname-login --no-verify-jwt
```

- `--no-verify-jwt` 与仓库 `supabase/config.toml` 的 `[functions.nickname-login] verify_jwt = false` 一致（双保险；**不要**给 `send-otp` 加这个参数）。
- `SUPABASE_URL` / `SUPABASE_ANON_KEY` / `SUPABASE_SERVICE_ROLE_KEY` 由平台自动注入，**不要手工 `secrets set`**（尤其不要把 service_role 打印出来核对）。
- 可选覆盖（不设则用代码默认值）：
  ```bash
  supabase secrets set ALLOWED_ORIGINS="https://hiwebtop2026.github.io,http://localhost:5173,http://127.0.0.1:5173"
  supabase secrets set NICKNAME_LOGIN_MODE=edge
  supabase secrets set TRUSTED_CLIENT_IP_HEADERS="cf-connecting-ip,x-real-ip"   # 依 G4 实测结论调整
  ```

### 4.2 Dashboard 路径

1. Edge Functions →（已有则选中 `nickname-login`，否则 Deploy a new function）→ 粘贴 `supabase/functions/nickname-login/` 全部文件（含 `config.ts` / `http.ts` / `rateLimit.ts` / `index.ts`）。
2. **关闭** "Enforce JWT verification"（等价 `verify_jwt=false`）；`send-otp` 保持开启。
3. 部署后按 §5 验证。

### 4.3 部署后立刻要看的日志

函数日志首条请求应出现单行 JSON：

```json
{"ts":"...","event":"nickname_login","request_id":"...","outcome":"auth_failed","http_status":401,"code":"AUTH_FAILED","nickname_hash":"<16位>","ip_hash":"<16位>","ip_source":"cf-connecting-ip","origin_host":"hiwebtop2026.github.io","latency_ms":412,"gotrue_code":null,"user_id":null,"rate_limit_bucket":null}
```

字段白名单之外的任何内容（password / 邮箱 / token / 验证码）出现即为缺陷（M1，见 §8.2）。

### 4.4 G3 校准（**发布前端之前**做，直连 EF，50 组）

顺序要求：本步骤必须在 ⑦ 前端发布**之前**完成；此时**不要**设置 secret `AUTH_FAILED_FLOOR_MS`，
让函数使用 `config.ts` 里的初始值（400 ms），测出「现状时延差」再决定是否调整。

1. 准备两组各 25 个样本（共 **50 组**）：
   - A 组：昵称**不存在**（随机 2–20 字符，确保未注册）；
   - B 组：昵称**存在但密码错**（用测试账号，不要用真实考生账号）。
2. 交替发送，并发 ≥ 10，直接从执行机 `curl` 打 `POST /functions/v1/nickname-login`（不经过页面）。
3. 每组记录 `latency_ms`（响应体 `X-...` 或日志 `latency_ms` 字段），算 p50 / p95。
4. 判定：`|p50_A − p50_B| < 50 ms` 且 `|p95_A − p95_B| < 100 ms` → 通过；否则把常量上调 100 ms 重测。
5. 通过后把最终值写回**代码常量** `config.ts` → `AUTH_FAILED_FLOOR_MS`，重新部署函数
   （**这不是 secret，改 secret 无效**；改一行常量 + 重部一次）：

```ts
// supabase/functions/nickname-login/config.ts
export const AUTH_FAILED_FLOOR_MS = 400;   // ← 校准后改成实测值
```

6. 把样本数 / 并发 / 环境 / p50 / p95 / 最终值回填契约 §4.4 校准记录表（这就是 G3 的证据）。

## 5. 验证项（逐条留证）

### 5.1 `pg_proc`：函数属性与执行权

```sql
select p.proname,
       p.prosecdef                                              as security_definer,
       p.proconfig                                              as function_settings,
       pg_get_userbyid(p.proowner)                              as function_owner,
       has_function_privilege('anon','public.resolve_email_by_nickname(text)','EXECUTE')          as anon_exec,
       has_function_privilege('authenticated','public.resolve_email_by_nickname(text)','EXECUTE') as auth_exec,
       has_function_privilege('service_role','public.resolve_email_by_nickname(text)','EXECUTE')  as svc_exec
  from pg_proc p join pg_namespace n on n.oid = p.pronamespace
 where n.nspname = 'public' and p.proname = 'resolve_email_by_nickname';
```

预期：`security_definer = t`、`function_settings` 含 `search_path=public, pg_temp`、
`function_owner` 与 `public.profiles` 表 owner 相同、`anon_exec = f`、`auth_exec = f`、`svc_exec = t`。

### 5.2 `proacl`：ACL 里不得出现 anon/authenticated/PUBLIC

```sql
select p.proacl
  from pg_proc p join pg_namespace n on n.oid = p.pronamespace
 where n.nspname = 'public' and p.proname = 'resolve_email_by_nickname';
```

预期：数组里只有 owner 与 `service_role=X/...`；若出现 `=X/`（PUBLIC）、`anon=X/`、`authenticated=X/` → 回滚并重跑 ②。

### 5.3 `pg_policies` 与 RLS

```sql
select count(*) as policy_count
  from pg_policies where schemaname = 'public' and tablename = 'auth_login_attempts';   -- 期望 0
select c.relrowsecurity, c.relforcerowsecurity
  from pg_class c join pg_namespace n on n.oid = c.relnamespace
 where n.nspname = 'public' and c.relname = 'auth_login_attempts';                      -- 期望 t | f
```

同时确认索引：`\d public.auth_login_attempts` 应含 `(bucket_hash, created_at DESC)` 与 `(created_at)`。

### 5.4 `verify_jwt = false`（网关层，不是配置声明）

```bash
# 只带 apikey、不带 Authorization：网关不得返回 401
curl -i -X POST "https://<PROJECT_REF>.supabase.co/functions/v1/nickname-login" \
  -H "apikey: <ANON_KEY>" \
  -H "content-type: application/json" \
  -d '{"nickname":"x","password":"y"}'
```

预期：`HTTP/2 400`，body `{"success":false,"code":"INVALID_NICKNAME_FORMAT",...}`
**不是** `401` + `{"message":"Invalid JWT"}` / `Missing authorization header`。

同时抽查 `send-otp` 仍是网关 401（不得被顺手关掉）：

```bash
curl -i -X POST "https://<PROJECT_REF>.supabase.co/functions/v1/send-otp" \
  -H "apikey: <ANON_KEY>" -H "content-type: application/json" -d '{}'
```

### 5.5 OPTIONS / CORS

```bash
# 白名单 Origin
curl -i -X OPTIONS "https://<PROJECT_REF>.supabase.co/functions/v1/nickname-login" \
  -H "Origin: https://hiwebtop2026.github.io" -H "Access-Control-Request-Method: POST"
# 非白名单 Origin
curl -i -X POST "https://<PROJECT_REF>.supabase.co/functions/v1/nickname-login" \
  -H "Origin: https://evil.example" -H "apikey: <ANON_KEY>" \
  -H "content-type: application/json" -d '{"nickname":"小明","password":"Passw0rd"}'
```

预期：前者 `204`、空体、含 `access-control-allow-origin: https://hiwebtop2026.github.io`、
`access-control-max-age: 600`、`vary: Origin`；后者 `403`、`code=FORBIDDEN_ORIGIN`、**无** `access-control-allow-origin`。

### 5.6 匿名调用（curl，无 Origin）

```bash
curl -i -X POST "https://<PROJECT_REF>.supabase.co/functions/v1/nickname-login" \
  -H "apikey: <ANON_KEY>" -H "content-type: application/json" \
  -d '{"nickname":"不存在的昵称","password":"Passw0rd"}'
```

预期：`401`、`{"success":false,"code":"AUTH_FAILED","error":"昵称或密码错误"}`，无 ACAO 头；
响应体不含邮箱、token 之外的凭据字段；重复 6 次后应出现 `429` + `Retry-After`。

### 5.7 旧 RPC `get_email_by_nickname`：**撤权前 / 撤权后两种期望状态**

```sql
select has_function_privilege('anon','public.get_email_by_nickname(text)','EXECUTE')          as anon_exec,
       has_function_privilege('authenticated','public.get_email_by_nickname(text)','EXECUTE') as auth_exec,
       has_function_privilege('service_role','public.get_email_by_nickname(text)','EXECUTE')  as service_exec;
```

| 阶段 | 期望 | 含义 |
|---|---|---|
| **撤权前**（T0 ~ T0+7，含发布当天） | `anon_exec = t`、`auth_exec = t`、`service_exec = t` | 函数仍存在且仍可被匿名叫用，仅供回滚开关 A/B 的旧路径使用；**本阶段不要撤权**，但要盯 M2 流量 |
| **撤权后**（T0+7 起，或 abuse 立即撤权） | `anon_exec = f`、`auth_exec = f`、`service_exec = t` | 已撤权：仅服务端可执行；旧路径**永久关闭**，回滚只能走新 EF（§6） |

前端**两个阶段都**不应再调用它，验证方式：

- 浏览器 DevTools → Network 过滤 `get_email_by_nickname`：登录流程中应**零请求**；
- PostgREST 日志 `/rest/v1/rpc/get_email_by_nickname`：撤权前应趋近 0（M2 判定依据），撤权后应**恒为 0**（调用会被 `permission denied` 拒绝，出现即视为异常）。

### 5.8 登录链路端到端

浏览器打开 Pages 站点 → 登录页输入「昵称 + 密码」→ 预期：

- Network 中出现 `POST /functions/v1/nickname-login`（200），**没有** `rpc/get_email_by_nickname`；
- 登录成功跳转；刷新后仍为登录态（`setSession` 生效）；
- 密码错/昵称不存在：均为「昵称或密码错误」，无「该昵称未注册」。

## 6. 回滚步骤（按代价从低到高）

| 层级 | 操作 | 生效 | 验证 |
|---|---|---|---|
| A. 服务端开关（最快） | `supabase secrets set NICKNAME_LOGIN_MODE=legacy` 后重新 deploy 该函数 | ≤ 10 分钟 | 昵称登录返回 `503 NICKNAME_LOGIN_DISABLED`；客户端同一次点击内自动降级旧路径并登录成功 |
| B. 客户端开关 | 构建变量 `VITE_NICKNAME_LOGIN_MODE=legacy` → 重新构建并发布 gh-pages | 新 bundle 生效 | 全程不出现 `nickname-login` 请求 |
| C. 函数回退 | Dashboard 回退到上一版本，或从旧 commit 重新 deploy；**保持** `verify_jwt=false` | 分钟级 | §5.4 / §5.8 复跑 |
| D. 迁移回滚 | `drop function if exists public.resolve_email_by_nickname(text);`<br>`drop table if exists public.auth_login_attempts;` | 即时 | 旧 RPC 路径（两步登录）仍可用；前端不要同时停在 EF 版本 |
| E. 数据修复回退 | 若因重复昵称导致 ② 无法通过：修正 `profiles.nickname` / `user_metadata.nickname` 后重跑 ② | — | §2 的审计断言通过 |

回滚顺序注意：**先**让前端回到旧路径（A 或 B），**再**考虑 D；否则 EF 已下线而前端仍在调 EF，昵称登录会整体不可用。

**撤权后（T0+7 起）执行 D 层的后果（务必先读）**：

- 撤权后旧 RPC 仅 `service_role` 可执行，**浏览器匿名调用会被 `permission denied` 拒绝**。
  此时若执行 D（`drop function resolve_email_by_nickname` / `drop table auth_login_attempts`）并同时回退前端到旧路径：
  昵称登录将**整体不可用**（旧路径报权限错误，新路径缺函数/缺表）。
- 因此在撤权之后：
  1. **不要**再用 B 级（客户端 `legacy`）回滚——它依赖旧 RPC；
  2. 回滚只允许走 **A 级**（`NICKNAME_LOGIN_MODE=edge`）+ 新迁移修复，或 **C 级**（函数版本回退，保留新迁移）；
  3. 若必须先回退旧路径，则须**先恢复旧 RPC 执行权**（反向 `grant execute ... to anon, authenticated`），
     这是一次显式的安全退化操作，需架构师书面批准并重新计入撤权窗口。
- `drop table auth_login_attempts` 会让限频失效（EF 写记录失败 → fail-closed 500），属于**不可接受的回滚方向**；
  需要停用限频时用开关 A 切 `legacy`，而不是删表。

## 7. T0 定义与撤权时点

**T0 = 前端 Pages 部署成功**（`gh-pages` 新构建上线、`https://hiwebtop2026.github.io/HNGK2026/` 已加载含 `authStore` 改造的 bundle）。

- **不是** PR #11 合并时刻；
- **不是** 迁移执行时刻；
- **不是** Edge Function 部署时刻。

| 节点 | 相对时间 | 说明 |
|---|---|---|
| T0 | Pages 部署成功 | 撤权计时起点 |
| 最早可撤 | T0 + 1 天 | 旧 RPC 连续 24h < 1% 且成功率差 ≤ 0.5pp、旧 bundle < 0.5% |
| **硬上限 / 最晚撤权** | **T0 + 7 天** | **无条件执行**：无流量数据、旧 bundle 未降到 0.5% 以下、回滚开关 B 未下线，都照撤 |
| abuse 触发 | 24 小时内 | 旧 RPC 调用异常 / 单 IP > 10 次每分 / 异常响应码 / 「该昵称未注册」文案回植 |
| `DROP FUNCTION` | 撤权后再观察 7 天 | 独立迁移 |

**「回滚能力下线」不再是撤权前置条件**（v2.2）：它是**应在 T0+7 前完成的目标**
（旧 bundle 占比 < 0.5%、开关 B 从代码里移除），到点未完成也照撤，
剩余旧 bundle 用强制刷新提示 + 开关 A 消化；撤权后回滚只走新 EF 与新迁移（见 §6 的后果说明）。

撤权迁移（本阶段**不执行**，仅备查）：

```sql
revoke all on function public.get_email_by_nickname(text) from public;
revoke all on function public.get_email_by_nickname(text) from anon, authenticated;
grant execute on function public.get_email_by_nickname(text) to service_role;
```

执行前后各跑一次 §5.7 的 `has_function_privilege`：撤权后 `anon`/`auth` 必须均为 `f`、`service_role` 为 `t`。

## 8. 上线门禁与留证对照

### 8.1 pre-deploy 门禁（G1–G7，**前端发布前必须全部通过**）

| 门禁 | 对应本清单章节 | 证据 |
|---|---|---|
| G1 preflight 通过 | §2 | 命令输出（含 `PREFLIGHT PASSED`） |
| G2 两个迁移执行成功 + 自检通过 | §3.2 | SQL Editor 输出 + §5.1~5.3 查询结果 |
| G3 **50 组**延迟校准（p50 差 < 50ms、p95 差 < 100ms，**发布前直连 EF**） | §4.4 | 样本原始数据 + p50/p95 计算表（回填契约 §4.4）+ 常量变更 commit / 部署记录 |
| G4 平台 IP 头实测被网关覆盖写入 | §4 部署后 | 两次 curl（伪造头 / 不伪造头）对照 |
| G5 两个平台头都不存在 → 不得上线 | §4 | G4 结论 + 显式签字 |
| G6 `config.toml` 与 linked project 对齐 | §4.1 | `supabase projects list` + `supabase/.temp/project-ref` |
| G7 网关鉴权抽查（含 send-otp 仍 401） | §5.4 | 两条 `curl -i` |

**判定**：G1–G7 任一未通过或未留证 → **不得发布前端**（不得进入 T0）。

### 8.2 post-deploy 监控与回滚触发（M1–M4，**不是上线门禁**）

| 观测项 | 判定 / 触发 | 证据 |
|---|---|---|
| M1 日志脱敏（原 G8） | 上线 24h 内抽查 password / 验证码 / 邮箱 / token 命中数；**命中 0 为正常，24h 观察期本身不阻塞上线**，非 0 才触发处置 | 日志检索截图 |
| M2 旧 RPC 流量 | 连续 24h < 1% → 可提前撤权；异常非零增量 → §7 abuse 24h 内撤权 | PostgREST 日志 |
| M3 昵称登录成功率 | 相对 T0 前 7 天基线差 ≤ 0.5pp；超出则排查，必要时走 §6 的 A/B 开关 | 成功率看板 |
| M4 延迟 / 429 占比 | 超基线 3 倍 → 排查是否调整 floor 或窗口 | 指标截图 |

## 9. 本材料边界

- 只包含可执行 SQL 与操作步骤，**不含任何密钥**；占位符需在执行环境注入。
- 未执行任何线上迁移 / 部署 / secret 变更；PR #11 保持 open。
- SQL Editor 版与仓库 CLI 版**仅差** `BEGIN;` / `COMMIT;` 两行（COMMENT 修正已合入仓库 `7750bb9`，
  两条 diff 复核均为空，见 §0.1）。
- 实测记录（本地 PostgreSQL 引擎，非线上）：
  - 文件 1 独立执行成功；文件 2 独立执行成功；
  - 两文件在同一库按 ①→② 顺序执行成功，`resolve_email_by_nickname` 可调用（空库返回 `NULL`），
    `auth_login_attempts` 为 `RLS=t / policies=0`；
  - 破坏态（`profiles` FORCE RLS）下文件 1 的 `RAISE EXCEPTION` 使整段事务回滚，残留函数数 = 0。
