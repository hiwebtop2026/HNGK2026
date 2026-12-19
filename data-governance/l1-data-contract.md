# L1 数据契约方案（修订版 v10，只方案不执行）

> 日期：2026-12-17　状态：**待审，未定稿**（对应数据侧 v7 冻结包）
> 范围：只出方案。不改代码、不建表、不执行 SQL、不碰生产 DDL。
> v0–v2 按架构师 5 条设计点修订（join 进 admission 视图、ACL 定死 definer、491/1,359 并列、required nullable、#36 分批）。
> v3 新增：§3.4 `group_code` 前导零/格式实测与比较 SQL；§3.5 `agm_reader` RLS 可读性判据、检查 SQL 与结论（加策略不改 owner）；§4.2 第 17–19 项。
> v4 变更：§3.3 上线顺序改为「建视图 → 授权 → 换身份验行数 → 才合 loader PR → 最后 REVOKE 基表」，并注明 Pages 合并即发布、先合 loader 会 404；§3.5 检查 SQL 标注为待架构师决定后再由用户执行。
> v5 变更：第 5 步与 §3.5 验收 SQL 必须 `BEGIN; … ROLLBACK;` 包裹；第 8 步收口语句含 `FROM PUBLIC`。
> **v6 变更（本次，3 P0 + 3 P1 + 架构决定）**：
> P0-1 主视图补回 `id`（`admissionScoreService.ts:90,120` 用 `.order('id')`，缺列会 400）；
> P0-2 `agm_reader` 策略覆盖 `admission_scores` / `major_scores` / `admission_group_map` 三表；
> P0-3 §3.4 更正短码口径（115 个短码**参与 join**，仅 537 行 `HL####` 为 null；115 对同数字码需带选科区分）；
> P1-4 回滚前 ACL 快照；P1-5 补 `GRANT USAGE ON SCHEMA public`；P1-6 RLS 状态改为“未知，一律加策略”；P1-7 `NOTIFY` 后轮询 schema cache；
> 决定-8：收口**只收映射表**，不 revoke `admission_scores`（v8 中对应第 10 步）。
> **v10 变更（本次）**：
> ① §4.3 **删除生产 snapshot 表 / `staging_l1` / `INSERT ... objs` CTE**，改为 DDL 前一条**只读 SELECT** 生成 `restore_sql` 文本（每行一条 `GRANT ... [WITH GRANT OPTION]`，PUBLIC → `TO PUBLIC`，owner 行跳过），由操作人另存为 `acl-restore-<timestamp>.sql`，回滚直接执行该文件；不建表、不写生产。
> ② staging 演练固定在**独立 staging 库**，对象为第 10 步实际撤销的 **2 个**（`admission_group_map`、`v_admission_group_map`），`admission_scores` 与主视图不计入差异。
> ③ §3.3 四条件中的“三表策略”改为“**两表**”。
> ④ 定稿目录执行 `chmod -R a-w`，`VERSION` 在 PASS 前保持 `frozen-candidate`。
> v9 变更（已被 v10 取代）：
> ① §4.3 恢复语句改为**从存档快照表生成**（不再读当前 `relacl`），补 `WITH GRANT OPTION` 与 PUBLIC 条件 `grantee_oid = 0 OR grantee_name <> owner`，并加 staging 演练「快照 → REVOKE → 恢复 → `aclexplode` 集合比对」；
> ② §3.3 第 4 步强制 `BEGIN; … COMMIT;` 包裹（`SET LOCAL ROLE` 才生效），`CREATE VIEW` 后 `RESET ROLE` 再 `REVOKE CREATE`，同事务提交；
> ③ §4.1 删除 `v_major_scores_norm` 与“三表 GRANT SELECT”，本批只有主视图、只授两张表；
> ④ 第 23 项加视图 owner 校验，只查 `CREATE=false` 会假通过。
> v8 变更：
> ① §4.3 ACL 快照改用 `aclexplode(COALESCE(relacl, acldefault('r', relowner)))`，覆盖 **grantee=0（PUBLIC）与全部权限**，基表/映射表/视图全覆盖，回滚按快照逐条恢复；
> ② §3.4 增补 **6 对同校同选科同 uid**（uid 1:2），消费侧按 uid 聚合必须去重，并给断言 SQL；
> ③ 建视图改为**临时 `GRANT CREATE ON SCHEMA public` → 建视图/改 owner → 立即 `REVOKE CREATE`**；
> ④ **`v_major_scores_norm` 移出 L1**（L2 另开迁移，join 键与 2024 null 语义届时定义），L1 只交付 `v_admission_scores_with_uid`；`agm_reader` 本批**不授 `major_scores`**（最小权限），随 L2 一并授。
> v7 变更：新增 `agm_reader` 的**显式表级授权**（`GRANT USAGE ON SCHEMA public` + 三张基表 `GRANT SELECT`），并明确“只有 RLS policy、没有表级 SELECT 会 `permission denied`（42501）而不是 0 行”；上线顺序改为“先建角色与授权，再建视图”；ACL 矩阵标注“显式 GRANT”；回滚按 §4.3 快照恢复。

---

## 0. 现状与前提（实测）

| 项 | 实测 | 含义 |
| --- | --- | --- |
| 2026 在招组 | 2,958 | `SchoolScore` 行数上限 |
| `uid_status=anchored_*` | **2,019** | 有历史锚 |
| `uid_status=unresolved` | **939** | 年度域，不得用于历史关联 |
| 前缀 `g_` | 1,174 | 仅 2023–2025 锚定的 2026 行 |
| 前缀 `y_` | 1,784 | = 939 年度域 + **845 个继承 2025 年度域 uid 的 anchored 行** |
| 映射表行数 | 10,374 | v7 `group-uid-map-v5.csv`，**映射数字以此为准** |
| 映射表复用 code | **1,359** | 2026 与历史存在相同 `group_code` 的行（真实复用） |
| legacy 静态集口径 | **491** | `schoolData.ts` 本地回退集内的复用数，只用于离线回退，不参与映射 |
| 生产 `v_major_scores_norm` | **不存在**（404 `PGRST205`） | 未上线 |
| 生产 `major_scores.group_uid` | **不存在**（400 `42703`） | 需视图承载 |

