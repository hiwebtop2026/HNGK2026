# 存量改造第一批：三项「纯搬运」拆分方案

> 状态：**仅方案，未改任何代码**
> 适用仓库：HNGK2026（`main`）
> 编制日期：2026-12
> 批次代号：batch1-2026-12

---

## 0. 范围、硬约束与验收口径

### 0.1 三项内容

| 编号 | 名称 | 一句话目标 |
| --- | --- | --- |
| ① | 学校名归一逻辑收敛 | 把 4 份字面量相同的「去数字括号后缀」实现收敛为 1 个共享函数 |
| ② | 选科相关逻辑收敛 | 把散落在 `dataUtils` / `supabaseDataLoader` / `HomePage` 的科目编码表与解析函数收敛到单一模块，并去掉重复映射字面量 |
| ③ | 通用分页抽取复用 | 把 9 段结构完全相同的 `while(true) + .range()` 分页循环抽成 1 个通用函数 |

### 0.2 「纯搬运」的定义（本批唯一允许的改动形态）

一个改动只有同时满足以下全部条件，才算纯搬运、才允许进本批：

1. 只做**位置变更**（函数/常量从 A 文件移到 B 文件）、**import/export 调整**、**完全相同的字面量去重**；
2. 被移动函数的函数体**逐字符不变**（缩进可随层级变化，逻辑与字面量不变）；
3. 所有调用点的**入参、调用顺序、返回值消费方式**不变；
4. 运行时的字符串输出、数字输出、数组顺序、网络请求次数与分页大小、console 日志内容与条数均不变；
5. 不新增兜底、不新增重试、不新增上限保护、不顺手修 bug。

> 评审方法：`git diff -w` 逐行看；对搬迁函数用 `git diff --color-moved=zebra` 确认"移动而非重写"；对每个搬迁函数附「输入 → 输出」等价测试（见各节回归清单）。

### 0.3 硬约束（三项共同）

- **不改变现有行为**。
- **不动概率权重与冲稳保阈值**。本批禁止修改的文件/函数：
  - `src/config/probabilityCalibration.ts`（全文件）
  - `src/config/strategyConfig.ts`（全文件）
  - `src/utils/trendAnalyzer.ts`（全文件）
  - `src/utils/dataUtils.ts` 中的 `getTier`（335-353）、`getRefScore`（313-332）、`getRecommendationReason`（356-393）
  - `src/utils/volunteerUtils.ts` 中的 `calculateComprehensiveAdmissionProbability`（299 起）、`getSmartTier`（493 起）、`getMajorAdmissionProbability`（1178-1213）、`getMajorTierByScore`（1215-1240）、`convertScoreToEquivalent`（166 起）
- **不碰 `filterSchoolsAsync`**：`src/utils/volunteerUtils.ts:1242` 起整个函数体不得修改（其内部 1290-1294、1383-1388 的 `isSubjectMatch` 调用点只允许"调用不变"，不允许改传参或合并判断）。
- **不碰一次性采集/调试产物**：根目录 `import_*.py`、`fast_import.py`、`simple_import.py`、`smart_import.py`、`hainan_data_batch_*.sql`、`debug_*.png`、`debug_page.html`、`test_page.html`、`edge_profile/`、`scripts/`、`data/`（Python 侧）一律不改；本批不新增/修改任何 `.sql`。
- **不碰 Supabase 侧**：不新增表、不改 RLS、不改索引、不使用 `service_role`。
- 依赖与工具链不变：Node.js 22、`npm ci`、React 18 / TS 5.8 / Vite 6 / Vitest 4。

### 0.4 验收门禁

一个步骤（= 一个 commit）只有在下列全部通过时才允许进入下一步：

1. `npm run test`：既有 2 个测试文件（`src/utils/dataUtils.test.ts`、`src/utils/volunteerUtils.test.ts`）全绿，且本批新增测试全绿；
2. `npm run build`（`tsc -b && vite build`）通过；
3. `npm run lint` 无新增 error/warning；
4. 该步骤的「手工回归路径」（见各节）至少走完**受影响**的最小路径；
5. diff 中不出现 `0.5` / `0.3` / `0.2` 权重、`chong` / `wen` / `bao` 阈值、`>= 30` 等概率分档常量的任何改动。

---

## 1. 共通前置（三项都依赖，必须先做）

### 1.1 环境与基线

```bash
node -v            # 期望 v22.x
npm ci
npm run test       # 记录基线：通过/失败用例数与耗时
npm run build
npm run lint
```

基线若不绿，先停止本批，单独修复基线（不并入本批 PR），否则无法判断回归来源。

### 1.2 「先冻结行为，再搬家」

对每一项，先补**特征测试（characterization test）**，用当前实现跑通并提交，再开始搬家。搬家后这些测试**一个字都不许改**，仍然通过即为「行为未变」的证据。

- 项①：`src/data/universityLevels.test.ts`、`src/data/universityWebsites.test.ts`（锁 level / nature / 官网结果表）
- 项②：`src/utils/subjectUtils.test.ts` 中先写成"从 `dataUtils` 导入"的版本，搬家后再改为"从 `subjectUtils` 导入"（仅改 import 行）
- 项③：`src/services/*.pageTrace.test.ts`（mock Supabase 链式查询，锁「请求次数 + 每页 from/to 参数」）

### 1.3 手工回归的两套运行模式

| 模式 | 启动条件 | 用途 |
| --- | --- | --- |
| 本地静态数据模式 | 不配置 `VITE_SUPABASE_URL` / `VITE_SUPABASE_ANON_KEY`（`src/lib/supabase.ts` 中 `supabase = null`，各 service 直接返回 `[]`，应用回退到 `src/data/schoolData.ts`） | 主力手工回归，无需网络与凭据 |
| Supabase 只读模式 | 配置上述两个变量（**禁止**使用 `service_role`） | 验证分页循环的真实请求行为与专业组聚合结果 |

两套模式的回归路径见各节 2.6 / 3.6 / 4.6。

### 1.4 提交与回滚约定

- 每步一个 commit，信息格式：`refactor(batch1-①②③-stepN): 说明`。
- 每个 commit 独立可构建、可测试，**不产生悬空 import**（步骤设计为"先建新文件 → 再切调用方 → 最后删本地副本"）。
- 单步回滚：`git revert --no-edit <sha>`；文件级回滚：`git checkout <sha>~1 -- <path1> <path2>`。
- 本批无数据库变更、无运行时状态迁移，回滚后无需清缓存；浏览器侧只需硬刷新（本应用无 Service Worker）。

---

## 2. 项①：学校名归一逻辑收敛

### 2.1 现状定位（文件与行号）

同一段"去掉纯数字括号后缀（半角 `(...)` 与全角 `（...）`）+ `trim()`"被复制了 **4 份**：

| # | 位置 | 形态 | 名称 | 对外可见 |
| --- | --- | --- | --- | --- |
| 1 | `src/utils/volunteerUtils.ts:15-18` | 导出函数 | `extractSchoolNameKey` | 是（`HomePage.tsx:12` 直接 import） |
| 2 | `src/utils/supabaseDataLoader.ts:8-11` | 模块内私有函数 | `extractSchoolNameKey` | 否 |
| 3 | `src/data/universityWebsites.ts:195`（函数 194-208） | 函数体内联一行 | —（`getUniversityWebsite`） | 间接 |
| 4 | `src/data/universityLevels.ts:163-169` | 模块内私有函数 | `extractBaseName` | 间接（`getUniversityLevel:182`、`getUniversityNature:348` 调用） |

四处实现字面量完全一致：

```ts
schoolName.replace(/\(\d+\)/g, '').replace(/（\d+）/g, '').trim()
```

（#4 为 `replace` 后单独 `.trim()` 再返回，等价。）

各处的下游调用点：

- #1 `extractSchoolNameKey` 的调用点：`volunteerUtils.ts:449、459、469`（`pickSpread` 同校限额）、`832`、`902`（专业有效性 → 院校过滤）、`1078`；`HomePage.tsx:273、278`（首页"可填报院校"计数）。
- #2 的调用点：`supabaseDataLoader.ts:36`（专业组唯一键）、`74`（聚合键）。
- 附带冗余：`src/utils/supabaseDataLoader.ts:15-17` 的 `getSchoolLevel` 只是 `getUniversityLevel` 的一行转发（调用点 `:88`）。

