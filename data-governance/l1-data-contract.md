# L1 数据契约方案（修订版 v2，只方案不执行）

> 日期：2026-12-17　状态：**待审**（对应数据侧 v7 冻结包）
> 范围：只出方案。不改代码、不建表、不执行 SQL、不碰生产 DDL。
> 本版按架构师 5 条设计点修订：join 进 admission 视图（零额外请求）、ACL 定死为 definer + 只授视图、491/1,359 并列、字段改 required nullable、#36 分批方案列为 L2 前置。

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

---

## 3. 视图契约

### 3.1 `v_admission_scores_with_uid`（主视图，loader 唯一入口）

| 列 | 类型 | 来源 |
| --- | --- | --- |
| `year` / `group_code` / `group_name` / `school_name` / `school_code` | 原样 | `admission_scores` |
| `group_number` / `subject_requirement` / `score` / `plan_count` / `admission_count` / `batch_type` / `province` | 原样 | `admission_scores` |
| `group_uid` | `text`（可空） | 映射表 LEFT JOIN，无行则 null |
| `uid_status` | `text`（可空） | 同上；null 由前端归一为 `none` |

- **不含** `id / created_at / updated_at`：已核（`grep AdmissionScore` 仅接口声明，无业务读取）；`AdmissionScore` 三列改为可选或删除，属 L1 实现时的类型小改。
- join 键：`(admission_scores.year = map.year AND admission_scores.group_code = map.group_code)`；映射表 PK 即 `(year, group_code)`，不会放大行数（PK 唯一）。
- 不带 join 命中的行也必须保留（LEFT JOIN），保证行数与现状一致（10,911 / 本科批 10,808）。
- `group_uid` 非空覆盖率（映射表 10,374 行 / 投档 10,911 行）：2026 **2,958/2,958**、2025 2,386/2,565、2024 2,243/2,422、2023 2,787/2,966；历史各年 **179 行无映射**（无组号或 `(year, group_code)` 去重），这些行 `group_uid=null`、`uid_status=null`，前端归一为 `none`。

### 3.2 `v_major_scores_norm`（专业分侧，严格四列）

| 列 | 类型 | 可空 | 语义 |
| --- | --- | --- | --- |
| `group_uid` | `text` | 是 | 2024 恒 null |
| `school_name` | `text` | 否 | 原始校名 |
| `year` | `smallint` | 否 | 2023–2025 |
| `min_score` | `integer` | 是 | 专业最低分 |

- 只承担“按 uid 挂历史”，不承载筛选/展示；专业分页仍读 `major_scores`（13 处查询，L1 不迁移）。
- **不宣称是权限边界**：anon 仍需读 `major_scores` 才能支撑现有页面，本视图是增量能力；真正的收口在 P1（全部读路径改走全列视图）后再 REVOKE。

### 3.3 权限矩阵（终稿）

角色：`agm_reader`（`NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS`，两个视图的 owner，基表仅 SELECT）。

| 对象 | owner | anon | authenticated | service_role | agm_reader |
| --- | --- | --- | --- | --- | --- |
| `admission_scores`（表） | postgres | **REVOKE ALL** | **REVOKE ALL** | ALL（不变） | SELECT |
| `admission_group_map`（表，内部） | postgres | **REVOKE ALL** | **REVOKE ALL** | ALL | SELECT |
| `major_scores`（表） | postgres | SELECT（L1 保持） | SELECT | ALL | SELECT |
| `v_admission_scores_with_uid`（视图） | **agm_reader** | **SELECT** | SELECT | SELECT | — |
| `v_admission_group_map`（视图，内部） | agm_reader | **REVOKE ALL** | REVOKE ALL | SELECT | — |
| `v_major_scores_norm`（视图，4 列） | agm_reader | **SELECT** | SELECT | SELECT | — |

- 两个视图均为 **definer（`security_invoker = false`）**：这是能在 REVOKE 基表后仍可读的唯一方式。`v_major_scores_norm` 同样用 definer，仅为将来收口时只改 GRANT/REVOKE、不改视图定义。
- `search_path`：`ALTER ROLE agm_reader SET search_path = pg_catalog, public;`，视图定义内所有对象**全限定**（`public.admission_scores` 等），防 definer 视图的 search_path 注入。
- 视图属性：`SET (security_invoker = false, security_barrier = true)`；`REVOKE ALL ON <view> FROM PUBLIC` 后再 GRANT。
- **definer 视图的 RLS 语义**：`agm_reader` 既非表 owner 也无 `BYPASSRLS`，因此**基表 RLS 对它仍生效**。当前基表 RLS 未启用（与现状一致，不改）；若将来启用 RLS，必须为 `agm_reader` 加 SELECT 策略，否则视图返回 0 行——此条写入上线检查。
- **上线顺序（不可颠倒）**：建视图 → GRANT anon → loader 切到视图 → 生产验证 200 且行数一致 → 再 `REVOKE ALL ON admission_scores FROM anon, authenticated`。先 REVOKE 会直接打断现网。
- 回滚：`GRANT SELECT ON admission_scores TO anon, authenticated;` 秒级恢复；视图可独立 DROP，不影响基表。

---

## 4. 回填、校验、回滚、验收

### 4.1 回填（只描述）

1. 映射表按 `(year, group_code)` 幂等装载（TRUNCATE + COPY 或 upsert）；10,374 行。
2. `v_admission_scores_with_uid` 为纯 LEFT JOIN 视图；`v_major_scores_norm` 为 `major_scores` 四列投影 + uid join。**不 UPDATE 任何基表**。
3. 顺序：装映射表 → 建视图 → 授权 → `NOTIFY pgrst, 'reload schema'` → 只读探测 → 切 loader → 再收基表权限。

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
| 8 | 视图行数 vs 基表 | 10,911 = 10,911（本科批 10,808） |
| 9 | 2026 视图 `group_uid` 非空 | 2,958 |
| 10 | 2024 专业分非空 uid | 0 |
| 11 | 2025 专业分已赋 uid | 5,737 |
| 12 | `v_major_scores_norm` 列数 | 4 |
| 13 | anon 读 `admission_scores` | **403/401**（收口后） |
| 14 | anon 读两个视图 | 200 |
| 15 | `EXPLAIN` 视图 + `year=2026` | 扫描行数 ≈ 2,958，不得全表 10,911 |
| 16 | `admission_scores.group_uid` 列 | 0（仍不存在） |

> 1,359 与 491：校验 6/7 用 1,359 口径（映射表全量）；491 仅出现在“legacy 静态集回退”说明中，不设校验门槛。

### 4.3 回滚

| 变更 | 回滚 | 影响 |
| --- | --- | --- |
| 建视图 | `DROP VIEW` | 无 |
| loader 切视图 | `git revert` 单点常量 | 无数据变更 |
| REVOKE 基表 | `GRANT SELECT` | 秒级 |
| 映射表 | `DROP TABLE admission_group_map` | 不影响基表 |

### 4.4 验收

- 16 项全 PASS；staging 与生产数字一致（2,958 / 2,019 / 939 / 0 跨校）。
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

1. `admission_scores` 的 `id / created_at / updated_at` 是否确认可从视图剔除（已核前端无读取，仅接口声明）。
2. REVOKE 基表前，是否存在仓库外客户端（外部脚本/BI）直连 `admission_scores`：需运维确认，否则先只切 loader、暂不 REVOKE。
3. `v_admission_group_map` 是否保留（内部复核用）；保留则按矩阵仅 service_role 可读。