**补充口径（v8）**：`group_uid` 并非全表 1:1——2023 年有 **6 对**同校同选科的双码共用一个 uid（见 §3.4），`(year, group_code)` 仍是唯一键，但**按 uid 聚合必须去重**。

**两条硬结论**
1. `uidStatus` 由 `uid_status` 判定，**不能用 uid 前缀**（845 个 anchored 行带 `y_`）。PR #36 的 `/^939\d{2}$/` 命中 0 条，属同类误判。
2. 1,359 与 491 **并列成立、互不替代**：1,359 来自 v7 映射表（全量 10,374 行口径），491 来自 `schoolData.ts` legacy 静态集（本地回退口径）。映射只认 1,359；491 仅用于“云端不可用时”的离线回退说明。

---

## 1. `SchoolScore.groupUid / uidStatus`

### 1.1 字段定义（required nullable）

```ts
// src/utils/dataUtils.ts  SchoolScore
groupUid: string | null;                 // required nullable，禁止 optional
uidStatus: 'anchored' | 'annual_domain' | 'none';  // 必填
```

- **不设为 optional**：optional 会让漏赋值静默通过；required nullable 要求所有构造点显式写值，TS 编译期即可拦截。
- 静态数据回退（`src/data/*`、`schoolData.ts` 兜底路径）**显式**写 `groupUid: null, uidStatus: 'none'`；不推断、不补算。
- 自洽约束：`groupUid === null` ⇔ `uidStatus === 'none'`；非空时只能是 `anchored` / `annual_domain`。
- 构造点清单（实现时逐处补）：`supabaseDataLoader.ts` 的 `item = {...}` 初始化处（约 L124–L139）；静态/测试工厂；`s0-rpc` 等其他 `SchoolScore` 生成路径。

### 1.2 赋值方：admission 只读视图 join，**零额外请求**

- 新建 **`v_admission_scores_with_uid`**：在 `admission_scores` 现有业务列后直接追加 `group_uid / uid_status` 两列（LEFT JOIN 映射表）。
- loader 侧只改一处：`TABLES.ADMISSION_SCORES` 指向该视图；`admissionScoreService` 的 `select('*')` + `fetchAllPages(pageSize: 500)` **完全不动**，每页自然多两列。
- **不新增任何请求**：现状 4 年 × 每 500 行一页（2026 年 2,958 行 = 6 页），改后页数与 URL 长度基本不变（每行多 ~37 字节）。
- **禁止**在 loader 里全量拉 `admission_group_map`：PostgREST 默认 1000 行上限，10,374 行需 11 页；flag 关闭时更不应发请求。
- `v_admission_group_map` 仅作内部视图（给运维/SQL 复核用），前端不读。
- 前端不做 md5、不做前缀判断、不做别名推断。

### 1.3 空值语义

| 场景 | `groupUid` | `uidStatus` | 行为 |
| --- | --- | --- | --- |
| 命中且锚定类 | 真实 uid | `anchored` | 可用于历史聚合 |
| 命中且 `unresolved` | `y_` uid | `annual_domain` | 仅当年，历史聚合跳过 |
| 视图未命中 / 字段为 null | `null` | `none` | 等同现状（只用 `group_number`），日志 `skipped` |
| 视图查询失败/超时 | `null` | `none` | fail-open 到现状，记 `uid_view_unavailable` |

`none` 不持久化；`skipped` 是日志标记，不是第四种枚举值。

---

## 2. 映射规则（`uid_status` → 契约枚举）

| v7 `uid_status` | 契约 `uidStatus` | 2026 组数 |
| --- | --- | --- |
| `canonical_2023` / `linked_2023` | `anchored` | 仅历史行 |
| `anchored_2023_key` | `anchored` | 743 |
| `anchored_2025_key` | `anchored` | 665 |
| `anchored_2025` | `anchored` | 599 |
| `anchored_2024` | `anchored` | 12 |
| `unresolved` | `annual_domain` | **939** |
| `year_scoped` | `annual_domain` | 0（仅历史行） |
| 缺失 / 未知值 / 无行 | `none` + 日志 `skipped` | 0 |

- 合计校验：743 + 665 + 599 + 12 + 939 = **2,958**。
- 未知值不得猜：一律 `none` 并告警；新增状态必须同时更新本表与前端枚举。
- 消费方规则：`uidStatus !== 'anchored'` 时历史聚合按“无历史”处理，禁止 L4 母体猜测。
- **uid 去重规则**：uid 在 2023 有 6 对 1:2（同校同选科双码，§3.4）；凡按 uid 聚合/挂历史必须 `GROUP BY year, group_uid` 或 `DISTINCT ON (year, group_uid)`，不得直接 `count(*)`。

---

## 3. 视图契约

### 3.1 `v_admission_scores_with_uid`（主视图，loader 唯一入口）

| 列 | 类型 | 来源 |
| --- | --- | --- |
| **`id`** | **`uuid`（按 text 输出）** | `admission_scores`，**必须保留** |
| `year` / `group_code` / `group_name` / `school_name` / `school_code` | 原样 | `admission_scores` |
| `group_number` / `subject_requirement` / `score` / `plan_count` / `admission_count` / `batch_type` / `province` | 原样 | `admission_scores` |
| `group_uid` | `text`（可空） | 映射表 LEFT JOIN，无行则 null |
| `uid_status` | `text`（可空） | 同上；null 由前端归一为 `none` |

