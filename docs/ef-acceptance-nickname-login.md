# EF 验收 3 项（合并前，由你在线上执行）

前置：函数已部署、启动日志三行齐全（`BOOT` / `SERVE_REGISTERED` / `MODULE_END`），
`GET /functions/v1/nickname-login` 毫秒级 200 `{"status":"ok","build":"v3-diagnostics"}`。
占位符：`<PROJECT_REF>`、`<ANON_KEY>`。`<ANON_KEY>` 是公开凭据，可放在命令行；
**不要**把 `service_role` 放进浏览器或贴到任何地方。

---

## 1. 连续失败 5 次后触发 429

```bash
for i in $(seq 1 6); do
  curl -s -o /dev/null -w "%{http_code} " \
    -X POST "https://<PROJECT_REF>.supabase.co/functions/v1/nickname-login" \
    -H 'content-type: application/json' \
    -d '{"nickname":"acceptance_nosuch_01","password":"WrongPass1"}'
done; echo
```

**预期**：`401 401 401 401 401 429`

再看一次带 header 的 429（第 7 次）：

```bash
curl -i -X POST "https://<PROJECT_REF>.supabase.co/functions/v1/nickname-login" \
  -H 'content-type: application/json' -H 'origin: https://hiwebtop2026.github.io' \
  -d '{"nickname":"acceptance_nosuch_01","password":"WrongPass1"}'
```

**预期**：

```
HTTP/2 429
retry-after: <整数秒>
access-control-allow-origin: https://hiwebtop2026.github.io
cache-control: no-store

{"success":false,"code":"RATE_LIMITED","error":"尝试过于频繁，请稍后再试"}
```

判定要点：
- 必须出现 `429` + `code=RATE_LIMITED` + `Retry-After`；
- 429 分支**不受**固定延迟 floor 影响（应当很快返回）；
- 若 6 次全是 401：说明换了昵称/IP 命中不同桶——保持同一昵称、同一出口 IP 再试；
  仍不触发就记下时间点，用同一 IP 连续 20 次复测并反馈结果。

---

## 2. OPTIONS 预检（CORS）

```bash
curl -i -X OPTIONS "https://<PROJECT_REF>.supabase.co/functions/v1/nickname-login" \
  -H 'origin: https://hiwebtop2026.github.io' \
  -H 'access-control-request-method: POST' \
  -H 'access-control-request-headers: content-type,apikey'
```

**预期**：

```
HTTP/2 204
access-control-allow-origin: https://hiwebtop2026.github.io
access-control-allow-methods: POST, OPTIONS
access-control-allow-headers: authorization, x-client-info, apikey, content-type
access-control-max-age: 600
vary: Origin
```

响应体为空。

负向（非白名单来源：必须**不下发 ACAO**）：

```bash
curl -i -X OPTIONS "https://<PROJECT_REF>.supabase.co/functions/v1/nickname-login" \
  -H 'origin: https://evil.example' -H 'access-control-request-method: POST'
```

**预期（2026-12-16 口径放宽）**：响应**不含** `access-control-allow-origin` 即可通过；
`204` 与 `403` **都接受**——浏览器在没有 ACAO 时会直接拦截，这本身就是有效的 CORS 拒绝。
硬约束只有两条：**不得反射该 Origin**、**不得下发 `*`**。

---

## 3. `send-otp` 未部署记为 `NOT_DEPLOYED`（404），**不要求 401**

口径（2026-12-16 架构师定）：`send-otp` 当前是死代码、前端无调用点，
**不为凑 401 去部署一个不用的函数**。线上返回 404 属正常，记为 `NOT_DEPLOYED`。
「`verify_jwt = true`」这一事实以**配置**为证据，不以线上响应为证据：

```bash
# 线上实测：期望 404（未部署），body 为 {"code":"NOT_FOUND", ...} 或网关 404 文案
curl -i -X POST "https://<PROJECT_REF>.supabase.co/functions/v1/send-otp" \
  -H 'apikey: <ANON_KEY>' \
  -H 'content-type: application/json' \
  -d '{}'

# 配置证据（在仓库根目录）：期望 verify_jwt = true，且 nickname-login 为 false
sed -n '/\[functions.nickname-login\]/,/^$/p;/\[functions.send-otp\]/,/^$/p' supabase/config.toml
```

判定要点：
- `404` / `NOT_DEPLOYED` **通过**，不视为缺陷；也不需要为此创建函数；
- 证据链 = `supabase/config.toml` 里 `[functions.send-otp] verify_jwt = true`（未来若启用，
  另开部署项，且在 Dashboard 保持 **Enforce JWT verification 开启**）；
- 对照：`nickname-login` 无 `Authorization` 时应返回业务码（`401 AUTH_FAILED` / `400`），
  这正是 `verify_jwt=false` 与 `true` 的差异证据。

---

## 4. CORS 生产 Origin（已含，无需改代码）

生产入口固定为 **`https://hiwebtop2026.github.io`**，已在 `ALLOWED_ORIGINS` 白名单内，
用户实测已拿到 ACAO → **不需要改代码、不需要重新部署**。

- 白名单值（Dashboard → Secrets）：`ALLOWED_ORIGINS=https://hiwebtop2026.github.io`
  （本地开发可另加 `http://localhost:5173,http://127.0.0.1:5173`，以逗号分隔）；
- **只有更换自定义域名时**才需要补 allowlist 并**重新部署**函数（Secrets 变更不会自动生效到已部署实例，
  必须重部一次）；
- 非白名单 Origin **不下发 ACAO**（`204` 或 `403` 均可接受），且不得反射 Origin、不得下发 `*`（第 2 项的负向断言）。

---

## 留证与回报

三项都通过后，请回传：
1. 第 1 项的状态码序列（`401×5 + 429`）与一条完整 429 响应头；
2. 第 2 项两条响应头（白名单 204 含 ACAO / 非白名单**无 ACAO**，204 或 403 均可）；
3. 第 3 项 `send-otp` 的 **404 `NOT_DEPLOYED`**，以及 `config.toml` 两段 `verify_jwt` 原文；
4. 三项各自的服务器时间戳（便于对齐日志 `request_id`）。

三项全绿后我再按你的指示处理合并；在此之前 PR #11 保持 open，不合并、不部署。
