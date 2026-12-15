# P3 / P4 Staging 三态验证方案（auth_otps 与 P0 收权面）

> 状态：方案文档，**未在任何环境执行**。本文件与 `supabase/migrations/20261216000800_p0_auth_otps_lockdown.sql`、
> `supabase/s0_auth_otps_verify.sql` 配套使用。
> 铁律：**staging 三态未全部取证通过，不上生产。**

---

## 0. 边界与职责

| 批次 | 范围 | 本方案中的角色 |
| --- | --- | --- |
| **P0** | 既有环境加固：`auth_otps` 启用 RLS、清空策略、收回 anon/authenticated/PUBLIC、只留 service_role | 迁移 + 只读验收脚本（已交付，未执行） |
| **P3** | 新环境初始化：建表 / 建函数"生来就是加固态"，不靠 P0 事后补救 | 见第 5 节硬性要求 |
| **P4** | 生产发布与门禁：staging 三态通过 + 回滚演练后才允许上生产 | 见第 4 节门禁清单 |

前提事实（仓库已核实）：
- `public.auth_otps` **没有任何建表迁移**（表为手工/Dashboard 创建），所以 P0 迁移只对"已有表"生效，表不存在时只 WARNING 跳过。
- `20261215000000_rls_single_source.sql` 只做了"策略层"（ENABLE RLS + 删策略），**未收回表级 GRANT**；P0 迁移补的是"权限层"。
- 唯一使用方是 Edge Function `send-otp`，它用 `SUPABASE_SERVICE_ROLE_KEY`（service_role），不受 RLS 限制。

---

## 1. 三态定义

| 态 | 名称 | 如何构造 | 关键特征 | 目的 |
| --- | --- | --- | --- | --- |
| **A** | 暴露态（迁移前基线） | 已有 `auth_otps`，RLS 关闭，或 RLS 开启但存在策略；anon/authenticated 持默认表 GRANT | `anon` 可读（HTTP 200，可能 0 行或 N 行） | 作为**负向基线**，证明验证脚本有牙、能测出问题 |
| **B** | 加固态（迁移后） | 执行 `20261216000800_p0_auth_otps_lockdown.sql` | RLS on + 零策略 + 仅 `service_role` 有表/序列权限 | 目标态；`anon` 读取必须失败 |
| **C** | 回归 / 幂等态 | 先执行回滚段回到 A，再重放迁移；或对 B 再执行一次迁移 | 重放后与 B 完全一致（逐项 actual 相同） | 证明可逆、可重复、无半完成状态 |

补充 **态 0（空环境）**：全新库表不存在 → 迁移 `[skip]`，不经过 A；由 P3 建表后直接进入 B 的验收（A 不适用，需在记录里写明原因）。

---

## 2. 每态观测项与通过标准

统一用 `supabase/s0_auth_otps_verify.sql`（单结果集，`check_id` 00–10）+ 两条外部观测。

| # | 观测项 | 命令 / 方法 | 态 A 期望 | 态 B 期望 | 态 C 期望 |
| --- | --- | --- | --- | --- | --- |
| 01 | RLS 是否启用 | verify 01（`pg_class.relrowsecurity`） | false（或 true 但有策略） | **true** | true |
| 02 | 策略数量 | verify 02（`pg_policy` 计数） | ≥1（若 A 为有策略）或 0 且 01=false | **0** | 0 |
| 03 | PUBLIC 显式权限 | verify 03（`aclexplode` grantee=0） | >0 或 relacl 为默认 | **0** | 0 |
| 04 | anon 表权限 S/I/U/D | verify 04（`has_table_privilege`） | 至少 SELECT=true | **全 false** | 全 false |
| 05 | authenticated 表权限 | verify 05 | 至少 SELECT=true | **全 false** | 全 false |
| 06 | service_role 权限 | verify 06 | 全 true | **全 true** | 全 true |
| 07 | 关联序列权限 | verify 07 | anon 可能持 USAGE | 越权 0、service_role 齐全 | 同 B |
| 08 | **anon 实际读取** | verify 08（`SET LOCAL ROLE anon` + `count(*)`） | `READ_OK rows=N`（PASS 与否不重要，**必须证明能读**） | **DENIED → PASS** | DENIED |
| 09 | authenticated 实际读取 | verify 09 | `READ_OK` | **DENIED** | DENIED |
| 10 | owner 可维护 | verify 10 | true | true | true |
| E1 | service_role 写读闭环 | Edge Function 或 `psql` 以 service 连接：INSERT → SELECT → UPDATE `used=true` | 成功 | **成功** | 成功 |
| E2 | send-otp 端到端 | `POST /functions/v1/send-otp` → 收码 → 校验/登录 | 成功 | **成功** | 成功 |
| E3 | PostgREST 立即生效 | 用 anon key 请求 `/rest/v1/auth_otps?select=*` | 200（空数组或数据） | **401/403**（不是 200 空数组） | 401/403 |