- **`id` 不可省**：`admissionScoreService.ts:90`（`getByProvince`）与 `:120`（`getByProvinceAndYear`）都调用 `.order('id')` 并配合 `.range()` 分页；视图缺 `id` 时 PostgREST 直接 400（`column ... does not exist`），loader 主链路整体失败。`id` 是 uuid 主键，非敏感字段，可对外。
- **不含** `created_at / updated_at`：已核无业务读取；`AdmissionScore` 两列改可选，属实现时类型小改。
- join 键：`(admission_scores.year = map.year AND admission_scores.group_code = map.group_code)`；映射表 PK 即 `(year, group_code)`，不会放大行数（PK 唯一）。
- 不带 join 命中的行也必须保留（LEFT JOIN），保证行数与现状一致（10,911 / 本科批 10,808）。
- `group_uid` 非空覆盖率（映射表 10,374 行 / 投档 10,911 行）：2026 **2,958/2,958**、2025 2,386/2,565、2024 2,243/2,422、2023 2,787/2,966；历史各年 **179 行无映射**，实测全部是 `HL####` 编码（见 §3.4），这些行 `group_uid=null`、`uid_status=null`，前端归一为 `none`。

### 3.2 `v_major_scores_norm` —— **移出 L1，L2 启用前置**

> **本批不交付该视图。** 原因：`major_scores → group_uid` 的 join 键尚未定义（是按 `(year, school_base, campus, group_no)` 还是按 2025 回填的 `group_no` 关联，两种口径在 2024 行上结果不同），2024 年 `group_uid` 恒 null 的语义也需要与前端展示一起定。这些属 L2 迁移范围，另行开单。

| 项 | L1 结论 |
| --- | --- |
| 是否建视图 | **否** |
| 是否授 `major_scores` 给 `agm_reader` | **否**（最小权限；随 L2 迁移一并授） |
| 是否有 `major_scores` RLS 策略 | **本批不加**（L2 再加，见 §3.5） |
| 专业分页现状 | 仍直读 `major_scores`（13 处查询），L1 不动 |
| L2 需定义 | ① join 键；② 2024 null 语义与前端文案；③ 列是否仍为四列 |

### 3.3 权限矩阵（终稿）

角色：`agm_reader`（`NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS`，主视图与内部视图的 owner，基表仅 SELECT）。

| 对象 | owner | anon | authenticated | service_role | agm_reader |
| --- | --- | --- | --- | --- | --- |
| `admission_scores`（表） | postgres | SELECT（**保持，不 revoke**） | SELECT（**保持**） | ALL（不变） | **SELECT（显式 GRANT）** |
| `admission_group_map`（表，内部） | postgres | **REVOKE ALL**（`FROM PUBLIC, anon, authenticated`） | **REVOKE ALL** | ALL | **SELECT（显式 GRANT）** |
| `major_scores`（表） | postgres | SELECT（L1 保持） | SELECT | ALL | **—（L2 再授）** |
| `v_admission_scores_with_uid`（视图） | **agm_reader** | **SELECT** | SELECT | SELECT | — |
| `v_admission_group_map`（视图，内部） | agm_reader | **REVOKE ALL** | REVOKE ALL | SELECT | — |
| `v_major_scores_norm`（视图） | — | — | — | — | **L2 另开迁移，本批不存在** |

- L1 只有主视图 `v_admission_scores_with_uid` 为 **definer（`security_invoker = false`）**，owner = `agm_reader`；这是在不放开基表权限的前提下让 anon 读到补齐列的唯一方式。
- `search_path`：`ALTER ROLE agm_reader SET search_path = pg_catalog, public;`，视图定义内所有对象**全限定**（`public.admission_scores` 等），防 definer 视图的 search_path 注入。
- 视图属性：`SET (security_invoker = false, security_barrier = true)`；`REVOKE ALL ON <view> FROM PUBLIC` 后再 GRANT。
- **definer 视图的 RLS 语义**：`agm_reader` 既非表 owner 也无 `BYPASSRLS`，因此**基表 RLS 对它仍生效**。**当前 RLS 状态未知**：仓库迁移 `20261215000000_rls_single_source.sql` 已把 `admission_scores` / `major_scores` 纳入 RLS，但生产是否已执行未验证（anon 实测可读全表 10,911 行，只能说明当前未被拦截）。因此**无论开关都加策略**（见 §3.5），不依赖“未启用”这一假设。
- **上线顺序（终稿，不可颠倒）**：

| 步 | 动作 | 判定 / 说明 |
| --- | --- | --- |
| 1 | 建角色 `agm_reader`（`NOLOGIN NOSUPERUSER NOBYPASSRLS`） | 不存在则建；已存在则核对属性 |
| 2 | **`GRANT USAGE ON SCHEMA public` + 两张基表（`admission_scores`、`admission_group_map`）`GRANT SELECT` 给 `agm_reader`** | **只有 policy 不够，缺表级授权直接 42501**；`major_scores` 不授（L2 再授） |
| 3 | 装载映射表（离线 CSV，`(year, group_code)` 幂等） | 10,374 行 |
| 4 | **临时 `GRANT CREATE ON SCHEMA public` → 建视图 → `ALTER VIEW ... OWNER TO agm_reader` → 立即 `REVOKE CREATE`** | 顺序见下；`CREATE` 不得留存 |
| 5 | `GRANT SELECT` **仅主视图**给 anon / authenticated | 内部视图不对外；只授视图，不授基表 |
| 6 | `NOTIFY pgrst, 'reload schema'` 后**轮询**（`GET /rest/v1/v_admission_scores_with_uid?select=id&limit=1`，间隔 1s、上限 60s，直到 200） | 不能 `NOTIFY` 后立刻验；cache 未刷新会假 404 |
| 7 | **`SET LOCAL ROLE agm_reader` 验行数**（必须 `BEGIN; … ROLLBACK;` 包裹） | **必须 10,911；`year=2026` 必须 2,958**；不达标即停 |
| 8 | **验行数通过后才合 loader PR** | 仅改 `TABLES.ADMISSION_SCORES` 一个常量 |
| 9 | 线上确认视图 200 且行数一致 | 2026 = 6 页 |
| 10 | `REVOKE ALL ON` **仅映射表与内部视图**（`admission_group_map`、`v_admission_group_map`），`FROM PUBLIC, anon, authenticated` | **不 revoke `admission_scores`**（见下） |