**不能与上述 4 处合并的"近亲"**：`src/utils/volunteerUtils.ts:1173-1176` 的 `extractSchoolName`，语义不同：

```ts
const match = schoolName.match(/^(.+?)(?:\(\d+\))?$/);   // 只剥"结尾"的数字括号
```

对比：`"某某(01)分校(02)"` → `extractSchoolNameKey` = `"某某分校"`；`extractSchoolName` = `"某某(01)分校"`。二者只在"数字括号出现在中间"时分叉。**本批不合并**（见 2.8）。

### 2.2 问题与目标结构

**问题**

1. 4 份拷贝，任何一处调整（例如未来支持全角空格、`(01)` 与 `(1)` 之外的写法）都要改 4 个文件，漏改即产生"同一学校被判成两所"的键不一致，直接影响去重、同校限额、专业匹配与层次/性质判定。
2. 归一规则与业务判断混在一起：`universityLevels.ts` / `universityWebsites.ts` 属于"数据字典"，却在内部各写一份文本处理规则。

**目标结构**

新增 `src/utils/schoolNameUtils.ts`（零依赖、零副作用、纯字符串函数）：

```ts
/**
 * 院校名归一：去掉纯数字括号后缀（半角/全角），并去除首尾空白。
 * 与改造前 4 处实现逐字符等价，请勿在此处新增其他清洗规则。
 */
export function normalizeSchoolName(schoolName: string): string {
  return schoolName.replace(/\(\d+\)/g, '').replace(/（\d+）/g, '').trim();
}
```

改造后：

- `volunteerUtils.ts` 保留**同名导出**（`export { normalizeSchoolName as extractSchoolNameKey }`），`HomePage.tsx` 无需改动，公共 API 不变；
- `supabaseDataLoader.ts` 删除本地副本，改为 import；
- `universityLevels.ts` 的 `extractBaseName` 删除，直接调用 `normalizeSchoolName`；
- `universityWebsites.ts` 的 `getUniversityWebsite` 内联表达式改为调用 `normalizeSchoolName`，其余模糊匹配逻辑（`includes` 双向匹配）一字不动。

> 目录方向说明：`src/data/universityLevels.ts` / `universityWebsites.ts` 将新增一条 `data → utils` 的 import 边。`schoolNameUtils.ts` 不 import 任何模块，因此不构成环。若团队不接受该方向，等价替代是把文件放 `src/lib/schoolName.ts`（同样零依赖，`src/lib` 当前不被 `data/` 依赖，仍无环）。

### 2.3 分步改造顺序

| 步骤 | 动作 | 产出 |
| --- | --- | --- |
| ①-0 | **先加特征测试**：`src/data/universityLevels.test.ts`、`src/data/universityWebsites.test.ts`，用现有实现跑绿并提交 | 行为基线 |
| ①-1 | 新增 `src/utils/schoolNameUtils.ts` + `src/utils/schoolNameUtils.test.ts`；**不改任何调用方** | 新文件仅为新增，零影响 |
| ①-2 | `volunteerUtils.ts`：删除本地 `extractSchoolNameKey` 实现，改为 `import { normalizeSchoolName as extractSchoolNameKey }` + 保留原导出名 | 公共 API 不变 |
| ①-3 | `supabaseDataLoader.ts`：删除本地副本，改为 import（调用点 36/74 不变） | 单文件 |
| ①-4 | `supabaseDataLoader.ts`：删除 `getSchoolLevel` 包装（15-17），`:88` 直接调用 `getUniversityLevel` | 纯清理，可单独回滚 |
| ①-5 | `universityLevels.ts`：`extractBaseName` 改为 `normalizeSchoolName`（或删除并改两处调用点） | 数据字典去重 |
| ①-6 | `universityWebsites.ts`：`:195` 内联表达式改为 `normalizeSchoolName(schoolName)` | 数据字典去重 |

①-2 ~ ①-6 每一步都是"旧实现 ≡ 新实现"，因此每步提交都能独立通过测试；建议按上表顺序串行，便于 bisect。

### 2.4 每步影响面（涉及文件与调用方）

| 步骤 | 涉及文件 | 受影响调用方 | 影响面判断 |
| --- | --- | --- | --- |
| ①-1 | 新增 `src/utils/schoolNameUtils.ts(.test.ts)` | 无 | 零运行时影响（未被 import，tree-shake 后不进包） |
| ①-2 | `src/utils/volunteerUtils.ts` | `pickSpread`（同校限额）、`filterSchoolsWithMajors` 内的专业-院校匹配、`filterSchoolsAsync:1285` 附近的 `extractSchoolName`（**不改**）、`HomePage.tsx:273/278` | 键值字符串必须逐字符一致；不一致会导致去重/限额/匹配结果变化 |
| ①-3 | `src/utils/supabaseDataLoader.ts` | `loadSchoolDataFromSupabase` 的专业组聚合键；进而影响 `filterSchools*` 的全部院校集合 | 同上；此键还决定"同校多组"是否被错误合并 |
| ①-4 | `src/utils/supabaseDataLoader.ts` | 同上（层次字段 `level`） | 输出值不变（原函数就是直接转发） |
| ①-5 | `src/data/universityLevels.ts` | `getUniversityLevel`（`supabaseDataLoader:88`、其它页面/工具）、`getUniversityNature`（`supabaseDataLoader:89`） | 层次/性质标签必须不变；`getUniversityNature` 里对**原始名**做的 `includes` 判断（358-377）不经过归一，保持不变 |
| ①-6 | `src/data/universityWebsites.ts` | `getUniversityWebsite`（`volunteerUtils:1136` → 结果页"官网"链接） | 链接命中率与模糊匹配结果必须不变 |

**明确不在影响面内**：`filterSchoolsAsync`（1242 起）函数体、所有概率/分档函数、Supabase 表结构与查询、`schoolData.ts` 静态数据。

### 2.5 回滚点（如何单步回退）

| 回滚目标 | 命令 | 说明 |
| --- | --- | --- |
| 撤销 ①-6 | `git revert --no-edit <①-6 sha>` | 恢复内联表达式 |
| 撤销 ①-5 | `git revert --no-edit <①-5 sha>` | 恢复 `extractBaseName` |
| 撤销 ①-4 | `git revert --no-edit <①-4 sha>` | 恢复 `getSchoolLevel` 包装 |
| 撤销 ①-3 | `git revert --no-edit <①-3 sha>` | 恢复 `supabaseDataLoader` 本地副本 |
| 撤销 ①-2 | `git revert --no-edit <①-2 sha>` | 恢复 `volunteerUtils` 本地实现（导出名始终存在，`HomePage` 不受影响） |
| 撤销 ①-1 | `git revert --no-edit <①-1 sha>` | 删除新文件；此时必须已回滚 ①-2~①-6，否则产生悬空 import（故回滚顺序与提交顺序相反） |
| 整项回滚 | `git revert --no-edit <①-0>..<①-6>` | 特征测试可保留（测试本身是资产） |

回滚无数据副作用：不涉及数据库、localStorage 结构、缓存键。

### 2.6 回归验证清单

**Vitest 新增/补充**

`src/utils/schoolNameUtils.test.ts`

| 用例 | 输入 | 期望 |
| --- | --- | --- |
| 半角数字后缀 | `清华大学(03)` | `清华大学` |
| 全角数字后缀 | `清华大学（03）` | `清华大学` |
| 多个数字括号 | `中国地质大学(武汉)(03)` | `中国地质大学(武汉)` |
| 非数字括号保留 | `中国地质大学(武汉)` | `中国地质大学(武汉)` |
| 中间数字括号（锁定现有语义） | `某某(01)分校(02)` | `某某分校` |
| 首尾空白 | `"  海南大学(80)  "` | `海南大学` |
| 空串 / 无后缀 / 幂等 | `''`、`海南大学`、`normalize(normalize(x))` | `''`、`海南大学`、与原值相同 |
| 两位以上组号 | `海南大学(100)` | `海南大学` |

`src/data/universityLevels.test.ts`（①-0 先写，搬家后不改）

