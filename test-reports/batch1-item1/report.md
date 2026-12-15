# 批次一①「学校名归一收敛」复测报告

- 仓库：`hiwebtop2026/HNGK2026`
- 被测分支：`refactor/batch1-school-name-normalize`
- 被测 HEAD：`1d9e2ac`（rebased；原 `911b561` 仅作过程基线）
- 基线：`main` @ `f29ad05`（`git merge-base` 结果即 `f29ad05`，分支为线性 rebase，6 个提交）
- 变更规模：8 个文件，+207 / −15
- 测试环境：Node.js v22.23.4 / npm 10.9.9 / Vitest 4.1.9 / Vite 6.4.3 / 系统 Chrome 157（Playwright headless）
- 结论：**通过（PASS）**。174 例测试全绿，build/lint 通过；4 项归一在 4,254 个校名上差异为 0（含 alias 路径）；静态模式冒烟与 main 逐字段一致。无阻断问题。

---

## 1. 分支与提交核验

| 项目 | 结果 |
|---|---|
| 远端分支 HEAD | `1d9e2ac81d30c33fa955ea457c1b9c0ac137b568` |
| 基线 main | `f29ad05ad6258c83b2e5b21dec227bcbcf57f3b9` |
| merge-base | `f29ad05`（分支已基于最新 main，无分叉） |
| 提交序列 | `6e90b4f` step0 → `671bf13` step1 → `0ff4297` step2 → `f936790` step3 → `fb2b89b` step5 → `1d9e2ac` step6 |
| 变更文件 | `src/lib/schoolName.ts`（新增）、`schoolName.test.ts`（新增）、`universityLevels.ts/.test.ts`、`universityWebsites.ts/.test.ts`、`supabaseDataLoader.ts`、`volunteerUtils.ts` |
| 工作区状态 | 上述提交均通过独立 worktree 检出，仓库工作区未被修改；未出现 detached HEAD |

说明：首次复测时远端 HEAD 仍为 `911b561`、main 为 `ca4b714`；按最新指令已重新拉取并以 rebase 后的 `1d9e2ac`、`f29ad05` 为准完成全部复测。`911b561` 上的首轮结果（167 例、0 差异）不再作为最终结论。

---

## 2. 命令结果（HEAD `1d9e2ac`）

执行目录为干净的 `1d9e2ac` worktree；`CI=true`。

| 命令 | 结果 | 关键输出 |
|---|---|---|
| `npm ci` | 通过 | `added 496 packages`，无错误 |
| `npm run test` | **通过** | 11 个测试文件，**174 passed / 174**，耗时 8.91s |
| `npm run build` | **通过** | `tsc -b && vite build`，1724 modules，built in 9.36s |
| `npm run lint` | **通过** | `eslint .`，退出码 0，无告警/错误 |

### 2.1 测试用例拆分（174）

| 测试文件 | 例数 |
|---|---|
| `universityLevels.test.ts`（新增特征测试） | 55 |
| `volunteerUtils.test.ts` | 25 |
| `dataUtils.test.ts` | 18 |
| `universityWebsites.test.ts`（新增特征测试） | 15 |
| `supabaseDataLoader.test.ts`（main 的假 Supabase 集成用例） | 11 |
| `cacheService.test.ts` | 11 |
| `schoolName.test.ts`（新增等价测试） | 10 |
| `scoreDistributionService.test.ts` | 9 |
| `authStore.test.ts` | 9 |
| `volunteerUtils.integration.test.ts` | 7 |
| `usageStore.test.ts` | 4 |
| **合计** | **174** |

对照 main（`f29ad05`）：8 个文件 / 94 例全绿。分支新增 80 例（55 + 15 + 10），94 + 80 = 174，与预期完全吻合；main 侧 11 例 `supabaseDataLoader` 假 Supabase 集成测试在 rebase 后仍保留并通过，未被 ① 的改动破坏。

### 2.2 构建产物（非首屏大文件仍为独立 chunk）

| 产物 | 大小 | gzip |
|---|---|---|
| `index-*.js`（首屏主包） | 298.68 kB | 58.96 kB |
| `vendor-react` | 181.26 kB | 59.60 kB |
| `vendor-supabase` | 212.38 kB | 54.92 kB |
| `schoolData-*.js` | 908.04 kB | 72.58 kB |
| `vendor-exceljs` | 940.20 kB | 271.33 kB |
| `vendor-xlsx` | 429.53 kB | 143.08 kB |
| 各路由页 chunk | 46–79 kB | 6–10 kB |

