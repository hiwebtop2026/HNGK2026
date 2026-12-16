# L1 数据契约方案（只方案，不执行）

> 日期：2026-12-17　版本：contract-draft v1（对应数据侧 v7 冻结包）
> 范围：**只出方案**。不改代码、不建表、不执行 SQL、不碰生产 DDL。文中视图/字段均为契约草案，需评审后进入迁移。
> 依据：`major-scores-mapping-2026-12-16-v7/`（`group-uid-map-v5.csv`、`SHA256SUMS`）；生产只读探测结果为 2026-12-16。

---

## 0. 现状与前提（实测）

| 项 | 实测 | 含义 |
| --- | --- | --- |
| 2026 在招组 | 2,958 | `SchoolScore` 行数上限 |
| `uid_status=anchored_*` | **2,019** | 有历史锚 |
| `uid_status=unresolved` | **939** | 年度域，**不得**用于历史关联 |
| 实际前缀 `g_` | 1,174 | 仅 2023–2025 锚定的行 |
| 实际前缀 `y_` | 1,784 | = 939 年度域 + **845 个继承 2025 年度域 uid 的 anchored 行** |
| 生产 `v_major_scores_norm` | **不存在**（404 `PGRST205`） | 未上线，不能读 |
| 生产 `major_scores.group_uid` | **不存在**（400 `42703`） | 需视图承载 |

**关键结论：`uidStatus` 必须由 `uid_status` 字段判定，不能用 uid 前缀判定。**
`/^y_.../` 会把 845 个已锚定 2026 组误判为“年度域”，反之 `g_` 只有 1,174 个而不是 2,019 个。此前 PR #36 的 `/^939\d{2}$/` 命中 0 条，属同一类误判。

---

## 1. `SchoolScore.groupUid / uidStatus`

### 1.1 字段定义（类型契约）

```ts
// src/utils/dataUtils.ts  SchoolScore 追加两个字段（不新增必填依赖）
groupUid: string | null;                 // ^[gy]_[0-9a-f]{16}$ ；无映射为 null
uidStatus: 'anchored' | 'annual_domain' | 'none';
```

| 字段 | 类型 | 可空 | 取值约束 |
| --- | --- | --- | --- |
| `groupUid` | `string \| null` | 是 | 18 位；`^g_[0-9a-f]{16}$` 或 `^y_[0-9a-f]{16}$`；不得由前端计算 |
| `uidStatus` | 三值枚举 | 否 | 缺省 `'none'`；与 `groupUid` 组合必须自洽（见 §2） |

自洽约束：`groupUid === null` ⇔ `uidStatus === 'none'`；`groupUid` 非空时状态只能是 `anchored` / `annual_domain`。

### 1.2 赋值方：**admission loader**，不是新视图

- `SchoolScore` 由投档线构建（`src/utils/supabaseDataLoader.ts`），因此 `groupUid/uidStatus` 只能在这一层赋值；`v_major_scores_norm` 是专业分侧，不能反向给院校行赋值。
- 数据来源：**新增只读视图 `v_admission_group_map`**（Exposed schema），列：`year, group_code, school_base, campus, group_no, subject_code, group_uid, uid_status`。
- 不采用「前端 join 多表」：loader 一次拉取全量映射（约 1 万行、<200 KB），构建 `Map<"${year}:${group_code}", {uid,status}>`，再逐行赋值；**禁止逐行查询**。
- 不采用「扩展 `admission_scores` 原表列」：L1 阶段不做生产表结构变更；视图可随时 DROP 回滚。
- 前端**不做** md5、不做字符串相似度、不做别名推断；uid 只从映射表读取。

### 1.3 空值语义

| 场景 | `groupUid` | `uidStatus` | 行为 |
| --- | --- | --- | --- |
| 映射命中且 `uid_status` 为锚定类 | 真实 uid | `anchored` | 可用于历史聚合 |
| 映射命中且 `uid_status='unresolved'` | `y_` uid | `annual_domain` | 仅当年使用，历史聚合跳过 |
| 映射表无该 `(year, group_code)` | `null` | `none` | 行为等同现状（只用 `group_number`），并记 `skipped` 日志 |
| 映射查询失败/超时 | `null` | `none` | fail-open 到现状，记 `uid_map_unavailable` |

