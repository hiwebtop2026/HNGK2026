# HNGK2026 代码地图（深版）：核心链路逐层走查与拆分点

> 配套文档：[code-audit-2026-12.md](./code-audit-2026-12.md)（问题清单与改进路线）。本文只做**只读**梳理，未修改任何业务代码。
> 版本基线：`main` @ `69355ce`；所有行号以该提交为准。
> 方法：静态走查（逐函数读源码）+ 本机实测（`npm ci` / `npm run build` / `npm run lint` / `npx vitest run`）+ uicraft `audit` / `heuristics-scoring` 量表。
> 说明：本沙箱未配置 `VITE_SUPABASE_*`，应用运行在「本地静态数据」回退模式，**因此所有网络请求次数均为按代码路径推算，不是线上实测**；文中已逐处标注「推算 / 实测」。

---

## 0. 一页看懂

```
                        ┌──────────────────────────────────────────────┐
   L4 UI     pages/*  components/*  ← 1738 行页面内直接做过滤/取数      │
                        └───────┬──────────────────────────┬───────────┘
                                │ (违规) 直连 services      │ 读 store
                        ┌───────▼──────────┐      ┌────────▼─────────┐
   L3 State  store/appStore(443) authStore(529) usageStore(148)       │
                        └───────┬──────────┘      └────────┬─────────┘
                                │                          │
   L2 Domain utils/volunteerUtils(1807) dataUtils(977) majorRecommender(382) trendAnalyzer(298)
                                │  ← 同时持有「纯算法」与「网络编排」与「Excel 导入导出」
                        ┌───────▼──────────────────────────┐
   L1 I/O   services/{admissionScore, majorScore, scoreDistribution, cache}
                        └───────┬──────────────────────────┘
   L0 Base  lib/supabase  config/*  data/*(statically imported, 1.0 MB)
```

四条核心链路在代码里的落点：