`schoolData`、`xlsx`、`exceljs` 仍为按需 chunk，未回到首屏主包；构建仅有既有的「chunk > 500 kB」提示，不是本次改动引入。`scoreDistributionService` 动静混合导入的既有提示也保持不变。

---

## 3. 归一实现收敛核验

| # | 位置 | 结论 | 关键行 |
|---|---|---|---|
| 1 | `src/lib/schoolName.ts` | 唯一实现 `normalizeSchoolName`，函数体与旧实现逐字符等价 | `:23-25` |
| 2 | `src/utils/volunteerUtils.ts` | 删除本地实现，改为 `import { normalizeSchoolName as extractSchoolNameKey }` 并 `export { extractSchoolNameKey }`，**同名导出保留** | `:13`、`:18` |
| 3 | `src/utils/supabaseDataLoader.ts` | 删除模块私有 `extractSchoolNameKey`，改为引用共享模块 | `:6` |
| 4 | `src/data/universityLevels.ts` | `extractBaseName` 只保留函数名，内部转调 `normalizeSchoolName` | `:18`、`:167-169` |
| 5 | `src/data/universityWebsites.ts` | 删除内联正则，`getUniversityWebsite` 改用 `normalizeSchoolName` | `:1`、`:196-197` |
| 6 | `src/pages/HomePage.tsx` | 与 main **逐字节相同**（`diff` 无输出），仍从 `volunteerUtils` 导入 `extractSchoolNameKey` | `:12` |

残余正则扫描：`grep 'replace(/\(\d+\)/g'` 在 `src/**/*.ts` 中只剩 `src/lib/schoolName.ts:24` 一处；`volunteerUtils.ts:1152-1155` 的 `extractSchoolName` 是「只剥结尾数字括号」的**不同语义**函数，按方案 X1 本批不合并，属预期保留。

---

## 4. 四项归一对比（旧实现 vs 新实现）

### 4.1 方法

- 旧实现：从 main `f29ad05` 的 `volunteerUtils.extractSchoolNameKey`、`universityLevels.getUniversityLevel/getUniversityNature`、`universityWebsites.getUniversityWebsite` 直接取真实模块。
- 新实现：从 HEAD `1d9e2ac` 取 `normalizeSchoolName`（同时以相对路径和 `@/lib/schoolName` alias 两条路径导入）及同一组 level/nature/website 函数。
- 两份入口用 esbuild 打包后在同一 Node 进程条件下运行，输入同一份校名列表，逐项比对 `归一 / 层次 / 性质 / 官网`。
- 校名全集：`schoolData.ts` 的去重 `name`（**3,238**）∪ `admission_scores_data.json` 的去重 `group_name`（3,311）与 `school_name`（942），合计 **4,254** 个唯一校名（覆盖并超出开发侧所称的 3,255）。

### 4.2 结果

| 对比字段 | 差异数（4,254 个校名） | 差异数（schoolData 子集 3,238） |
|---|---|---|
| 归一（key） | **0** | **0** |
| 层次（level） | **0** | **0** |
| 性质（nature） | **0** | **0** |
| 官网（website） | **0** | **0** |

- `@/lib/schoolName` alias 路径与相对路径输出：**0 处不一致**。
- 新实现 `normalizeSchoolName` 与 `volunteerUtils.extractSchoolNameKey` 同名导出：**0 处不一致**。
- 结果分布抽样（新实现）：层次 985=244、211=441、双一流=103、普通本科=3,466；性质 公办=3,618、民办=625、中外合作办学=11；官网命中 1,116、未命中 3,138。

### 4.3 关于「3,255」的口径说明

开发侧回归文档写的是 3,253，本次指令为 3,255，但共享目录 `handoff-architect-2026-12-15/batch1-item1/` 内**只有** `smoke.mjs`、两份 smoke JSON 与说明文档，没有生成该校名集合的脚本或对比表；仓库内可复现的基数是 `schoolData.ts` 的 3,238 个唯一校名（`admission_scores_data.json` 的 3,311 个 `group_name` 也大量重叠）。因此本轮采用 **4,254 个校名的超集**做对比，覆盖面不小于 3,255，四项差异均为 0。若开发侧提供确切的 3,255 名单/脚本，可直接复跑本对比入口复核。

---

## 5. 静态模式冒烟（main `f29ad05` vs HEAD `1d9e2ac`）