说明：`none` 不写入持久化，只是运行时语义；`skipped` 是**日志标记**，不是枚举值（避免第四种状态扩散）。

---

## 2. 映射规则（v7 `uid_status` → 契约枚举）

| v7 `uid_status` | 契约 `uidStatus` | 2026 组数 | 备注 |
| --- | --- | --- | --- |
| `canonical_2023` | `anchored` | — | 仅 2023 行 |
| `linked_2023` | `anchored` | — | 2024/2025 行 |
| `anchored_2023_key` | `anchored` | 743 | 继承 2023 同键 uid |
| `anchored_2025_key` | `anchored` | 665 | 继承 2025 严格键 uid |
| `anchored_2025` | `anchored` | 599 | 2025 唯一同选科（差≤20） |
| `anchored_2024` | `anchored` | 12 | 2024 唯一同选科（差≤20） |
| `unresolved` | `annual_domain` | **939** | 年度域 uid，不参与历史 |
| `year_scoped` | `annual_domain` | 0（仅历史行） | |
| 字段缺失 / 未知值 / 无映射行 | `none` + 日志 `skipped` | 0（2026） | 未知值不得猜，按 none 处理并告警 |

- 合计校验：743 + 665 + 599 + 12 + 939 = **2,958**。
- **禁止用前缀判状态**：845 个 `anchored` 行带 `y_` 前缀（继承 2025 年度域 uid），前缀判定会破坏 L2 的“unresolved 一律无历史”约束。
- 消费方规则：`uidStatus !== 'anchored'` 时，历史聚合/趋势必须按“无历史”处理，禁止 L4 母体猜测。

---

## 3. `v_major_scores_norm`（Exposed schema 契约）

### 3.1 列契约（严格四列）

| 列 | 类型 | 可空 | 语义 |
| --- | --- | --- | --- |
| `group_uid` | `text` | 是 | 与 `SchoolScore.groupUid` 同源；2024 行恒为 null |
| `school_name` | `text` | 否 | 原始校名（含校区写法），不做别名改写 |
| `year` | `smallint` | 否 | 2023–2025（2026 入库后自动扩展） |
| `min_score` | `integer` | 是 | 专业最低分 |

> 四列是**历史关联的最小契约**，不承载筛选/展示。专业分页现有查询继续读 `major_scores`，本视图只用于“按 `group_uid` 挂历史”。

### 3.2 暴露方式（二选一，推荐 A）

**A. 建在 `public`（推荐，零配置）**
```sql
CREATE VIEW public.v_major_scores_norm
WITH (security_invoker = true) AS
SELECT m.group_uid, m.school_name, m.year, m.min_score
FROM public.major_scores m;
GRANT SELECT ON public.v_major_scores_norm TO anon, authenticated;
```
- `security_invoker=true`（PG15+）让底层表 RLS 生效，视图不成为越权通道。
- 生产为 PG16，满足版本要求。

**B. 独立 schema（`api`）**
- `GRANT USAGE ON SCHEMA api TO anon, authenticated;`
- `GRANT SELECT ON api.v_major_scores_norm TO anon, authenticated;`
- 在 Supabase Dashboard → API Settings → **Exposed schemas** 追加 `api`，并 `NOTIFY pgrst, 'reload schema'`。
- 代价：多一处配置漂移；收益仅是命名隔离，L1 阶段不必要。

### 3.3 填充语义

| 年份 | `group_uid` 填充 | 说明 |
| --- | --- | --- |
| 2023 | 5,631 行可解析组号的行有值 | 组级完整年 |
| 2024 | **0 行**（全 null） | 无组号，只能校级；不得伪造 uid |
| 2025 | 5,737 行有值（unique 5,701 + score_band 11 + native 25） | 回填结果，`subject_code` 已 canonical |
| 2026 | `year=2026` 0 行 | 补采后按同一契约自动出现 |

- `group_uid` 为空表示“该专业分无法挂到组”，**不是**“无历史”；消费方不得把空值当 0 分或空 `-`。
- 视图只读；不得在视图上做 `INSERT/UPDATE`。

---

## 4. 回填、校验、回滚、验收

### 4.1 回填（只描述，不执行）

