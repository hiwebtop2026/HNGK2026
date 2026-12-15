# P0 收权迁移 · 例外清单

> 适用范围：S0 函数收权批次（`20261216000300_p0_rpc_rls_auto_enable.sql`、`20261216000400_p0_rpc_handle_new_user.sql`）
> 记录日期：2026-12-16　口径来源：架构师 2026-12-16 调整（先收权、不 DROP；`get_email_by_nickname` 本轮不产生迁移）
> 原则：例外项必须有**解除条件 + 到期日**，否则不得计入 P0 已关闭。

---

## 1. 权限例外项（本轮不收权）

| 字段 | 内容 |
| --- | --- |
| 例外项 | `public.get_email_by_nickname(text)` |
| 现状（S0，2026-12-16） | `prosecdef=true`；`anon` / `authenticated` / `PUBLIC` 均可执行；函数体为 `SELECT email FROM public.profiles WHERE nickname = p_nickname LIMIT 1`，无动态 SQL |
| 风险 | `SECURITY DEFINER` 绕过 `profiles` 的 RLS，匿名输入昵称即返回邮箱 ⇒ PII / 账号枚举（可用于撞库与定向钓鱼） |
| 为什么是例外 | 客户端昵称登录依赖它：`src/store/authStore.ts:402` → `authStore.ts:129-149` `findEmailByNickname` → `supabase.rpc('get_email_by_nickname')`。先收 `anon` 会直接打断昵称登录 |
| 是否必须处置 | **是**。这不是"可选优化"，只是顺序受 B1 阻塞 |
| 处置文件（暂缓） | `p0/deferred/20261216000500_p0_rpc_get_email_by_nickname.sql`（默认 `c_b1_client_switched=false`，执行也是 no-op） |

### 1.1 B1 完成判定（四条全部满足才算完成）

1. **代码证据**：`grep -rn "get_email_by_nickname" src/ --include=*.ts --include=*.tsx` 返回 0 命中（当前命中 `authStore.ts:138`）。
2. **发布证据**：B1 版本已上线生产（gh-pages 对应 commit 可在线上验证），且已跨过旧 bundle 缓存周期。
3. **观测证据**：见 1.2 观察期要求。
4. **功能证据**：邮箱登录、验证码登录、注册建档（`profiles` 自动插入）全部回归通过。

### 1.2 观察期与"旧 bundle 清零"判定

- **T0** = B1 生产上线时刻（待补，格式 `YYYY-MM-DD HH:MM`，填入下表后本清单生效）。
- **7 天观察期**：`[T0, T0+7d]` 全程满足以下两条，才算观察期通过：
  1. 网关 / PostgREST 日志中 `POST /rest/v1/rpc/get_email_by_nickname` 请求计数 = 0；
  2. `pg_stat_statements` 中 `query ILIKE '%get_email_by_nickname%'` 语句计数 = 0（未安装该扩展时，以第 1 条为准并注明）。
- **旧 bundle 清零**：以下任一可证明"旧前端已不再被访问"，且持续到 `T0+7d`：
  - 前端构建版本统计（RUM / `index.html` 引用的 hash）中，B1 之前的 bundle 占比 < 1%；
  - 或连续 7 天该 RPC 的 4xx/5xx（含 404/400 因函数不可用）计数为 0。
- **最早可执行日**：`T0+7d`（观察期通过后的第一个工作日）。
- **到期日**：`T0+30d`，且**不晚于 2027-01-31**。逾期未执行按「P0 未关闭」上报，需架构师书面豁免并重新定档。

### 1.3 记录表（执行时回填）

| 项 | 值 |
| --- | --- |
| T0（B1 上线） | 待填 |
| 观察期 [`T0`, `T0+7d`] 结果 | 待填（通过 / 未通过 + 证据链接） |
| 旧 bundle 清零证据 | 待填 |
| 最早可执行日 | 待填（T0+7d） |
| 到期日 | 待填（T0+30d，≤ 2027-01-31） |
| 实际执行日与执行人 | 待填 |
| 执行后复核（`s0_rpc_inspect.sql` 的 `anon_can_execute=false`） | 待填 |

---

## 2. 关联的 deferred 项（非权限例外）

| 项 | 触发条件 | 文件 | 说明 |
| --- | --- | --- | --- |
| `rls_auto_enable()` 的 DROP 分支 | `20261216000300` 第 1 节报 `[abort] ... 未被任何事件触发器引用`，且人工确认无调用方 | `p0/deferred/20261216000700_p0_rpc_rls_auto_enable_drop.sql` | 收取权路线；DROP 不复用收权迁移，需单独评审后移入 `supabase/migrations/` 并改时间戳 |

---

## 3. 与本清单配套的校验

- 权限顺序（两份迁移与 deferred 草案一致）：先 `REVOKE ALL ... FROM PUBLIC, anon, authenticated`，再按需 `GRANT EXECUTE ... TO service_role`，**不给 `authenticated`**；自检断言校验 `authenticated` 显式与有效均为 false。
- SQL 副本一致性：`bash p0/sql_editor/check_parity.sh`。
- 全 schema 扩展扫描：`supabase/s0_rpc_inspect_all_schemas.sql`（覆盖 `pgrst.db_schemas` 暴露的 schema）。