- 约 30 个代表院校 → `getUniversityLevel` 快照：985（`清华大学(03)`）、211（`中国地质大学(武汉)(03)`）、双一流、普通本科、分校区（`北京大学医学部`）、合作办学名（`XX大学(中外合作办学)`）。
- `getUniversityNature` 快照：公办 / 民办（`三亚学院`）/ 中外合作办学（含 `NATURE_INDICATORS` 命中）/ "大学+学院"民办启发式（364-371）。

`src/data/universityWebsites.test.ts`（①-0 先写）

- 精确命中（`海南大学` → `https://www.hainanu.edu.cn` 一类现有值）；
- 模糊命中（`北京大学医学部`、`中国地质大学(武汉)(03)`）；
- 未命中 → `null`；
- **空串**：现有实现因 `name.includes('')` 恒真而返回"字典第一个网址"——**这是既有缺陷，本批锁死现状**（测试注释注明"待单独 issue 修复"），不在本批改。

**手工回归路径（除 `npm run test/build/lint` 之外）**

1. **本地静态模式主链路**：`npm run dev` → 海南 / 700 分 / 物化生 → 记录首页「可填报院校：N 所」→ 生成方案 → 记录冲/稳/保条数与前 10 条院校名 → 结果页展开 2 条，核对"选科要求""院校层次""院校性质""官网"。
   - 判定：N、条数、前 10 条、层次/性质标签与改造前**逐字一致**；官网链接可点击且域名正确。
2. **同校多组去重**：结果页确认同一院校最多 2 个专业组（`pickSpread` 同校限额生效），改造前后条数与组合一致。
3. **专业偏好分支**：勾选 1 个专业 + 排除 1 个专业 → 生成方案 → 院校集合与改造前一致（覆盖 `extractSchoolNameKey` 在 832/902 的匹配）。
4. **Excel 导入**：使用 `test_page.html` 之外的正常 CSV/XLSX（**不得修改仓库内 `test_page.html`**）走"上传成绩表" → 校验解析后的院校与方案正常。
5. **跨省切换**：海南 ↔ 天津 各生成一次，确认层次/性质判定不受"归一后重名"影响。
6. **静态构建产物**：`npm run build && npm run preview`，在 `/HNGK2026/` 基路径下走一次主链路（确认无新增打包告警、无白屏）。
7. **Supabase 只读模式（若环境可用）**：控制台过滤 `[DEBUG]`，记录"admission_scores表加载了 M 个院校专业组""合并后共有 K 个院校专业组""剔除X年未招生专业组: D 个"，与改造前同数据集对比，M/K/D 必须相同。

### 2.7 风险与前置依赖

| 风险 | 说明 | 缓解 |
| --- | --- | --- |
| 归一实现"看起来相同"实则不同 | 例如把 `.trim()` 提前/去掉、把 `\d+` 写成 `\d{1,3}`、漏掉全角括号 | ①-1 的等价测试 + `git diff --color-moved` 审查；函数体逐字符比对 |
| 公共 API 破坏 | `HomePage.tsx` 从 `volunteerUtils` 导入 `extractSchoolNameKey` | 保留同名 re-export，不改 HomePage（本批 0 处 HomePage 改动） |
| `data → utils` 依赖方向 | 新增依赖边 | 新模块零 import，无环；团队否决则放 `src/lib/` |
| 同名函数混淆 | `extractSchoolName` 与 `extractSchoolNameKey` 名字近似、语义不同 | 本批**只搬不合并**；在 `schoolNameUtils.ts` 注释中写明两者差异，后续单独评估 |
| 归一后 URL 模糊匹配面扩大/收缩 | `getUniversityWebsite` 用双向 `includes`，任何归一差异都可能改变命中 | ①-6 只替换那一行表达式，不调整匹配策略 |
| 依赖 | 基线三条命令全绿；①-0 特征测试先落地 | 见 1.1 / 1.2 |

### 2.8 本项「非纯搬运」判定

- ✅ 4 处 `replace(...).trim()` 的收敛：**是纯搬运**（字面量完全相同）。
- ❌ 合并 `extractSchoolName`（`volunteerUtils.ts:1173`）：**会改变行为**（中间数字括号处理不同，如 `"某某(01)分校(02)"`）。**单独标注，建议拆出本批**，另立 issue 评估数据里是否真实存在该形态，再决定统一到哪一种语义。
- ❌ 顺手修 `getUniversityWebsite('')` 返回首个网址：**会改变行为**，拆出本批。

---

## 3. 项②：选科相关逻辑收敛

### 3.1 现状定位（文件与行号）

**A. 科目编码表与解析函数全部挤在 `src/utils/dataUtils.ts`**

| 位置 | 内容 | 备注 |
| --- | --- | --- |
| `33-41` | `SUBJECT_NAMES`（1-7 编码 → 名称，4=政治） | 导出 |
| `43-50` | `SUBJECT_NAMES_ALT`（4-9 编码 → 名称，7=思想政治） | 导出 |
| `52-59` | `SUBJECT_LIST`（UI 选项 + icon/color） | 导出，`HomePage` 使用 |
| `61-90` | `parseSubjectRequirement(code: number): string` | 导出，`ResultPage:220` 使用 |
| `92-106` | `SUBJECT_NAME_TO_CODE`（名称 → 1-6 编码） | 模块私有 |
| `108-121` | `SUBJECT_NAME_TO_CODE_ALT`（名称 → 4-9 编码） | 模块私有 |
| `123-217` | `parseSubjectRequirementFromString`（字符串 → codes + type） | 模块私有，本项核心 |
| `141-143` | 内联 `ALT_TO_UI` 映射 `4→1,5→2,6→3,7→4,8→5,9→6` | **重复 #1** |
| `196-211` | 同上一份映射再写一遍（`mapping`），外加 `hasHighDigits && !hasLowDigits` 启发式 | **重复 #2** |
| `219-250` | `isSubjectMatch(selected, requirement: string\|number)`（支持 `\|` 多组） | 导出，**8 个调用点**（`HomePage` 2 / `volunteerUtils` 5 / `majorRecommender` 1） |
| `252-276` | `isSubjectMatchExtended` | 导出，**全仓无调用方** |
| `279-282` | `extractSubjectCodes(requirement): string[]` | 导出，仅 `supabaseDataLoader` 使用 |
| `284-307` | `SUBJECT_REQUIREMENTS`（数字码 → 文案大表） | 导出，**全仓无调用方** |
| `538-550` | `getSubjectCategory(subject): '物理类'\|'历史类'` | 模块私有，`fetchRankInfo:776` 使用 |
| `552-571` | `getSubjectCategoryNames(subject): string[]`（4-9 → 名称，又一份科目名表） | 模块私有，`fetchRankInfo:784` 使用 |

**B. 选科"字符串 → 数字码"转换寄生在数据加载器里**

- `src/utils/supabaseDataLoader.ts:151-159` `parseSubjectRequirementToCode(requirement: string | null): number`
  - 逻辑：`extractSubjectCodes` → 降序排序 → `join('')` → `parseInt`（`'物+化(2科必选)'` → `['1','2']` → `21`）。
  - 唯一调用点：`supabaseDataLoader.ts:113`（写 `SchoolScore.subject`）。
  - 依赖：`supabaseDataLoader.ts:3` 从 `dataUtils` 导入 `extractSubjectCodes`。

**C. 选科调用点分散（只读消费，本批不改判断逻辑）**

| 位置 | 用法 |
| --- | --- |
| `HomePage.tsx:215` | `isSubjectMatch(selectedSubjects, s.subject_requirement ?? s.subject)`（首页可填报计数预筛） |
| `HomePage.tsx:250` | `isSubjectMatch(selectedSubjects, major.subject_requirement)`（专业预筛） |
| `volunteerUtils.ts:698-734` | `validateSubjectMatch`（院校级：先看 `subject_requirement` 真值，再退 `subject`，缺失给 warning） |
| `volunteerUtils.ts:809-813`、`1290-1294`、`1383-1388` | 专业级 `isSubjectMatch` |
| `majorRecommender.ts:228-231` | 专业级 `isSubjectMatch`（`subject_requirement \|\| ''`） |
| `ResultPage.tsx:220` | `parseSubjectRequirement(subject)` 展示 |
| `MajorScorePage.tsx:59` | 硬编码筛选文案数组 `['', '不限', '物理必选', '物+化(2科必选)', '必选物理']`（UI 文案，非逻辑） |

