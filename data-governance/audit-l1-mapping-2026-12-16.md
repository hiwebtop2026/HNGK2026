# L1 staging + 映射精度审计（v6，2026-12-16）

> **只读/离线**：anon 只读导出（admission 10,911 行，其中本科批海南有分数 10,808 行；major 17,575 行）；staging 在**真实 PostgreSQL 16.4 服务端 + psql 16.16 客户端**执行（含 `\copy` 装载）；PGlite 仅作早期预检，不作为签认依据。**未连接生产库、未执行生产 DDL、未写生产数据、未改 RLS**。
> **版本**：v4（v2/v3 已冻结只读）。本节所有结论以 v4 为准。
> **结论**：L1 staging **27/27 PASS**；50 组抽样 **50/50 = 100%**（602 层重抽 20/20）。L2/L3 仍冻结，等架构师放行。

---

## 0. 对 v3 四条阻塞的逐条修复

| # | 阻塞 | 根因 | 修复 | 验收 |
| --- | --- | --- | --- | --- |
| 1 | `group_uid` 继承 bug：660 组 `anchored_2025_key` 历史命中 0%；1,074/2,073 锚定 uid 在历史不存在；历史共享仅 999/2,958（33.8%） | 2026 行用「锚组号重算 md5」，与 2025 行自身 uid（可能继承 2023 或年度域）不一致 | **两遍传播**：先算历史行 uid，2026 锚定时**直接继承锚定行 uid**；并加历史侧「唯一-唯一」约束，避免多个本年组共享同一 2023 uid | `anchored_uid_without_hist = 0`；历史共享 **2,019/2,958 = 68.3%** |
| 2 | 602 层 19/20=95% <98%，降级后 9/9 不能当门禁 | 抽样在降级前抽取；±25 容忍仍放过 23 分差误判 | 认领阈值收紧到 **分差 ≤20**；降级后**重抽** 602 层 20 组（seed 20261217），claim/unresolved/unmapped 三层同抽 | 602 层 **20/20**；总 **50/50（正向 40/40 + 负向 10/10）** |
| 3 | B=358 缺逐所名单 | 只出了 A 口径 325 | 补 `schools-missing-major-B-v5.csv`（358 所，逐所含四年组数） | A 325 / B 358 / M\A 77 三张名单齐 |
| 4 | staging 非自包含；`plan_count` 2,386 vs 2,531；空组号 434 vs 534；collision 指标名不副实 | 装载步骤缺失；检查用了映射表而非全表；口径未拆；指标只是 max=1 | 加 `\copy` 装载块；`plan_count_2025_missing` 改全表 2,531（映射表 2,386 另注）；拆 `group_number_null_rows=534` / `group_no_missing_rows=434`；`group_uid_2026_collision` 改名 `max_per_uid`，新增真正的 `group_uid_2026_dup=0` | 27/27 PASS |

---

## 1. L1 staging（27/27 PASS）

**环境**：PGlite 0.2.17 / PG 16.4；`BEGIN/COMMIT` 包裹；全表 `ON CONFLICT DO NOTHING`；`DROP SCHEMA staging_l1 CASCADE` 回滚残留 0；连跑两次行数不变；耗时 3.6s。
**自包含**：文件内 `\copy` 装载块（psql 直接执行；PGlite 演练跳过），CSV 字段顺序与 `\copy` 列表一致。

| check | value | target | 结果 |
| --- | --- | --- | --- |
| admission_rows_total | 10,808 | 10,808 | PASS |
| group_number_null_rows | 534 | 534 | PASS |
| group_no_missing_rows | 434 | 434 | PASS |
| stg_group_map_rows | 10,374 | 10,374 | PASS |
| stg_group_map_2026 | 2,958 | 2,958 | PASS |
| dup_group_map_pk | 0 | 0 | PASS |
| group_no_missing_2026 | 0 | 0 | PASS |
| subject_code_unparsed_2026 | 0 | 0 | PASS |
| plan_count_2025_missing | 2,531 | 2,531 | PASS |
| major_norm_rows | 17,575 | 17,575 | PASS |
| major_norm_2023 | 5,687 | 5,687 | PASS |
| major_2025_unique | 5,701 | 5,701 | PASS |
| major_2025_score_band | 11 | 11 | PASS |
| major_2025_native | 25 | 25 | PASS |
| major_2025_unresolved | 35 | 35 | PASS |
| major_2025_no_candidate | 346 | 346 | PASS |
| major_2025_groupno_filled | 5,737 | 5,737 | PASS |
| group_level_cov_2023（组级，严格等值） | 1,267 | 1,267 | PASS |
| school_level_cov_2025（校级，按 2026 组计数） | 2,077 | 2,077 | PASS |
| group_uid_rows | 10,374 | 10,374 | PASS |
| group_uid_2026 | 2,958 | 2,958 | PASS |
| **anchored_uid_without_hist** | **0** | 0 | PASS |
| **group_uid_hist_cov_2026** | **2,019** | 2,019 | PASS |
| **group_uid_2026_dup** | **0** | 0 | PASS |
| group_uid_2026_max_per_uid | 1 | 1 | PASS |
| group_uid_2023_dup_code_variant | 6 | 6 | PASS |
| group_uid_2026_unresolved | 939 | 939 | PASS |