- 方式：两版本各起独立 Vite dev server（main=5181、HEAD=5180，基路径 `/HNGK2026/`），环境无 `VITE_SUPABASE_*`、无 `.env`，确认走静态兜底模式。
- 工具：Playwright 1.61.1 驱动系统 Chrome 157，headless，视口 1440×1000；复用开发侧同一套点击脚本。
- 结果：两次运行 JSON **深度全等**（忽略 `tag`/`base` 字段），逐字段一致。

| # | 检查项 | main `f29ad05` | HEAD `1d9e2ac` | 判定 |
|---|---|---|---|---|
| 1 | 首页 海南 / 700 分 / 物化生的「符合条件」 | 4,788 个院校专业组 | 4,788 | 一致 |
| 2 | 一次生成的冲/稳/保 | 冲 8 / 稳 15 / 保 7（共 30） | 冲 8 / 稳 15 / 保 7（共 30） | 一致 |
| 2b | 同校多组限额 | 30 条覆盖 30 校，每校最多 1 组 | 同左 | 一致 |
| 3 | 结果页抽样（前 3 条） | 华东师范大学(05)/985/公办/ecnu.edu.cn/14%；山东大学(03)/985/公办/sdu.edu.cn/16%；吉林大学(81)/985/公办/jlu.edu.cn/20% | 逐字段相同 | 一致 |
| 4 | Excel 导入（正常 xlsx） | `smoke-import-2025.xlsx｜数据已加载完成`，符合条件 = 1，无报错 | 同左 | 一致 |
| 5 | 切天津 | 下拉可切；`天津暂无数据`；生成按钮 disabled；符合条件 = 4 | 同左 | 一致 |
| 6 | 切回海南 | 符合条件 = 5,262 | 同左 | 一致 |
| 7 | 控制台错误 | 3 条，均为 `frame-ancestors` CSP 既有噪音 | 同 3 条 | 一致 |
| 8 | 注入数据量 | `schoolData = 5262` | `schoolData = 5262` | 一致 |

前置事实（与开发侧说明一致）：纯静态模式 `useAppStore.schoolData` 恒为空，`handleGenerate` 会因「海南地区暂无投档数据」提前返回，纯点 UI 走不到结果页。为取得第 2/3 项真实数字，两版本执行**完全相同**的运行时注入（登录态 + 真实 `SCHOOL_DATA`），未修改任何仓库代码；因此对比有效，但第 2/3 项属于「注入后路径」而非纯静态 UI 路径。

---

## 6. 遗留限制与风险

1. **纯静态模式无法端到端生成方案**（既有产品限制）：无 Supabase 时 store 无数据，需运行时注入数据才能到达结果页；两版本表现一致，不是本批回归。
2. **天津无本地投档数据**：`provinceConfigs` 中 `dataAvailable: false`，静态数据仅 4 条天津省份记录，生成按钮被禁用；「跨省各生成一次」只完成了海南侧，天津侧只能验证禁用与提示行为。
3. **静态模式下层次/性质不走归一代码路径**：结果页的 level/nature 直接来自 `schoolData` 预置字段；归一逻辑等价性由第 4 节 4,254 个校名直接调用与 80 例新增特征测试覆盖，官网链接则是全链路真实覆盖。
4. **无 Supabase 凭据**：`supabaseDataLoader` 的云端加载路径只由假 Supabase 集成测试覆盖，未对真实库/RLS 做在线验证。
5. **构建体积告警为既有项**：`schoolData` 908 kB、`exceljs` 940 kB 仍超 500 kB，但均为独立按需 chunk，首屏主包 298.68 kB；不构成本批回归。
6. **3,255 名单不可复现**：共享目录缺开发侧生成脚本/对比表，本轮以 4,254 超集替代；建议开发侧把该脚本随 handoff 提供，便于后续批次固定口径。

---

## 7. 证据与复跑

- 冒烟原始结果：`test-reports/batch1-item1/evidence/smoke-main2.json`、`smoke-new2.json`
- 四项差异汇总：`test-reports/batch1-item1/evidence/school-name-diff-summary.json`
- 对比入口源码：`evidence/compare-entry-main.ts`、`compare-entry-new.ts`
- 复跑要点：
  1. 分别在 main 与 HEAD 的干净 worktree 执行 `npm ci`；
  2. 将对应 `compare-entry-*.ts` 放入 worktree 根目录，用 esbuild 打包（new 侧加 `--alias:@=./src`，并以 `--define:import.meta.env={...}` 提供空 Supabase 环境）；
  3. 两版本用同一份校名 JSON 运行，逐字段比较；
  4. 冒烟按开发侧脚本启动两个 dev server（5181/5180）后各跑一遍，比较时仅剔除 `tag`/`base`。