- **第 1–2 步的授权语句（终稿，只给 `agm_reader`）**：
  ```sql
  -- 1) schema 使用权：缺它连 public.v_* 都解析不到
  GRANT USAGE ON SCHEMA public TO agm_reader;

  -- 2) 两张基表的表级 SELECT：缺它 definer 视图报 42501，而不是 0 行
  GRANT SELECT ON TABLE public.admission_scores,
                        public.admission_group_map
    TO agm_reader;
  ```
  **只授 `agm_reader`，不得扩到 `anon` / `authenticated`**：这两个角色已经有各自的直读路径（`major_scores` 保持 SELECT、`admission_scores` 明确不收口），再给它们映射表权限会直接作废第 10 步的收口。
- **policy ≠ privilege**：RLS 策略只决定“能看到哪些行”，表级 `GRANT` 决定“能不能碰这张表”。缺 `GRANT` 时报 `permission denied for table ...`（SQLSTATE 42501）；缺 policy 时才是 0 行。两者现象不同，验收时先看错误码再看行数。
- **第 4 步的 owner 与 `CREATE` 顺序（终稿，必须整体在一个事务里）**：`agm_reader` 是 `NOLOGIN` 只读角色，默认没有 schema `CREATE`；且 `SET LOCAL ROLE` **只在事务内生效**，分散执行会导致视图 owner 变成 postgres（隐蔽错误）。四步必须同一事务：
  ```sql
  BEGIN;                                        -- 4 步整体事务，失败即 ROLLBACK

  -- 4a 临时 CREATE（仅建对象需要）
  GRANT CREATE ON SCHEMA public TO agm_reader;

  -- 4b 以 agm_reader 身份建视图：owner 天然是 agm_reader
  SET LOCAL ROLE agm_reader;
  CREATE VIEW public.v_admission_scores_with_uid AS
  SELECT a.id, a.year, a.group_code, a.group_name, a.school_name, a.school_code,
         a.group_number, a.subject_requirement, a.score, a.plan_count, a.admission_count,
         a.batch_type, a.province,
         m.group_uid, m.uid_status
  FROM public.admission_scores a
  LEFT JOIN public.admission_group_map m
         ON m.year = a.year AND m.group_code = a.group_code;
  RESET ROLE;

  -- 4c 同事务立即回收 CREATE，不得留存
  REVOKE CREATE ON SCHEMA public FROM agm_reader;

  COMMIT;
  ```
  - 若 `CREATE VIEW` 失败：整体 `ROLLBACK`，`CREATE` 授权不会残留，重跑即可。
  - 若改用“postgres 建视图 + `ALTER VIEW ... OWNER TO agm_reader`”，同样要在同一事务内完成 owner 变更与 `REVOKE CREATE`。
  - **验收不能只看 `CREATE=false`**：必须同时确认 `pg_get_userbyid(relowner) = 'agm_reader'`，否则可能“权限干净但 owner 错了”，definer 语义失效（见 §4.2 第 23 项）。
- **为什么必须先授权再建视图**：视图以 `agm_reader` 为 owner、`security_invoker=false`，执行时用 owner 权限读基表；owner 没有表级 SELECT 时，建视图不报错，但**第一次查询就 42501**，且 `NOTIFY` 轮询也会失败，容易误判成 schema cache 问题。
- **为什么不能先合 loader**：GitHub Pages 在 PR 合入 `main` 后**立即发布**；视图未建或未授权时线上直接 404，应用回退静态数据，属用户可见故障。视图+授权先落地，loader 后合，中间窗口页面仍走旧读法，无感知。
- 第 7 步必须在**换身份**下执行（见 §3.5），用 postgres 身份计数会绕过 RLS，测不出 `agm_reader` 的真实可读性。
- 第 10 步不得提前：`REVOKE` 早于 loader 合并会立即打断现网（旧代码仍读基表）。
- **第 7 步的事务要求**：`SET LOCAL ROLE` 只在事务内有效，SQL Editor 里单条执行等于没换身份。必须整段执行：
  ```sql
  BEGIN;
  SET LOCAL ROLE agm_reader;
  SELECT count(*) FROM public.v_admission_scores_with_uid;                    -- 10,911
  SELECT count(*) FROM public.v_admission_scores_with_uid WHERE year = 2026;  -- 2,958
  ROLLBACK;
  ```
  返回 0 行或报权限错误（含 42501）都算不通过，不得合 loader PR。
- **第 10 步的收口语句（终稿：只收映射表，不碰投档表）**：
  ```sql
  REVOKE ALL ON TABLE public.admission_group_map       FROM PUBLIC, anon, authenticated;
  REVOKE ALL ON TABLE public.v_admission_group_map     FROM PUBLIC, anon, authenticated;
  ```
  **架构决定：不 revoke `admission_scores`。** 它是公开投档数据，收口的安全收益为零，只会增加回滚与外部依赖风险。只 revoke `anon/authenticated` 而漏 `PUBLIC` 等于没收（Supabase 初始化脚本可能对 `PUBLIC` 授过默认权限），故必须带 `FROM PUBLIC`。
- **不 revoke 投档表的开发清单依据**（合并前逐条核对）：
  1. **唯一活跃直读**：`getByProvinceAndYear`（`admissionScoreService.ts:109-136`），经 `HomePage.tsx:157/519` 的加载链调用；一旦 403，首页**静默回退静态数据**，用户无提示。
  2. `admission_score_stats`、`group_score_changes` 两个视图是 `security_invoker` 直读基表（迁移 `20261215000000` 第 163-183 行），revoke 后一起 403。
  3. 仓库内 `v_admission_scores_with_uid` **0 命中**、`admission_group_map` **0 引用**——映射表收口不影响任何现存代码。
  4. 外部 BI/脚本直连情况仓库不可见，revoke 投档表无法自证安全。
- **后续若要收 `admission_scores`，需同时满足四条件**（缺一不可）：
  ① 所有直读迁到视图并上线验证（含上条 1、2 两处）；
  ② 外部 BI/脚本调用方书面确认或已迁移；
  ③ ACL 快照已存档（§4.3），回滚脚本演练通过；
  ④ `agm_reader` **两表**策略与换身份计数门禁（§4.2 第 19 项）连续两次通过。