1. 离线派生 `admission_group_map`（v7 已产出 `group-uid-map-v5.csv`），以 `(year, group_code)` 为 PK 幂等装载。
2. `v_major_scores_norm` 为**纯视图**：`major_scores LEFT JOIN admission_group_map`（按 year + 校/校区 + 组号），不 UPDATE 基表。
3. 顺序：先装映射表 → 建视图 → 授权 → 刷新 PostgREST schema cache → 只读探测。

### 4.2 校验清单（上线前，staging 与生产各跑一次）

| # | 检查 | 目标 |
| --- | --- | --- |
| 1 | uid 格式 `^[gy]_[0-9a-f]{16}$` | 10,374/10,374 |
| 2 | 2026 uid 唯一数 | 2,958 |
| 3 | `anchored` 组数（按状态，非前缀） | 2,019 |
| 4 | `annual_domain` 组数 | 939 |
| 5 | 前缀分布 `g_` / `y_` | 1,174 / 1,784（仅记录，不作门禁） |
| 6 | uid 跨校（同一 uid 出现 >1 校） | **0** |
| 7 | `group_code` 复用不得混校：同 `group_code` 在不同年份必须能区分 | 以 `(year, group_code)` 为键后冲突 0 |
| 8 | 2024 专业分非空 uid | 0 |
| 9 | 2025 专业分已赋 uid | 5,737 |
| 10 | 视图列数 | 4（`group_uid/school_name/year/min_score`） |
| 11 | anon GET 视图 | 200，且无 `service_role` |
| 12 | `major_scores.group_uid` 列 | 0（仍不存在） |

> 关于“491 个复用 code”：本机按 v7 复算为 **1,359 个复用 code、1,073 个跨校复用行**（按年 2023=513 / 2024=451 / 2025=592），**未能复现 491**。契约不依赖该数字：第 7 项以“键 = `(year, group_code)`，且 uid 跨校 = 0”作为硬门禁。请架构师确认 491 的统计口径后再补一列说明。

### 4.3 回滚

- 视图：`DROP VIEW public.v_major_scores_norm;`（或 REVOKE 后 DROP），秒级、无数据丢失。
- 映射表：`DROP TABLE public.admission_group_map;`；不影响 `admission_scores/major_scores`。
- 前端：本次不启用影子；loader 改动回退 = `git revert`，无数据变更。
- 授权：`REVOKE SELECT ... FROM anon, authenticated;`。

### 4.4 验收口径

- 12 项校验全 PASS；staging 与生产数字一致（2,958 / 2,019 / 939 / 0 跨校）。
- loader 在映射不可用时 fail-open，页面与现状一致（无新增空 `-`）。
- `uidStatus='annual_domain'` 的行在历史聚合中被跳过，抽样 20 条日志可复核。

---

## 5. 迁移窗口、前置条件、与 L1 staging 的关系

| 项 | 方案 |
| --- | --- |
| 迁移窗口 | 低峰期；建视图 + 授权为元数据操作，对 `major_scores` 仅取 `ACCESS SHARE`，<1s；完成后 `NOTIFY pgrst, 'reload schema'` |
| 前置条件 | ① v7 包冻结且评审通过；② L1 staging psql 27/27；③ 迁移当天重跑行数核对（10,911 / 17,575）；④ 仅 anon SELECT，无 `service_role`；⑤ 基表 RLS 状态确认；⑥ **不启用影子读**（本次范围外） |
| 与 staging 关系 | `staging_l1` 是彩排：同 DDL、同 12 项校验；staging 通过后生产照抄。staging 的 `major_scores_norm` 已含 `backfill_status`，生产视图只暴露契约四列，不外泄中间状态 |
| 不做项 | 不改 `major_scores` 表结构、不写 `group_uid` 列、不改 RLS、不做 L4 猜测、不启用 shadow flag、不调 ±20 阈值 |

---

## 6. 待确认（架构师）

1. **491 的定义**：本机无法复现（1,359 复用 / 1,073 跨校 / 513·451·592 分年），请给出统计口径；契约当前用“uid 跨校 = 0 + `(year, group_code)` 键”兜底。
2. `v_admission_group_map` 命名与暴露方式（public 视图 vs 直接暴露映射表）请确认；两者数据一致，仅权限与可回滚性不同。
3. `SchoolScore` 两字段是否允许可选（`?`）：契约建议必填但默认可空，避免调用点大改。