判定口径：
- **态 A 必须"能读"**。如果 A 就已 401，说明基线不成立（表或权限被改过），需先恢复基线再重做，不能直接跳到 B。
- **态 B 必须全 PASS**，其中 08/09 若显示 SKIP（当前会话不能 `SET ROLE`），必须改由 04/05 的 `has_table_privilege=false` + E3 的 401/403 共同举证，不可只凭 SKIP 记通过。
- **态 C 必须与 B 的 actual 逐项一致**。

---

## 3. staging 执行顺序

1. **快照/备份**：staging 库取快照或 `pg_dump -Fc`，记录快照 ID。
2. **态 A 取证**：跑 `s0_auth_otps_verify.sql`，保存完整结果集（应看到 01=false、04/05 至少 SELECT=true、08 `READ_OK`）。
3. **执行迁移**：CLI（`supabase db push`，取 `supabase/migrations/20261216000800_...`）或直接在 SQL Editor 跑包装版（`data-governance/p3-p4/p0/sql_editor/20261216000800_...`）。两者正文逐字一致，由 `check_parity.sh` 保证。
4. **态 B 取证**：再跑 verify（全 PASS）+ E1/E2/E3。
5. **态 C 取证**：
   - 执行迁移文件尾部"回滚"注释里的三条语句（GRANT 回 anon/authenticated、`DISABLE ROW LEVEL SECURITY`），确认回到 A 的 actual；
   - 再次执行迁移，确认与 B 的 actual 逐项相同。
6. **留档**：三份 verify 结果集（含时间戳、staging 项目 ref、执行人、迁移文件 sha256）附到 PR 评论区；`check_parity.sh` 输出一并附上。

---

## 4. P4 门禁（未验证不上生产）

- [ ] A / B / C 三态取证齐全，且 **B 与 C 的 actual 逐项一致**
- [ ] `s0_auth_otps_verify.sql` 在态 B 全部 PASS（08/09 若 SKIP，须有 04/05 + E3 替代举证）
- [ ] E1 service_role 写读闭环、E2 send-otp 端到端均通过（含过期码、已用码、不存在邮箱等分支）
- [ ] E3 确认 anon/authenticated 对 `auth_otps` 返回 401/403（不是 200 空数组）
- [ ] 仓库与线上前端均无直连 `auth_otps` 的代码（`grep -rn "auth_otps" src/` 为 0）
- [ ] PostgREST 权限缓存已刷新（迁移内已 `pg_notify('pgrst','reload schema')`；若仍返回 200 空数组，需在 Dashboard 重载/重启）
- [ ] 回滚脚本在 staging 演练过，回滚后的暴露面风险由责任人书面确认
- [ ] 生产窗口、执行人、观察期（≥15 分钟，盯 Edge Function 5xx 与登录失败率）已排定
- [ ] 若存在迁移清单外的 `auth_otps` 依赖（BI、一次性脚本、第三方），先列清单并改造后再排期

以上任一未勾选 → **不上生产**。

---

## 5. P3 新环境硬性要求

新环境**禁止**"先建表、后补 RLS"。建表迁移必须一次写全：

```sql
CREATE TABLE IF NOT EXISTS public.auth_otps ( ... );      -- 列结构以线上为准（仓库无建表迁移）
ALTER TABLE public.auth_otps ENABLE ROW LEVEL SECURITY;   -- 不开任何策略
REVOKE ALL PRIVILEGES ON TABLE public.auth_otps FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.auth_otps TO service_role;
-- 若有 serial/identity 列：序列同样 REVOKE + GRANT USAGE, SELECT TO service_role
```

然后直接跑 `supabase/s0_auth_otps_verify.sql` 验收（态 0 → B，跳过 A）。
若 P3 建表迁移与 P0 迁移同时存在：P0 在表存在时等价于重复加固（幂等），不会冲突。

---

## 6. 风险与注意事项

1. **REVOKE 后行为变化**：anon/authenticated 从"200 + 空数组"变为 **401/403**。任何用 anon key 直接 `.from('auth_otps')` 的代码会报错（当前仓库只 grep 到 `send-otp`，用 service_role）。
2. **零策略依赖 `service_role` 的 BYPASSRLS**：不要把表 owner 改成非 BYPASSRLS 角色，否则 Edge Function 会被 RLS 拦。
3. **手工加策略会让 verify 02 FAIL**：这是保护机制，不是误报；如确需策略，需单独评审（并重写验证期望）。
4. **表无建表迁移**：全新部署会缺表，属 P3 阻塞项，需在 P3 补齐后再宣称"可全新部署"。
5. `pg_notify('pgrst','reload schema')` 只刷新 schema 缓存；权限变更本应触发 DDL 事件，但若 PostgREST 仍报旧状态，按第 4 节处理。
6. `auth_otps` 属长期凭据类数据：建议同时评估 TTL 清理任务与被写入的 `code` 是否明文存储（**本批不改**，登记 P2）。