- 回滚：按 §4.3 快照恢复；本次对 `admission_scores` **无权限变更**，无需恢复 anon 授权；视图可独立 DROP。

### 3.4 `group_code` 格式实测（join 前提）

**结论：两侧同为 `text`、保留前导零、精确等值可比；2026 侧 2,958/2,958 与映射表完全一致。**

| 项 | 生产 `admission_scores.group_code` | 映射表 v7 |
| --- | --- | --- |
| 类型 | `text`（10,911/10,911 返回字符串，前导零保留） | `text`（CSV 原样，未做归一） |
| 长度分布 | 6 位 10,796 行；5 位 69；4 位 35；3 位 11 | 6 位 10,259；5 位 69；4 位 35；3 位 11 |
| 空值 / 空串 | **0 / 0** | **0 / 0** |
| 前导零 | 3,427 行 | 3,427 行 |
| 非纯数字 | **537 行 `HL####`** | **0**（不收录） |
| 2026 精确匹配 | **2,958 / 2,958** | 同 |

**两类例外（都与格式漂移有关，必须显式处理）**

1. `HL####`（537 行 = 179/年 × 2023–2025，2026 为 0）
   - 批次分布：本科批 434、本科批A段 92、本科提前批A段 11。
   - 全部**无组号**，映射表不收录 → 视图中 `group_uid=null`；其中 434 行本科批本来就被 loader 的“无组号”路径跳过。
2. 短数字码（115 行：2023 = 110、2024 = 5、2025/2026 = 0）
   - 形如 `103`、`1001`，是**未补前导零**的写法；映射表按原样收录这 115 个短码，**它们正常参与 join，不是 null**。
   - **更正前一版的假命题**：同年内确实存在 `103` 与 `000103` 并存——实测 **115 对**（2023 = 110、2024 = 5），其中 **109 对选科代码不同**（例：天津理工大学 2023 `10102` 选科 45 / `010102` 选科 5；河北大学 `15402` 选科 4 / `015402` 选科 489），是**两个不同的专业组**。
   - 因此：**按 `(year, group_code)` 原样等值是正确的**；若按“去前导零后的数字码”去重或 join，会把 109 对不同的组误并成同一组，并让 uid 张冠李戴。

**6 对同校同选科双码共 uid（uid 1:2，消费侧必须去重）**

| # | 院校 | 年 | 短码 | 补零码 | 选科 | 组号 | 共用 uid |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | 北京印刷学院 | 2023 | `1403` | `001403` | 45 | 3 | `g_42fa55266f6e07d5` |
| 2 | 天津仁爱学院 | 2023 | `14805` | `014805` | 78 | 5 | `g_bfef6b198c336304` |
| 3 | 河北工程大学 | 2023 | `15504` | `015504` | 45 | 4 | `g_e36e148f9db3d6a8` |
| 4 | 河北地质大学 | 2023 | `15603` | `015603` | 45 | 3 | `g_e60554bd78693277` |
| 5 | 河北工程大学科信学院 | 2023 | `23502` | `023502` | 45 | 2 | `g_fb2ae77f33d745fa` |
| 6 | 沧州交通学院 | 2023 | `25203` | `025203` | 45 | 3 | `g_8afd98ec905569e6` |

- 这 6 对**同校、同选科、同组号**，仅编码写法不同，映射表判为同一 uid；因此 **`(year, group_code)` 仍 1:1，但 `group_uid` 在 2023 是 1:2**。
- **消费侧规则**：凡按 uid 计数/聚合/挂历史，必须 `GROUP BY year, group_uid` 或 `DISTINCT ON (year, group_uid)`；直接 `count(*)` 会多 6 行，join 历史时同一 uid 会命中两条 2023 记录，分数被重复计入。
- 断言 SQL（期望恰好 **6 行**、每行 `codes = 2`）：
  ```sql
  SELECT group_uid, year, count(*) AS codes,
         array_agg(group_code ORDER BY group_code) AS code_list
  FROM public.admission_group_map
  GROUP BY group_uid, year
  HAVING count(*) > 1;
  ```
- 去重写法（历史挂载用）：
  ```sql
  SELECT DISTINCT ON (year, group_uid) year, group_uid, group_no
  FROM public.admission_group_map
  ORDER BY year, group_uid, group_code;
  ```

**join 安全规则**
- 只做**字符串等值** `a.group_code = m.group_code`，且必须带 `year`（`(year, group_code)` 才是唯一键）。
- **禁止** `::int`、`ltrim(code,'0')`、`zfill` 等归一：会把同年的 115 对（109 对选科不同）误并为同组，也会让 `HL####` 直接转换失败。归一化后必须再叠加 `subject_code` 才能区分，但契约不采用这条路。
- 视图定义中显式 `ON a.year = m.year AND a.group_code = m.group_code`，不得省略 year。

**比较 SQL（只读，SQL Editor / anon 均可跑）**

```sql
-- 1) 类型与前导零：应返回 10,911 与 0
SELECT count(*) AS rows_total,
       count(*) FILTER (WHERE group_code IS NULL OR group_code = '') AS blank,
       count(*) FILTER (WHERE group_code ~ '^[0-9]{6}$')            AS six_digit
FROM public.admission_scores;

-- 2) 短码与 HL 码样本
SELECT year, group_code, school_name, batch_type
FROM public.admission_scores
WHERE group_code !~ '^[0-9]{6}$'
ORDER BY year, group_code
LIMIT 20;

-- 3) 反例：同数字码、不同选科（应按原样等值区分，不得合并）
SELECT a.year, a.group_code, a.subject_requirement, a.school_name, a.score,
       b.group_code AS padded_code, b.subject_requirement AS padded_subject
FROM public.admission_scores a
JOIN public.admission_scores b
  ON b.year = a.year
 AND b.school_name = a.school_name
 AND b.group_code = lpad(a.group_code, 6, '0')
WHERE a.year IN (2023, 2024)
  AND a.group_code ~ '^[0-9]{1,5}$'
LIMIT 20;

-- 4) 2026 与映射表精确匹配（应为 2,958 / 0）
SELECT count(*) FILTER (WHERE m.group_code IS NOT NULL) AS matched,
       count(*) FILTER (WHERE m.group_code IS NULL)     AS unmatched
FROM public.admission_scores a
LEFT JOIN public.admission_group_map m
       ON m.year = a.year AND m.group_code = a.group_code
WHERE a.year = 2026;
```