**D. 页面里重复的"科目码 → 名称"拼接（5 处，同一表达式）**

`HomePage.tsx:317、346、723、1083、1672`：

```ts
selectedSubjects.map(c => SUBJECT_LIST.find(s => s.code === c)?.name)
```

- 317/346 后续接 `.filter(Boolean)`；
- 723/1083/1672 后续接 `.join('、')`。

### 3.2 问题与目标结构

**问题**

1. 科目存在**两套编码**（UI 1-6 与招生计划 4-9），转换映射被内联复制 2 次（141-143、203），名称表另有 2 份（`SUBJECT_NAMES_ALT`、`getSubjectCategoryNames` 内的 `subjectMap`），共 4 处"4→物理/5→化学/6→生物/7→思想政治/8→历史/9→地理"的字面量。
2. "字符串选科要求 → 数字码"的业务转换写在 `supabaseDataLoader`（数据访问层）里，与 `dataUtils` 的解析器分离，改一处编码规则要跨层协调。
3. 展示层反复手写"科目码 → 名称"，同一表达式 5 份。

**目标结构**

新增 `src/utils/subjectUtils.ts`，作为**唯一**科目语义出口：

```
subjectUtils.ts
├─ 编码表：SUBJECT_NAMES / SUBJECT_NAMES_ALT / SUBJECT_NAME_TO_CODE / SUBJECT_NAME_TO_CODE_ALT
├─ 编码转换：ALT_TO_UI_CODES（唯一一份 4-9 → 1-6 映射常量）
├─ 解析：parseSubjectRequirement(code) / parseSubjectRequirementFromString(req) / extractSubjectCodes(req)
├─ 判定：isSubjectMatch / isSubjectMatchExtended（原样搬迁，不合并）
├─ 归类：getSubjectCategory / getSubjectCategoryNames
├─ 转换：subjectRequirementToCode(req)          ← 由 supabaseDataLoader 迁入并导出
└─ 展示：getSubjectNames(codes)                  ← 新增，等价于 HomePage 那 5 处内联表达式
```

`src/utils/dataUtils.ts` 变为**兼容出口**：

```ts
export {
  SUBJECT_NAMES, SUBJECT_NAMES_ALT, SUBJECT_LIST,
  parseSubjectRequirement, isSubjectMatch, isSubjectMatchExtended,
  extractSubjectCodes, SUBJECT_REQUIREMENTS,
} from './subjectUtils';
```

（`SUBJECT_LIST` 含 icon/color 属 UI 元数据，可留在 `dataUtils`；两种放法都可，**建议一并搬走**，让 `dataUtils` 只剩分数线/档位/专业类别等非科目逻辑。若担心 `dataUtils → subjectUtils` 再 `subjectUtils → dataUtils` 成环，明确规定：**`subjectUtils` 不得 import `dataUtils`**。）

`supabaseDataLoader.ts`：删除本地 `parseSubjectRequirementToCode`，改为 `import { subjectRequirementToCode } from './subjectUtils'`（`:113` 调用改名）。

`HomePage.tsx`：5 处内联表达式替换为 `getSubjectNames(selectedSubjects)`，返回类型保持 `(string | undefined)[]`，调用点的 `.filter(Boolean)` / `.join('、')` **原样保留**（这样即便出现未知 code，输出也与现在逐字符一致）。

### 3.3 分步改造顺序

| 步骤 | 动作 | 说明 |
| --- | --- | --- |
| ②-0 | 先补特征测试：`src/utils/subjectUtils.test.ts` 初版**从 `dataUtils` 导入**现有函数，锁定 `parseSubjectRequirement` / `isSubjectMatch` / `extractSubjectCodes` 输出 | 行为基线；`dataUtils.test.ts` 现有 24 行用例保持不动 |
| ②-1 | **单一提交内**完成"搬家 + 建出口"：新建 `subjectUtils.ts`（搬 A 段全部表与函数 + `getSubjectCategory*`），`dataUtils.ts` 改为 re-export，并**同步把测试的 import 改为 `subjectUtils`** | 不产生中间态重复；diff 靠 `--color-moved` 审 |
| ②-2 | 删除 `parseSubjectRequirementFromString` 内两处内联映射（141-143、196-211 段），统一引用 `ALT_TO_UI_CODES` 常量 | 纯常量替换；`196-211` 的 `hasHighDigits && !hasLowDigits` 分支**必须保留** |
| ②-3 | `subjectRequirementToCode` 迁入 `subjectUtils` 并导出；`supabaseDataLoader.ts` 删除本地实现、改 import（`:113` 改调用名） | 函数体三行原样搬运 |
| ②-4 | `HomePage.tsx` 5 处内联拼接改为 `getSubjectNames`（317/346/723/1083/1672） | 逐点替换，可再拆 2 个 commit（逻辑 3 处 + 展示 2 处） |
| ②-5（可选，建议另开 PR） | 删除全仓无调用方的 `SUBJECT_REQUIREMENTS`（284-307）与 `isSubjectMatchExtended`（252-276） | 先 `grep -rn` 复核（含 `scripts/`、`tests/`）再删；属"删死代码"，与"搬运"性质不同 |

②-1 是最重的一步，其余均为增量小步。

### 3.4 每步影响面（涉及文件与调用方）

| 步骤 | 涉及文件 | 受影响调用方 | 影响面判断 |
| --- | --- | --- | --- |
| ②-1 | 新增 `subjectUtils.ts`；改 `dataUtils.ts`（改 re-export） | 所有从 `dataUtils` 导入科目能力的文件：`HomePage.tsx:13`、`ResultPage.tsx:11`、`volunteerUtils.ts:3`、`majorRecommender.ts:4`、`supabaseDataLoader.ts:3`（这些**不需要改**，靠 re-export 兼容） | 公共 API 名称与签名不变；输出字符串必须逐字符一致 |
| ②-2 | `subjectUtils.ts` 内部 | 全部科目判定路径（院校筛选、专业筛选、位次查询） | 映射值完全相同；风险仅在"写成同一常量时抄错"，靠特征测试兜底 |
| ②-3 | `supabaseDataLoader.ts`、`subjectUtils.ts` | `loadSchoolDataFromSupabase` → 专业组 `subject` 字段 → `validateSubjectMatch` 第二分支（`volunteerUtils:714`）与 `ResultPage` 展示文案 | `subject` 数值（如 21 / 54）必须不变，否则院校筛选与"选科要求"文案变化 |
| ②-4 | `HomePage.tsx` | 首页选科校验文案、已选科目展示、"当前选科"提示 | UI 文案必须逐字一致；注意 3+1+2（天津）分支的计数逻辑依赖 `filter(Boolean)` 结果 |
| ②-5 | `subjectUtils.ts` / `dataUtils.ts` | 无调用方 | 仅删导出；`npm run build` 不应新增 unused 警告（`noUnusedLocals: false`） |

**明确不在影响面内**：`filterSchoolsAsync`（1242 起）函数体、`validateSubjectMatch` 判断逻辑（只换依赖来源，不改函数体）、`majorRecommender` 的 `isSubjectMatch` 调用、`MajorScorePage` 硬编码筛选项、任何概率/阈值。

### 3.5 回滚点（如何单步回退）

| 回滚目标 | 命令 | 说明 |
| --- | --- | --- |
| 撤销 ②-5 | `git revert --no-edit <②-5 sha>` | 恢复两个未使用导出 |
| 撤销 ②-4 | `git revert --no-edit <②-4 sha>` | 恢复 5 处内联表达式（若拆了 2 个 commit 则逐个 revert） |
| 撤销 ②-3 | `git revert --no-edit <②-3 sha>` | `parseSubjectRequirementToCode` 回到 loader |
| 撤销 ②-2 | `git revert --no-edit <②-2 sha>` | 恢复两处内联映射（行为不变，仅回退可读性改进） |
| 撤销 ②-1 | `git revert --no-edit <②-1 sha>` | 科目能力回到 `dataUtils`，删除 `subjectUtils.ts`；必须与 ②-2/②-3 一起回滚或先回滚后两者（②-2/②-3 依赖新文件） |
| 整项回滚 | `git revert --no-edit <②-0>..<②-5>` | 特征测试保留为资产 |