| 链路 | 入口 | 主实现 | 出口 | 代码量 |
|---|---|---|---|---|
| A 考生输入 | `HomePage` 渲染 12 个卡片区 | `appStore` setters + 3 个 effect | `handleGenerate` | ~1500 行 |
| B 冲稳保方案 | [HomePage.tsx#L454-L537](file:///workspace/HNGK2026-ssgala9x/src/pages/HomePage.tsx#L454-L537) | [volunteerUtils.ts#L1242-L1399](file:///workspace/HNGK2026-ssgala9x/src/utils/volunteerUtils.ts#L1242-L1399) → [filterSchoolsWithMajors#L736-L1171](file:///workspace/HNGK2026-ssgala9x/src/utils/volunteerUtils.ts#L736-L1171) | `ResultPage` 30–45 张卡片 | ~470 行算法 |
| C 专业推荐 | 结果页专业区块 + 首页专业标签弹窗 | 两条互不相同的路径（见 §4） | `matchedMajors` / `MajorSchoolModal` | ~230 行 |
| D 历年趋势 | 结果页趋势徽章、分析页图表 | [trendAnalyzer.ts#L25-L90](file:///workspace/HNGK2026-ssgala9x/src/utils/trendAnalyzer.ts#L25-L90) | 3 处消费方，口径不一 | ~90 行算法 + ~200 行展示 |

体量分布（`src` 共 19,063 行）：`schoolData(5365)`、`volunteerUtils(1807)`、`HomePage(1738)`、`majorData(1248)` 四个文件占 **53%**；前 10 个文件占 **73%**。

---

## 1. 分层与模块依赖边界

### 1.1 六层模型（建议目标）与实际归属

| 层 | 应有职责 | 现有文件 | 现状问题 |
|---|---|---|---|
| L0 基座 | 客户端单例、常量配置、静态字典 | `lib/supabase.ts`(31)、`config/examYearConfig`(44)、`config/strategyConfig`(71)、`config/probabilityCalibration`(49)、`data/{provinceConfigs, universityLevels, universityWebsites}` | 基本纯净；**但 `data/schoolData.ts` 是 1.0 MB 业务数据，被当作常量静态 import** |
| L1 I/O | 只做「Supabase 查询 + 分页 + 缓存」，不写业务规则 | `services/*`(4 个文件) | 分页循环在 3 个文件里复制了 9 处（实读 `while (true)`：admission 4、major 3、MajorScorePage 2）；`score_distribution` 无分页；缓存 TTL 实现有缺陷 |
| L2 领域 | 纯函数：选科解析、等效分、概率、档位、名额分配 | `utils/dataUtils.ts`、`utils/trendAnalyzer.ts`、`utils/majorRecommender.ts`、`utils/volunteerUtils.ts` | **纯算法与 I/O 编排、Excel 导入导出混在同一层**；`dataUtils` 反向动态 import 服务层 |
| L3 状态 | 组合领域结果，暴露给 UI | `store/appStore.ts`、`authStore.ts`、`usageStore.ts` | `appStore` 同时承担偏好、数据集加载、结果、主题、位次 5 类状态 |
| L4 UI | 只负责渲染与交互 | `pages/*`、`components/*` | 页面直接 import services + data，自行拼查询与筛选 |
| L5 边界 | 跨切面 | `ErrorBoundary`、`ProtectedRoute`、`Captcha` | `ProtectedRoute` 不触发鉴权检查（见报告 P0-5） |

### 1.2 依赖矩阵（实读 import 语句）

| 调用方 ↓ / 被调方 → | L0 config/data | utils | services | store | pages |
|---|---|---|---|---|---|
| `pages/HomePage` | ✅ 违规直连：`SCHOOL_DATA/PROVINCES/…` [#L16](file:///workspace/HNGK2026-ssgala9x/src/pages/HomePage.tsx#L16) | ✅ [#L12-L14](file:///workspace/HNGK2026-ssgala9x/src/pages/HomePage.tsx#L12-L14) | ✅ 违规直连 `majorScoreService` [#L19](file:///workspace/HNGK2026-ssgala9x/src/pages/HomePage.tsx#L19) | ✅ [#L9-L11](file:///workspace/HNGK2026-ssgala9x/src/pages/HomePage.tsx#L9-L11) | — |
| `pages/MajorScorePage` | — | `inputSanitizer` [#L10](file:///workspace/HNGK2026-ssgala9x/src/pages/MajorScorePage.tsx#L10) | ✅ **直接用 `supabase.from`** [#L9](file:///workspace/HNGK2026-ssgala9x/src/pages/MajorScorePage.tsx#L9)、[#L83](file:///workspace/HNGK2026-ssgala9x/src/pages/MajorScorePage.tsx#L83) | ✅ [#L8](file:///workspace/HNGK2026-ssgala9x/src/pages/MajorScorePage.tsx#L8) | — |
| `pages/AnalysisPage` | ✅ 违规直连 `SCHOOL_DATA` [#L9](file:///workspace/HNGK2026-ssgala9x/src/pages/AnalysisPage.tsx#L9) | ✅ [#L11-L12](file:///workspace/HNGK2026-ssgala9x/src/pages/AnalysisPage.tsx#L11-L12) | — | ✅ [#L7](file:///workspace/HNGK2026-ssgala9x/src/pages/AnalysisPage.tsx#L7) | — |
| `components/MajorSchoolModal` | — | — | ✅ [#L3](file:///workspace/HNGK2026-ssgala9x/src/components/MajorSchoolModal.tsx#L3) | — | — |
| `store/appStore` | ✅ `AVAILABLE_REGIONS`、`provinceConfigs`、`strategyConfig` [#L4-L6](file:///workspace/HNGK2026-ssgala9x/src/store/appStore.ts#L4-L6) | ✅ `supabaseDataLoader` [#L3](file:///workspace/HNGK2026-ssgala9x/src/store/appStore.ts#L3) | —（经 utils 间接） | — | — |
| `utils/volunteerUtils` | ✅ `universityWebsites` [#L12](file:///workspace/HNGK2026-ssgala9x/src/utils/volunteerUtils.ts#L12) | ✅ `dataUtils`/`majorRecommender`/`trendAnalyzer` [#L3-L8](file:///workspace/HNGK2026-ssgala9x/src/utils/volunteerUtils.ts#L3-L8) | ✅ **I/O 混入**：`majorScoreService` [#L6](file:///workspace/HNGK2026-ssgala9x/src/utils/volunteerUtils.ts#L6)、`scoreDistributionService` [#L11](file:///workspace/HNGK2026-ssgala9x/src/utils/volunteerUtils.ts#L11) | — | — |
| `utils/dataUtils` | — | — | ✅ **反向动态 import** [#L792](file:///workspace/HNGK2026-ssgala9x/src/utils/dataUtils.ts#L792)、[#L836](file:///workspace/HNGK2026-ssgala9x/src/utils/dataUtils.ts#L836) | — | — |
| `utils/majorRecommender` | ✅ `majorData` [#L2](file:///workspace/HNGK2026-ssgala9x/src/utils/majorRecommender.ts#L2) | ✅ `dataUtils` [#L4](file:///workspace/HNGK2026-ssgala9x/src/utils/majorRecommender.ts#L4) | ✅ `majorScoreService` [#L3](file:///workspace/HNGK2026-ssgala9x/src/utils/majorRecommender.ts#L3) | — | — |
| `services/*` | — | ✅ `inputSanitizer`（admission [#L2](file:///workspace/HNGK2026-ssgala9x/src/services/admissionScoreService.ts#L2)、major [#L3](file:///workspace/HNGK2026-ssgala9x/src/services/majorScoreService.ts#L3)） | ✅ 同层 `cacheService` | — | — |
| `lib/supabase` | 仅 `@supabase/supabase-js` | — | — | — | — |

**结论：当前不存在「单向分层」**，而是三层环状依赖：

```
pages ──► services ──► lib
  │           ▲
  └──► utils ─┘        （utils 既被 pages 调用，又调用 services；dataUtils 再反向调 services）
```

### 1.3 六条边界违规（按危害排序）

| 编号 | 违规 | 证据 | 后果 | 收敛方向 |
|---|---|---|---|---|
| V1 | 领域层反向依赖 I/O 层 | [dataUtils.ts#L792](file:///workspace/HNGK2026-ssgala9x/src/utils/dataUtils.ts#L792)、[#L836](file:///workspace/HNGK2026-ssgala9x/src/utils/dataUtils.ts#L836) 在 `fetchRankInfo` 循环内 `await import('../services/scoreDistributionService')`；构建日志同时报「dynamically imported … but also statically imported」 | 纯函数不可测、产生构建告警、循环依赖 | 把 `fetchRankInfo` 移到 `services/rankService.ts`，`dataUtils` 只保留 `interpolateRank` / `getLocalRankInfo` 等纯函数 |
| V2 | 领域层混合三类职责 | [volunteerUtils.ts#L550-L620](file:///workspace/HNGK2026-ssgala9x/src/utils/volunteerUtils.ts#L550-L620)（Excel 导入）、[#L664-L1399](file:///workspace/HNGK2026-ssgala9x/src/utils/volunteerUtils.ts#L664-L1399)（算法 + 网络）、[#L1402-L1807](file:///workspace/HNGK2026-ssgala9x/src/utils/volunteerUtils.ts#L1402-L1807)（Excel 导出） | 单文件 1807 行；任何一处改动都要回归全部场景 | 按 §8 拆为 7 个文件 |
| V3 | UI 直连 I/O 并自带查询参数 | [MajorScorePage.tsx#L83-L101](file:///workspace/HNGK2026-ssgala9x/src/pages/MajorScorePage.tsx#L83-L101)、[HomePage.tsx#L237](file:///workspace/HNGK2026-ssgala9x/src/pages/HomePage.tsx#L237) | SQL/LIKE 细节泄漏到页面；同一「查专业」能力有 3 份实现 | 页面只调 `services` 暴露的用例方法 |
| V4 | UI 复制领域规则 | [HomePage.tsx#L199-L292](file:///workspace/HNGK2026-ssgala9x/src/pages/HomePage.tsx#L199-L292) 与 [volunteerUtils.ts#L736-L985](file:///workspace/HNGK2026-ssgala9x/src/utils/volunteerUtils.ts#L736-L985) 各自实现一遍筛选 | 「符合条件数」与真实生成结果不一致（报告 P1-6） | 抽出 `buildPlan(countOnly)` 供两处复用 |
| V5 | 状态层承担编排，UI 又各自编排 | `appStore.loadFromSupabase` [#L396-L415](file:///workspace/HNGK2026-ssgala9x/src/store/appStore.ts#L396-L415) vs `HomePage` 首次挂载再调一次 [#L129-L141](file:///workspace/HNGK2026-ssgala9x/src/pages/HomePage.tsx#L129-L141)、`handleGenerate` 内第三次兜底 [#L483-L486](file:///workspace/HNGK2026-ssgala9x/src/pages/HomePage.tsx#L483-L486) | 加载时序不可预测（并发重复请求、缓存被反复清空） | 数据集加载收敛为 store 单一入口 + 幂等守卫 |
| V6 | 同层重复工具 | `extractSchoolNameKey` 两份：[volunteerUtils#L15](file:///workspace/HNGK2026-ssgala9x/src/utils/volunteerUtils.ts#L15) / [supabaseDataLoader#L8](file:///workspace/HNGK2026-ssgala9x/src/utils/supabaseDataLoader.ts#L8) | 正则口径一旦分叉，「学校名对齐」全线失效 | 提到 `utils/schoolName.ts` |

---

## 2. 链路 A：考生输入

### 2.1 逐层调用图

```
[渲染] HomePage 61
 ├─ 顶部：地区 select 686 ──► appStore.setCurrentRegion 369
 │                              ├─ 重置 baseScore/selectedSubjects/rankInfo 370-391
 │                              └─ loadFromSupabase 394 ──► 见 §2.3
 ├─ 顶部：选考科目按钮 739-768 ──► toggleSelectedSubject 262
 │        └─ 校验文案 isSubjectSelectionValid 303 / subjectValidationMessage 332
 ├─ 卡片：Excel 上传 789-852 ──► handleFileUpload 387-432 ──► loadSchoolDataFromExcel 550
 ├─ 卡片：分数输入 873-888 ──► setBaseScore 246
 │        └─ range 滑块 897-913 ──► setScoreRange 250
 ├─ 卡片：位次面板 917-1058 ← rankInfo（来自 effect 143-197）
 ├─ 卡片：志愿数量 1089-1106 ──► setTotalVolunteers 271（选项常量 294）
 ├─ 卡片：策略 1122-1173 ──► setStrategy 275（读 STRATEGY_CONFIGS）
 ├─ 卡片：专业类别 1209-1240 ──► toggleMajorCategory 306
 ├─ 卡片：专业偏好 1279-1465 ──► toggleMajor 315 / toggleExcludedMajor 324
 ├─ 右栏：层次 1482-1508 / 性质 1522-1549 / 地域 1580-1634
 ├─ 底部：符合条件数 1665-1667 ← effect 199-292
 └─ 底部：生成按钮 1682-1689 ──► handleGenerate 454
```

### 2.2 校验决策表（提交时）

| 顺序 | 条件 | 代码 | 失败反馈 |
|---|---|---|---|
| 1 | 未登录 | [HomePage#L456-L459](file:///workspace/HNGK2026-ssgala9x/src/pages/HomePage.tsx#L456-L459) | `setError('请先注册账号…')` → 显示在页面最底部 [#L1702-L1710](file:///workspace/HNGK2026-ssgala9x/src/pages/HomePage.tsx#L1702-L1710) |
| 2 | 选科不完整 | [#L462-L465](file:///workspace/HNGK2026-ssgala9x/src/pages/HomePage.tsx#L462-L465) | 同上（距按钮近，但离选科区远） |
| 3 | 分数越界 | [#L470-L474](file:///workspace/HNGK2026-ssgala9x/src/pages/HomePage.tsx#L470-L474) | 同上 |
| 4 | 数据为空（含一次兜底加载） | [#L480-L492](file:///workspace/HNGK2026-ssgala9x/src/pages/HomePage.tsx#L480-L492) | 同上 |
| 5 | 结果为空 | [#L511-L514](file:///workspace/HNGK2026-ssgala9x/src/pages/HomePage.tsx#L511-L514) | 同上 |

**UX 断点 A-1（P1）**：5 类错误共用一个底部容器，而输入控件分布在 3 屏高度内；用户改完分数点生成，错误出现在视野之外。校验信息应内联到对应控件（uicraft `interaction-design`：error 与 field 必须同屏）。

### 2.3 三个副作用 effect 的时序（关键）

```
mount
 ├─ effect#1 [L129-141]  只在 schoolData 为空时 loadFromSupabase(currentRegion)
 │      └─ 内部 cacheService.clear()  (supabaseDataLoader#L23)  ← 每次都清空缓存
 ├─ effect#2 [L143-197]  baseScore 变化 → 500ms 防抖 → fetchRankInfo
 │      ├─ 先 setRankInfo({isQuerying:true,...})  L147-160
 │      └─ .then(setRankInfo)  L162-177   ← 无 .catch（报告 P1-11）
 └─ effect#3 [L199-292]  依赖 13 个状态项 → calculateAvailableCount()
        └─ 可能触发 majorScoreService.getByProvince（全省 1.7 万条）  L237
```

**UX 断点 A-2（P1）**：`effect#3` 的依赖数组包含 `baseScore`，而输入框每次按键都会写入 store → 每敲一个数字就跑一次全校筛选（有专业偏好时还会读 1.7 万条）。代码里没有防抖或 `useDeferredValue`。

**UX 断点 A-3（P2）**：上传卡片在云端数据加载完成前显示「{地区}暂无数据」[#L840-L850](file:///workspace/HNGK2026-ssgala9x/src/pages/HomePage.tsx#L840-L850)，与真实状态（加载中）不符；`isLoading` 在此处未参与渲染。

### 2.4 可拆分点（A 组）

| 拆分目标 | 来源 | 预估行数 | 依赖 | 风险 |
|---|---|---|---|---|
| `components/home/RegionSubjectBar.tsx` | [673-784](file:///workspace/HNGK2026-ssgala9x/src/pages/HomePage.tsx#L673-L784) | ~110 | store 选择器 | 低（纯展示） |
| `components/home/ScoreCard.tsx` + `RankPanel.tsx` | [858-1059](file:///workspace/HNGK2026-ssgala9x/src/pages/HomePage.tsx#L858-L1059) | ~200 | rankInfo | 中（`rankInfo` 结构需定型） |
| `components/home/UploadCard.tsx` | [789-852](file:///workspace/HNGK2026-ssgala9x/src/pages/HomePage.tsx#L789-L852) + [387-452](file:///workspace/HNGK2026-ssgala9x/src/pages/HomePage.tsx#L387-L452) | ~120 | `loadSchoolDataFromExcel` | 低 |
| `components/home/MajorPreferenceCard.tsx` | [1249-1468](file:///workspace/HNGK2026-ssgala9x/src/pages/HomePage.tsx#L1249-L1468) | ~220 | `majorData` | 低（内部状态自持） |
| `components/home/FilterPanel.tsx`（层次/性质/地域） | [1474-1641](file:///workspace/HNGK2026-ssgala9x/src/pages/HomePage.tsx#L1474-L1641) | ~170 | store | 低 |
| `hooks/useRankInfo.ts` | [143-197](file:///workspace/HNGK2026-ssgala9x/src/pages/HomePage.tsx#L143-L197) | ~55 | `services/rankService`（待建） | 中 |
| `hooks/useAvailableCount.ts` | [199-292](file:///workspace/HNGK2026-ssgala9x/src/pages/HomePage.tsx#L199-L292) | ~95 | `buildPlan(countOnly)` | 高（口径必须与生成一致） |

拆完后 `HomePage` 目标 ≈ 180 行（编排 + 布局）。

---

## 3. 链路 B：冲稳保方案（核心）

### 3.1 端到端时序（`handleGenerate` → `ResultPage`）

```
HomePage.handleGenerate                              L454
 ├─ 5 项校验（§2.2）
 ├─ setLoading(true) / setError(null)                 L476-477
 ├─ [兜底] schoolData 为空 → loadFromSupabase          L483-486
 ├─ filterSchoolsAsync(...)                           L494-509  ─────────────┐
 │                                                                          │
 │  volunteerUtils.filterSchoolsAsync                 L1242                 │
 │   ├─ await filterSchoolsWithMajors(...)            L1258                 │
 │   │    ├─ ① 地区预过滤                              L754                  │
 │   │    ├─ ② 选科校验 validateSubjectMatch           L698, L758-764        │
 │   │    ├─ ③ 层次/性质/地域/专业类别                 L766-788              │
 │   │    ├─ ④ 专业偏好 → 全省专业表 → 院校集合         L797-835              │
 │   │    ├─ ⑤ 3 年一分一段表加载                      L840-858              │
 │   │    ├─ ⑥ 等效分折算 + getRefScore                L861-878, L909-927    │
 │   │    ├─ ⑦ 上界/下界裁剪 + 动态放宽                L880-891              │
 │   │    ├─ ⑧ 位次分析 buildRankAnalysis              L953-958              │
 │   │    ├─ ⑨ 概率 calculateComprehensive…            L960-969              │
 │   │    ├─ ⑩ 档位 = 概率阈值                         L973-977              │
 │   │    ├─ ⑪ 名额分配 + overflow 迁移                L1011-1044            │
 │   │    ├─ ⑫ 等距抽样 pickSpread                     L1054-1056            │
 │   │    ├─ ⑬ 逐志愿异步补全（专业推荐/趋势）          L1077-1093            │
 │   │    └─ ⑭ 装配 VolunteerResult（含 warnings/risk） L1095-1168           │
 │   └─ 再逐校查专业表 → matchedMajors / 专业档位        L1283-1397           │
 ├─ setResults(results)                               L516
 ├─ logGeneratePlan（埋点）                            L520-527
 └─ navigate('/result')                               L530
                                                          │
ResultPage                                            L41  ◄────────────────┘
 ├─ 派生统计 chong/wen/bao + calculateRiskAssessment   L48-55
 ├─ 空态（results.length===0）                         L142-157
 ├─ 参数条 / 四张统计卡 / 风险卡                       L206-335
 ├─ 档位筛选 tabs（activeTier）                        L46, L338-353
 └─ 志愿卡片列表（30–45 张）                           L356-655
```

### 3.2 第 ④ 步：专业偏好如何影响候选池

- 位置：[volunteerUtils.ts#L795-L835](file:///workspace/HNGK2026-ssgala9x/src/utils/volunteerUtils.ts#L795-L835)
- 逻辑：`selectedMajors` 或 `excludedMajors` 非空 → `majorScoreService.getByProvince(province)`（分页 500/次）→ 过滤出「分数 ≤ 考生+浮动」「选科匹配」「含/不含关键词」的专业 → 收集 `school_name` 集合 → 院校名双向 `includes` 匹配 [#L900-L907](file:///workspace/HNGK2026-ssgala9x/src/utils/volunteerUtils.ts#L900-L907)。
- 复杂度：`O(n × m)`，`n`=候选组、`m`=命中院校数，且每步都做字符串双向包含，属于本链路最重的一段。
- 风险：**第 ④ 步不通则不筛专业**，`useMajorFilter=false` 时静默放行，用户以为「按专业筛选了」，实际只是没筛（代码注释已承认这是有意的降级，但 UI 无提示）。

### 3.3 第 ⑥ 步：跨年等效分（本系统最有价值的设计）

| 环节 | 位置 | 规则 |
|---|---|---|
| 位次段查找 | [L126-L158](file:///workspace/HNGK2026-ssgala9x/src/utils/volunteerUtils.ts#L126-L158) | 精确命中 → 否则取「不低于该分」的最近一段 |
| 分数→位次→分数 | [L166-L188](file:///workspace/HNGK2026-ssgala9x/src/utils/volunteerUtils.ts#L166-L188) | 用 `cumulative_count` 线性回查目标年 |
| 缺失年份回退 | [examYearConfig#L38-L44](file:///workspace/HNGK2026-ssgala9x/src/config/examYearConfig.ts#L38-L44) | 2023 → 2024 分布近似 |
| 三年加权 | [dataUtils#L313-L332](file:///workspace/HNGK2026-ssgala9x/src/utils/dataUtils.ts#L313-L332) | 0.5 / 0.3 / 0.2，缺失权重归一化 |
| 调用点 | [L861-L862](file:///workspace/HNGK2026-ssgala9x/src/utils/volunteerUtils.ts#L861-L862)、[#L914-L917](file:///workspace/HNGK2026-ssgala9x/src/utils/volunteerUtils.ts#L914-L917) | 参考分、趋势、admissionGap 全部换成等效分 |

注意：`getRefScore` 被调用 **两次**（L873 预算候选池、L920 重新计算），第二次数值相同，属于可合并的重复计算。

### 3.4 第 ⑧⑨⑩ 步：位次 → 概率 → 档位

| 环节 | 位置 | 权重/阈值 |
|---|---|---|
| 位次分析（内存） | [L194-L227](file:///workspace/HNGK2026-ssgala9x/src/utils/volunteerUtils.ts#L194-L227) | 取 `max_rank`；`rankDiff = 校位次 − 考位次` |
| 分差→分数因子 | [L315-L340](file:///workspace/HNGK2026-ssgala9x/src/utils/volunteerUtils.ts#L315-L340) | 分段线性插值；海南用 15 档、其他 13 档 |
| 位次因子 | [L342-L349](file:///workspace/HNGK2026-ssgala9x/src/utils/volunteerUtils.ts#L342-L349) | `50 + clamp(rankRatio×1000, ±45)` |
| 历史达标率 | [L363-L367](file:///workspace/HNGK2026-ssgala9x/src/utils/volunteerUtils.ts#L363-L367) | 三年中达线年数 → `10 + 89×比例` |
| 波动系数 | [L371-L372](file:///workspace/HNGK2026-ssgala9x/src/utils/volunteerUtils.ts#L371-L372) | 仅在 ±40 分内生效 |
| 批线因子 | [L351-L355](file:///workspace/HNGK2026-ssgala9x/src/utils/volunteerUtils.ts#L351-L355) | 低于批线时 `0.35–1.0` |
| 加权合成 | [L375-L386](file:///workspace/HNGK2026-ssgala9x/src/utils/volunteerUtils.ts#L375-L386) | 0.45/0.25/0.30 或降级组合 |
| 概率校准 | [probabilityCalibration#L15-L48](file:///workspace/HNGK2026-ssgala9x/src/config/probabilityCalibration.ts#L15-L48) | 海南 12 个锚点保序映射 |
| **档位** | [L973-L977](file:///workspace/HNGK2026-ssgala9x/src/utils/volunteerUtils.ts#L973-L977) | `≥baoThreshold`→保，`≥wenThreshold`→稳，否则冲 |

**一致性风险 B-1（P1）**：档位完全由「校准后概率」决定，而 `getSmartTier`（分差 + 位次规则，[L493-L548](file:///workspace/HNGK2026-ssgala9x/src/utils/volunteerUtils.ts#L493-L548)）在生产路径里**已不再使用**，只在测试里被断言。两套档位规则并存，改动时极易改错文件。

**一致性风险 B-2（P1）**：`getCandidateRank` 使用 `max_rank`，而「超过考生百分比」用 `cumulative_count`（[L209-L218](file:///workspace/HNGK2026-ssgala9x/src/utils/volunteerUtils.ts#L209-L218)），两处口径不同；首页位次面板 [HomePage#L962-L1002](file:///workspace/HNGK2026-ssgala9x/src/pages/HomePage.tsx#L962-L1002) 又直接用 `rank` 与 `percentile`，用户会看到「位次 12000 / 超过 82%」这类无法自洽的组合（尚未验证是否必然冲突，属待数据核对的怀疑项）。

### 3.5 第 ⑪⑫ 步：名额分配与抽样

| 步骤 | 位置 | 说明 |
|---|---|---|
| 初始配额 | [L1011-L1013](file:///workspace/HNGK2026-ssgala9x/src/utils/volunteerUtils.ts#L1011-L1013) | `chongRatio`/`wenRatio` 来自 [strategyConfig#L19-L72](file:///workspace/HNGK2026-ssgala9x/src/config/strategyConfig.ts#L19-L72) |
| 池不足时迁移 | [L1018-L1040](file:///workspace/HNGK2026-ssgala9x/src/utils/volunteerUtils.ts#L1018-L1040) + `transferOverflow` [L477-L491](file:///workspace/HNGK2026-ssgala9x/src/utils/volunteerUtils.ts#L477-L491) | 三轮迁移，顺序固定 保→稳→冲 |
| 彩票组限制 | [L989-L1001](file:///workspace/HNGK2026-ssgala9x/src/utils/volunteerUtils.ts#L989-L1001) | <10% 剔除；10–15% 最多留 2 个 |
| 等距抽样 | [L423-L475](file:///workspace/HNGK2026-ssgala9x/src/utils/volunteerUtils.ts#L423-L475) | 在概率排序上等距取点，并限制同校 ≤2 组（[L421](file:///workspace/HNGK2026-ssgala9x/src/utils/volunteerUtils.ts#L421)） |
| 去重 | [L1063-L1073](file:///workspace/HNGK2026-ssgala9x/src/utils/volunteerUtils.ts#L1063-L1073) | `code_name` 去重，跨档共享每校计数 |

复杂度：`pickSpread` 最坏 `O(count × arr.length)`（每个目标点最坏扫描全数组）；`arr` 规模为候选池（数百到上千），30 个志愿 → 约 1e4–1e5 次比较，可接受。真正的隐患是抽样结果**不可复现地依赖输入顺序**（同分院校顺序由上游 `sort` 稳定性决定）。

### 3.6 第 ⑬⑭ 步：装配与告警

- 逐志愿 `Promise.all` [#L1077-L1093](file:///workspace/HNGK2026-ssgala9x/src/utils/volunteerUtils.ts#L1077-L1093)：每校 1 次 `generateMajorRecommendations`（内含 1 次网络）。
- 告警来源三处：数据缺失/断档 [L929-L949](file:///workspace/HNGK2026-ssgala9x/src/utils/volunteerUtils.ts#L929-L949)、低于批线 [L1098-L1100](file:///workspace/HNGK2026-ssgala9x/src/utils/volunteerUtils.ts#L1098-L1100)、专业口径 [L1376-L1392](file:///workspace/HNGK2026-ssgala9x/src/utils/volunteerUtils.ts#L1376-L1392)。
- 风险分级 [L1102-L1114](file:///workspace/HNGK2026-ssgala9x/src/utils/volunteerUtils.ts#L1102-L1114)：`riskFactors` 数量 + 概率 + 批线。
- **注意**：`warnings` 在结果页只用于导出 Excel（[ResultPage#L63](file:///workspace/HNGK2026-ssgala9x/src/pages/ResultPage.tsx#L63) 导出时写列），**页面正文不展示任何 warning**。这是一个高价值的 UX 断点（见 B-4）。

### 3.7 请求量与复杂度（推算）

| 阶段 | 请求数（推算） | 依据 |
|---|---|---|
| 投档线 4 年 | `Σ ceil(N_y / 500)` | [admissionScoreService#L136-L176](file:///workspace/HNGK2026-ssgala9x/src/services/admissionScoreService.ts#L136-L176) |
| 一分一段 3 年 | 3（无分页，风险见报告 P1-10） | [volunteerUtils#L843-L848](file:///workspace/HNGK2026-ssgala9x/src/utils/volunteerUtils.ts#L843-L848) |
| 全省专业表（仅在选了专业时） | ≈36 | 代码注释 [#L794](file:///workspace/HNGK2026-ssgala9x/src/utils/volunteerUtils.ts#L794) 自述 1.7 万条/36 次 |
| 逐校专业表 | 30（generate）+ 30（matched，命中缓存） | [#L1079](file:///workspace/HNGK2026-ssgala9x/src/utils/volunteerUtils.ts#L1079)、[#L1286](file:///workspace/HNGK2026-ssgala9x/src/utils/volunteerUtils.ts#L1286) |
| 合计 | **≈70–110 次**（选了专业时） | 目标是 ≤8（批量 + 视图） |

主线程复杂度：过滤 `O(n)`、专业集合 `O(n×m)`、排序 `O(n log n)`、位次 `O(n×r)`（`r`=分布行数，逐行扫）、抽样 `O(count×n)`。`n`=在招专业组数（海南约 2k 量级）、`r`≈650。

### 3.8 UX 断点（B 组，按 uicraft `audit` 严重度）

| 编号 | 严重度 | 位置 | 问题 | 依据 |
|---|---|---|---|---|
| B-1 | P0（流程不可完成） | [ProtectedRoute#L7-L13](file:///workspace/HNGK2026-ssgala9x/src/components/ProtectedRoute.tsx#L7-L13) + [appStore#L205](file:///workspace/HNGK2026-ssgala9x/src/store/appStore.ts#L205) | 结果页刷新 → 掉登录或空方案；生成是 30–60s 级操作，刷新即前功尽弃 | Nielsen #3 用户控制与自由 |
| B-2 | P1 | [ResultPage#L356-L655](file:///workspace/HNGK2026-ssgala9x/src/pages/ResultPage.tsx#L356-L655) | 单卡片承载 8 类信息（序号/档位/概率条/层次/性质/省份/趋势/趋势值/波动/专业类别/三年分数/6 个专业/理由），无折叠、无摘要行 | cognitive-load：单屏信息密度过高 |
| B-3 | P1 | [ResultPage#L338-L353](file:///workspace/HNGK2026-ssgala9x/src/pages/ResultPage.tsx#L338-L353) | 只按档位筛选；30–45 条无排序、无搜索、无「只看有专业数据」 | Nielsen #7 灵活高效 |
| B-4 | P1 | [ResultPage#L647-L649](file:///workspace/HNGK2026-ssgala9x/src/pages/ResultPage.tsx#L647-L649) | 算法产出的 `warnings`（数据断档、低于批线、专业口径不符）**页面完全不展示**，只出现在导出文件 | 系统状态可见性：风险信息被隐藏 |
| B-5 | P1 | [ResultPage#L404-L420](file:///workspace/HNGK2026-ssgala9x/src/pages/ResultPage.tsx#L404-L420) | 概率仅用颜色 + 数字表达，`probability-bar` 无 `role="progressbar"`/`aria-valuenow` | WCAG 1.3.1 / 4.1.2 |
| B-6 | P1 | [ResultPage#L169-L201](file:///workspace/HNGK2026-ssgala9x/src/pages/ResultPage.tsx#L169-L201) | 页头 3 个操作挤一行；返回按钮纯图标无 `aria-label`；`export` 无「导出中」状态 | interaction-design：可访问名称 + 异步反馈 |
| B-7 | P2 | [ResultPage#L215](file:///workspace/HNGK2026-ssgala9x/src/pages/ResultPage.tsx#L215) | 参数条写「筛选上限 = baseScore + scoreRange×2」（海南特例硬编码），与实际档位由概率决定的口径不符，易误导 | 一致性 |
| B-8 | P2 | [ResultPage#L48-L55](file:///workspace/HNGK2026-ssgala9x/src/pages/ResultPage.tsx#L48-L55) | 统计在每次渲染都做 4 次 `filter` + `map`；`activeTier` 切换时重复计算 | 渲染性能 |

### 3.9 可拆分点（B 组）

| 目标文件 | 来源 | 预估行数 | 说明 |
|---|---|---|---|
| `plan/subjectFilter.ts` | [L698-L734](file:///workspace/HNGK2026-ssgala9x/src/utils/volunteerUtils.ts#L698-L734) | 40 | 纯函数，零依赖，最易先抽 |
| `plan/equivalentScore.ts` | [L126-L188](file:///workspace/HNGK2026-ssgala9x/src/utils/volunteerUtils.ts#L126-L188) | 65 | 已导出 `convertScoreToEquivalent`，只需移文件 |
| `plan/probability.ts` | [L299-L410](file:///workspace/HNGK2026-ssgala9x/src/utils/volunteerUtils.ts#L299-L410) | 112 | 含 5 因子与校准调用，**必须配单测再动** |
| `plan/tier.ts` | [L973-L977](file:///workspace/HNGK2026-ssgala9x/src/utils/volunteerUtils.ts#L973-L977) | 10（+ 决定是否保留 `getSmartTier`） | 与 `dataUtils.getTier` 合并去重 |
| `plan/quota.ts` | [L421-L491](file:///workspace/HNGK2026-ssgala9x/src/utils/volunteerUtils.ts#L421-L491)、[L1011-L1044](file:///workspace/HNGK2026-ssgala9x/src/utils/volunteerUtils.ts#L1011-L1044) | 110 | 抽样 + 迁移，可单测 |
| `plan/candidatePool.ts` | [L754-L907](file:///workspace/HNGK2026-ssgala9x/src/utils/volunteerUtils.ts#L754-L907) | 150 | 过滤链，依赖注入 `schools`/`majors` |
| `plan/assemble.ts` | [L909-L1171](file:///workspace/HNGK2026-ssgala9x/src/utils/volunteerUtils.ts#L909-L1171) | 260 | 装配 + 告警 + 风险 |
| `plan/majorMatch.ts` | [L1178-L1240](file:///workspace/HNGK2026-ssgala9x/src/utils/volunteerUtils.ts#L1178-L1240)、[L1279-L1399](file:///workspace/HNGK2026-ssgala9x/src/utils/volunteerUtils.ts#L1279-L1399) | 180 | 见 §4 |
| `services/volunteerPlanService.ts` | [L1242-L1399](file:///workspace/HNGK2026-ssgala9x/src/utils/volunteerUtils.ts#L1242-L1399) | 160 | 编排层（可注入 repository） |
| `components/result/VolunteerCard.tsx` | [ResultPage#L357-L653](file:///workspace/HNGK2026-ssgala9x/src/pages/ResultPage.tsx#L357-L653) | 300 | 拆分后单卡可 memo，B-8 顺带解决 |

---

## 4. 链路 C：专业推荐（两条路径 + 一个弹窗）

### 4.1 三条并存的数据路径

```
路径 ①  matchedMajors（结果页实际渲染）
   volunteerUtils.filterSchoolsAsync L1283-1397
     ├─ extractSchoolName(result.name) 去组号          L1285
     ├─ majorScoreService.getBySchoolAndProvince       L1286
     ├─ getMajorGroupNumber 过滤同组                    L1301-1305
     ├─ 按档位给分数窗口                                L1311-1326
     ├─ 空结果 → 取最接近 6 个                          L1330-1334
     └─ 写入 admission_probability / tier               L1336-1340
   消费：ResultPage L553-628

路径 ②  majorRecommendations（算了但不渲染）
   volunteerUtils L1079 → majorRecommender.generateMajorRecommendations L187-348
     ├─ majorScoreService.getBySchoolAndProvince(学校组名) L197   ← 组名查校
     ├─ 有真实数据：按热度关键词打标 + 概率               L220-277
     ├─ 无真实数据：getSchoolMajors(静态库) + 模拟分     L279-302
     └─ 排序 / 取 6 条                                   L304-347
   消费：仅 Excel 兜底 L1552（majorSuggestion）

路径 ③  MajorSchoolModal（首页「专业 → 开设院校」）
   components/MajorSchoolModal.tsx
     ├─ searchMajorsByProvince / searchMajors            L69-71
     ├─ 按校聚合 + 三年分                              L76-120
     ├─ 按层次优先级排序 → 取前 20                      L122-128
     └─ 渲染（**硬编码深色**）                          L143-166
```

### 4.2 三条路径的口径差异（同一件事实，三个答案）

| 维度 | 路径 ① | 路径 ② | 路径 ③ |
|---|---|---|---|
| 学校标识 | 去组号的校名 | **含组号的组名** | 校名 |
| 数据源 | 库表 `major_scores` | 库表失败 → 静态 `majorData` | 库表 |
| 概率模型 | 档位窗口 + 分差（[L1178-L1213](file:///workspace/HNGK2026-ssgala9x/src/utils/volunteerUtils.ts#L1178-L1213)） | `calculateAdmissionProbability`（[majorRecommender#L53-L71](file:///workspace/HNGK2026-ssgala9x/src/utils/majorRecommender.ts#L53-L71)） | 不计算 |
| 档位词 | 冲/稳/保 | 冲刺/稳妥/保底 | — |
| 条数 | ≤6 | 6 | 20 校 |
| 年份 | 全部 | 全部 | 硬编码 2023–2025（[#L141](file:///workspace/HNGK2026-ssgala9x/src/components/MajorSchoolModal.tsx#L141)） |

**结论 C-1（P1）**：路径 ② 至少有一半场景拿不到真实数据（组名 `ilike` 打不中纯校名），退化成「模拟预估数据」并在 UI 无任何标识；同时它是每次生成的 30 次网络请求来源。**建议先删而非修**：路径 ① 已经覆盖展示需求。

### 4.3 UX 断点（C 组）

| 编号 | 严重度 | 位置 | 问题 |
|---|---|---|---|
| C-1 | P1 | [MajorSchoolModal#L143-L166](file:///workspace/HNGK2026-ssgala9x/src/components/MajorSchoolModal.tsx#L143-L166) | 弹窗写死深色（`from-gray-900/95`、`text-white`），在浅色主题下与全站割裂；`LEVEL_COLORS` 也是为深色设计（[#L33-L54](file:///workspace/HNGK2026-ssgala9x/src/components/MajorSchoolModal.tsx#L33-L54)） |
| C-2 | P1 | [MajorSchoolModal#L144-L148](file:///workspace/HNGK2026-ssgala9x/src/components/MajorSchoolModal.tsx#L144-L148) | 无 `role="dialog"`/`aria-modal`、无 Esc 关闭、无焦点陷阱与初始焦点；遮罩点击可关但键盘不可关 |
| C-3 | P2 | [MajorSchoolModal#L157](file:///workspace/HNGK2026-ssgala9x/src/components/MajorSchoolModal.tsx#L157) | 文案承诺「近三年录取分数」，实际固定 2023–2025，不含 2026 |
| C-4 | P2 | [ResultPage#L629-L642](file:///workspace/HNGK2026-ssgala9x/src/pages/ResultPage.tsx#L629-L642) | 无专业数据时的空态只给「去官网查」，没有「按专业组投档线看」的可操作出口 |
| C-5 | P2 | [ResultPage#L575-L624](file:///workspace/HNGK2026-ssgala9x/src/pages/ResultPage.tsx#L575-L624) | 专业条目用 `idx` 作 key（[#L576](file:///workspace/HNGK2026-ssgala9x/src/pages/ResultPage.tsx#L576)），筛选切换时状态错位风险 |

### 4.4 可拆分点（C 组）

- `services/majorRepository.ts`：把三条路径的「取数 + 聚合」收敛为一处，输出统一 `SchoolMajorView`（学校、组号、年份分、概率、来源标记 `real|estimated`）。
- `components/MajorDetailModal`：与 `MajorSchoolModal` 合并为同一弹窗组件（正查院校 → 专业 / 反查专业 → 院校），复用主题与可访问性修复。
- 删除 `majorRecommender` 的模拟分支（[#L279-L302](file:///workspace/HNGK2026-ssgala9x/src/utils/majorRecommender.ts#L279-L302)）与 `majorRecommendations` 字段（[volunteerUtils#L59](file:///workspace/HNGK2026-ssgala9x/src/utils/volunteerUtils.ts#L59)），预计减少 30 次请求/次生成。

---

## 5. 链路 D：历年趋势分析

### 5.1 计算层（唯一真源）

[trendAnalyzer.ts#L25-L90](file:///workspace/HNGK2026-ssgala9x/src/utils/trendAnalyzer.ts#L25-L90)：

| 输出 | 行 | 规则 |
|---|---|---|
| `trendValue` | [L50-L56](file:///workspace/HNGK2026-ssgala9x/src/utils/trendAnalyzer.ts#L50-L56) | 近两年均值 vs 后两年均值的百分比差 |
| `volatility` | [L58-L63](file:///workspace/HNGK2026-ssgala9x/src/utils/trendAnalyzer.ts#L58-L63) | 标准差 / 均值 ×100 |
| `trend` | [L65-L68](file:///workspace/HNGK2026-ssgala9x/src/utils/trendAnalyzer.ts#L65-L68) | ±5% 阈值 |
| `trendCoefficient` | [L73-L74](file:///workspace/HNGK2026-ssgala9x/src/utils/trendAnalyzer.ts#L73-L74) | 0.85–1.15 线性 |
| `volatilityCoefficient` | [L76-L80](file:///workspace/HNGK2026-ssgala9x/src/utils/trendAnalyzer.ts#L76-L80) | 0.90–1.00 四档 |

### 5.2 三种消费方（口径不一致）

| 消费方 | 位置 | 输入 | 一致性 |
|---|---|---|---|
| 概率模型 | [volunteerUtils#L357-L358](file:///workspace/HNGK2026-ssgala9x/src/utils/volunteerUtils.ts#L357-L358) | **等效分**（L1082-L1086） | ✅ 正确 |
| 结果页趋势徽章 | [ResultPage#L452-L479](file:///workspace/HNGK2026-ssgala9x/src/pages/ResultPage.tsx#L452-L479) | 展示 `trendValue`/`volatility` 两位小数 | ⚠️ 单位是「%」，但卡片标「趋势值: 2.31」，无单位 |
| 分析页排行/图表 | [AnalysisPage#L60-L84](file:///workspace/HNGK2026-ssgala9x/src/pages/AnalysisPage.tsx#L60-L84)、[#L306-L389](file:///workspace/HNGK2026-ssgala9x/src/pages/AnalysisPage.tsx#L306-L389) | **原始分 + 静态 SCHOOL_DATA** | ❌ 与概率模型不同源、不同数据 |

**一致性风险 D-1（P1）**：分析页用 [trendAnalyzer#L92-L130](file:///workspace/HNGK2026-ssgala9x/src/utils/trendAnalyzer.ts#L92-L130) 的 `calculateAdmissionProbability`（另一套概率曲线：20 分差 99%、0 分差 50%），与结果页的校准模型不同 → 同一院校两页百分比不同（报告 P1-8）。

**一致性风险 D-2（P2）**：`volatility` 的标签在结果页叫「波动: 1.23」，在分析页叫「波动系数 0.05」，前者是百分比、后者是比值（分析页 [L84](file:///workspace/HNGK2026-ssgala9x/src/pages/AnalysisPage.tsx#L84) 用 `>0.15` 判定高波动，而计算层输出的是 0–100 的百分数）→ **阈值与量纲对不上**，高波动院校几乎永远不会被标记。

**一致性风险 D-3（P2）**：分析页弹窗「参考位次」绑定的 `refRank` 字段在全文件从未赋值（[AnalysisPage#L432](file:///workspace/HNGK2026-ssgala9x/src/pages/AnalysisPage.tsx#L432)），永远显示 `-`。

### 5.3 UX 断点（D 组）

| 编号 | 严重度 | 位置 | 问题 |
|---|---|---|---|
| D-1 | P1 | [AnalysisPage#L57-L74](file:///workspace/HNGK2026-ssgala9x/src/pages/AnalysisPage.tsx#L57-L74) | 数据加载是同步 `map`，`loading` 只在首帧为真；数据源是静态常量，与首页加载的云端数据无关 |
| D-2 | P1 | [AnalysisPage#L306-L389](file:///workspace/HNGK2026-ssgala9x/src/pages/AnalysisPage.tsx#L306-L389) | 表格无 caption/`scope`、行可点击但无键盘支持（`<tr onClick>` [L326-L330](file:///workspace/HNGK2026-ssgala9x/src/pages/AnalysisPage.tsx#L326-L330)） |
| D-3 | P2 | [AnalysisPage#L199-L233](file:///workspace/HNGK2026-ssgala9x/src/pages/AnalysisPage.tsx#L199-L233) | 三根进度条都基于 `schools.length` 求百分比，但 `schools` 已按概率排序并只取前 20 展示（[L325](file:///workspace/HNGK2026-ssgala9x/src/pages/AnalysisPage.tsx#L325)），「分布」与「排行」的基数不同却并排展示 |
| D-4 | P2 | [ResultPage#L497-L523](file:///workspace/HNGK2026-ssgala9x/src/pages/ResultPage.tsx#L497-L523) | 三年投档线写死 2026/2025/2024，与 `HISTORY_YEARS` 各写一份（[examYearConfig#L23](file:///workspace/HNGK2026-ssgala9x/src/config/examYearConfig.ts#L23) 已提供常量未用） |

### 5.4 可拆分点（D 组）

- `utils/trend.ts`（纯函数，含单位归一化：统一输出 `{trendPct, volatilityRatio}`），把「百分比」与「比值」在类型层面分开，杜绝 D-2。
- `services/trendService.ts`：按 `province + 年份 + 学校` 提供统一趋势查询，分析页与结果页共用。
- `components/TrendBadge.tsx`：结果页/分析页共用，带单位与 tooltip。

---

## 6. 跨链路「同一概念多处实现」矩阵

| 概念 | 实现 1 | 实现 2 | 实现 3 | 风险 |
|---|---|---|---|---|
| 学校名归一 | [volunteerUtils#L15](file:///workspace/HNGK2026-ssgala9x/src/utils/volunteerUtils.ts#L15) | [supabaseDataLoader#L8](file:///workspace/HNGK2026-ssgala9x/src/utils/supabaseDataLoader.ts#L8) | [volunteerUtils#L1173](file:///workspace/HNGK2026-ssgala9x/src/utils/volunteerUtils.ts#L1173) `extractSchoolName` | 三种口径混用（§4.1 路径 ②） |
| 参考分 | [dataUtils#L313](file:///workspace/HNGK2026-ssgala9x/src/utils/dataUtils.ts#L313) | 首页预算 [HomePage#L229](file:///workspace/HNGK2026-ssgala9x/src/pages/HomePage.tsx#L229)（原始分） | 算法 [volunteerUtils#L873](file:///workspace/HNGK2026-ssgala9x/src/utils/volunteerUtils.ts#L873)（等效分） | 首页低估/高估候选数 |
| 档位 | [volunteerUtils#L973](file:///workspace/HNGK2026-ssgala9x/src/utils/volunteerUtils.ts#L973)（概率阈值） | [dataUtils#L335](file:///workspace/HNGK2026-ssgala9x/src/utils/dataUtils.ts#L335) `getTier`（分差，未用） | [volunteerUtils#L493](file:///workspace/HNGK2026-ssgala9x/src/utils/volunteerUtils.ts#L493) `getSmartTier`（仅测试） | 改错文件的概率高 |
| 概率 | [volunteerUtils#L299](file:///workspace/HNGK2026-ssgala9x/src/utils/volunteerUtils.ts#L299)（主模型） | [trendAnalyzer#L92](file:///workspace/HNGK2026-ssgala9x/src/utils/trendAnalyzer.ts#L92)（分析页） | [majorRecommender#L53](file:///workspace/HNGK2026-ssgala9x/src/utils/majorRecommender.ts#L53)（专业） | 三页三个数字 |
| 批次线 | [volunteerUtils#L94-L112](file:///workspace/HNGK2026-ssgala9x/src/utils/volunteerUtils.ts#L94-L112)（480/486） | [dataUtils#L514-L527](file:///workspace/HNGK2026-ssgala9x/src/utils/dataUtils.ts#L514-L527)（470） | — | 数值互相矛盾 |
| 选科匹配 | [dataUtils#L219](file:///workspace/HNGK2026-ssgala9x/src/utils/dataUtils.ts#L219) | [dataUtils#L252](file:///workspace/HNGK2026-ssgala9x/src/utils/dataUtils.ts#L252)（未用） | 首页 [HomePage#L215](file:///workspace/HNGK2026-ssgala9x/src/pages/HomePage.tsx#L215) 直接调 | 重复实现，死代码并存 |
| 年份口径 | [examYearConfig](file:///workspace/HNGK2026-ssgala9x/src/config/examYearConfig.ts) | [MajorScorePage#L57](file:///workspace/HNGK2026-ssgala9x/src/pages/MajorScorePage.tsx#L57) 硬编码 | [MajorSchoolModal#L141](file:///workspace/HNGK2026-ssgala9x/src/components/MajorSchoolModal.tsx#L141) 硬编码 | 换届时需改 N 处 |

---

## 7. uicraft 审计量表（仅针对上述四条链路）

> 依据插件 `audit.md` 五维量表与 `heuristics-scoring.md` 十分启发式。**量表打分是评审判断**，括号内的缺陷位置是可复核的代码事实；本轮未做真机/读屏实测，故不宣称 WCAG 达标结论。

### 7.1 五维评分（链路整体）

| 维度 | 分数 | 主要依据（可复核） |
|---|---|---|
| Accessibility | **1 / 4** | 结果页概率条无 `role=progressbar`（ResultPage#L411-L419）；分析页 `<tr onClick>` 无键盘路径（AnalysisPage#L326）；弹窗无 dialog 语义/Esc/焦点陷阱（MajorSchoolModal#L144-L166）；全站仅主题按钮有 `aria-label`；`index.css` 无 `:focus-visible` |
| Performance | **1 / 4** | 主包 1943 kB（实测）；首页每按键触发全校筛选（HomePage#L199-L292）；一次生成 70–110 次请求（推算）；结果页 30 张卡片无 memo（ResultPage#L356-L655） |
| Theming | **2 / 4** | `isDark` 三元散落在每个 className（如 ResultPage#L88-L113），无 token 层；`AnalysisPage` 用 `theme`、其他页用 `isDark`（两套真源）；弹窗硬编码深色（MajorSchoolModal#L149） |
| Responsive | **2 / 4** | 页头一行挤 4–5 按钮（ResultPage#L183-L199）；固定 `w-32` 概率条（#L411）；宽表仅横向滚动（MajorScorePage#L373-L438） |
| Anti-Patterns（主观） | **1 / 4** | glass 卡片 + 渐变文字 + 三层模糊光斑 + 每卡渐变图标已成模板化套路（HomePage#L549-L552、L858 起）；关键信息（风险/warning）反被装饰淹没 |
| **合计** | **7 / 20（Poor）** | 与 `audit.md` 的 “needs an overhaul” 区间一致；但业务逻辑成熟度高于视觉成熟度，修复顺序应是「先流程与可访问性，再视觉统一」 |

### 7.2 Nielsen 启发式（按链路步骤）

| 步骤 | 系统状态可见性 | 控制与自由 | 一致性 | 错误预防/恢复 | 认知负荷 |
|---|---|---|---|---|---|
| A 输入 | 2（位次有 spinner，但无错误态 A-1/A-2） | 3（可清空、可切地区） | 2（错误只在底部） | 2（选科有实时文案） | 1（单屏 4 个卡片 + 12 个可点区域） |
| B 结果 | 3（统计/风险卡到位，但 warning 不展示 B-4） | 1（刷新即丢 B-1；返回会清空结果） | 2（概率/档位与分析页冲突） | 2（无「换策略重算」入口） | 1（单卡 8 类信息 B-2） |
| C 专业 | 2（弹窗有 loading，无失败态） | 2（无 Esc C-2） | 1（三条路径三套口径 C-1） | 1（模拟数据无标识） | 2（6 条专业 + 4 个标签/条） |
| D 趋势 | 2（分析页 loading 形同虚设 D-1） | 2 | 1（数据源/量纲不一致 D-2） | 2 | 3（图表本身克制） |

### 7.3 本轮新增的 UX 问题（与报告去重后）

| 编号 | 严重度 | 链路 | 位置 | 一句话 |
|---|---|---|---|---|
| UX-1 | P0 | B | ProtectedRoute#L7-L13 | 结果页刷新丢方案（已在报告 P0-5，这里补充「生成是长任务，损失更大」的量化视角） |
| UX-2 | P1 | B | ResultPage#L647-L649 | 算法算出的风险告警页面不展示 |
| UX-3 | P1 | C | MajorSchoolModal#L143-L166 | 弹窗硬编码深色，浅色主题下割裂 |
| UX-4 | P1 | C | MajorSchoolModal#L144-L148 | 弹窗无 dialog 语义 / Esc / 焦点管理 |
| UX-5 | P1 | D | AnalysisPage#L84 vs trendAnalyzer#L58-L63 | 波动量纲与阈值不匹配，高波动标记失效 |
| UX-6 | P1 | B | ResultPage#L338-L353 | 30–45 条结果无排序/搜索/风险筛选 |
| UX-7 | P2 | A | HomePage#L840-L850 | 加载中显示「暂无数据」 |
| UX-8 | P2 | D | AnalysisPage#L432 | 「参考位次」永远为 `-` |
| UX-9 | P2 | B | ResultPage#L215 | 参数条口径与「档位由概率决定」不一致 |
| UX-10 | P2 | C | ResultPage#L576 | 专业列表用 index 作 key |

---

## 8. 可拆分点总表（按「低风险 → 高风险」排序）

| # | 拆分 | 源位置 | 规模 | 前置条件 | 回归方式 |
|---|---|---|---|---|---|
| 1 | `utils/schoolName.ts` | volunteerUtils#L15-L18、supabaseDataLoader#L8-L11 | 5 行 | 无 | 现有 43 个用例 |
| 2 | `utils/subject.ts` | dataUtils#L61-L282（解析/匹配） | 220 行 | 无 | `dataUtils.test.ts` 已覆盖 |
| 3 | `export/planExcel.ts` | volunteerUtils#L1402-L1807 | 400 行 | 无（纯搬运） | 导出一次比对列 |
| 4 | `excel/importSchools.ts` | volunteerUtils#L550-L620 | 70 行 | 无 | 上传一个 xlsx |
| 5 | `components/common/{ThemeToggle,AppHeader,AsyncState}.tsx` | 5 个页面各一份 | 120 行 | 无 | 三页走查 |
| 6 | `services/common/pagedQuery.ts` | admission#L53-L176、major#L99-L228、MajorScorePage#L69-L181 | 省 ~300 行 | 无 | 对比返回条数 |
| 7 | `plan/subjectFilter.ts` + `plan/equivalentScore.ts` | volunteerUtils#L698-L734、#L126-L188 | 105 行 | 无 | 现有测试 + 新增等效分用例 |
| 8 | `components/result/VolunteerCard.tsx` | ResultPage#L357-L653 | 300 行 | 先补 B-4 的 warning 展示位 | 视觉回归 |
| 9 | `plan/quota.ts` | volunteerUtils#L421-L491、#L1011-L1044 | 110 行 | 补配额单测 | 冲稳保数量断言 |
| 10 | `plan/probability.ts` | volunteerUtils#L299-L410 | 112 行 | **必须先建假数据集成测试** | 概率分布快照 |
| 11 | `services/volunteerPlanService.ts` | volunteerUtils#L1242-L1399 | 160 行 | #7 #9 #10 完成 | 端到端生成 |
| 12 | `plan/candidatePool.ts` | volunteerUtils#L754-L907 | 150 行 | 依赖注入 repository | 候选数一致性 |
| 13 | 首页 12 卡片组件化 | HomePage 全文件 | ~1500 行 | #5 #6 | 分页面走查 |
| 14 | `store` 拆 3 个 slice | appStore#L52-L443 | 440 行 | #13 | 偏好持久化回归 |
| 15 | `data/schoolData.ts` → `public/data/*.json` | schoolData#L19-L5283 | 1.0 MB | 加载器 + 兜底 | 首屏体积 + 候选数对比 |
| 16 | 分析页接入统一服务 | AnalysisPage#L57-L389 | 500 行 | #10 #11 #14 | 两页数字一致 |

> 顺序原则：1–7 是「纯搬运 + 已有测试」，可在 2–3 天内完成且几乎不可能破坏行为；10 之后每步都要求「先有测试再动代码」。

---

## 9. 与上一份报告的映射

| 本文 | 对应报告条目 | 关系 |
|---|---|---|
| V1/V2/V6 | P1-6、P2-1、P2-3 | 本文给出「为什么这两处必须一起改」的依赖证据 |
| B-1 | P0-5 | 补充长任务视角 |
| B-4 | 新增 | 报告未覆盖：`warnings` 不展示 |
| C-1/§4.2 | P1-5 | 报告说「疑似」，本文给出三条路径的完整对照 |
| D-1 | P1-8 | 补量纲不匹配（UX-5）与 `refRank` 恒空（UX-8） |
| §3.7 | P1-3/P1-4 | 首次给出 70–110 次请求的分段推算 |
| §8 | 报告 §3 批次 2–4 | 把「批次」细化到「文件级拆分清单 + 前置条件」 |

---

## 10. 附录：关键符号索引

| 符号 | 文件:行 | 职责 |
|---|---|---|
| `handleGenerate` | [HomePage.tsx#L454](file:///workspace/HNGK2026-ssgala9x/src/pages/HomePage.tsx#L454) | 提交入口、校验、编排 |
| `calculateAvailableCount` | [HomePage.tsx#L200](file:///workspace/HNGK2026-ssgala9x/src/pages/HomePage.tsx#L200) | 与算法重复的候选计数 |
| `setCurrentRegion` | [appStore.ts#L369](file:///workspace/HNGK2026-ssgala9x/src/store/appStore.ts#L369) | 切地区 + 重置 + 触发加载 |
| `loadFromSupabase` | [appStore.ts#L396](file:///workspace/HNGK2026-ssgala9x/src/store/appStore.ts#L396) | 数据集唯一加载入口（被 3 处调用） |
| `savePreferences` | [appStore.ts#L225](file:///workspace/HNGK2026-ssgala9x/src/store/appStore.ts#L225) | 每次 setter 都同步写 localStorage |
| `loadSchoolDataFromSupabase` | [supabaseDataLoader.ts#L19](file:///workspace/HNGK2026-ssgala9x/src/utils/supabaseDataLoader.ts#L19) | 清缓存 + 聚合专业组 |
| `loadFromAdmissionScores` | [supabaseDataLoader.ts#L46](file:///workspace/HNGK2026-ssgala9x/src/utils/supabaseDataLoader.ts#L46) | 4 年循环 + 「最近在招」剔除 |
| `filterSchoolsAsync` | [volunteerUtils.ts#L1242](file:///workspace/HNGK2026-ssgala9x/src/utils/volunteerUtils.ts#L1242) | 生产唯一入口（编排） |
| `filterSchoolsWithMajors` | [volunteerUtils.ts#L736](file:///workspace/HNGK2026-ssgala9x/src/utils/volunteerUtils.ts#L736) | 主算法（14 步） |
| `convertScoreToEquivalent` | [volunteerUtils.ts#L166](file:///workspace/HNGK2026-ssgala9x/src/utils/volunteerUtils.ts#L166) | 跨年等效分 |
| `buildRankAnalysis` | [volunteerUtils.ts#L194](file:///workspace/HNGK2026-ssgala9x/src/utils/volunteerUtils.ts#L194) | 内存位次 |
| `calculateComprehensiveAdmissionProbability` | [volunteerUtils.ts#L299](file:///workspace/HNGK2026-ssgala9x/src/utils/volunteerUtils.ts#L299) | 5 因子概率 + 校准 |
| `pickSpread` | [volunteerUtils.ts#L423](file:///workspace/HNGK2026-ssgala9x/src/utils/volunteerUtils.ts#L423) | 等距抽样 + 同校上限 |
| `generateMajorRecommendations` | [majorRecommender.ts#L187](file:///workspace/HNGK2026-ssgala9x/src/utils/majorRecommender.ts#L187) | 路径 ②（建议删除） |
| `calculateTrendAnalysis` | [trendAnalyzer.ts#L25](file:///workspace/HNGK2026-ssgala9x/src/utils/trendAnalyzer.ts#L25) | 趋势唯一真源 |
| `calculateRiskAssessment` | [trendAnalyzer.ts#L143](file:///workspace/HNGK2026-ssgala9x/src/utils/trendAnalyzer.ts#L143) | 结果页风险卡 |
| `getFromCache` / `setCache` | [cacheService.ts#L14](file:///workspace/HNGK2026-ssgala9x/src/services/cacheService.ts#L14) / [#L39](file:///workspace/HNGK2026-ssgala9x/src/services/cacheService.ts#L39) | 缓存读写（TTL 缺陷） |
| `getByProvinceAndYear`（投档） | [admissionScoreService.ts#L136](file:///workspace/HNGK2026-ssgala9x/src/services/admissionScoreService.ts#L136) | 分页·全列·无缓存 |
| `getByProvinceAndYear`（一分一段） | [scoreDistributionService.ts#L19](file:///workspace/HNGK2026-ssgala9x/src/services/scoreDistributionService.ts#L19) | 无分页上限 |

---

### 下一步建议（仍需人工确认）

1. 先做 §8 的 1–7 号拆分（纯搬运），建立「拆分不改变行为」的团队信心与基线。
2. 再做 10 号（概率抽文件）前，必须有「假 Supabase 集成测试」，否则不要动权重。
3. 15 号（静态数据外置）与报告批次 2 合并执行，可一次拿到最大首屏收益。
4. 本文所有「推算」项（请求数、复杂度）建议在配好 Supabase 环境后，用 Network 面板与 Performance 面板各测一次，替换为实测值后再进入排期。