### 3.5 `agm_reader` 在基表 RLS 下能否读行

> **执行约束**：本节三段只读检查 SQL 与第 4 段换身份验收 SQL **暂不执行**。待 v3 审定后由架构师决定是否交用户在生产只读执行；数据侧不自行执行、不代跑。

**现状行为证据（2026-12-17 只读探测）**：anon 直接 GET `admission_scores` 返回 **10,911 行 = 全表行数**，说明当前 anon 未被 RLS 限制（RLS 关闭，或存在宽松策略）。但这**不能证明** definer 视图在 RLS 开启后仍可读——definer 视图以 `agm_reader` 身份访问基表，RLS 判定的是 `agm_reader` 而不是调用者。

| `relrowsecurity` | `agm_reader` 有 SELECT 策略 | 视图查询结果 |
| --- | --- | --- |
| false | 不需要 | 可读（当前最可能） |
| true | 否 | **0 行，静默空**（最危险） |
| true | 是 | 可读 |
| true + `relforcerowsecurity` | owner 身份也受限 | 必须有策略，靠 owner 无效 |

**只读检查 SQL（SQL Editor 执行，不改任何对象）**

```sql
-- 1) RLS 开关、owner、是否 FORCE
SELECT c.relname,
       c.relrowsecurity      AS rls_enabled,
       c.relforcerowsecurity AS force_rls,
       pg_get_userbyid(c.relowner) AS table_owner
FROM pg_class c
JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = 'public'
  AND c.relname IN ('admission_scores', 'admission_group_map', 'major_scores');

-- 2) 现有策略（roles 为空数组表示 PUBLIC）
SELECT tablename, policyname, roles, cmd, qual, with_check
FROM pg_policies
WHERE schemaname = 'public'
  AND tablename IN ('admission_scores', 'admission_group_map', 'major_scores');

-- 3) 角色属性（agm_reader 尚未创建时返回 0 行，属正常）
SELECT rolname, rolsuper, rolbypassrls, rolcanlogin
FROM pg_roles
WHERE rolname IN ('anon', 'authenticated', 'service_role', 'agm_reader');
```

**结论：加策略，不改 owner。**

1. **不改 owner**：表 owner 天然具备 `ALTER/DROP/TRUNCATE` 等权限，无法只给只读，违背最小权限；且启用 `FORCE ROW LEVEL SECURITY` 后 owner 同样受策略约束，靠 owner 不是稳定解法。
2. **加显式 SELECT 策略**：策略与 RLS 开关解耦——RLS 关闭时不生效但无害，将来开启 RLS 不会退化为 0 行。
3. **本批需要两条**策略（`admission_scores`、`admission_group_map`），随 L1 迁移执行，**本次不执行**：

```sql
-- L1 草案，评审后落地（两张缺一不可）
CREATE POLICY uid_reader_select ON public.admission_scores
  FOR SELECT TO agm_reader USING (true);
CREATE POLICY uid_reader_select ON public.admission_group_map
  FOR SELECT TO agm_reader USING (true);
```

   **注意：policy 不会自动带来表级权限**；`agm_reader` 还必须有 §3.3 第 2 步的 `GRANT SELECT`，否则报 42501 而非 0 行。

   **`major_scores` 的策略随 L2 一并加**（本批不建 `v_major_scores_norm`、不授该表）：迁移 `20261215000000_rls_single_source.sql:41-59` 已把 `major_scores` 纳入 RLS，而第 74-93 行只给 `anon, authenticated` 建策略；等 L2 建视图时若漏加 `agm_reader` 策略，会静默返回 0 行——该检查写入 L2 验收，不占 L1 名额。

4. 角色还需 schema 使用权，否则连视图名都解析不到（缺 `USAGE` 时报 `permission denied for schema public`，与 0 行不同）：

```sql
GRANT USAGE ON SCHEMA public TO agm_reader;
```

5. **验收必须换身份验证**，不能只用 SQL Editor 的 postgres 身份（会绕过 RLS）：

```sql
BEGIN;
SET LOCAL ROLE agm_reader;
SELECT count(*) FROM public.v_admission_scores_with_uid;                    -- 期望 10,911
SELECT count(*) FROM public.v_admission_scores_with_uid WHERE year = 2026;  -- 期望 2,958
ROLLBACK;
```

6. 若检查发现 `relrowsecurity = false`：视图当前可读，但仍按上述加策略作防御，并把“以 `agm_reader` 计数 = 10,911”列为上线门禁（§4.2 第 18 项）。
7. **第 4 段必须整段执行**：`SET LOCAL ROLE` 仅在事务内生效，单条执行不会切换身份，会以 postgres 身份返回 10,911，形成假通过。缺 `BEGIN`/`ROLLBACK` 的写法一律视为无效验收。

---

## 4. 回填、校验、回滚、验收

### 4.1 回填（只描述）

1. 映射表按 `(year, group_code)` 幂等装载（TRUNCATE + COPY 或 upsert）；10,374 行。
2. L1 只建 `v_admission_scores_with_uid`（纯 LEFT JOIN 视图，owner = `agm_reader`）；**不建 `v_major_scores_norm`**（L2 另开迁移），**不 UPDATE 任何基表**。
3. 顺序按 §3.3 终稿：建角色 → `GRANT USAGE` + **两张表**（`admission_scores`、`admission_group_map`）`GRANT SELECT` → 装映射表 → 建视图（含临时 `CREATE` 的 BEGIN/COMMIT）→ 授权**主视图** → `NOTIFY pgrst` → **`SET LOCAL ROLE agm_reader` 验行数（10,911 / 2026 2,958）** → 合 loader PR（Pages 自动发布）→ 线上验证 → 最后只 REVOKE **映射表与内部视图**（不动 `admission_scores`）。**验行数不通过不得合 loader。**