### 3.6 回归验证清单

**Vitest 新增/补充（`src/utils/subjectUtils.test.ts`）**

| 用例 | 输入 | 期望（与现状一致） |
| --- | --- | --- |
| 数字码 → 文案 | `0 / 4 / 9 / 45 / 54 / 456 / 654` | `不限 / 物理 / 地理 / 物理+化学(选一门即可) / 化学+物理(均须选考) / 物理+化学+生物(选一门即可) / 生物+化学+物理(均须选考)`（等价于 `dataUtils.test.ts` 现有断言） |
| 文案 → codes | `'物+化(2科必选)'` | `['1','2']`，type `all` |
| 文案 → codes | `'史+政(2科必选)'` | `['5','4']`，type `all` |
| 数字串 → codes（4-9 编码） | `'54'` | `['2','1']`，type `all`（锁住"不能被误解为历史+政治"） |
| 数字串 → codes | `'45'` | `['1','2']`，type `any` |
| 不限 | `'不限'`、`'0'`、`''` | `[]` |
| `isSubjectMatch` 空选科 | 选 `[]` | `true`（不筛选） |
| `subjectRequirementToCode` | `null`、`''`、`'不限'` | `0` |
| `subjectRequirementToCode` | `'物+化(2科必选)'` | `21` |
| `subjectRequirementToCode` | `'史+政(2科必选)'` | `54` |
| `subjectRequirementToCode` 不变量 | 任意 6 组 fixture | `parseInt([...extractSubjectCodes(r)].sort(desc).join('')) \|\| 0` 恒等（证明"只是搬家"） |
| `getSubjectCategory` | `54`、`87`、`0` | `物理类`、`历史类`、`历史类`（末位兜底） |
| `getSubjectCategoryNames` | `654` | `['生物','化学','物理']`（顺序按输入数位，勿去重排序） |
| `getSubjectNames` | `['1','3','9']`、`[]`、`['99']` | `['物理','生物',undefined]`、`[]`、`[undefined]`（保证未知 code 语义与内联表达式一致） |

补充：

- 多组要求（字符串内以 `|` 分隔，任一组命中即通过）：`isSubjectMatch(['2'], '物' + '|' + '化')` → `true`；两组都不命中 → `false`。改造前后必须一致。
- `src/utils/dataUtils.test.ts` **保持原样不改**——它同时验证 re-export 出口仍然可用（若 ②-1 破坏出口，该文件会直接编译失败）。
- `src/utils/volunteerUtils.test.ts` 保持原样：其中 `subject: 54`、`subject_requirement: '物+化(2科必选)'` 的用例事实上覆盖了搬家后的院校筛选路径。

**手工回归路径**

1. **3+3 选科校验（海南）**：`npm run dev` → 不选/选 1 门/选满 3 门 → 校验提示文案逐字对比（"请选择 3 门选考科目"等）；选满后「可填报院校：N 所」与改造前一致。
2. **3+1+2 选科校验（天津）**：切换地区 → 首选科目选 2 门 → 提示"首选科目只能选择 1 门"；再选科目 1 门 → 提示"再选科目还需要选择 1 门"（覆盖 `HomePage.tsx:317/346` 的计数分支）。
3. **选科要求展示**：结果页 `ResultPage.tsx:220` 的"选科要求"列，对同一专业组（如 `物+化(2科必选)` / `不限` / 数字码组）文案与改造前一致。
4. **选科过滤一致性（关键）**：固定"海南 / 650 分 / 物化生"，记录生成方案中院校 code 列表；切换为"史政地"再生成，记录列表；改造前后两次 diff 必须为空。再对天津重复一次。
5. **专业筛选联动**：勾选专业 A + 排除专业 B，观察方案院校集合（覆盖 `HomePage.tsx:250` 与 `volunteerUtils:809-813`）。
6. **位次/一分一段**：首页输入分数后查看"位次/超过百分比"（`fetchRankInfo` 用到 `getSubjectCategory` / `getSubjectCategoryNames`），改造前后数值一致；`subject` 传 54 与 654 各试一次。
7. **专业分数线页**：选科要求下拉（`不限 / 物理必选 / 物+化(2科必选) / 必选物理`）各筛一次，行数与改造前一致（该项筛选用 `ilike` 匹配原始文案，本批不动）。
8. **Supabase 只读模式（若可用）**：控制台核对某专业组详情里 `subject` 派生值未变——间接方式：结果页同一专业组的"选科要求"文案与改造前一致（`subject` 参与 `validateSubjectMatch` 第二分支）。

### 3.7 风险与前置依赖

| 风险 | 说明 | 缓解 |
| --- | --- | --- |
| 编码表"看起来能合并" | `SUBJECT_NAMES`(4=政治) 与 `SUBJECT_NAMES_ALT`(4=物理) **同键不同义**；`parseSubjectRequirement` 的 `getName` 靠"4-9 先查 ALT"才得出 `4 → 物理` | 本批**禁止**合并两表、禁止改 `getName` 回退顺序；只搬不改 |
| 重复映射去重时抄错 | `ALT_TO_UI_CODES` 6 个键值 | ②-2 只替换字面量，配套 `'54'` / `'45'` 断言 |
| 误删 4-9 启发式 | `196-211` 的 `hasHighDigits && !hasLowDigits` 是防止 `54` 被当成"历史+政治"的关键 | 明确列入"禁止修改行”，diff review 单独检查该分支 |
| `subjectUtils` ↔ `dataUtils` 循环依赖 | 若 `subjectUtils` 反向 import `dataUtils` | 硬性规定：`subjectUtils` 只依赖语言内置；`dataUtils` 单向依赖它 |
| 展示 helper 改变空值语义 | `filter(Boolean)` 与 `join` 对 `undefined` 的处理不同 | helper 返回 `(string\|undefined)[]`，调用点保持原有 `.filter/.join` |
| UI 元数据搬迁 | `SUBJECT_LIST` 含 icon/color，属 UI | 可留在 `dataUtils`；若搬走，`HomePage` 的 import 来源改由 re-export 兼容，无需改动 |
| 与项①文件重叠 | ①-3/①-4 与 ②-3 都改 `supabaseDataLoader.ts` | 串行合并（① 先合入，② 再 rebase），避免同一文件并行冲突 |
| 依赖 | 基线绿；②-0 特征测试先落地 | 见 1.1 / 1.2 |

### 3.8 本项「非纯搬运」判定

- ✅ A 段表/函数搬家 + re-export、映射字面量去重、`parseSubjectRequirementToCode` 迁移、`getSubjectNames` 提取：**纯搬运**。
- ❌ 合并 `SUBJECT_NAMES` 与 `SUBJECT_NAMES_ALT`、重写 `getName`：**会改变输出**（如 `parseSubjectRequirement(7)` 在两条路径下分别命中 `'思想政治'` 与 `'政治'`）。拆出本批。
- ❌ 统一 `HomePage:215`（`??` 回退）与 `validateSubjectMatch`（真值回退）：**会改变行为**——当 `subject_requirement === ''` 时，前者视为"不限"放行，后者退到数字码过滤。拆出本批，先在 issue 里确认数据中是否存在空串选科要求。
- ❌ 把 `isSubjectMatchExtended` 并入 `isSubjectMatch`：前者不支持 `|` 多组、后者支持，合并会改变语义。若要处理，只能"删死代码"，单独 PR。
- ❌ 修正 `getSubjectCategory` 的 `String.includes` 判定（对 `54` 靠特判兜底）：会改变位次归类。拆出本批。
- ❌ 合并 `MajorScorePage` 的 `fetchData` / `fetchAllData`：查询条件不同（一个有筛选、一个全量），合并即改行为。本批只抽分页循环（见项③）。

---

## 4. 项③：通用分页抽取复用

### 4.1 现状定位（文件与行号）

**9 段同构循环**，模式为：`while(true) { from = page*size; to = from+size-1; 取数; error→break; 空→break; push; 不满一页→break; page++ }`

