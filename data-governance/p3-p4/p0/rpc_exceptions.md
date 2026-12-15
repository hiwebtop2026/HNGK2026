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
| 处置文件（暂缓） | `data-governance/p3-p4/p0/deferred/20261216000500_p0_rpc_get_email_by_nickname.sql`（默认 `c_b1_client_switched=false`，执行也是 no-op） |

### 1.1 撤权时点口径（一句话）

- **T0** = B1 生产上线时刻。
- **判据**：旧版前端对该 RPC 的流量**连续 24h 占比 < 1%（或计数为 0）**，满足即可撤权。
- **T0+7d 是硬上限**：最晚必须在此前完成撤权；它是截止线，**不是最短观察期**，满足 24h 判据后可在 T0 后任意时点执行。
- **无法取得流量数据时，T0+7d 无条件撤权**：日志缺失、统计口径不可用、扩展未安装等都不构成延期理由。
- 不存在额外宽限（本清单不再设 T0+30d、2027-01-31 之类的日期）。

### 1.2 启用前置（四条，缺一不可）

1. **代码证据**：`grep -rn "get_email_by_nickname" src/ --include=*.ts --include=*.tsx` 返回 0 命中（当前命中 `authStore.ts:138`）。
2. **发布证据**：B1 版本已上线生产，记录 T0 时间戳。
3. **流量证据**（二选一即可，需留证据链接/截图）：
   - 旧版前端调用该 RPC 的计数**连续 24h 为 0**；或
   - 该 RPC 占旧版前端 RPC 调用的比例**连续 24h < 1%**（网关 / PostgREST 日志；`pg_stat_statements` 可作辅助证据）。
   - **取不到流量数据时跳过本项，直接按 T0+7d 无条件撤权**。
4. **功能证据**：邮箱登录、验证码登录、注册建档（`profiles` 自动插入）全部回归通过。

### 1.3 记录表（执行时回填）

| 项 | 值 |
| --- | --- |
| T0（B1 生产上线） | 待填 |
| 24h 流量判据结果（计数 / 占比 + 证据） | 待填 |
| 撤权执行日 | 待填（满足判据当天起，最晚 T0+7d） |
| 硬上限 | T0+7d（固定，不可后延；逾期按 P0 未关闭上报） |
| 无流量数据时 | 按 T0+7d **无条件撤权**（不得以"取不到数据"为由延期） |
| 执行人 | 待填 |
| 执行后复核（`s0_rpc_inspect.sql` 的 `anon_can_execute=false`） | 待填 |

---

## 2. 关联的 deferred 项（非权限例外）

| 项 | 触发条件 | 文件 | 说明 |
| --- | --- | --- | --- |
| `rls_auto_enable()` 的 DROP 分支 | `20261216000300` 第 1 节报 `[abort] ... 未被任何事件触发器引用`，且人工确认无调用方 | `data-governance/p3-p4/p0/deferred/20261216000700_p0_rpc_rls_auto_enable_drop.sql` | 收取权路线；DROP 不复用收权迁移，需单独评审后移入 `supabase/migrations/` 并改时间戳 |

---

## 3. 与本清单配套的校验

- 权限顺序（两份迁移与 deferred 草案一致）：先 `REVOKE ALL ... FROM PUBLIC, anon, authenticated`，再按需 `GRANT EXECUTE ... TO service_role`，**不给 `authenticated`**；自检断言校验 `authenticated` 显式与有效均为 false。
- SQL 副本一致性：`bash data-governance/p3-p4/p0/sql_editor/check_parity.sh`。
- 全 schema 扩展扫描：`supabase/s0_rpc_inspect_all_schemas.sql`（覆盖 `pgrst.db_schemas` 暴露的 schema）。
