# P0 · public schema 函数（RPC）权限清单与处置记录

> 数据来源：S0 只读核查（用户于 2026-12-16 在 Supabase SQL Editor 执行，PG 17.12 / `public` schema）
> 聚合结果：函数总数 5、`security_definer_count=3`、`anon_executable_count=5`、`public_executable_count=5`、`body_contains_execute_count=1`
> 本文件只做**盘点与处置决策**，不连接生产库。所有"线上事实"均标注为待验证，需以 [s0_rpc_inspect.sql](../supabase/s0_rpc_inspect.sql) 的输出为准。

---

## 1. 结论（按严重程度排序）

| 等级 | 结论 | 处置 |
| --- | --- | --- |
| **中危 · 有真实数据暴露** | `public.get_email_by_nickname(text)`：`SECURITY DEFINER` 读 `public.profiles`（绕过该表 RLS），`anon` 可调用，输入昵称即返回对应用户邮箱 → PII / 账号枚举，可用于撞库与定向钓鱼。 | 收权，但**必须等 B1 客户端切换后再执行**；草案 [20261216000500](../supabase/migrations/20261216000500_p0_rpc_get_email_by_nickname.sql) 默认 no-op。 |
| **低危 · 冗余攻击面** | `public.rls_auto_enable()`：`SECURITY DEFINER` + 动态 `EXECUTE` + `PUBLIC/anon/authenticated` 可执行，是本次唯一 `body_contains_execute` 命中项。但它脱离事件触发器上下文即报错、`SET search_path` 已限定、`anon` 也无 `public` 的 CREATE 权限，因此属**冗余面而非可直接利用的漏洞**。 | 立即收权（不动函数体、不动事件触发器）：[20261216000300](../supabase/migrations/20261216000300_p0_rpc_rls_auto_enable.sql) |
| **信息级 · 纵深防御** | `public.handle_new_user()`：`RETURNS trigger`，普通 SQL / PostgREST 无法直接调用；`SECURITY DEFINER` 仅用于绕过 `profiles` 的 RLS 建档。另外仓库版本**没有 `SET search_path`**（若线上同样缺失，属 Supabase linter 的 `function_search_path_mutable` 告警）。 | 立即收权（不改函数体、不动触发器）：[20261216000400](../supabase/migrations/20261216000400_p0_rpc_handle_new_user.sql)；`search_path` 加固留 P1。 |
| **待确认** | 未列入 suspicious 的 2 个函数：由计数可反推二者均为 `prosecdef=false` 且函数体无动态 SQL（否则会分别计入 `security_definer_count` 与 `body_contains_execute_count`）。 | 回填函数名后按第 4 节判定，通常无需处置。 |

前置说明：`anon_executable_count=5` / `public_executable_count=5` 本身**不是异常**——PostgreSQL 函数默认 ACL 就把 `EXECUTE` 授予 `PUBLIC`（ACL 里的 `=X/owner`）。真正需要处置的组合是「`SECURITY DEFINER` + 可被 SQL 层直接调用 + 能读到受 RLS 保护的数据」。

---

## 2. `public` 全部 5 个函数的归属与权限清单

| # | 函数 | 是否可疑 | owner | prosecdef | PUBLIC/anon/authenticated 可执行 | 事件触发器引用（`pg_event_trigger.evtfoid`） | 表触发器引用（`pg_trigger.tgfoid`） | 处置 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | `public.rls_auto_enable()` | 是 ① | `postgres`（由 ACL `=X/postgres`、`postgres=X` 推断） | true | 三者均可（ACL 显式含 `anon=X`、`authenticated=X` 与 PUBLIC 的 `=X`） | **待验证**；按函数语义推断为 `ensure_rls`（`ON ddl_command_end`） | 无 | 收权（00300） |
| 2 | `public.get_email_by_nickname(text)` | 是 ② | 待验证（应为 `postgres`） | true | 三者均可 | 无 | 无（非触发器函数） | B1 后收权（00500，草案） |
| 3 | `public.handle_new_user()` | 是 ③ | 待验证（应为 `postgres`） | true | 三者均可 | 无 | **待验证**；仓库定义挂在 `auth.users`（`on_auth_user_created`） | 收权（00400） |
| 4 | 待回填 | 否 | 待回填 | false（由计数反推） | 可执行（PUBLIC 默认授权） | 待回填 | 待回填 | 见第 4 节 |
| 5 | 待回填 | 否 | 待回填 | false（由计数反推） | 可执行（PUBLIC 默认授权） | 待回填 | 待回填 | 见第 4 节 |