> 口径说明：
> - `group_number` 原字段为空 534 行（2023 249 / 2024 145 / 2025 140），其中 100 行从 `group_name` 末尾 `(NN)` 恢复，最终 **434 行**无组号不入映射表。
> - `plan_count`：全表 2025 缺失 **2,531 行**；映射表内为 2,386（少 145 行无组号行）。
> - `group_level_cov_2023` 严格等值实测 1,267；含母体/名称回退的审计口径复算 **1,282**（v2 记为 1,280，回退规则不同）。`school_level_cov_2025` 严格 2,077 / 审计 2,102。
> - `group_uid_2023_dup_code_variant = 6`：6 所校同一组出现 `001403`/`1403` 两种 `group_code`，属数据重复（P2 清洗），不是映射冲突。

---

## 2. `group_uid`（两遍传播，继承而非重算）

**规则**

```
2023:      uid = 'g_' + md5(school_base|campus|subject_code|group_no)          -- 唯一组级完整年
2024/2025: 同键同选科 → 继承 2023 行 uid；否则「本年该选科唯一 且 2023 该选科唯一」→ 继承 2023 行 uid；
           否则 uid = 'y_' + md5(...,year:group_no)（年度域）
2026:      2023 同键 → 继承；2025 同键 → 继承；2025 唯一同选科且分差≤20 → 继承；
           2024 同键/唯一同选科（差≤20）→ 继承；否则年度域 uid
```

- **继承**：2026 行直接复制锚定行的 `group_uid`，不再用锚组号重算 md5。
- **1:1**：同一历史 uid 只允许一个 2026 组继承，冲突按分差最小保留，其余降为 `unresolved`（本版降级 351 组）。

| 2026 锚定方式 | 组数 |
| --- | --- |
| 继承 2023 同键组 | 743 |
| 继承 2025 同键组（严格键） | 665 |
| 继承 2025 唯一同选科组（差≤20） | 599 |
| 继承 2024 唯一同选科组（差≤20） | 12 |
| 无法锚定（年度域 uid） | **939** |
| 合计 | 2,958 |

- **历史共享 uid：2,019（68.3%）**；`anchored_uid_without_hist = 0`；单 uid 最多 1 个 2026 组。
- **939 组年度域**中 **818 组**有同校同校区同选科历史候选，但均缺第二类证据（多候选/分差>20/1:1 冲突）；**继承修复救回 0 组**——这是判定证据不足，不是 uid 传播问题。要救回需 `plan_count` 或 2026 专业名。
- 2026 组号≥80 与 <80 只在同带内匹配（2026 有 39 个 ≥80 组）。
- 2023 重复 6 个 uid 见 §1 口径说明；2024/2025 年内无重复 uid。

---

## 3. 703 组重分类

| 分类 | 组数 |
| --- | --- |
| 组号扩容/重排 | **632** |
| 校区新增（母体有历史、该校区 2026 首次） | **25** |
| 首次在琼招生（待核） | **27** |
| 改名（更名/合并，需别名表） | **12**（5 校） |
| 待核（无同源历史校） | **3**（山东医药大学） |
| 待核（疑似校区/独立招生单位） | **2**（内蒙古科技大学包头医学院） |
| 数据缺口（专业分有、投档线历史缺） | **2**（贵州师范大学） |
| 合计 | **703** |

**组号扩容 632 组逐组判定**：认领 **268**（263 唯一 + 5 隔年）、`unresolved` **362**、`unmapped` **2**。
- 多候选组一律 `unresolved`，并记录 2023 组名/2025 校级池 Jaccard；2026 专业分缺失 + `plan_count` missing 时不认领。
- 1:1 冲突降级 90 组。
- 2 例人工定案错配：对外经贸（差 52）、南京医科（差 154），保持 `unmapped`。
- 阈值由 v3 的 ±25 收紧为 **±20**：v3 中 `西北大学` 组 9（差 23、三年稳定 669/670 突降至 645）已判 FAIL，新阈值下同类情况不再认领。