| # | 位置 | 函数 | 页大小 | 排序 | 出错语义 | 日志 |
| --- | --- | --- | --- | --- | --- | --- |
| 1 | `src/services/admissionScoreService.ts:54-92` | `getByYear` | 500 | `score` desc | break，**返回已取部分** | 仅 error 日志 |
| 2 | `:94-134` | `getByProvince` | 500 | `id` | break，返回部分 | error（113）+ 每页（122）+ 结束（131） |
| 3 | `:136-176` | `getByProvinceAndYear` | 500 | `id` | break，返回部分 | error（156）+ 结束（173）；**唯一被运行时代码调用**（`supabaseDataLoader:57`） |
| 4 | `:196-240` | `getByScoreRange` | 500 | `score` desc，`.range` 在 `.gte/.lte` 之后、`.order` 之前 | break，返回部分 | 仅 error |
| 5 | `src/services/majorScoreService.ts:99-141` | `getByProvince` | 500 | `id` | break，返回部分 | error（119）+ 每页（128）+ 结束（137）；**被 2 处业务调用**（`volunteerUtils:798`、`HomePage:237`） |
| 6 | `:164-195` | `getByScoreRange` | 1000 | `min_score` desc | break，返回部分 | 仅 error |
| 7 | `:197-229` | `getByScoreRangeAndYear` | 1000 | `min_score` desc | break，返回部分 | 仅 error |
| 8 | `src/pages/MajorScorePage.tsx:69-131` | `fetchData`（带筛选） | 500 | `min_score` desc | **return，丢弃已取部分** | `console.error` + `setData([])` |
| 9 | `:133-181` | `fetchAllData`（全量） | 500 | `school_name, year desc, min_score desc` | **return，丢弃已取部分** | 同上 |

全部 9 段共享：页大小固定、`error` 即终止、空数组即终止、不满页即终止、无序列表用 `page * pageSize` 计算 `from/to`。

**运行时调用情况**（决定回归重点）：

- 真实被调用：#3（`getByProvinceAndYear`，投档线主链路）、#5（`major_scores` 全省拉取）、#8/#9（专业分数线页）；
- 目前**无业务调用方**（仅公共 API 暴露）：#1、#2、#4、#6、#7 —— 它们仍必须机械迁移，并由单元测试覆盖（不留"只改一半"的尾巴）。

### 4.2 问题与目标结构

**问题**

1. 同一循环 9 份，改一处（如页大小、终止条件、日志格式）要同步 9 处；漏改会导致"某接口截断 1000 行"这类隐蔽数据不全。
2. 各段对 error 的处理不一致（服务层保留部分数据、页面层整体丢弃），但代码上看不出这是**有意设计**，后续维护者容易"顺手统一"从而改行为。

**目标结构**

新增 `src/services/paginatedQuery.ts`（单一通用函数，**不抛错**，用返回值表达 error，以兼容两种既有语义）：

```ts
export interface PageSlice<T> {
  data: T[] | null;
  error: unknown;
}

export interface FetchAllPagesOptions<T> {
  pageSize: number;                                            // 必须显式传入，不设默认值，避免改变现有页大小
  fetchPage: (from: number, to: number) => PromiseLike<PageSlice<T>>;
  onPage?: (pageIndex: number, rows: T[], total: number) => void;  // 仅用于保留既有 DEBUG 日志
}

export interface FetchAllPagesResult<T> {
  rows: T[];
  error: unknown | null;   // 首个失败页的错误；成功后为 null
}

/**
 * 逐页拉取直到：出错 / 返回空 / 不满一页。
 * 语义与改造前的 9 段循环完全一致：出错时保留已成功页的数据，由调用方决定是返回部分数据还是整体丢弃。
 */
export async function fetchAllPages<T>(options: FetchAllPagesOptions<T>): Promise<FetchAllPagesResult<T>> {
  const { pageSize, fetchPage, onPage } = options;
  const rows: T[] = [];
  let page = 0;

  while (true) {
    const from = page * pageSize;
    const to = from + pageSize - 1;
    const { data, error } = await fetchPage(from, to);

    if (error) return { rows, error };
    if (!data || data.length === 0) return { rows, error: null };

    rows.push(...data);
    onPage?.(page, data, rows.length);

    if (data.length < pageSize) return { rows, error: null };
    page++;
  }
}
```

调用方改造范式（以 `admissionScoreService.getByProvinceAndYear` 为例，**查询链原样保留在 `fetchPage` 内**）：

```ts
async getByProvinceAndYear(province: string, year: number): Promise<AdmissionScore[]> {
  if (!supabase) return [];

  const { rows, error } = await fetchAllPages<AdmissionScore>({
    pageSize: 500,
    fetchPage: async (from, to) => {
      const { data, error } = await supabase
        .from(TABLES.ADMISSION_SCORES)
        .select('*')
        .eq('province', province)
        .eq('year', year)
        .order('id')
        .range(from, to);
      return { data, error };
    },
  });

  if (error) {
    if (import.meta.env.DEV) console.error(`获取${province}${year}年投档分数线失败:`, error);
  }

  // 注意：原实现在 error 分支 break 后仍会打印这行"完成"日志，
  // 因此这里不能 early-return，否则会少一条日志（行为差异）。
  if (import.meta.env.DEV) console.log(`[DEBUG][admissionScoreService] 获取${province}${year}年投档分数线完成，总记录数: ${rows.length}`);
  return rows;                 // 与原实现一致：出错时保留已取部分
}
```

> 迁移时必须逐处核对「error 分支之后还有没有代码」：`getByProvinceAndYear`（176 行前）与 `majorScoreService.getByProvince`（137 行前）都有"结束日志"，而 `getByYear`、`getByScoreRange` 等 error 后直接 `break` 出循环就 `return`，没有后续日志——两种形态都要按原样保留。

页面层（`MajorScorePage.fetchData`）用同一函数，但出错时按原逻辑整体丢弃：

```ts
const { rows, error } = await fetchAllPages<MajorScore>({ pageSize: 500, fetchPage: ... });
if (error) { console.error('查询失败:', error); setData([]); return; }
setData(rows);
```

带"每页日志"的两处（#2、#5）用 `onPage` 保留原日志行：

```ts
onPage: (page, pageRows, total) => {
  if (import.meta.env.DEV) console.log(`[DEBUG][admissionScoreService] 获取${province}数据 - 页面${page + 1}: ${pageRows.length}条, 累计${total}条`);
}
```

**为什么放在 `src/services/`**：只有 `services/` 与 `pages/MajorScorePage.tsx` 使用；不放 `utils/` 以免与"选科/学校名"两个纯函数模块混淆。若团队希望页面不直接依赖 services 内部实现，可改放 `src/lib/paginatedQuery.ts`（`lib/supabase.ts` 已在 `lib/`，页面已依赖 `lib/`）。

### 4.3 分步改造顺序

| 步骤 | 动作 | 说明 |
| --- | --- | --- |
| ③-0 | 先写 `src/services/paginationTrace.test.ts`：mock `src/lib/supabase`，为 #3、#5、#8、#9 记录（`.from` 表名、`.eq` 条件、`.order` 字段与方向、`.range(from,to)` 序列、返回值），先跑绿并**保存期望 trace** | 把"请求形态不变"变成可断言事实 |
| ③-1 | 新增 `src/services/paginatedQuery.ts` + `src/services/paginatedQuery.test.ts`；无调用方 | 纯新增 |
| ③-2 | 改 `admissionScoreService.ts` 4 个方法（#1-#4）为 `fetchAllPages`，保留各自 error 日志与 `onPage` 日志 | 单文件 |
| ③-3 | 改 `majorScoreService.ts` 3 个方法（#5-#7）；注意仍在 `cacheService.get(...)` 闭包**内部**调用 | 单文件，缓存语义不变 |
| ③-4 | 改 `MajorScorePage.tsx` 2 处（#8-#9），保留"出错即 `setData([])`" | 单文件，UI 行为不变 |
| ③-5（可选） | 删除 ③-0 的临时 trace 测试或降级为只断言"每页大小与页数" | 若团队认为 trace 测试过脆 |

### 4.4 每步影响面（涉及文件与调用方）

