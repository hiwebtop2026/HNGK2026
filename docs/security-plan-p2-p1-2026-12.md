# 安全修复可评审方案（P2 / P1）

- 仓库：HNGK2026（`hiwebtop2026/HNGK2026`，默认分支 `main`）
- 文档版本：2026-12-16 / v1（仅方案，不含任何可执行改动）
- 范围：P2（`get_email_by_nickname` 匿名邮箱枚举）、P1（RLS/函数定义多处漂移 + CI 守卫）
- 硬约束：本方案**不改动**任何源码、SQL、脚本；不触碰根目录一次性采集/调试产物；不引入新的第三方依赖；`service_role` 仅出现在服务端 / Edge Function 设计中。

---

## 0. 结论摘要

| 项 | 现状是否如描述 | 真正风险 | 能否一次消除 |
|---|---|---|---|
| P2 | 基本一致，但**短期方案无法真正消除枚举**（见 §1.2 差异 A/B） | 匿名者可用公开 anon key 无限频地把「昵称 → 完整邮箱」批量落地，并额外获得「该昵称是否注册」的存在性预言机 | 不能。短期只能消除 `search_path` / 授权漂移；消除枚举必须走根治方案（服务端解析 + 撤销 anon EXECUTE） |
| P1 | 行号有小偏差（§2.1 差异 D） | 真正冲突不是「策略漂移」，而是 `scripts/update_profiles_rls.sql` 会用旧函数体**覆盖并抹掉** P2 的 `search_path` 加固 | 能。归档为 `.sql.md` + CI 单一真源守卫即可收敛 |

两项的上线顺序有依赖：**P1 的归档必须先于 P2 的 M1 迁移落地**，否则 M1 刚加固的函数可能被任何人重新执行一次旧脚本打回原形。

---

## 1. P2：`get_email_by_nickname` 匿名邮箱枚举

### 1.1 现状核实（证据到文件行号）