回填方式：执行 [s0_rpc_inspect.sql](../supabase/s0_rpc_inspect.sql)，该查询一次输出 5 行的 `pg_get_functiondef` / owner / `prosecdef` / ACL（含 PUBLIC 与各角色显式项）/ `has_function_privilege('anon','authenticated')` / `event_trigger_refs` / `table_trigger_refs` / `risk_flags`。第 4、5 行的 `function_name` 就是答案。

### 2.1 第 4、5 行的候选（仓库侧线索，非线上结论）

| 候选函数 | 仓库依据 | 说明 |
| --- | --- | --- |
| `public.update_updated_at_column()` | [supabase_admission_scores.sql](../supabase_admission_scores.sql#L44-L55)、[supabase_major_scores.sql](../supabase_major_scores.sql#L42-L54) | 建表脚本里以非限定名创建，落在 `public`；`RETURNS trigger`、`SECURITY INVOKER`、无动态 SQL —— 与"未列入 suspicious"的特征完全吻合，是最可能的第 4 个函数。 |
| `public.get_table_rls_status()` | 仅调用方：[scripts/diagnose_hainan_data.ts](../scripts/diagnose_hainan_data.ts#L138)（旁边注释写着"可能需要创建"） | 仓库内**没有定义**。若线上存在，会是一个 `anon` 可调用的只读诊断函数（泄露表名与 RLS 状态，信息级）。 |

上述两者都只是候选，函数名与是否存在必须由 S0 明细确认。

---

## 3. 处置顺序与边界

1. **可与本批并行**：`20261216000200_p0_auth_otps_lockdown.sql`（其他工作项，不与本批合并——对象不同、回滚粒度不同）。
2. **立即执行**：`20261216000300_p0_rpc_rls_auto_enable.sql` → `20261216000400_p0_rpc_handle_new_user.sql`（互不依赖，可分别回滚）。
3. **B1 之后**：`20261216000500_p0_rpc_get_email_by_nickname.sql`（草案，开关默认 false，执行也只是 no-op）。
4. 本批**不改**：任何 RLS 策略、`volunteerUtils.ts` 的权重与阈值、三张表的业务数据、函数体（含 `search_path`）。`handle_new_user` 的 `search_path` 加固、`nickname` 唯一冲突导致注册 500 的既有缺陷，均登记为 P1/P2 backlog。

### 3.1 B1 阻塞关系（为什么不能先收 `get_email_by_nickname`）

客户端昵称登录链路：`src/store/authStore.ts:402`（`login` 判断非邮箱）→ `authStore.ts:129-149` `findEmailByNickname` → `supabase.rpc('get_email_by_nickname')`。先收 `anon` 的 EXECUTE 会让昵称登录直接报错。B1 完成的判定标准写在 00500 文件头（代码 grep 0 命中、B1 版本已上线并过缓存周期、24h 无调用观测、四种登录方式回归通过）。

---

## 4. 未列入 suspicious 的 2 个函数：是否需要处置

判定规则（拿到函数名后逐条套用）：

| 特征组合 | 结论 | 动作 |
| --- | --- | --- |
| `prosecdef=false` 且 `RETURNS trigger` | 不可被 SQL 层直接调用，INVOKER 无提权，任何调用者都受自身权限与 RLS 约束 | 无需处置；如需洁癖可顺带收回 PUBLIC 的 EXECUTE，但收益极低 |
| `prosecdef=false` 且是只读 RPC，返回业务/结构元数据 | 受调用者权限与 RLS 约束，通常无越权读取；但会暴露结构信息 | 视数据敏感度决定；若仅用于一次性诊断脚本，建议 DROP（无客户端依赖） |
| `prosecdef=false` 且是写操作 RPC | 受调用者权限与 RLS 约束，但会给 `anon` 增加写入入口 | 优先处置：收权或 DROP，并确认没有前端调用 |

结论：按当前证据，这 2 个函数**预计无需处置**，但必须等 S0 明细回填后再定；在明细到手前不做任何推断性收权。

---

## 5. 仓库内定义核对（仓库来源 vs 线上）

| 函数 | 仓库来源 | 仓库定义要点 | 仓库内重复 | 与线上是否一致 |
| --- | --- | --- | --- | --- |
| `handle_new_user()` | [profiles_table_setup.sql:41-52](../profiles_table_setup.sql#L41-L52)；触发器绑定 [:55-58](../profiles_table_setup.sql#L55-L58) | `RETURNS trigger`；`LANGUAGE plpgsql SECURITY DEFINER`；**无 `SET search_path`**；`INSERT INTO public.profiles (id,email,nickname) VALUES (NEW.id, NEW.email, COALESCE(NEW.raw_user_meta_data->>'nickname', split_part(NEW.email,'@',1)))`；**无 `ON CONFLICT`**；触发器 `on_auth_user_created AFTER INSERT ON auth.users` | 无 | **待验证**。与 S0 的 `prosecdef=true`、无动态 SQL 一致，但函数体逐字是否相同需比对 `pg_get_functiondef` |
| `get_email_by_nickname(text)` | [profiles_table_setup.sql:29-38](../profiles_table_setup.sql#L29-L38)；[scripts/update_profiles_rls.sql:11-20](../scripts/update_profiles_rls.sql#L11-L20)；另有 [scripts/check_and_update_rls.py:65](../scripts/check_and_update_rls.py#L65) 以字符串形式内嵌同一段 DDL | `RETURNS text`；`LANGUAGE plpgsql SECURITY DEFINER`；**无 `SET search_path`**；`SELECT email FROM public.profiles WHERE nickname = p_nickname LIMIT 1` | **两份 SQL 定义逐字相同**（已 diff 校验），但属"双份真源"，存在将来漂移风险 | **待验证**。与 S0 的 `prosecdef=true`、无动态 SQL 一致 |
| `rls_auto_enable()` | **仓库内 0 命中**（`git grep rls_auto_enable` 在本次新增文件之前无任何结果） | 无仓库定义。与 Supabase 官方文档「auto enable Row Level Security」事件触发器模板吻合：`RETURNS EVENT_TRIGGER` / `plpgsql` / `SECURITY DEFINER` / `SET search_path = pg_catalog` / 遍历 `pg_event_trigger_ddl_commands()` 后 `EXECUTE format('alter table if exists %s enable row level security', ...)`，事件触发器通常命名 `ensure_rls`。参见 <https://supabase.com/docs/guides/database/postgres/event-triggers> | 不适用 | **待验证**。这类函数通常是在 Dashboard SQL Editor 手工粘贴创建的，因此既不在迁移历史也不在仓库；线上是否与官方模板完全一致（尤其 `SET search_path` 是否保留）必须看 `pg_get_functiondef` |

补充：仓库 RLS 权威口径未涉及这三个函数——[security_fix_rls.sql](../security_fix_rls.sql) 已降级为纯说明文件，RLS 策略唯一真源是 [20261215000000_rls_single_source.sql](../supabase/migrations/20261215000000_rls_single_source.sql)；[docs/legacy/README.md](../docs/legacy/README.md) 归档的 18 个脚本只围绕"关闭 RLS"，均不创建上述函数。

---

## 6. 未验证项（不得当作已验证结论）

1. 第 2 节表格中所有"待验证"单元格：owner、`pg_event_trigger` 引用、`tgfoid` 归属、线上函数体文本。
2. 第 4、5 个函数的函数名与权限明细。
3. 本次未连接任何数据库，三份迁移**未在任何环境执行**，仅做了 SQL / PL-pgSQL 语法解析（`pglast`，PG 17 语法）与两份副本一致性校验；语义与幂等性需在预发/本地库实测。
4. `rls_auto_enable` 与官方模板是否逐字一致（决定 00300 走分支 A 还是需要人工选分支 B）。

## 7. 可复现步骤

1. 在 SQL Editor 执行 `supabase/s0_rpc_inspect.sql` → 回填第 2 节表格与第 4 节判定。
2. 人工比对 `functiondef` 列与第 5 节的仓库定义文本，记录差异（这是"线上与仓库是否一致"的唯一证据）。
3. 执行 `supabase/migrations/20261216000300_*`、`20261216000400_*`（CLI 或 `p0/sql_editor/` 对应 Dashboard 版），每个文件末尾自带执行前后快照与断言。
4. 再次执行 `supabase/s0_rpc_inspect.sql`，确认 `anon_can_execute` / `authenticated_can_execute` 变为 false，且 `event_trigger_refs` / `table_trigger_refs` 未变。
5. 业务回归：邮箱登录、注册建档（`profiles` 自动插入）、新建表自动启用 RLS（建一张临时表看 `relrowsecurity`）。
6. 改动任一迁移后运行 `bash p0/sql_editor/check_parity.sh`，确认 CLI 版与 Dashboard 版无漂移。