### 4.2 校验清单（staging 与生产各一次）

| # | 检查 | 目标 |
| --- | --- | --- |
| 1 | uid 格式 `^[gy]_[0-9a-f]{16}$` | 10,374/10,374 |
| 2 | 2026 uid 唯一数 | 2,958 |
| 3 | `anchored`（按状态） | 2,019 |
| 4 | `annual_domain` | 939 |
| 5 | 前缀 `g_` / `y_` | 1,174 / 1,784（仅记录） |
| 6 | 同一 uid 跨校 | **0** |
| 7 | 映射表 `(year, group_code)` 冲突 | 0 |
| 8 | 主视图行数 vs 基表 | 10,911 = 10,911（本科批 10,808） |
| 9 | 2026 视图 `group_uid` 非空 | 2,958 |
| 10 | **uid 1:2 断言** | 恰好 6 行、每行 2 码（均为 2023） |
| 11 | 2025 专业分已赋 uid（数据侧） | 5,737（L2 视图暂不校验） |
| 12 | 2024 专业分非空 uid（数据侧） | 0 |
| 13 | anon 读 `admission_scores` | **200**（明确不收口） |
| 14 | anon 读 `v_admission_scores_with_uid` | 200 |
| 15 | anon 读 `admission_group_map` / `v_admission_group_map` | **403/401** |
| 16 | `EXPLAIN` 视图 + `year=2026` | 扫描行数 ≈ 2,958，不得全表 10,911 |
| 17 | `admission_scores.group_uid` 列 | 0（仍不存在） |
| 18 | 2026 `group_code` 精确匹配映射表 | matched 2,958 / unmatched 0 |
| 19 | **以 `agm_reader` 身份**读主视图（**合 loader PR 前的门禁**） | 10,911（2026 = 2,958），不得为 0 |
| 20 | 视图 `group_uid` 空值分布 | 仅 `HL####` 537 行为 null，其余非 null（115 短码必须有值） |
| 21 | `agm_reader` 两表表级 SELECT（`has_table_privilege`） | 两张均 true，缺一即 42501 |
| 22 | `agm_reader` schema USAGE | true |
| 23 | 视图 owner + `agm_reader` schema `CREATE` | `pg_get_userbyid(relowner) = 'agm_reader'` **且** `has_schema_privilege('agm_reader','public','CREATE') = false` |

> 1,359 与 491：校验 6/7 用 1,359 口径（映射表全量）；491 仅出现在“legacy 静态集回退”说明中，不设校验门槛。

### 4.3 回滚

**回滚前先生成 `restore_sql` 文件**（不建表、不写生产、不依赖 `staging_l1`）。在**执行第 10 步 REVOKE 之前**，用下面这条只读 SELECT 生成恢复脚本，把 `restore_sql` 列导出为 `acl-restore-<YYYYMMDD-HHMMSS>.sql`，存档到附件/共享目录；回滚时直接执行该文件。

```sql
-- 只读：为第 10 步实际撤销的 2 个对象生成恢复脚本
-- 输出每行一条 GRANT；PUBLIC 输出为 TO PUBLIC；owner 自身权限不输出
SELECT format('GRANT %s ON %s TO %s%s;',
              a.privilege_type,
              o.obj,
              CASE WHEN a.grantee = 0 THEN 'PUBLIC'
                   ELSE quote_ident(pg_get_userbyid(a.grantee)) END,
              CASE WHEN a.is_grantable THEN ' WITH GRANT OPTION' ELSE '' END) AS restore_sql
FROM (VALUES ('public.admission_group_map'),
             ('public.v_admission_group_map')) AS o(obj)
JOIN pg_class c ON c.oid = to_regclass(o.obj)
CROSS JOIN LATERAL aclexplode(COALESCE(c.relacl, acldefault('r', c.relowner))) AS a
WHERE a.grantee = 0                                  -- PUBLIC（grantee=0），必须保留
   OR pg_get_userbyid(a.grantee) IS DISTINCT FROM pg_get_userbyid(c.relowner)
ORDER BY o.obj, 3, 1;
```

- **为什么只用这一条**：`relacl IS NULL` 时 `acldefault('r', relowner)` 会补出 owner 的默认权限，条件里跳过 owner，只输出真正的对外授权；`grantee = 0` 单独判 PUBLIC，避免 `NULL <> owner` 把 PUBLIC 漏掉。
- **输出为空**：说明两个对象当前只有 owner 权限，仍要落一个只含注释的文件（记录“无需恢复”+ 时间戳），保持审计链完整。
- **文件校验**：保存后 `sha256sum acl-restore-*.sql` 记入变更单，回滚前后各算一次，确保执行的就是存档那份。
- **执行顺序不可颠倒**：先生成并保存文件，再 REVOKE；REVOKE 之后 `relacl` 已变，再生成就是“当前状态”。

**staging 演练（独立 staging 库，对象固定 2 个，用文件 diff 判定）**