| # | 核实项 | 结论 | 证据 |
|---|---|---|---|
| 1 | 函数定义 | `SECURITY DEFINER`，plpgsql，**无** `SET search_path`，**无** `REVOKE` | [profiles_table_setup.sql](file:///workspace/HNGK2026-j1xhc5i2/profiles_table_setup.sql#L29-L38)；[scripts/update_profiles_rls.sql](file:///workspace/HNGK2026-j1xhc5i2/scripts/update_profiles_rls.sql#L11-L20) 为同一份旧定义的复制 |
| 2 | 是否固定 search_path | 全仓 `SET search_path` / `ALTER FUNCTION ... SET` **0 命中** | `grep -rn "SET search_path\|ALTER FUNCTION" --include='*.sql'` |
| 3 | EXECUTE 授权现状 | 仓库内**没有任何** `GRANT`/`REVOKE ... ON FUNCTION`（0 命中）→ 完全依赖 PostgreSQL「新建函数默认 `GRANT EXECUTE TO PUBLIC`」 | 同上 grep；`anon` 因此天然可执行 |
| 4 | 函数内表引用是否限定 schema | **已限定** `public.profiles`（`profiles_table_setup.sql:33`）→ 目前不存在「`pg_temp.profiles` 影子表劫持」这条实际可利用链路 | 见 §1.2 差异 C |
| 5 | `profiles` 的 RLS | 唯一真源：先 `ENABLE RLS` 并清空全部策略，再只建 `profiles_select_own` / `profiles_update_own`（`TO authenticated`，`auth.uid() = id`）→ anon 对表**无任何** SELECT 权限 | [20261215000000_rls_single_source.sql](file:///workspace/HNGK2026-j1xhc5i2/supabase/migrations/20261215000000_rls_single_source.sql#L37-L69)、[:100-L113](file:///workspace/HNGK2026-j1xhc5i2/supabase/migrations/20261215000000_rls_single_source.sql#L100-L113) |
| 6 | 函数是否绕过 RLS | 是。`SECURITY DEFINER` 以 owner（Supabase 项目通常为 `postgres`）身份执行，表 owner 默认不受 RLS 约束 → **RLS 对这条通道完全无效**。这也解释了为什么「把 profiles 的 anon 权限收干净」并不能修掉本漏洞 | 同上 + PostgreSQL RLS 语义 |
| 7 | 客户端调用链 | `createClient(URL, ANON_KEY)` → `supabase.rpc('get_email_by_nickname', {p_nickname})` → 仅在 `login()` 的非邮箱分支被调用 → 登录页输入框文案即「邮箱或昵称」 | [src/lib/supabase.ts](file:///workspace/HNGK2026-j1xhc5i2/src/lib/supabase.ts#L9-L24)；[src/store/authStore.ts](file:///workspace/HNGK2026-j1xhc5i2/src/store/authStore.ts#L129-L149)、[:399-L408](file:///workspace/HNGK2026-j1xhc5i2/src/store/authStore.ts#L399-L408)；[src/pages/AuthPage.tsx](file:///workspace/HNGK2026-j1xhc5i2/src/pages/AuthPage.tsx#L134-L147)、[:316-L338](file:///workspace/HNGK2026-j1xhc5i2/src/pages/AuthPage.tsx#L316-L338) |
| 8 | 调用时机 | **登录前**（未认证、anon 角色）即触发；密码校验 `signInWithPassword` 在其后 | `authStore.ts:402` 在 `:411` 之前 |
| 9 | 失败语义 | `NULL` 直接翻译成「该昵称未注册」→ 本身构成**存在性预言机**，即使攻击者拿不到邮箱，也能判定昵称是否被占用 | [authStore.ts:403-406](file:///workspace/HNGK2026-j1xhc5i2/src/store/authStore.ts#L403-L406) |
| 10 | 限流 / 审计 | 函数体无任何计数、延迟、日志；RPC 走 PostgREST，不写 `usage_logs` → **无限频、无审计** | `profiles_table_setup.sql:29-38` 全文 |
| 11 | `send-otp` Edge Function 现状 | 只接受 `{email, nickname}`，**要求 email 含 `@`**，不做昵称解析；无 CORS/OPTIONS 处理（非 POST 一律 405，浏览器预检会失败）；无限频；`service_role` 客户端用于写 `auth_otps` 与发信；未配置 SendGrid 时返回 500 且**不**回传验证码（此项已有正确加固） | [supabase/functions/send-otp/index.ts](file:///workspace/HNGK2026-j1xhc5i2/supabase/functions/send-otp/index.ts#L6-L35)、[:45-L50](file:///workspace/HNGK2026-j1xhc5i2/supabase/functions/send-otp/index.ts#L45-L50) |
| 12 | 前端是否真的在调 `send-otp` | **没有**。`src/` 全仓无 `functions.invoke`（0 命中）；`authStore.sendOtp` 走的是 Supabase Auth 自带 `signInWithOtp`，且 `sendOtp` 在 `pages/` 内**无任何调用点** | [authStore.ts:237-279](file:///workspace/HNGK2026-j1xhc5i2/src/store/authStore.ts#L237-L279)；`grep -rn "sendOtp\|functions.invoke" src/` 仅命中 store 定义 |
| 13 | `auth_otps` 表 DDL | 仓库内 `auth_otps_table_setup.sql` 是 **0 字节空文件** → 表结构无仓库来源，EF 依赖线上既有表 | `wc -c auth_otps_table_setup.sql` → `0` |
| 14 | 相关测试 | `authStore.test.ts` 把 `supabase` mock 成 `null`，昵称查询分支**零覆盖** | [src/store/authStore.test.ts](file:///workspace/HNGK2026-j1xhc5i2/src/store/authStore.test.ts#L4-L7) |

### 1.2 与任务描述不符 / 需要修正的判断

- **差异 A（关键）：短期方案不能把 EXECUTE 只授给 `authenticated`。**
  任务要求「按登录流程显式授权」，但昵称登录发生在**登录前**，调用者是 `anon`（`authStore.ts:399-408`）。若迁移只 `GRANT ... TO authenticated`，昵称登录会直接失效（表现为「该昵称未注册，请检查昵称或使用邮箱登录」）。短期只能：`REVOKE ALL ... FROM PUBLIC` + **显式** `GRANT EXECUTE ... TO anon, authenticated`。这只是把「靠默认授权」改成「靠显式授权」，**不降低枚举风险**，必须如实说明，不能把它当缓解措施卖。

- **差异 B：把解析移到 `send-otp` 后，「客户端只传昵称」与现有密码登录不兼容。**
  现有登录是密码登录（`signInWithPassword`，`authStore.ts:411-414`），OTP 只用于注册（`verifyOtpAndRegister` 用 Supabase Auth 自带 `verifyOtp`，`authStore.ts:314-318`）。若客户端只传昵称、Edge Function 只回「已发送」，登录就必须改成验证码登录，属于产品级变更。因此根治方案给出两条可落地路径（B1 服务端代校验密码 / B2 改验证码登录），并推荐 B1（登录 UX 不变）。

- **差异 C：`search_path` 缺失当前**不是**可直接利用的提权链。**
  函数体引用写作 `public.profiles`（已限定 schema），`nickname = p_nickname` 用的也是 `pg_catalog` 的 `text = text`，不存在「临时 schema 影子对象劫持」的实际路径。它的真实性质是：**加固基线缺失**（Supabase Linter 会报 `function_search_path_mutable`）+ **定义散落导致漂移**。分级上仍应按 P2 修，但不要把它描述成「可被 `pg_temp` 劫持的严重提权」，否则评审会被代码事实反驳。

- **差异 D：`send-otp` 是「未接线的死代码」，不是现役链路。**
  「把解析移到 `send-otp`」实质是**新建服务端通道 + 前端首次接线**，不是重构既有调用。工作量与回归面要按「新功能」估，同时必须补 CORS/OPTIONS（否则浏览器 `invoke` 在预检阶段就被 405 挡住）。

### 1.3 威胁与影响面

**攻击路径（当前可直接复现）**

```bash
curl -s -X POST "$SUPABASE_URL/rest/v1/rpc/get_email_by_nickname" \
  -H "apikey: $VITE_SUPABASE_ANON_KEY" \
  -H "Authorization: Bearer $VITE_SUPABASE_ANON_KEY" \
  -H "Content-Type: application/json" \
  -d '{"p_nickname":"张三"}'
# → "zhangsan@qq.com"   (昵称不存在则返回 null)
```

anon key 会随构建产物下发（`vite` 的 `VITE_` 前缀变量被内联，`deploy.yml:37-41` 也有说明），任何访客都能取到。

| 维度 | 说明 |
|---|---|
| 机密性 | 昵称是低熵、可猜测的标识（2–20 字符、中文昵称常见），配合字典可批量建立「昵称 ↔ 邮箱」映射；邮箱属可识别个人信息 |
| 完整性 / 可用性 | 不直接篡改数据，但为后续撞库、钓鱼提供输入 |
| 后续杀伤链 | ① 定向钓鱼：以「志愿助手」名义向已知邮箱发假验证码/改密通知；② 撞库：同一邮箱在多站复用密码；③ 定向骚扰；④ 结合「昵称是否注册」判定做账号预注册/抢占 |
| 受影响人群 | 海南高考考生及家长，未成年人比例不低 → 个人信息保护要求更高 |
| 合规 | 违反最小必要与告知同意原则；邮箱泄露属需评估通报的安全事件 |
| 放大因素 | 无限频、无审计、无告警；`SECURITY DEFINER` 绕过 RLS；失败语义还会额外泄露「昵称是否存在」 |
| 不可用现状 | 无任何调用量监控，事后无法判断是否已被枚举 |

**评级**：可用性影响低、机密性影响高、利用门槛极低（无凭据、单个 HTTP 请求）→ 定级 P2 合理，建议同时开「是否已发生枚举」的取证任务（查 PostgREST/Supabase 日志中 `rpc/get_email_by_nickname` 的历史调用量与来源分布）。

### 1.4 变更设计 A：短期迁移（M1，止血 + 收敛定义）

**目标**：把函数收进 `supabase/migrations/`，固定 `search_path`，把「默认 PUBLIC 授权」改为「显式最小授权」，并让 `profiles_table_setup.sql` 的旧定义**不可执行**。
**非目标**：不消除匿名枚举（做不到，见差异 A）。

#### M1 SQL 草案（新建文件，实施阶段创建）

`supabase/migrations/20261216090000_harden_get_email_by_nickname.sql`

```sql
-- ============================================================
-- 加固 public.get_email_by_nickname
-- ------------------------------------------------------------
-- 背景：该函数原定义在 profiles_table_setup.sql，SECURITY DEFINER 但
--       未固定 search_path，且完全依赖 PostgreSQL 默认的 PUBLIC EXECUTE，
--       导致匿名用户可按昵称无限频取回 profiles.email（邮箱枚举）。
--
-- 本迁移做三件事（不改变函数签名，不改客户端调用方式）：
--   1) 固定 search_path = public, pg_temp；
--   2) 收回 PUBLIC 默认授权，再按登录流程显式授权给 anon/authenticated
--      （昵称登录发生在登录前，调用者必然是 anon，不可只授 authenticated）；
--   3) 空/过短入参直接短路，避免无意义扫描。
--
-- 注意：本迁移**不消除**匿名枚举能力。消除需要 M2（解析下沉到 Edge
--       Function）+ M3（REVOKE EXECUTE FROM anon）。
-- 幂等：可重复执行。
-- ============================================================

begin;

create or replace function public.get_email_by_nickname(p_nickname text)
returns text
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_email text;
begin
  if p_nickname is null or length(btrim(p_nickname)) < 2 then
    return null;
  end if;

  select p.email
    into v_email
  from public.profiles p
  where p.nickname = btrim(p_nickname)
  limit 1;

  return v_email;
end;
$$;

-- 先收回继承自 PUBLIC 的默认权限，再显式授予最小角色
revoke all on function public.get_email_by_nickname(text) from public;
revoke all on function public.get_email_by_nickname(text) from anon, authenticated;
grant execute on function public.get_email_by_nickname(text) to anon, authenticated;

commit;
```

> 说明：不写 `ALTER FUNCTION ... OWNER TO ...`。迁移执行角色在 Supabase 上通常是 `postgres`，强改 owner 会在以 `supabase_admin` 执行的场景报错；owner 现状用下面的核对 SQL 检查即可。

#### M1 附带加固（建议同批，独立语句，可单独回滚）

`handle_new_user()` 存在完全相同的「`SECURITY DEFINER` 无 `SET search_path`」问题（`profiles_table_setup.sql:41-52`）。函数体全部使用限定名 `public.profiles`，因此这里的 `SET search_path` 是**纯加固、零行为变化**：

```sql
-- 同批可选：仅固定 search_path，不改函数体
alter function public.handle_new_user() set search_path = public, pg_temp;
```

若评审希望严格限定在 P2 范围内，可把这两条拆成两个迁移，互不阻塞。

#### 旧定义降级方式（`profiles_table_setup.sql`，不删除文件）

只把 **:27–38** 这段可执行定义替换为注释块；`:8-18`（建表/索引）、`:41-58`（触发器）保持不变：

```sql
-- 7. 昵称查询函数（已迁出本文件，禁止在此重新定义）
-- 定义与授权已收敛到唯一真源：
--     supabase/migrations/20261216090000_harden_get_email_by_nickname.sql
-- 该迁移负责：SET search_path = public, pg_temp、REVOKE ALL FROM PUBLIC、
--             GRANT EXECUTE TO anon, authenticated。
-- 请勿在本文件恢复 CREATE FUNCTION：旧定义会覆盖加固后的函数体并抹掉
-- search_path（CREATE OR REPLACE 会重置 SET 子句），造成加固回退。
-- 历史版本（禁止执行）：
--   CREATE OR REPLACE FUNCTION public.get_email_by_nickname(p_nickname TEXT)
--   RETURNS TEXT AS $$ BEGIN RETURN (SELECT email FROM public.profiles
--   WHERE nickname = p_nickname LIMIT 1); END; $$ LANGUAGE plpgsql SECURITY DEFINER;
```

同时把文件头注释（`:20-25`）的措辞从「本文件只负责…昵称查询函数」改为「本文件不包含任何策略与函数定义」，与事实对齐。

#### M1 上线后核对 SQL（只读，人工在 Dashboard 执行）

```sql
select p.proname,
       pg_get_function_identity_arguments(p.oid) as args,
       p.prosecdef                              as security_definer,
       p.proconfig                              as function_settings,
       pg_get_userbyid(p.proowner)              as owner,
       has_function_privilege('anon',          p.oid, 'execute') as anon_can_execute,
       has_function_privilege('authenticated', p.oid, 'execute') as authenticated_can_execute,
       has_function_privilege('service_role',  p.oid, 'execute') as service_role_can_execute
from pg_proc p
join pg_namespace n on n.oid = p.pronamespace
where n.nspname = 'public'
  and p.proname in ('get_email_by_nickname', 'handle_new_user');
```

期望：`function_settings` 含 `search_path=public, pg_temp`；`anon_can_execute = true`（M1 阶段如此，M3 后必须为 false）；`owner` 为 `postgres`；`service_role_can_execute = true`。

并追加一条「匿名直读表」的反证（应为 0 行）：

```sql
select policyname, cmd, roles from pg_policies
where schemaname = 'public' and tablename = 'profiles';
-- 期望只有 profiles_select_own / profiles_update_own，且 roles = {authenticated}
```

### 1.5 变更设计 B：根治方案（M2 + M3）

**目标**：客户端不再持有任何「昵称 → 邮箱」能力；解析只在 `send-otp` Edge Function 内用 `service_role` 完成；最终 `REVOKE EXECUTE ... FROM anon`（并视情况 `DROP FUNCTION`）。

#### 1.5.1 接口变更（`POST /functions/v1/send-otp`）

统一封套，按 `action` 路由；响应**永不包含邮箱**。

请求：

```jsonc
// A. 昵称登录（推荐路径 B1：服务端代校验密码）
{ "action": "login_by_nickname", "nickname": "小明", "password": "Passw0rd" }

// B. 发验证码（注册 / 改密），两种入参二选一
{ "action": "send_otp", "email": "user@example.com" }
{ "action": "send_otp", "nickname": "小明" }        // 服务端解析后发信，不回显邮箱
```

响应：

```jsonc
// login_by_nickname 成功
{ "success": true, "data": {
    "access_token": "...", "refresh_token": "...", "expires_in": 3600,
    "user": { "id": "uuid", "nickname": "小明" } } }

// send_otp 成功（不区分昵称是否存在）
{ "success": true, "data": { "sent": true, "expires_in": 600, "resend_after": 60 } }

// 失败
{ "success": false, "code": "RATE_LIMITED", "error": "请求过于频繁，请稍后再试", "retry_after": 42 }
```

错误码表（`code` 为新增稳定字段，`error` 保留中文直显）：

| HTTP | code | 触发条件 | 客户端文案 | 备注 |
|---|---|---|---|---|
| 400 | `INVALID_BODY` | 非 JSON / 缺 `action` | 请求参数有误 | |
| 400 | `INVALID_NICKNAME_FORMAT` | 昵称去空格后长度不在 2–20 | 昵称长度2-20个字符 | 与前端校验一致 |
| 400 | `INVALID_EMAIL` | `email` 不含 `@` | 请输入正确的邮箱地址 | |
| 405 | `METHOD_NOT_ALLOWED` | 非 POST/OPTIONS | — | 需先处理 OPTIONS |
| 429 | `RATE_LIMITED` | 命中限频 | 请求过于频繁，请稍后再试 | 带 `Retry-After` |
| 401 | `AUTH_FAILED` | 昵称不存在 **或** 密码错 | 昵称或密码错误 | **必须合并**，否则仍是枚举预言机 |
| 403 | `FORBIDDEN_ORIGIN` | Origin 不在白名单 | 非法请求来源 | 可选，建议开 |
| 502 | `EMAIL_SEND_FAILED` | SendGrid 非 2xx | 邮件发送失败，请稍后重试 | |
| 503 | `EMAIL_NOT_CONFIGURED` | 缺 `SENDGRID_API_KEY` | 邮件服务未配置，请联系管理员 | 保留现有「不回传验证码」的正确行为 |
| 500 | `INTERNAL` | 其他异常 | 服务器繁忙，请稍后再试 | 不泄漏堆栈 |

#### 1.5.2 Edge Function 关键片段

`supabase/functions/send-otp/index.ts`（改造要点，仅关键段）：

```ts
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

const SENDGRID_API_KEY = Deno.env.get('SENDGRID_API_KEY');
const FROM_EMAIL = Deno.env.get('FROM_EMAIL') || 'no-reply@haogaokao.dev';
const ALLOWED_ORIGINS = (Deno.env.get('ALLOWED_ORIGINS') || '')
  .split(',').map((s) => s.trim()).filter(Boolean);

const CORS = {
  'Access-Control-Allow-Origin': '',        // 按请求 Origin 动态回填
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Vary': 'Origin',
};

function json(status: number, body: unknown, origin: string | null) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...CORS,
               ...(origin ? { 'Access-Control-Allow-Origin': origin } : {}) },
  });
}

// service_role 仅在服务端；前端永远拿不到
const admin = createClient(
  Deno.env.get('SUPABASE_URL')!,
  Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!,
  { auth: { autoRefreshToken: false, persistSession: false } }
);

const NICK_RE = /^.{2,20}$/u;   // 与前端校验一致：2–20 字符

// —— 昵称 → 邮箱：唯一的解析点，只在服务端发生 ——
async function resolveEmailByNickname(nickname: string): Promise<string | null> {
  const { data, error } = await admin
    .from('profiles')
    .select('email')
    .eq('nickname', nickname)          // 参数化相等匹配，禁止字符串拼接
    .maybeSingle();
  if (error) throw new Error(`profile_lookup_failed: ${error.message}`);
  return data?.email ?? null;
}

// —— 限频：必须在解析之前执行，且不区分昵称是否存在 ——
async function checkRateLimit(key: { nickname?: string; ip: string }) {
  // 位置：handleSendOtp / handleLoginByNickname 的**第一行**
  // 规则（示例）：同昵称 60s/1 次、10min/3 次、24h/10 次；同 IP 10min/20 次
  // 数据源：public.auth_rate_limits（见 §1.5.3），或已有 auth_otps.created_at
  const now = Date.now();
  const windows = [
    { ms: 60_000,  limit: 1  },
    { ms: 600_000, limit: 3  },
    { ms: 86_400_000, limit: 10 },
  ];
  const { data, error } = await admin
    .from('auth_rate_limits')
    .select('created_at')
    .eq('bucket', key.nickname ?? key.ip)   // 昵称维度为主，IP 为辅
    .gte('created_at', new Date(now - 86_400_000).toISOString());
  if (error) throw new Error(`rate_limit_unavailable: ${error.message}`);
  for (const w of windows) {
    const hits = (data ?? []).filter((r) => now - new Date(r.created_at).getTime() < w.ms).length;
    if (hits >= w.limit) {
      const oldest = Math.min(...data!
        .filter((r) => now - new Date(r.created_at).getTime() < w.ms)
        .map((r) => new Date(r.created_at).getTime()));
      return Math.ceil((w.ms - (now - oldest)) / 1000);
    }
  }
  return 0; // 0 = 放行
}

async function handleSendOtp(body: any, ip: string, origin: string | null) {
  const nickname: string | undefined = body.nickname?.trim();
  const emailInput: string | undefined = body.email?.trim();

  if (!nickname && !emailInput) return json(400, { success: false, code: 'INVALID_BODY', error: '请求参数有误' }, origin);
  if (nickname && !NICK_RE.test(nickname)) {
    return json(400, { success: false, code: 'INVALID_NICKNAME_FORMAT', error: '昵称长度2-20个字符' }, origin);
  }
  if (emailInput && !emailInput.includes('@')) {
    return json(400, { success: false, code: 'INVALID_EMAIL', error: '请输入正确的邮箱地址' }, origin);
  }

  // 1) 限频（在解析之前，避免通过响应差异侧信道判定昵称是否存在）
  const wait = await checkRateLimit({ nickname: nickname ?? emailInput, ip });
  if (wait > 0) {
    return new Response(JSON.stringify({
      success: false, code: 'RATE_LIMITED', error: '请求过于频繁，请稍后再试', retry_after: wait,
    }), { status: 429, headers: { 'Content-Type': 'application/json', 'Retry-After': String(wait) } });
  }

  // 2) 解析邮箱：昵称不存在时**不发信，但返回同样的成功响应**
  const email = emailInput ?? (nickname ? await resolveEmailByNickname(nickname) : null);
  if (!email) {
    await admin.from('auth_rate_limits').insert({ bucket: nickname ?? ip, action: 'send_otp_miss' });
    return json(200, { success: true, data: { sent: true, expires_in: 600, resend_after: 60 } }, origin);
  }

  // 3) 记录一次配额占用，再生成验证码 / 写 auth_otps / 发信（沿用现有实现）
  await admin.from('auth_rate_limits').insert({ bucket: nickname ?? email, action: 'send_otp' });
  // ...（现有 code / expires_at / insert auth_otps / SendGrid 段落保持不变）...
  if (!SENDGRID_API_KEY) {
    return json(503, { success: false, code: 'EMAIL_NOT_CONFIGURED', error: '邮件服务未配置，请联系管理员' }, origin);
  }
  return json(200, { success: true, data: { sent: true, expires_in: 600, resend_after: 60 } }, origin);
}

async function handleLoginByNickname(body: any, ip: string, origin: string | null) {
  const nickname = String(body.nickname ?? '').trim();
  const password = String(body.password ?? '');
  if (!NICK_RE.test(nickname) || !password) {
    return json(400, { success: false, code: 'INVALID_BODY', error: '请求参数有误' }, origin);
  }

  const wait = await checkRateLimit({ nickname, ip });
  if (wait > 0) {
    return json(429, { success: false, code: 'RATE_LIMITED', error: '请求过于频繁，请稍后再试', retry_after: wait }, origin);
  }

  const email = await resolveEmailByNickname(nickname);
  // 昵称不存在与密码错返回完全相同的响应，防止枚举
  if (!email) {
    await admin.from('auth_rate_limits').insert({ bucket: nickname, action: 'login_miss' });
    return json(401, { success: false, code: 'AUTH_FAILED', error: '昵称或密码错误' }, origin);
  }

  // 用 anon key 调 GoTrue 密码授权（EF 内置环境变量，无需额外密钥）
  const tokenRes = await fetch(`${Deno.env.get('SUPABASE_URL')}/auth/v1/token?grant_type=password`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'apikey': Deno.env.get('SUPABASE_ANON_KEY')!,
    },
    body: JSON.stringify({ email, password }),
  });

  await admin.from('auth_rate_limits').insert({
    bucket: nickname, action: tokenRes.ok ? 'login_ok' : 'login_fail',
  });

  if (!tokenRes.ok) {
    return json(401, { success: false, code: 'AUTH_FAILED', error: '昵称或密码错误' }, origin);
  }

  const session = await tokenRes.json();   // { access_token, refresh_token, expires_in, user }
  return json(200, {
    success: true,
    data: {
      access_token: session.access_token,
      refresh_token: session.refresh_token,
      expires_in: session.expires_in,
      user: { id: session.user?.id, nickname },
    },
  }, origin);
}

export default async function handler(req: Request): Promise<Response> {
  const origin = req.headers.get('origin');
  if (origin && ALLOWED_ORIGINS.length > 0 && !ALLOWED_ORIGINS.includes(origin)) {
    return json(403, { success: false, code: 'FORBIDDEN_ORIGIN', error: '非法请求来源' }, null);
  }
  if (req.method === 'OPTIONS') {
    // 204 不带响应体
    return new Response(null, { status: 204, headers: { ...CORS, ...(origin ? { 'Access-Control-Allow-Origin': origin } : {}) } });
  }
  if (req.method !== 'POST') return json(405, { success: false, code: 'METHOD_NOT_ALLOWED' }, origin);

  const ip = (req.headers.get('x-forwarded-for') ?? '').split(',')[0].trim() || 'unknown';
  try {
    const body = await req.json();
    if (body.action === 'login_by_nickname') return await handleLoginByNickname(body, ip, origin);
    if (body.action === 'send_otp' || body.action === undefined) return await handleSendOtp(body, ip, origin);
    return json(400, { success: false, code: 'INVALID_BODY', error: '请求参数有误' }, origin);
  } catch (_e) {
    return json(500, { success: false, code: 'INTERNAL', error: '服务器繁忙，请稍后再试' }, origin);
  }
}
```

要点：
1. **解析只发生一次**，且只返回 session 或「已发送」，邮箱字段永不出现在响应里；
2. **限频位置在解析之前**（`checkRateLimit` 是每个 handler 的第一步），避免「已被限频」与「昵称不存在」的响应差异被用来做侧信道；
3. `service_role` 只用于 `profiles` 读取与 `auth_otps` / `auth_rate_limits` 写入，EF 不提供任何通用 SQL 透传；
4. 鉴权用 `SUPABASE_ANON_KEY` 调 GoTrue，**不**用 `service_role` 伪造用户身份，避免绕过 Auth 的审计与限频。

#### 1.5.3 限频存储 DDL（如需新表）

因 `auth_otps_table_setup.sql` 为 0 字节、仓库无表结构（§1.1 #13），不能假定其含 `created_at`。建议新增独立表，避免耦合：

`supabase/migrations/20261216100000_auth_rate_limits.sql`

```sql
create table if not exists public.auth_rate_limits (
  id         bigserial primary key,
  bucket     text        not null,          -- '昵称' 或 'ip:xxx'
  action     text        not null,          -- send_otp | send_otp_miss | login_ok | login_fail
  created_at timestamptz not null default now()
);

create index if not exists auth_rate_limits_bucket_created_idx
  on public.auth_rate_limits (bucket, created_at desc);

-- 仅 service_role（Edge Function）访问：启用 RLS 且不建任何策略
alter table public.auth_rate_limits enable row level security;

-- 保留 7 天，避免无限增长（可选：由 EF 或 pg_cron 定期清理）
-- delete from public.auth_rate_limits where created_at < now() - interval '7 days';
```

> 若线上 `auth_otps` 确认有 `created_at`，可省掉本表，直接复用；两种选择都写进评审，属于二选一。

#### 1.5.4 M3：撤销匿名执行权（客户端切换并观察之后）

```sql
-- supabase/migrations/20261216120000_revoke_nickname_lookup.sql
begin;
-- 登录前不再需要该函数：解析已在 Edge Function 内完成
revoke execute on function public.get_email_by_nickname(text) from anon;
revoke execute on function public.get_email_by_nickname(text) from authenticated;
-- service_role 保留（不回滚：它本就不是匿名可达角色）
commit;
```

后续可选（再等一个发布周期）：

```sql
-- supabase/migrations/20261216150000_drop_nickname_lookup.sql
drop function if exists public.get_email_by_nickname(text);
```

**顺序硬约束**：M3 必须在「客户端已不调用 RPC + 观察期调用量为 0」之后。提前 REVOKE 会让未刷新的旧页面昵称登录直接失败（SPA 长时间驻留是被低估的风险）。

#### 1.5.5 客户端改造点（实施阶段，本方案不改）

| 位置 | 现状 | 改造 |
|---|---|---|
| `authStore.ts:26` `findEmailByNickname` | 公开 API，返回邮箱 | 从 `AuthState` 移除；如需保留仅作内部函数且不再 `rpc` |
| `authStore.ts:129-149` | `supabase.rpc('get_email_by_nickname')` | 改为 `supabase.functions.invoke('send-otp', { body: { action:'login_by_nickname', nickname, password } })`；成功用 `supabase.auth.setSession({access_token, refresh_token})` 建立本地会话 |
| `authStore.ts:399-408` | 先解析邮箱再 `signInWithPassword` | 邮箱入参走原有 `signInWithPassword`；昵称入参走 EF；两条路径错误文案统一为「昵称或密码错误」 |
| `authStore.ts:43-81` `translateSupabaseError` | 按字符串匹配 | 增加对 `code` 的映射（`RATE_LIMITED` / `AUTH_FAILED` / `EMAIL_NOT_CONFIGURED` / `INTERNAL`），字符串匹配作为兜底 |
| `authStore.ts:237-279` `sendOtp` | `supabase.auth.signInWithOtp`，且无调用点 | 明确二选一：①继续用 Supabase Auth 内置 OTP（则 EF 仅承载昵称登录）②改调 EF `send_otp`。**不能两套并存**，否则验证码来源分叉（`auth_otps` vs GoTrue） |
| `AuthPage.tsx:134-147` | 直接 `login(email, password)` | 不变；但 `:404` 的「该昵称未注册」文案必须改为「昵称或密码错误」 |
| `authStore.test.ts` | 未覆盖昵称分支 | 补 EF 分支单测（mock `functions.invoke` 与 `setSession`），覆盖 401/429/成功三种 |

### 1.6 上线顺序与回滚（P2）

| 阶段 | 动作 | 验证 | 回滚 |
|---|---|---|---|
| S0 | 取证基线：导出 `pg_proc`/ACL、统计历史 `rpc/get_email_by_nickname` 调用量 | 拿到「是否已被枚举」判断 | 无（只读） |
| S1 | 落地 P1 归档（§2），确保旧脚本不再可执行 | `git ls-files 'scripts/*.sql'` 无该文件 | `git mv` 反向 + revert |
| S2 | 执行 M1 迁移；`profiles_table_setup.sql` 旧定义降级；`handle_new_user` 可选加固 | §1.4 核对 SQL：`proconfig` 含 `search_path`，ACL 显式 | 执行本节末尾的 rollback 片段（恢复旧定义与 anon 授权） |
| S3 | 部署 M2（EF 改造 + CORS + 限频表） | 直接 `curl` EF：OPTIONS 204、429、401、success | 重新部署上一版 EF（`supabase functions deploy send-otp --no-verify-jwt` 的旧产物） |
| S4 | 前端切 EF 并发布 | 昵称登录成功；登录埋点成功率与基线对比 | `git revert` 前端提交 + `deploy.yml` 重新发布 |
| S5 | 观察 ≥1 个发布周期，确认 RPC 调用量为 0 | PostgREST 日志计数为 0 | 无（继续观察） |
| S6 | 执行 M3 `REVOKE EXECUTE FROM anon` | 匿名 `curl` RPC 返回 401/403；昵称登录仍成功 | 单条 `grant execute ... to anon`（秒级） |
| S7 | 可选 M4 `DROP FUNCTION` | 同上 | 重跑 M1 的 `create or replace` |

M1 的回滚片段（保留在迁移文件注释里即可）：

```sql
-- rollback M1（仅回滚定义与授权，不推荐长期停留在此状态）
create or replace function public.get_email_by_nickname(p_nickname text)
returns text language plpgsql security definer as $$
begin
  return (select email from public.profiles where nickname = p_nickname limit 1);
end; $$;
grant execute on function public.get_email_by_nickname(text) to anon, authenticated;
```

### 1.7 回归测试清单（P2）

| # | 场景 | 步骤 | 期望 |
|---|---|---|---|
| 1 | 昵称存在 + 密码正确 | 登录页输入昵称 | 登录成功，跳回来源页，`rememberEmail` 正确写入 |
| 2 | 昵称不存在 | 输入不存在的昵称 | M2 后统一「昵称或密码错误」；**不得**出现「该昵称未注册」 |
| 3 | 密码错误 | 昵称存在 + 错密码 | 与 #2 **完全相同的**文案、状态码、响应体 |
| 4 | 枚举探测 | 连续 20 个不存在昵称 | 全部同状态码 / 同响应体 / 响应时间差 < 100ms |
| 5 | OTP 正确 | 注册流程输入正确 6 位码 | 注册成功并自动登录 |
| 6 | OTP 错误 | 输入错误码 | 「验证码错误或已过期，请重新获取」 |
| 7 | OTP 过期 | 写入过期 `auth_otps` 记录后验证 | 同上；`expires_at` 生效，`used=true` 不可复用 |
| 8 | 重发频控（60s） | 60s 内二次请求 | 429 `RATE_LIMITED` + `Retry-After` 在 1–60 之间 |
| 9 | 重发频控（窗口） | 10min 内第 4 次 | 429，且**不**产生新 `auth_otps` 记录 |
| 10 | 邮件服务未配置 | 去掉 `SENDGRID_API_KEY` | 503 `EMAIL_NOT_CONFIGURED`，响应中**无**验证码 |
| 11 | anon 直调 RPC | `curl` `POST /rest/v1/rpc/get_email_by_nickname` | M3 后 401/403；M1 阶段仍为 200（记录为已知残留风险） |
| 12 | 旧页面兼容 | 用改造前构建产物点昵称登录 | M3 前应仍可用；M3 后明确失败 → 用于决定观察期是否够长 |
| 13 | 登录成功率 | 对比上线前后 7 天 login 成功/失败比 | 变化 ≤ 0.5 个百分点 |
| 14 | 登录时延 | p95 对比 | 增量 ≤ 300ms（多一次 EF 往返）；冷启动单独统计 |
| 15 | 错误码映射 | 逐个触发 9 个 `code` | 均落到预期中文文案，无英文/堆栈外泄 |
| 16 | 授权断言 | §1.4 核对 SQL | S2 后 `proconfig` 含 `search_path`；S6 后 `anon_can_execute=false` |
| 17 | 单测/构建 | `npm run test` / `npm run build` / `npm run lint` | 全绿（改造阶段需同步更新 `authStore.test.ts`） |

### 1.8 风险与依赖（P2）

| 类型 | 内容 | 处置 |
|---|---|---|
| 依赖 | 本机无 Supabase 连接、`.env` 未配置（`src/lib/supabase.ts:9-13` 未配置即回退本地模式），线上 ACL / owner / `auth_otps` 实际列**无法离线核实** | S0 先跑 §1.4 核对 SQL 与 `\d auth_otps`，把实际值回填到评审记录后再执行 M1 |
| 依赖 | `auth_otps` DDL 缺失（0 字节文件） | 限频二选一：新增 `auth_rate_limits`（推荐）或确认线上 `auth_otps.created_at` 后复用 |
| 风险 | M3 撤销 anon 后，驻留旧页面（SPA 不刷新 / CDN 缓存）昵称登录失败 | 观察期按「RPC 调用量归零」而非固定天数；必要时先保留 `authenticated` 授权过渡 |
| 风险 | EF 冷启动与额外 RTT 拉高登录 p95 | 监控 p95；必要时前端先本地校验昵称格式减少无效调用 |
| 风险 | IP 维度限频可被 IPv6 / 代理绕过 | 以 `nickname` 为限频主键，IP 仅辅助 |
| 风险 | EF 持 `service_role`，若加入通用查询能力会变成全库读取入口 | 代码评审红线：EF 内只允许 `eq('nickname', 参数)` 单列查询与限频表写入 |
| 风险 | GoTrue 在 EF 内代登录，Auth 日志记录的来源 IP 是 EF 出口 IP | 若合规需要真实来源，评估传递 `X-Forwarded-For`；该头可伪造，默认不启用 |
| 风险 | 短期 M1 **不降低**枚举风险，若被当作「已修复」汇报会造成虚假安全感 | 在发布说明与工单中显式写「M1 仅收敛定义与授权，枚举风险在 M3 关闭」 |
| 风险 | `GRANT EXECUTE TO anon` 的显式授权可能被后续脚本覆盖 | 由 P1 的 CI 守卫（§2.4）拦截迁移目录外的 `GRANT/REVOKE ON FUNCTION` |

---

## 2. P1：`update_profiles_rls.sql` 与 RLS 单一真源冲突

### 2.1 现状核实（含全仓 grep 结果）

**目标文件**：[scripts/update_profiles_rls.sql](file:///workspace/HNGK2026-j1xhc5i2/scripts/update_profiles_rls.sql)

| 行 | 内容 | 性质 |
|---|---|---|
| `:7` | `DROP POLICY IF EXISTS "Anyone can read profile by nickname" ON profiles;` | 策略 DDL（当前为 **no-op**：该策略名在单一真源里不存在） |
| `:9-10` | 注释「创建安全的昵称查询函数（SECURITY DEFINER）」 | 注释 |
| `:11-20` | `CREATE OR REPLACE FUNCTION public.get_email_by_nickname(...) ... SECURITY DEFINER` | **可执行函数定义**，与 P2 的加固目标冲突 |
| `:23` | `SELECT 'Function created: ...'` | 噪音输出 |
| `:26` | `SELECT ... FROM pg_policies` | 只读验证 |

**全仓引用（`get_email_by_nickname` / `update_profiles_rls` 检索）**

| 文件:行 | 用途 | 处置 |
|---|---|---|
| `src/store/authStore.ts:138` | 唯一生产调用点 | P2 处理 |
| `scripts/update_profiles_rls.sql:11,23` | 旧定义 | 本项归档 |
| `scripts/check_and_update_rls.py:39-51` | 用 anon key 探测函数是否存在 | 只读，保留；但 `:65` 打印的 DDL 文案需改（P1-b） |
| `scripts/check_and_update_rls.py:65` | `print("2. 创建安全函数: CREATE OR REPLACE FUNCTION ...")` | **漂移源**：会诱导人工重新执行旧定义 |
| `scripts/test_registration_flow.py:102` | 集成脚本调用 RPC | 方案落地后应改为调 EF（后续任务） |
| `scripts/verify_database_setup.py:57,88` | 校验函数存在性 | 保留 |
| `profiles_table_setup.sql:29-38,70` | 旧定义 + 示例 | P2 降级 |
| `scripts/update_profiles_rls.sql` 被引用情况 | `grep -rn "update_profiles_rls"` → **0 处外部引用**（无脚本 source 它、无 npm script 调用它） | 可安全重命名，不破坏自动化 |

**与单一真源的冲突机制（逐条）**

1. `20261215000000_rls_single_source.sql:37-69` 会 `ENABLE RLS` 并 **DROP 该表全部策略** 后重建；`:100-113` 只建 `profiles_select_own` / `profiles_update_own`。因此 `update_profiles_rls.sql:7` 的 `DROP POLICY` 作用于一个**不存在**的策略名 → 无害空操作。
2. 真正冲突在 `:11-20`：`CREATE OR REPLACE FUNCTION` 会用**旧函数体**替换加固后的定义。`CREATE OR REPLACE` 的语义是「保留 ACL，重置函数定义（含 `SET` 子句）」→ 结果是：**P2 M1 的 `search_path` 加固被抹掉（`proconfig` 变回 NULL），而 `REVOKE`/`GRANT` 授权因 ACL 未被触碰而保留**。也就是说「P1 会把 P2 打回一半」，这个半回退状态最容易被误判为「已修复」。
3. 漂移源不止一个：`check_and_update_rls.py:65` 会打印可直接复制的同款 DDL，是「文档级漂移」。
4. `security_fix_rls.sql`、`enable_rls_*.sql`、`scripts/fix_rls.sql` 已统一改成「已废弃 · 不含可执行语句」头（对照样例，风格一致），说明本仓库已有既定惯例，P1 照此办理即可。

**与任务描述不符**

- 差异 D（行号）：任务写「`:10-22` 重建函数」，实际函数体为 **`:11-20`**（`:9-10` 注释、`:21-22` 空行与注释、`:23` 是验证 `SELECT`）。结论不变。
- 差异 E（性质）：描述称「与单一真源冲突」侧重策略，实际风险主体是**函数定义覆盖**；策略那条 `DROP` 反而是空操作。方案据此调整检查规则的重点（见 §2.4 的 `R2-nickname-fn-def` 与 `R3-security-definer`）。

### 2.2 威胁与影响面

| 维度 | 说明 |
|---|---|
| 安全 | 任何人（有 SQL Editor 权限的运维、或照抄 `check_and_update_rls.py` 输出的人）执行一次旧脚本，即可把 P2 的 `search_path` 加固静默回退；若同时有人按旧文档 `GRANT`，还可能重新放开权限 |
| 一致性 | 仓库存在两个「权威」函数定义与两种 RLS 口径，评审与审计无法确定线上实际状态 |
| 可追溯 | 无 CI 拦截，同类文件会持续增加（历史已出现 `security_fix_rls.sql` / `enable_rls_*.sql` / `fix_rls.sql` 三套并存） |
| 可利用性 | 本身不直接越权，但会**抵消**已修复项 → 属「防御回退」类缺陷，定级 P1 合理 |

### 2.3 变更设计 A：归档为 `docs/legacy/*.sql.md`

**为什么不删除**：保留取证与评审轨迹；仓库对同类文件（`security_fix_rls.sql` 等）采取「保留 + 废弃头」的既有惯例。

**为什么改扩展名为 `.sql.md`**：
1. 任何 `*.sql` 扫描（含 §2.4 的 CI 与运维习惯）都不会再把它当成可执行脚本；
2. 仍以 Markdown 渲染、保留 diff 可读性；
3. 不产生「删文件」的语义，符合「不删除」要求。

**操作（实施阶段，此方案不执行）**

```bash
mkdir -p docs/legacy
git mv scripts/update_profiles_rls.sql docs/legacy/update_profiles_rls.sql.md
```

**归档后的文件头（置于文件最前）**

```markdown
# 【已归档 · 禁止执行】

> **已被 migration 取代，禁止执行。**
>
> - 本文件原路径：`scripts/update_profiles_rls.sql`
> - 取代它的唯一真源：
>   - RLS 策略：`supabase/migrations/20261215000000_rls_single_source.sql`
>   - 昵称查询函数：`supabase/migrations/20261216090000_harden_get_email_by_nickname.sql`
> - 归档原因：文件中的 `CREATE OR REPLACE FUNCTION public.get_email_by_nickname`
>   会覆盖加固后的函数定义并抹掉 `SET search_path`（`CREATE OR REPLACE`
>   保留 ACL 但重置函数定义与 `SET` 子句），造成安全加固部分回退。
> - 本文件**不含**任何可执行语句，扩展名已改为 `.sql.md`，请勿复制其中 SQL 到
>   SQL Editor 执行。
> - 如需变更策略或函数：只改 `supabase/migrations/**`，并遵循
>   `docs/security-plan-p2-p1-2026-12.md` §2.4 的 CI 规则。
```

原内容整体保留在分隔线之下（转成代码块或原文均可；建议原文保留，加一行 `以下为归档原文（禁止执行）`），避免破坏取证价值。

**配套（P1-b，独立小步，需改脚本）**

- `scripts/check_and_update_rls.py:64-65`：把打印的「请执行以下 SQL」改为「请执行 `supabase/migrations/20261216090000_harden_get_email_by_nickname.sql`」，删除内联 DDL 字符串；
- `scripts/test_registration_flow.py:102`：改为调用 `send-otp` EF 的 `login_by_nickname`（与 P2 M2 同批）；
- 两者都属于「脚本侧收敛」，可与归档分开提交，避免一个 PR 混两件事。

### 2.4 变更设计 B：CI 守卫（策略/RLS 只允许出现在 `supabase/migrations/**`）

#### 2.4.1 规则

| 规则 | 阻断 | 作用域 | 命中模式 | 现状基线 |
|---|---|---|---|---|
| `R1-policy-ddl` | 是 | 迁移目录外的 `*.sql` | `CREATE/DROP/ALTER POLICY` | 当前仅 `scripts/update_profiles_rls.sql:7`（P1 归档后为 0） |
| `R1-rls-toggle` | 是 | 同上 | `ENABLE/DISABLE/FORCE ROW LEVEL SECURITY` | 当前 0（其余命中均在注释中） |
| `R1-grant-execute` | 是 | 同上 | `GRANT/REVOKE ... ON FUNCTION` | 当前 0（P2 M1/M3 会放进 migrations，不受影响） |
| `R2-nickname-fn-def` | 是 | 迁移目录外**任意**文本文件 | `CREATE [OR REPLACE] FUNCTION ... get_email_by_nickname` | 当前 `profiles_table_setup.sql:29`、`scripts/update_profiles_rls.sql:11`、`scripts/check_and_update_rls.py:65`（前两者由 P2 M1 降级 / P1 归档消除，最后一项进白名单） |
| `R3-rls-in-code` | 否（警告） | `.py/.js/.mjs/.ts/.sh` | 策略 / RLS 切换语句 | 命中较多（`import_*.py`、`scripts/disable_rls*.py` 等一次性脚本，属边界外产物） |
| `R3-security-definer` | 否（警告） | 迁移目录外的 `*.sql` | `SECURITY DEFINER` | 当前 `profiles_table_setup.sql:52`（`handle_new_user`，**长期合法存在**，故不能阻断）、`scripts/update_profiles_rls.sql:20`（归档后消失） |

> 为什么 `SECURITY DEFINER` 只做告警：`profiles_table_setup.sql:41-58` 的 `handle_new_user()` 是建表脚本里必须保留的触发器函数，若阻断会永久依赖白名单；而本项真正要守的是「昵称查询函数」这一条，已由 `R2` 精确覆盖。`SECURITY DEFINER` 的普遍治理另开专项（与 §1.4 的 `SET search_path` 加固同批）。

**基线实测（2026-12-16，对当前 `main` 只读运行 §2.4.3 脚本，未写入任何文件）**

```
[BLOCK] profiles_table_setup.sql:29         R2-nickname-fn-def   ← P2 M1 降级后消失
[BLOCK] scripts/check_and_update_rls.py:65  R2-nickname-fn-def   ← 进白名单，P1-b 后清除
[BLOCK] scripts/update_profiles_rls.sql:7   R1-policy-ddl        ← P1-1 归档后消失
[BLOCK] scripts/update_profiles_rls.sql:11  R2-nickname-fn-def   ← P1-1 归档后消失
WARN 42 条（一次性导入脚本中的 DISABLE RLS / print 文案，不阻断）
```

即：阻断项从 **4 → 0** 只需「P1-1 归档 + P2 M1 降级 + 1 条白名单」，不存在大面积历史欠账，规则可执行性已验证（含注释剥离、迁移白名单、`.md` 豁免、白名单过期回落四个分支均已跑通）。

#### 2.4.2 误报规避（逐条给出依据）

| 潜在误报 | 是否误报 | 处理 |
|---|---|---|
| `security_fix_rls.sql` / `enable_rls_*.sql` / `scripts/fix_rls.sql` 中的 `CREATE POLICY ...` | 是（全在 `--` 注释里） | 扫描前剥离 `--` 行注释与 `/* */` 块注释 |
| `create_score_distribution.sql` 命中 `ROW LEVEL SECURITY` | 是（`:44` 为 `--` 注释） | 同上（已用去注释脚本验证基线为 0） |
| `supabase/verify_rls.sql` | 否 | 它只 `SELECT` `pg_policies` / `pg_class`，不含 DDL，天然不命中 |
| `hainan_data_batch_*.sql`、`import_hainan_major_scores.sql` | 否 | 已全量扫描：0 命中策略/RLS 语句 |
| `supabase/migrations/**` 的 `DO $$ ... EXECUTE 'CREATE POLICY ...' $$` | 否（合法真源） | 路径白名单 |
| `.trae/documents/*.md` 中的 SQL 片段 | 是 | 只扫描白名单扩展名，`.md` 不入扫描集 |
| `docs/legacy/*.sql.md` | 是 | `.md` + 路径白名单双保险 |
| `debug_*.png` / `*.json` / `edge_profile/` | 是（二进制） | 按扩展名与目录跳过 |
| 字符串拼接的 DDL（如根目录一次性脚本 `fix_and_import.py:54-57`） | **不是误报**（确实可执行） | 降级为 `R3` 警告，不阻断当前合入；根目录采集产物按边界不纳入治理范围 |

#### 2.4.3 脚本（新增，零依赖，Node 22）

`scripts/ci/check-sql-single-source.mjs`

```js
#!/usr/bin/env node
/**
 * SQL 单一真源守卫：策略 / RLS / 函数授权语句只允许出现在 supabase/migrations/**。
 * 零依赖，Node 22 直接运行：node scripts/ci/check-sql-single-source.mjs
 * 退出码：0 = 通过；1 = 存在未豁免的阻断项。
 */
import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs';
import { join, relative, extname, sep } from 'node:path';

const ROOT = process.cwd();
const MIGRATION_DIR = join(ROOT, 'supabase', 'migrations');
const ALLOWLIST_PATH = join(ROOT, 'scripts', 'ci', 'sql-guard-allowlist.json');
const MAX_BYTES = 512 * 1024;

const TEXT_EXT = new Set(['.sql', '.py', '.js', '.mjs', '.cjs', '.ts', '.tsx', '.sh', '.yml', '.yaml']);
const SKIP_DIRS = new Set(['node_modules', 'dist', '.git', 'edge_profile', 'public', 'backup']);

const RULES = [
  { id: 'R1-policy-ddl',       blocking: true,  ext: ['.sql'],
    re: /\b(?:create|drop|alter)\s+policy\b/i },
  { id: 'R1-rls-toggle',       blocking: true,  ext: ['.sql'],
    re: /\b(?:enable|disable|force)\s+row\s+level\s+security\b/i },
  { id: 'R1-grant-execute',    blocking: true,  ext: ['.sql'],
    re: /\b(?:grant|revoke)\b[^;]{0,120}\bon\s+function\b/i },
  { id: 'R2-nickname-fn-def',  blocking: true,  ext: [...TEXT_EXT],
    re: /create\s+(?:or\s+replace\s+)?function\s+(?:public\s*\.\s*)?get_email_by_nickname/i },
  { id: 'R3-rls-in-code',      blocking: false, ext: ['.py', '.js', '.mjs', '.cjs', '.ts', '.tsx', '.sh'],
    re: /\b(?:create|drop)\s+policy\b|\b(?:enable|disable)\s+row\s+level\s+security\b/i },
  // SECURITY DEFINER 在迁移目录外只告警：handle_new_user 等建表脚本需长期保留
  { id: 'R3-security-definer', blocking: false, ext: ['.sql'],
    re: /\bsecurity\s+definer\b/i },
];

/** 剥离注释，保留行数（把注释字符替换为空格，换行保留） */
function stripComments(src) {
  const noBlock = src.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '));
  return noBlock.replace(/(^|[;\s])--[^\n]*/g, (_m, p1) => p1);
}

function isMigration(rel) {
  return rel === 'supabase/migrations' || rel.startsWith(`supabase${sep}migrations${sep}`);
}
function isLegacyDoc(rel) {
  return rel.startsWith(`docs${sep}legacy${sep}`) && extname(rel) === '.md';
}

function* walk(dir) {
  for (const name of readdirSync(dir)) {
    if (SKIP_DIRS.has(name)) continue;
    const full = join(dir, name);
    let st;
    try { st = statSync(full); } catch { continue; }
    if (st.isDirectory()) yield* walk(full);
    else if (st.isFile()) yield full;
  }
}

const allowlist = existsSync(ALLOWLIST_PATH)
  ? JSON.parse(readFileSync(ALLOWLIST_PATH, 'utf8'))
  : [];
const now = Date.now();
const allowKey = new Set();
for (const entry of allowlist) {
  const expired = entry.expires && Date.parse(entry.expires) < now;
  if (expired) {
    console.warn(`[sql-guard] 白名单已过期，请清理：${entry.path} (${entry.rule}) reason=${entry.reason ?? '-'}`);
  } else {
    allowKey.add(`${entry.path}|${entry.rule}`);
  }
}

const findings = [];
for (const full of walk(ROOT)) {
  const rel = relative(ROOT, full).split(sep).join('/');
  const ext = extname(rel);
  if (!TEXT_EXT.has(ext)) continue;
  if (isMigration(rel) || isLegacyDoc(rel)) continue;

  let size;
  try { size = statSync(full).size; } catch { continue; }
  if (size === 0 || size > MAX_BYTES) continue;

  const raw = readFileSync(full, 'utf8');
  const src = stripComments(raw);
  const lines = raw.split('\n');

  for (const rule of RULES) {
    if (!rule.ext.includes(ext)) continue;
    // R2 对全部文本扩展名生效；R1/R3 按扩展名分组
    const global = new RegExp(rule.re.source, rule.re.flags.includes('g') ? rule.re.flags : rule.re.flags + 'g');
    let m;
    while ((m = global.exec(src)) !== null) {
      const line = src.slice(0, m.index).split('\n').length;
      findings.push({
        rule: rule.id, blocking: rule.blocking, path: rel, line,
        snippet: (lines[line - 1] ?? '').trim().slice(0, 160),
        allowed: allowKey.has(`${rel}|${rule.id}`),
      });
    }
  }
}

const blocking = findings.filter((f) => f.blocking && !f.allowed);
const allowed = findings.filter((f) => f.blocking && f.allowed);
const warnings = findings.filter((f) => !f.blocking);

for (const f of [...blocking, ...allowed, ...warnings]) {
  const tag = f.blocking ? (f.allowed ? 'ALLOWED' : 'BLOCK') : 'WARN';
  console.log(`[${tag}] ${f.path}:${f.line} ${f.rule}\n        ${f.snippet}`);
}
if (allowed.length) {
  console.log(`\n[sql-guard] 白名单放行 ${allowed.length} 条（均需在 scripts/ci/sql-guard-allowlist.json 中登记 reason 与 expires）。`);
}
if (warnings.length) {
  console.log(`\n[sql-guard] 警告 ${warnings.length} 条（不阻断）：多为一次性导入脚本中的动态 DDL。`);
}
if (blocking.length) {
  console.error(`\n[sql-guard] 失败：${blocking.length} 处策略/RLS/授权语句出现在 supabase/migrations 之外。`);
  console.error('修复方式：把语句移入 supabase/migrations/<timestamp>_<name>.sql；');
  console.error('历史脚本请归档为 docs/legacy/<name>.sql.md 并加「已被 migration 取代，禁止执行」头。');
  process.exit(1);
}
console.log(`\n[sql-guard] 通过：未发现迁移目录外的策略/RLS/授权语句。`);
```

`scripts/ci/sql-guard-allowlist.json`（**当前唯一基线项**，P1-b 落地后删除）

```json
[
  {
    "path": "scripts/check_and_update_rls.py",
    "rule": "R2-nickname-fn-def",
    "reason": "仅 print 字符串，未执行；文案将在 P1-b 改为指向 migration，届时删除本项",
    "expires": "2027-03-31"
  }
]
```

#### 2.4.4 Workflow 片段

`.github/workflows/sql-guard.yml`

```yaml
name: SQL Single Source Guard

on:
  pull_request:
  push:
    branches: [ main ]
  workflow_dispatch:

permissions:
  contents: read

jobs:
  sql-guard:
    runs-on: ubuntu-latest
    steps:
      - name: Checkout
        uses: actions/checkout@v4
      - name: Set up Node.js
        uses: actions/setup-node@v4
        with:
          node-version: '22'
      - name: Guard migrations single source
        run: node scripts/ci/check-sql-single-source.mjs
```

不执行 `npm ci`（脚本零依赖），单步 5 秒内完成，与现有 `deploy.yml` 互不干扰。

#### 2.4.5 渐进启用（避免一上来红一片）

1. PR-1：只加脚本 + allowlist，workflow 设 `continue-on-error: true`，跑一次拿到真实基线；
2. PR-2：**基线归零**后去掉 `continue-on-error`，转为强制。「归零」的前置条件是三件事全做完：
   - `scripts/update_profiles_rls.sql` 已归档（消除 `R1-policy-ddl` / `R2`）；
   - `profiles_table_setup.sql:29-38` 的旧函数定义已按 §1.4 降级为注释（消除 `R2`）；
   - allowlist 中 `scripts/check_and_update_rls.py` 一项仍在有效期（`R2` 放行，P1-b 后删除）。
   若 PR-2 时 `profiles_table_setup.sql` 尚未降级，`R2-nickname-fn-def` 会阻断，属**预期行为**，不要用白名单绕过，应按 §3 的顺序先把 P2 M1 做完。
3. 后续新增白名单必须带 `reason` 与 `expires`，过期自动降级为失败（脚本已实现：过期项打印告警且**不加入**放行集合）。

### 2.5 上线顺序与回滚（P1）

| 阶段 | 动作 | 回滚 |
|---|---|---|
| P1-1 | 新建 `docs/legacy/`，`git mv` + 加归档头（纯文档提交） | `git mv docs/legacy/update_profiles_rls.sql.md scripts/update_profiles_rls.sql` |
| P1-2 | 加入 `scripts/ci/check-sql-single-source.mjs` + allowlist，workflow 以 `continue-on-error` 运行 | 删除 workflow 文件 |
| P1-3 | P1-b：清理 `check_and_update_rls.py` 的内联 DDL 文案，删除 allowlist 条目 | revert 该提交 |
| P1-4 | workflow 转强制（阻断） | 临时加 `continue-on-error: true` 解阻，随后修复违规项 |

**注意顺序**：
- P1-1 必须先于 P2 的 M1（否则 M1 加固可被旧脚本一键回退）；
- P1-4（转强制）依赖 P2 M1 已降级 `profiles_table_setup.sql` 的旧定义，否则 `R2` 会阻断——这是设计意图，不是误报。

### 2.6 回归测试清单（P1）

| # | 用例 | 期望 |
|---|---|---|
| 1 | `grep -rn 'get_email_by_nickname' --include='*.sql' .` | 仅 `supabase/migrations/**` 命中，`scripts/` 为空 |
| 2 | `git ls-files docs/legacy/` | 含 `update_profiles_rls.sql.md`，且原 `scripts/update_profiles_rls.sql` 已不在工作树 |
| 3 | 归档文件首 5 行 | 含「已被 migration 取代，禁止执行」 |
| 4 | 负样本：新建 `scripts/_tmp.sql` 写入 `CREATE POLICY x ON profiles FOR SELECT USING (true);` | CI 退出码 1，输出 `BLOCK ... R1-policy-ddl` |
| 5 | 正样本：`scripts/_tmp.sql` 只写 `-- CREATE POLICY ...` | CI 退出码 0 |
| 6 | 正样本：`.md` 中含 DDL | CI 退出码 0 |
| 7 | 负样本：迁移目录内同样的 `CREATE POLICY` | CI 退出码 0（合法真源） |
| 8 | 负样本：`docs/legacy/x.sql` 中写 `ENABLE ROW LEVEL SECURITY` | CI 退出码 1（只豁免 `.md`） |
| 9 | 白名单过期 | 打印 `白名单已过期` 并阻断 |
| 10 | 现有资产不误报 | 对当前 `main` 全量跑一次：4 处阻断（见 §2.4.1 基线实测），P1-1 + P2 M1 + allowlist 后为 0；42 条警告不影响退出码 |
| 11 | 现有流水线不受影响 | `deploy.yml` 的 build/deploy 仍成功 |
| 12 | 双人复核 | 由非作者执行一次「按旧文档手抄 SQL」演练，确认文档里已无内联 DDL 可抄 |

### 2.7 风险与依赖（P1）

| 类型 | 内容 | 处置 |
|---|---|---|
| 依赖 | GitHub Actions 可用（仓库已用 `deploy.yml`）；脚本零依赖、无密钥、无网络 | fork PR 同样可跑 |
| 风险 | 注释剥离用正则，字符串字面量里的 `--` 可能被误判为注释 → 可能**漏报**（不会误报阻断） | 用 `R3` 兜底 + 人工评审；如需精确改用 `R2-nickname-fn-def` 这类弱依赖注释剥离的规则 |
| 风险 | 有人把文件改名成 `.sql.txt` 绕过 | CI 只能降低概率；真正的兜底是 Supabase 侧权限收敛（只有 migrations 执行者持有 DDL 权限）+ 发布 SOP |
| 风险 | `supabase db push` 需要迁移文件时间戳单调递增 | 新迁移命名 `20261216090000_*` / `20261216100000_*` / `20261216120000_*`，均晚于 `20261215000000_*` |
| 风险 | 白名单长期腐化 | `expires` 到期自动不当豁免，并在 CI 日志中告警 |
| 风险 | `docs/` 目录为新建（当前仓库无 `docs/`），可能被 `.gitignore` 忽略 | 落地前确认 `.gitignore` 未忽略 `docs/`（当前未忽略），并在 PR 中检查 `git status` |
| 风险 | 归档后仍有人从历史 commit 复制 SQL | 文档与 PR 描述中显式给出「禁止执行」与替代迁移路径；配合 P2 M3 的 `REVOKE` 形成兜底 |

---

## 3. 总实施顺序（跨两项）

```
P1-1 归档 scripts/update_profiles_rls.sql ─┐
P2-S0 取证基线（ACL / 历史调用量）          │
P2-S2 M1 迁移（search_path + 显式授权）     │  ← 必须晚于 P1-1
P1-2/3/4 CI 守卫上线（先 warn 后阻断）      │
P2-S3 M2 send-otp 改造（action/CORS/限频）  │
P2-S4 前端切 EF                             │
P2-S5 观察期（RPC 调用量 → 0）              │
P2-S6 M3 REVOKE anon EXECUTE                │
P2-S7 M4 DROP FUNCTION（可选）              │
```

验收口径（全部满足才算关闭）：
1. §1.4 核对 SQL 中 `anon_can_execute = false` 且 `proconfig` 含 `search_path`；
2. 匿名直调 RPC 返回 401/403；
3. 昵称登录成功率与基线差 ≤ 0.5 个百分点；
4. `node scripts/ci/check-sql-single-source.mjs` 在 `main` 上通过且白名单为空；
5. 策略 / RLS / 函数授权语句、以及 `get_email_by_nickname` 的定义，只出现在 `supabase/migrations/**`（其余 `SECURITY DEFINER` 由 `R3` 告警兜底，不阻断）。

## 附录 A：本方案使用的核实命令（可复现）

```bash
# 函数定义与授权
grep -rn "get_email_by_nickname" --include='*.sql' --include='*.ts' .
grep -rn "GRANT EXECUTE\|REVOKE .*EXECUTE\|SET search_path\|ALTER FUNCTION" --include='*.sql' .

# 策略/RLS 语句分布（去注释前，用于定位候选）
grep -rlE '(CREATE|DROP|ALTER)[[:space:]]+POLICY|ROW LEVEL SECURITY' --include='*.sql' . | sort

# 前端调用链
grep -rn "functions.invoke\|sendOtp\|findEmailByNickname\|supabase.rpc" src/

# Edge Function 现状
grep -n "" supabase/functions/send-otp/index.ts | sed -n '1,45p'
wc -c auth_otps_table_setup.sql        # → 0

# 归档文件外部引用面
grep -rn "update_profiles_rls" . --exclude-dir=node_modules --exclude-dir=.git
```