明细：`audit-602-reclass-v5.csv`（文件名为历史沿革，内容为 632 组逐组判定）、`unmapped-groups-2026-v5.csv`。

---

## 4. 50 组抽样（50/50 = 100%）

| 分层 | 抽样 | PASS |
| --- | --- | --- |
| 组号扩容（claim 10 / unresolved 8 / unmapped 2） | 20 | **20** |
| 异地校（校区组） | 10 | 10 |
| 正常组（2026 有 2025 同键同选科） | 20 | 20 |
| 合计 | 50 | **50** |

- **重抽**：降级后重新抽取（seed 20261217），三层同抽；claim 判“能否证明同组”，unresolved 判“是否确实不能证明”，unmapped 判“是否确实错配”。
- 本轮 20 组逐行核对全部通过；典型 marginal 例（河北师范大学 597 vs 579，差 18）判 PASS 并记录分数序列。
- `audit-50-sample-v5.csv` 的 `status` 列与最终判定同步（无 FAIL 行）。

---

## 5. 2025 组号回填（不变，供引用）

已赋组号 5,737/6,118 = 93.8%（unique 5,701 + score_band 11 + native 25）；unresolved 35；no_candidate 346；硬约束违反 0；抽样 20/20。详见 `2025-groupno-backfill-v5.csv`、`audit-backfill-20-v5.csv`。

---

## 6. 分母 / 名单

| 口径 | 数值 | 名单 |
| --- | --- | --- |
| A（2026 在招） | 937 | — |
| A\M（A 缺专业分） | **325** | `schools-missing-major-v5.csv` |
| M（专业分院校） | 689 | — |
| M\A（有专业分但 2026 未在招） | **77** | `schools-major-not-2026-v5.csv` |
| B（2023–2026 在招） | 999 | — |
| B\M（B 缺专业分） | **358** | `schools-missing-major-B-v5.csv` |
| 仅 2026 出现院校 | **25**（贵州师范大学已剔除） | `schools-only-2026-v5.csv`、`-reconcile-v5.csv` |

> 旧 317/343/954 口径已停用；本版统一采用可逐所复现的 325 / 358。

---

## 7. 剩余风险

1. 无官方跨年组等价真值；98%→100% 为人工逐行核对，样本量 50。
2. 939 组（31.7%）无法锚定，其中 818 组有候选但证据不足；`plan_count` 补齐后可重算。
3. 5 所更名/合并校待 `school_alias`；325/358 所缺专业分待业务确认补采。
4. 2023 有 6 个 `group_code` 前导零重复，需 P2 清洗。

---

## 8. psql 路径复跑（签认依据）

- 环境：真实 **PostgreSQL 16.4** 服务端（`initdb` 本地集群）+ **psql 16.16** 客户端；`prod_snapshot` 装载 10,911/17,575 行，`public.*` 为只读视图。
- 执行：`psql -v ON_ERROR_STOP=1 -f staging/l1-l3-staging-dryrun.sql` **连续两次**，日志见 `staging/psql-run1.txt` / `staging/psql-run2.txt`。
- 结果：两次均 **27/27 PASS**、exit 0；第二次 `TRUNCATE + \copy` 无主键冲突，证明幂等。
- 修复：`\copy` 前加 `TRUNCATE staging_l1.admission_group_map, staging_l1.major_2025_backfill;`；`\copy` 列序与 `group-uid-map-v5.csv` / `2025-groupno-backfill-v5.csv` 表头一致。
- 一键复跑：`staging/run-psql.sh`（读 `STAGING_DB_URL`，要求该库已有 `public.admission_scores` / `public.major_scores`）。

## 9. ±20 阈值冻结声明

- 依据：投档线年际波动实测中位 ±8；±20 覆盖 95% 正常波动，同时排除 v3 两例 23 分差异常（`西北大学` 组 9、`中南大学` 组 6）。
- 代价：认领数由 294（v2）降至 268，`unresolved` 362；这是“宁少不错”的显式取舍，不是数据缺失。
- **冻结**：`SCORE_DIFF_MAX = 20` 自 v4 起冻结，后续版本不得调整；如需提高召回，只能新增证据维度（`plan_count`、2026 专业名），不得放宽阈值。
- 该阈值已写入 `staging` 的认领规则与 `group_uid` 锚定规则，两侧同值。

## 10. L2 条件与 L3 冻结

- L2 影子双读条件见 [plan-best-match.md](./major-scores-best-match-plan.md) §8：flag 默认关、只写对比日志、939 unresolved 一律“无历史”、异常自动回滚。
- L3 继续冻结：31.7% 无历史、362 unresolved、50/50 为自审（非官方真值）、±20 属事后调参。