| 步骤 | 涉及文件 | 受影响调用方 | 影响面判断 |
| --- | --- | --- | --- |
| ③-1 | 新增 `paginatedQuery.ts(.test.ts)` | 无 | 零运行时影响 |
| ③-2 | `admissionScoreService.ts` | `getByProvinceAndYear` → `supabaseDataLoader.loadFromAdmissionScores` → `loadSchoolDataFromSupabase` → `filterSchools*` / 首页计数 | 请求次数、页大小、排序、过滤、聚合顺序必须不变；`admission_scores` 全量结果集必须完全一致 |
| ③-3 | `majorScoreService.ts` | `getByProvince` → `volunteerUtils:798`、`HomePage:237`；`getBySchoolAndProvince` 等**非分页方法不受影响** | 缓存键（`'getByProvince'` + `province`）与命中行为不变；返回数组顺序不变 |
| ③-4 | `MajorScorePage.tsx` | 专业分数线页：筛选查询 / "加载全部数据" | 页大小 500、排序字段顺序（`school_name` → `year` desc → `min_score` desc）不变；出错时清空列表行为不变 |

**明确不在影响面内**：`supabaseDataLoader` 的聚合/剔除逻辑（`loadFromAdmissionScores` 126-148）、`cacheService` 实现、`scoreDistributionService`（无分页循环）、任何 SQL / RLS。

### 4.5 回滚点（如何单步回退）

| 回滚目标 | 命令 | 说明 |
| --- | --- | --- |
| 撤销 ③-4 | `git revert --no-edit <③-4 sha>` | 页面恢复内联循环 |
| 撤销 ③-3 | `git revert --no-edit <③-3 sha>` | 专业服务恢复内联循环 |
| 撤销 ③-2 | `git revert --no-edit <③-2 sha>` | 投档服务恢复内联循环 |
| 撤销 ③-1 | `git revert --no-edit <③-1 sha>` | 删除新函数（须先回滚 ③-2~③-4） |
| 整项回滚 | `git revert --no-edit <③-0>..<③-4>` | trace 测试可保留 |

回滚无副作用：不涉及数据库、缓存持久化（`cacheService` 为内存缓存，刷新即失效）。

### 4.6 回归验证清单

**Vitest 新增**

`src/services/paginatedQuery.test.ts`（纯函数级，不 mock 网络）

| 用例 | 构造 | 期望 |
| --- | --- | --- |
| 单页不足 | `fetchPage` 第 1 次返回 3 条（pageSize 500） | `rows.length = 3`，请求 1 次，`error = null` |
| 恰好整页 | 每次返回 500 条，第 3 次返回 `[]` | 请求 3 次，`rows.length = 1000` |
| 首页空 | 第 1 次返回 `[]` | 请求 1 次，`rows = []` |
| `data = null` | 第 1 次返回 `{data: null, error: null}` | `rows = []`，不抛错 |
| 中途出错 | 第 1 页满 500，第 2 页返回 `{data: null, error: err}` | `rows.length = 500`，`error === err` |
| 首页即出错 | 第 1 次返回 error | `rows = []`，`error` 非空，请求 1 次 |
| from/to 序列 | pageSize 500 / 1000 | `(0,499),(500,999)` / `(0,999),(1000,1999)` |
| `onPage` 回调 | 3 页 | 调用 3 次，`total` 依次为 500/1000/1000 |
| 不设默认页大小 | 不传 `pageSize` | TypeScript 编译报错（防止"悄悄用 500"） |

`src/services/paginationTrace.test.ts`（③-0 冻结，改造后不改期望）

- `admissionScoreService.getByProvinceAndYear('海南', 2025)`：断言 `.range` 序列与 `.order('id')`、`.eq` 条件与改造前一致；返回 1200 条 fixture 时页数为 3。
- `majorScoreService.getByProvince('海南')`：断言仍在 `cacheService` 命名空间内（第二次调用不再发请求），页大小 500，DEBUG 日志行数与文案一致（可用 `vi.spyOn(console, 'log')` 断言包含 `页面1`、`页面2`）。
- `MajorScorePage` 两处：可用 `@testing-library/react` 渲染页面 + mock supabase，断言筛选请求条件与"出错清空"行为；若成本过高，退化为只断言 `fetchAllPages` 调用参数（页大小 500）。

**手工回归路径**

1. **专业分数线页（覆盖 #8/#9）**：`npm run dev` → `#/majorscore`（`App.tsx:67`，HashRouter 且位于 `ProtectedRoute` 内，需先登录）→
   - 空筛选 → 记录总行数（若库中记录超过 1000 行，应明显超过 1000，证明分页未被截断）；
   - 依次切换年份（2023/2024/2025）、批次、选科要求、省份，各记录行数；
   - 点击"加载全部数据"→ 记录行数与排序（学校名升序、同年份内分数降序）；
   - 断网/改错 Supabase URL 模拟出错 → 表格应为空且不白屏（对应 `setData([])` 语义）。
2. **投档线主链路（覆盖 #3）**：Supabase 只读模式下生成一次方案，控制台核对：
   - `admission_scores 2023/2024/2025/2026年原始记录数` 与改造前逐条相同；
   - `admission_scores聚合后专业组数`、`剔除X年未招生专业组: D 个，保留在招专业组: A 个` 与改造前相同；
   - 结果页院校 code 列表与改造前 diff 为空。
3. **专业全量拉取（覆盖 #5）**：勾选/排除专业后生成方案，控制台 `[DEBUG][majorScoreService] 获取海南数据 - 页面N: 500条, 累计...` 的**页数与累计数**与改造前一致；方案专业推荐结果一致。
4. **静态模式**：不配 Supabase 时所有 service 返回 `[]`，页面仍可用（回退静态数据）；确认无新增报错。
5. **构建产物**：`npm run build && npm run preview` 下重复 1、2 的最小路径。
6. **性能体感（定性）**：生成方案的总请求次数与总耗时量级不变（打开 Network 面板按 `admission_scores` / `major_scores` 过滤，请求条数与改造前相同）。

### 4.7 风险与前置依赖

| 风险 | 说明 | 缓解 |
| --- | --- | --- |
| 页大小被"统一"成 500 | #6/#7 现为 1000 | `pageSize` 必填且逐处保持：500/500/500/500/500/1000/1000/500/500 |
| 查询链顺序被改写 | #4 的 `.range` 在 `.gte/.lte` 之后、`.order` 之前；#8 先 `.range` 再 `.ilike/.eq/.order` | 要求把**整段原查询链**原样搬进 `fetchPage`，只把 `start/end` 换成入参 |
| error 语义被统一 | 服务层保留部分数据，页面层整体丢弃 | helper 返回 `{rows, error}` 而非抛错；调用方各自保留原有分支 |
| `onPage` 日志格式变化 | 两处 DEBUG 日志被 manual 回归依赖 | 日志文案逐字符复制，占位值来自 `(pageIndex, rows.length, total)` |
| 缓存被绕过 | `majorScoreService` 的分页在 `cacheService.get` 闭包内 | 迁移后 `fetchAllPages` 必须仍在闭包内部；trace 测试断言第二次调用零请求 |
| 顺手加 `maxPages` / 去重 / 重试 | 会改变极端数据下的行为 | 明确禁止；helper 内不加任何保护性分支 |
| 既有缺陷被"顺手修" | #1 用 `order('score')` 非唯一排序分页，理论上可能重复/漏行 | 本批**不修**，在 PR 描述中记录为已知问题，另开 issue |
| 与项①②的冲突 | `admissionScoreService` / `majorScoreService` 未被 ①② 修改，无冲突；但 ①②③ 都涉及 `src/utils` / `services` 目录 | 三项按 ①→③→② 串行合并，减少 rebase |
| 依赖 | 基线绿；mock `src/lib/supabase` 的链式 thenable 需与 PostgREST builder 形状一致 | ③-0 先跑通 trace 测试；若 mock 成本过高，则至少保留 `paginatedQuery.test.ts` 纯函数级覆盖 |

### 4.8 本项「非纯搬运」判定

- ✅ 9 段分页循环抽为 `fetchAllPages`：**是纯搬运**（循环骨架完全同构）。
- ❌ 合并 `MajorScorePage.fetchData` 与 `fetchAllData`：查询条件不同（筛选 vs 全量），合并即改行为。本批只抽循环，保留两个函数。
- ❌ 给 helper 增加"最大页数上限/空页重试/按 id 去重"：全部改变行为，拆出本批。
- ❌ 修正 #1 的非唯一排序分页潜在重复/漏行：改变结果集，拆出本批（需先与数据侧确认 `score` 并列规模）。