```bash
# 环境：独立 staging 库，psql 可用；对象只涉及 admission_group_map / v_admission_group_map
export PGURL='postgresql://.../staging'

# ① 基线：生成恢复脚本（只读），同时留一份“恢复前授权清单”
psql "$PGURL" -At -c "SELECT format('GRANT %s ON %s TO %s%s;', a.privilege_type, o.obj,
  CASE WHEN a.grantee=0 THEN 'PUBLIC' ELSE quote_ident(pg_get_userbyid(a.grantee)) END,
  CASE WHEN a.is_grantable THEN ' WITH GRANT OPTION' ELSE '' END)
  FROM (VALUES ('public.admission_group_map'),('public.v_admission_group_map')) o(obj)
  JOIN pg_class c ON c.oid=to_regclass(o.obj)
  CROSS JOIN LATERAL aclexplode(COALESCE(c.relacl, acldefault('r',c.relowner))) a
  WHERE a.grantee=0 OR pg_get_userbyid(a.grantee) IS DISTINCT FROM pg_get_userbyid(c.relowner)
  ORDER BY 1" > acl-restore-$(date +%Y%m%d-%H%M%S).sql
cp acl-restore-*.sql acl-before.txt

# ② 执行第 10 步同样的两条 REVOKE
psql "$PGURL" -c "REVOKE ALL ON TABLE public.admission_group_map   FROM PUBLIC, anon, authenticated;"
psql "$PGURL" -c "REVOKE ALL ON TABLE public.v_admission_group_map FROM PUBLIC, anon, authenticated;"

# ③ 执行存档的恢复文件
psql "$PGURL" -f acl-restore-*.sql

# ④ 再生成一次，与恢复前逐字节比对，期望 diff 为空
psql "$PGURL" -At -c "SELECT format('GRANT %s ON %s TO %s%s;', a.privilege_type, o.obj,
  CASE WHEN a.grantee=0 THEN 'PUBLIC' ELSE quote_ident(pg_get_userbyid(a.grantee)) END,
  CASE WHEN a.is_grantable THEN ' WITH GRANT OPTION' ELSE '' END)
  FROM (VALUES ('public.admission_group_map'),('public.v_admission_group_map')) o(obj)
  JOIN pg_class c ON c.oid=to_regclass(o.obj)
  CROSS JOIN LATERAL aclexplode(COALESCE(c.relacl, acldefault('r',c.relowner))) a
  WHERE a.grantee=0 OR pg_get_userbyid(a.grantee) IS DISTINCT FROM pg_get_userbyid(c.relowner)
  ORDER BY 1" > acl-after.txt
diff acl-before.txt acl-after.txt && echo "ACL RESTORE OK"
```

- 比对对象只有 2 个；`admission_scores` 与主视图**不撤销、不参与**。
- 生成与比对用的是同一条只读查询，输出串已包含 `grantee`、`privilege`、`WITH GRANT OPTION`，逐字节相等即等价于 `aclexplode` 集合相等。
- `diff` 非空说明恢复不完整（常见：PUBLIC 行被 `NULL <> owner` 过滤、或漏了 `WITH GRANT OPTION`）。
- 演练不建任何表、不写业务数据；`acl-before.txt` / `acl-after.txt` / `acl-restore-*.sql` 三份文件随变更单存档。

| 变更 | 回滚 | 影响 |
| --- | --- | --- |
| 建视图 | `DROP VIEW` | 无 |
| loader 切视图 | `git revert` 单点常量 | 无数据变更 |
| REVOKE 映射表 | 执行存档的 `acl-restore-<timestamp>.sql`（不写死 `GRANT SELECT TO anon`） | 秒级 |
| 映射表 | `DROP TABLE admission_group_map` | 不影响基表 |
| `admission_scores` | **无操作**（本次不 revoke） | 无 |
| `agm_reader` 的 `GRANT` | 授权为新增（USAGE + 两张基表 SELECT，`CREATE` 已回收），回滚 = `REVOKE USAGE` + `REVOKE SELECT ON 两张表`；执行前先跑快照确认原本无权限 | 只影响新视图，不影响现网 |

### 4.4 验收

- **23 项全 PASS**（§4.2）；staging 与生产数字一致（2,958 / 2,019 / 939 / 0 跨校 / uid 1:2 恰 6 对）。
- ACL 演练通过：生成 `restore_sql` 文件 → REVOKE 2 个对象 → 执行该文件 → 前后输出 `diff` 为空（含 PUBLIC 与 `WITH GRANT OPTION`）。
- loader 页数与 URL 长度：改造前后各年页数相同（2026 = 6 页），单页 URL 增幅 <5%。
- 视图不可用时 fail-open，页面行为与现状一致（无新增空 `-`）。
- `annual_domain` 行在历史聚合中被跳过，抽 20 条日志复核。

---

## 5. L2 启用前置（#36 `defaultShadowQuery`，本次不实现）

**问题**：2,958 个 uid 一次 `.in(...)` → URL 约 **62 KB**（19 字符 × 2,958 + 引号逗号），远超网关 8 KB；`.limit(2000)` 会把 17,575 行静默截断到 2,000。

**方案（二选一，实现时定）**

| 方案 | 做法 | 请求数 | 约束 |
| --- | --- | --- | --- |
| A. 分批 `.in` | 每批 **≤200** 个 uid（URL ≈ 4.2 KB），每批内部再 `fetchAllPages(pageSize: 500)` | 15 批 × 每批 1–3 页 | 需合并结果并去重；任一批失败即整体判 shadow 失败，不出部分结果 |
| B. RPC（POST） | `rpc('shadow_uid_compare', { uids: text[] })`，body 传参无 URL 限制 | 1 | 需 DDL（函数），只能随 L2 迁移走，不能进 L1 |

**门禁（写入 L2 PR 验收）**
1. 单请求 URL 断言 `< 4096` 字节（单测覆盖最大批次）。
2. 禁止以 `.limit(2000)` 代替分页；结果总行数必须等于预期（全量对比 17,575）。
3. flag 关闭时 shadow 路径**零请求**（调用点前置判断，不在函数内部事后返回）。
4. 失败语义：任一批报错 → `shadow_status=failed`，不写对比日志的“部分结论”。
5. 监控：记录批次数、总耗时、P95；超阈值自动关 flag。

---

## 6. 待确认

1. `created_at / updated_at` 是否确认可从视图剔除（`id` 已定：必须保留，`.order('id')` 依赖）；已核前端无读取，仅接口声明。
2. 外部 BI/脚本直连 `admission_scores` 的情况：本次不 revoke，故不阻塞；仅在将来满足“收口四条件”（§3.3）时才需要运维书面确认。
3. `v_admission_group_map` 是否保留（内部复核用）；保留则按矩阵仅 service_role 可读。
4. `v_major_scores_norm` 已移出 L1，L2 需先定 join 键（`group_no` vs `(year, campus, group_no)`）与 2024 null 语义，再决定是否仍为四列。