---

## 5. 非纯搬运项汇总（建议拆出本批）

| 编号 | 事项 | 为什么不是纯搬运 | 建议 |
| --- | --- | --- | --- |
| X1 | 合并 `extractSchoolName`（`volunteerUtils.ts:1173`）与 `extractSchoolNameKey` | 中间数字括号处理不同（`"某某(01)分校(02)"`） | 拆出；先统计 `admission_scores.school_name` / `major_scores.school_name` 中该类形态的条数，再定语义 |
| X2 | 修 `getUniversityWebsite('')` 返回"字典第一个网址" | 输出变化 | 拆出，单独 issue（含空入参应返回 `null` 的语义确认） |
| X3 | 合并 `SUBJECT_NAMES` / `SUBJECT_NAMES_ALT` 并重写 `getName` | `4/7` 等键在两表含义不同，输出会变 | 拆出；需先定义"编码来源"参数化方案并补充回归 |
| X4 | 统一 `HomePage:215`（`??`）与 `validateSubjectMatch`（真值）的选科回退 | `subject_requirement === ''` 时行为不同 | 拆出；先查库确认空串比例 |
| X5 | 删除 `SUBJECT_REQUIREMENTS`、`isSubjectMatchExtended` | 属删死代码（非搬运） | 可单独小 PR，先 `grep -rn` 全仓复核 |
| X6 | 统一 `validateSubjectMatch` 内两个分支 | 分支语义不同（文案/数据缺失告警） | 拆出 |
| X7 | 修正 `getSubjectCategory` 的 `includes` 判定与 `54` 特判 | 改变位次归类 | 拆出，需与趋势/位次口径一起评估 |
| X8 | `admissionScoreService.getByYear` 非唯一排序分页潜在重复 | 改变结果集 | 拆出 |

---

## 6. 三项执行顺序与总体验证矩阵

### 6.1 建议顺序

```
①（学校名，改动最小、风险最低）
   ↓
③（分页，模式最规整、可用 trace 测试夹住）
   ↓
②（选科，改动面最大、涉及页面与公共出口）
```

理由：

- ① 只动 5 个文件、纯字符串函数，是最安全的"流程验证"；
- ③ 结构最同构，且能先建立 trace 测试手段；
- ② 依赖 ①③ 已建立的习惯（每步特征测试 + 单步回滚），且与 ① 在 `supabaseDataLoader.ts` 有文件重叠，串行可避免冲突；
- 三项之间**无逻辑依赖**，顺序可调整；但**不要并行提交同一文件**。

### 6.2 总体验证矩阵

| 验证手段 | ① 学校名 | ② 选科 | ③ 分页 |
| --- | --- | --- | --- |
| 特征测试（改造前冻结） | `universityLevels/universityWebsites` 快照 | `subjectUtils` 解析快照 | 请求 trace 快照 |
| 等价测试（旧实现 ≡ 新实现） | 归一函数输出表 | 解析函数输出表 | 页序列 + 结果集 |
| `npm run test` | 必过 | 必过 | 必过 |
| `npm run build` | 必过 | 必过 | 必过 |
| `npm run lint` | 必过 | 必过 | 必过 |
| 静态模式主链路 | 层次/性质/官网/同校限额 | 选科校验文案/过滤结果/位次 | 专业分数线页行数与排序 |
| Supabase 只读模式 | 专业组数 M/K/D 不变 | 专业组 `subject` 派生文案不变 | 每年原始记录数、分页日志页数、方案院校列表不变 |
| diff 审查 | `--color-moved`，仅位置+import | 同上，且 4-9 启发式分支未动 | 同上，且页大小 500/1000 未被统一 |
| 禁区检查 | 无概率/阈值/`filterSchoolsAsync` 改动 | 同左 | 同左 |

### 6.3 每项「完成定义（DoD）」

1. 本节所有 Vitest 用例落地并通过；
2. 三条门禁命令通过，无新增 lint 提示；
3. 手工回归清单中**该模式可执行**的路径全部走完并留记录（建议在 PR 描述里贴控制台关键行 + 前后对比数字）；
4. 该 commit 的 diff 中不含"顺手优化"（新增兜底、改名、格式化无关行）；
5. 非纯搬运项（第 5 节）未被夹带进 PR。

---

## 7. 附录：目标文件骨架（示意，实施时以逐字符搬运为准）

### 7.1 `src/utils/schoolNameUtils.ts`

```ts
/**
 * 院校名归一工具。
 * 与改造前散落在 volunteerUtils / supabaseDataLoader / universityLevels / universityWebsites
 * 的 4 份实现逐字符等价；请勿在此新增其他清洗规则（如去空格、繁简转换）。
 */
export function normalizeSchoolName(schoolName: string): string {
  return schoolName.replace(/\(\d+\)/g, '').replace(/（\d+）/g, '').trim();
}
```

### 7.2 `src/utils/subjectUtils.ts`（结构示意）

```ts
// 编码表（原 dataUtils 33-121 原样搬入）
export const SUBJECT_NAMES = { /* ... */ };
export const SUBJECT_NAMES_ALT = { /* ... */ };
export const SUBJECT_LIST = [ /* ... */ ];
const SUBJECT_NAME_TO_CODE = { /* ... */ };
const SUBJECT_NAME_TO_CODE_ALT = { /* ... */ };

// 唯一的 4-9 → 1-6 映射（原 141-143 / 203 两处内联合并为此常量）
const ALT_TO_UI_CODES: Record<string, string> = {
  '4': '1', '5': '2', '6': '3', '7': '4', '8': '5', '9': '6',
};

export function parseSubjectRequirement(code: number): string { /* 原样 */ }
function parseSubjectRequirementFromString(requirement: string): { codes: string[]; type: 'all' | 'any' } { /* 原样，但引用 ALT_TO_UI_CODES */ }
export function isSubjectMatch(selectedSubjects: string[], requirement: string | number): boolean { /* 原样 */ }
export function isSubjectMatchExtended(selectedSubjects: string[], requirement: string | number): boolean { /* 原样 */ }
export function extractSubjectCodes(requirement: string): string[] { /* 原样 */ }
export const SUBJECT_REQUIREMENTS = { /* 原样（当前无调用方，另见 X5） */ };

// 归类（原 dataUtils 538-571 原样搬入）
function getSubjectCategory(subject: number): '物理类' | '历史类' { /* 原样 */ }
function getSubjectCategoryNames(subject: number): string[] { /* 原样，但 subjectMap 复用一份常量 */ }

// 由 supabaseDataLoader 迁入并导出
export function subjectRequirementToCode(requirement: string | null): number { /* 原样 */ }

// 展示辅助：等价于 HomePage 现有内联表达式，返回类型保持一致
export function getSubjectNames(codes: string[]): (string | undefined)[] {
  return codes.map(code => SUBJECT_LIST.find(s => s.code === code)?.name);
}
```

### 7.3 `src/services/paginatedQuery.ts`

见 4.2 的完整实现（该函数就是最终形态，实施时直接落地）。

### 7.4 `src/utils/dataUtils.ts` 改造后的导出出口（示意）

```ts
export {
  SUBJECT_NAMES,
  SUBJECT_NAMES_ALT,
  SUBJECT_LIST,
  parseSubjectRequirement,
  isSubjectMatch,
  isSubjectMatchExtended,
  extractSubjectCodes,
  SUBJECT_REQUIREMENTS,
} from './subjectUtils';
```

> 注意：`getSubjectCategory` / `getSubjectCategoryNames` 原为 `dataUtils` 模块私有。搬入 `subjectUtils` 后需从 `subjectUtils` 导出供 `dataUtils.fetchRankInfo` 使用，但**不在 `dataUtils` 的 re-export 清单中**，因此对外可见面与改造前一致（外部调用方从未能直接 import 它们）。

---

## 8. 本次交付说明

- 本文件为**方案**，未修改任何源码、SQL、脚本或数据文件。
- 未新增依赖、未触碰 `filterSchoolsAsync`、概率权重与冲稳保阈值。
- 三项中标记为「非纯搬运」的 8 项（第 5 节）建议单独排期，不在本批实施。
