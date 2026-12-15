# HNGK2026 v1.1.0（commit `ca4b714`）独立验收测试报告

- 被测版本：`ca4b7140422e00b93135c886cd94249b18719e2a`（tag `v1.1.0`，分支 main）——已核对 `git rev-parse HEAD` 与 `git describe --tags` 一致，工作区无未提交改动。
- 测试角色：独立验收（不采信开发自测结论，全部命令与关键路径由本次重新执行）。
- 测试日期：2026-12-15 / 2026-12-16（Asia/Shanghai）
- 结论：**工程门禁与首屏性能达标，关键路径可用；安全收敛在 SQL 层达成，但仓库内仍残留可执行的「关闭 RLS / 开放写策略」Python 脚本与高危 SQL-RPC 依赖，属本次「安全止血」未闭环项。建议 P1 项修复后复测再宣布安全收口。**

---

## 1. 验收总览

| 类别 | 项目 | 结论 |
|---|---|---|
| 工程门禁 | `npm ci` / `npm run lint` / `npm run test` / `npm run build` | 通过 |
| 首屏性能 | 主 JS 体积、大文件按需加载、路由分包、首屏请求链 | 通过 |
| 关键路径 | 登录 → 输入 → 生成 → 结果页 → 导出、刷新、缓存二次进入、省份切换 | 通过 |
| 数据层回归 | 批次线统一、专业匹配、专业分查询去重、`majorRecommendations` 移除 | 通过 |
| 缓存时效 | 30 分钟 TTL、空结果不落缓存、二次进入不重复拉取 | 通过 |
| 安全 | RLS 单一入口、历史 SQL 去毒、`deploy.yml` 密钥收敛、`verify_rls.sql` | SQL 层通过；**Python 侧未去毒（P1）**；无真实库权限，RLS 未实机验证 |

通过项 17 项，失败/风险项 12 项（P0 0 / P1 2 / P2 3 / P3 7）。

---

## 2. 测试环境与方法

| 项 | 值 |
|---|---|
| Node / npm | v22.23.4 / 10.9.9 |
| 浏览器 | Google Chrome 157.0.8103.38（headless，Playwright 1.61.1 驱动） |
| 后端 | 无真实 Supabase 项目与数据库凭据（仓库无 `.env`）。功能验证使用**同源桩后端**（`/auth/v1`、`/rest/v1`），返回 30 个院校专业组（海南、2023–2026 四年、含提前批噪声数据）+ 专业分数据，用于复现真实请求形态。 |
| 站点来源 | `npm run build` 产物（`dist/`），`vite preview`（端口 4173）与同源静态服务（端口 4174） |
| 说明 | 仓库 Git 历史深度为 1（仅 `ca4b714`），**无法从历史重建 1943 kB 基线版本**，体积对比以团队声明的基线值为参照，本次仅给出绝对测量值。 |

---

## 3. 工程门禁执行结果

| 命令 | 结果 | 关键输出 |
|---|---|---|
| `npm ci` | 通过 | added 496 packages in 7s |
| `npm run lint` | 通过 | `eslint .` 无输出，exit 0（0 error / 0 warning） |
| `npm run test`（`vitest --run`） | 通过 | **8 个测试文件 / 87 例全通过**，6.64s；重复执行 87/87，5.83s（无抖动） |
| `npm run build`（`tsc -b && vite build`） | 通过 | 1723 modules transformed，built in 9.34s，exit 0 |

测试用例构成（与声明一致）：`volunteerUtils`(单元) + `volunteerUtils.integration`（假 Supabase 覆盖 `filterSchoolsAsync`：冲/稳/保、批次线 479、低于批次线降概率、专业组过滤、并发去重、一分一段缺失降级）+ `cacheService` + `scoreDistributionService` + `supabaseDataLoader` + `dataUtils` + `authStore` + `usageStore`。

构建告警（不阻断）：
- `src/services/scoreDistributionService.ts` 同时被 `dataUtils.ts` 动态导入与 `volunteerUtils.ts` 静态导入，动态导入无法移入独立 chunk（见 P3-3）。
- `vendor-exceljs`(940 kB) / `schoolData`(908 kB) 超过 500 kB 告警——二者均为按需 chunk，符合预期。

---

## 4. 构建产物体积（本次实测）

| 产物 | 原始 | gzip | 是否首屏 |
|---|---|---|---|
| `index-*.js`（主 JS） | **304.71 kB** | 58.69 kB | 是 |
| `vendor-react-*.js` | 181.26 kB | 59.60 kB | 是 |
| `vendor-supabase-*.js` | 212.38 kB | 54.92 kB | 是 |
| `vendor-icons-*.js` | 22.43 kB | 5.04 kB | 是 |
| `index-*.css` | 53.73 kB | 9.09 kB | 是 |
| `index.html` | 27.09 kB | 6.94 kB | 是 |
| `ResultPage-*.js` | 81.85 kB | 10.39 kB | 否（路由懒加载） |
| `AnalysisPage-*.js` | 75.20 kB | 7.78 kB | 否（路由懒加载） |
| `AuthPage-*.js` | 54.01 kB | 7.94 kB | 否（路由懒加载） |
| `MajorScorePage-*.js` | 47.97 kB | 6.10 kB | 否（路由懒加载） |
| `schoolData-*.js` | 908.04 kB | 72.58 kB | 否（动态导入，见 P2-2） |
| `vendor-xlsx-*.js` | 429.53 kB | 143.08 kB | 否（导出兜底时才加载） |
| `vendor-exceljs-*.js` | 940.20 kB | 271.33 kB | 否（点「导出Excel」时加载） |

- **主 JS 304.71 kB**，与声明「≈305 kB」一致（相对 1943 kB 基线降幅约 84%）。
- 首屏静态资源合计 **约 188.1 kB（gzip）**，原始合计约 783 kB。
- `dist/index.html` 的 `<script type="module">` 与 `modulepreload` 仅引用 `index`、`vendor-react`、`vendor-supabase`、`vendor-icons`、`index.css`，**不含** `schoolData`/`vendor-xlsx`/`vendor-exceljs`。
- 入口 chunk 中对三者均为 `import("./schoolData-*.js")`、`import("./vendor-xlsx-*.js")`、`import("./vendor-exceljs-*.js")` 的**动态导入**（静态检查通过）。

---

## 5. 首屏请求链复测

### 5.1 生产口径（已配置 Supabase，云端有数据）

共 11 个请求，无任何重包：

```
document (index.html)
script index-7zVx0tBn.js
script vendor-react-Dal7dhvP.js
script vendor-supabase-dIChsWQP.js
script vendor-icons-DL-PCM5T.js
stylesheet index-B4CmEPW6.css
xhr admission_scores?province=海南&year=2023/2024/2025/2026（4 次，并行）
other favicon.svg
```

- `heavy_in_initial = []`、`heavy_after_settle = []` → `schoolData`/`xlsx`/`exceljs` **均未在首屏出现**（符合声明）。
- 首页 6 秒内共 4 次投档线查询（每年 1 次），**未出现重复拉取**（此前的 8 次是两次测试累加所致，已用单次冷启动复核为 4 次）。

### 5.2 零配置口径（未配置 Supabase，本地静态兜底）

共 8 个请求，**包含 `schoolData-*.js`（908 kB / 72.58 kB gzip）**：

```
document, index.js, vendor-react, vendor-supabase, vendor-icons, index.css, schoolData, favicon
```

- 原因：云端返回空 → `HomePage.tsx:147` 触发 `loadStaticSchoolData()`。
- 该模式下无法登录（`authStore` 在未配置 Supabase 时直接失败），且见 **P2-1/P2-2**。

---

## 6. 关键路径验证（浏览器实测）

| 场景 | 步骤 | 期望 | 实际 | 结论 |
|---|---|---|---|---|
| 登录 | `/#/auth` → 切换「登录」→ 邮箱 + 密码 + 验证码 → 立即登录 | 成功后回首页并显示账号 | 发出 1 次 `/auth/v1/token`，URL 变为 `#/`，页头显示 `test@example.com` 与「退出」 | 通过 |
| 输入与校验 | 首页选科 物理/化学/生物，输入 650 | 提示「选科组合已完成」，生成按钮可用 | 提示正确，按钮 enabled | 通过 |
| 生成方案 | 点击「一键生成志愿方案」 | 跳 `/#/result` 并渲染冲/稳/保 | 75 ms 完成跳转；渲染 20 个志愿（冲 4 / 稳 2 / 保 14）、风险评估与优化建议 | 通过 |
| 结果页展示 | 结果页读取院校专业组、历年投档线、推荐专业 | 数据完整 | 投档线 2026/2025/2024 三年齐全，专业卡片带「专业组 (01)」「录取率」「位次」 | 通过 |
| 导出 | 点击「导出Excel」 | 生成可打开的 xlsx | 文件名 `2027志愿方案_650分_20志愿.xlsx`，11,238 B；`unzip` 校验为合法 OOXML，含「志愿方案」「分析汇总」两张工作表；导出时**仅**加载 `vendor-exceljs`（xlsx 未加载） | 通过 |
| 刷新 | 结果页 F5 | 登录态保持，不被踢回登录页 | URL 仍为 `/#/result`，未跳 `#/auth` | 通过 |
| 缓存二次进入 | 再次进入首页 | 命中缓存，不再请求投档线 | 新增 `admission_scores` 请求 **0 次**，`localStorage` 中 28 个 `gaokao_cache:*` 键 | 通过 |
| 省份切换 | 海南 → 天津 | 重新按地区取数、重置输入 | 发起 4 次 `province=eq.天津` 查询；分数清空、选科重置；显示「天津暂无数据 / 请上传Excel文件导入该地区投档分数线数据」；标题变为「天津高考志愿 智能生成系统」 | 通过 |

浏览器侧无 `pageerror`；console 仅 4 条「CSP `frame-ancestors` 在 meta 中无效」的浏览器提示（见 P3-1 相关）。

---

## 7. 回归重点

### 7.1 批次线变更（2025=480 / 2026=479）

- `src/config/batchLines.ts` 为唯一真源，实测 `getBatchLine('海南',2026)=479`、`getBatchLine('海南',2025)=480`、`2024/2023=483`、特殊类型 568/569；未知省份返回 `null`（安全降级）。
- 消费方已统一：`volunteerUtils.ts:935` 使用 `getBatchLine(province, REFERENCE_YEAR=2026)`；`dataUtils.ts:914-929` 使用 `getScoreLine()` 取 2023–2026 四条线做跨年换算。
- 全仓未发现第二套硬编码批次线（`dataUtils.ts` 中的 479/480 只出现在「一分一段」分数—位次数据点与注释中，属数据而非口径）。
- 变更影响量化（同分同院校，仅替换批次线）：

| 考生分 | 批次线 | 录取概率 |
|---|---|---|
| 479 | 479（2026） | 19% |
| 479 | 480（2025） | 19% |
| 480 | 479 | 20% |
| 470 / 520 | 479 与 480 | 10% / 13%（两者相同） |

结论：1 分差异仅影响恰好压在 479/480 边界上的样本（≤1 个百分点），无口径漂移风险；且低于批次线的告警/降权逻辑（`volunteerUtils.ts:1077`、`:328-330`）随真源自动生效。

### 7.2 专业匹配与专业分查询

- 查询字段已修正为按 `school_name` 模糊匹配（`volunteerUtils.ts:1265` → `majorScoreService.getBySchoolAndProvince`），桩后端请求日志中 19 条查询**全部为 `school_name=ilike.*<校名>*`，无一条使用「专业组名」**。
- 并发去重生效：一次生成共 **19 次** 专业分查询，对应 **19 所唯一院校**，重复查询 **0 次**（同一学校多专业组只发 1 次）。
- 回归口径：结果页每个推荐专业都带 `专业组 (01)`，且由 `getMajorGroupNumber` 按组过滤；组内无数据时回退全校并标注（代码 `volunteerUtils.ts:1278-1286`、回退提示 `:1363`，集成测试「专业分数按专业组过滤，且不再用专业组名发起无效查询」覆盖）。
- 与声明「一次生成查询约 63 → ≤18」一致量级：本次 20 个志愿/19 所院校对应 19 次查询，查询量随**院校数**而非专业组数增长。

### 7.3 缓存 30 分钟时效

| 场景 | 结果 |
|---|---|
| 首次进入 | 4 次投档线查询，写入 1 个 `gaokao_cache:loadSchoolData` 缓存（30 行） |
| 将缓存时间戳回拨 29 分钟并刷新 | 新增查询 0 次，数据正常展示 |
| 回拨 31 分钟并刷新 | 新增查询 4 次，缓存时间戳被刷新（age≈5s） |

- `cacheService.ts:6` `CACHE_DURATION = 30*60*1000`；`:55` 空数组不写缓存（避免一次失败在 TTL 内持续返回空）；持久化缓存同样校验 TTL。
- 历史「每次刷新清空缓存」的行为已移除（`HomePage.tsx:131-140` 注释与实现一致，实测二次进入 0 请求）。

### 7.4 `majorRecommendations` 移除

- 字段保留（类型与空数组占位，`volunteerUtils.ts:59/1127`），**无任何计算调用**（全仓无 `recommendMajors`/`buildMajorRecommendations`），集成测试断言 `majorRecommendations` 为空数组。

### 7.5 RLS 静态审查（无真实库权限，未实机执行）

已确认：
- 唯一迁移入口 `supabase/migrations/20261215000000_rls_single_source.sql`（223 行）存在且为唯一含 `CREATE POLICY`/`ENABLE ROW LEVEL SECURITY` 的 SQL 文件；`security_fix_rls.sql`、`enable_rls_*.sql`、`scripts/fix_rls.sql` 已改为纯说明（无 DDL 残留）。
- 策略设计合理：公开参考表（admission_scores/major_scores/score_distribution/subject_requirements/school_info）仅 `SELECT TO anon, authenticated USING (true)`；profiles/usage_logs/volunteer_plans 全部 `auth.uid()` 行级隔离（usage_logs 仅本人 INSERT/SELECT，无改删）；`auth_otps` 启用 RLS 且零策略（等价仅 service_role）；视图改用 `security_invoker`（替代 PG 不支持的视图 RLS）。
- 幂等性：先 DROP 目标表全部策略再重建；对不存在的表 `RAISE NOTICE` 跳过，不中断。
- `supabase/verify_rls.sql` 提供 7 段只读核查 + 1 段自动断言（RLS 启用、公开表无写策略、私表策略必须含 `uid()`、auth_otps 零策略、anon 无写策略、视图 security_invoker），可重复执行。
- 配套：`deploy.yml:38-39` 仅注入 `VITE_SUPABASE_URL` / `VITE_SUPABASE_ANON_KEY`，并显式注释禁止注入 service_role/邮件密钥（无 `VITE_RESEND_API_KEY`）；前端无任何邮件服务密钥引用（OTP 改走 `supabase.auth.signInWithOtp`）。

**未能验证**：未连接真实 Supabase 项目/数据库，`pg_policies` 实际状态、迁移执行报错、`get_email_by_nickname` 等函数权限、现网是否仍存在 `execute_sql` 类 RPC 均无法确认，需由架构师在库侧执行 `verify_rls.sql` 复核。

---

## 8. 失败项与风险清单（按严重程度）

### P1-1 仓库内仍保留「可执行」的关闭 RLS / 开放匿名写策略脚本（安全治理未闭环）

- 位置：
  - `fix_rls.py:39-40` — 通过 `rpc/execute_sql` 执行 `ALTER TABLE admission_scores/subject_requirements DISABLE ROW LEVEL SECURITY;`
  - `fix_and_import.py:45`、`:69` — 关闭 `admission_scores` / `subject_requirements` 的 RLS；失败时还会 `CREATE POLICY "Allow anonymous insert/update/delete" ... WITH CHECK (true)`（`:54-57`）
  - `scripts/disable_rls_v2.py:28` — 循环对 4 张业务表 `DISABLE ROW LEVEL SECURITY`
  - `scripts/disable_rls_supabase.py:31` — 通过 `disable_rls`/`alter_table` RPC 关闭 3 张表 RLS
  - `import_major_scores_rest.py:50` — 建表 SQL 末尾 `ALTER TABLE major_scores DISABLE ROW LEVEL SECURITY;`
- 复现：任意一次误执行上述脚本即可让本次迁移建立的 RLS 全部失效（公开表变为可匿名增删改）。
- 期望：v1.1.0「安全止血」应同时清理/失效这些脚本（删除，或改为与 `security_fix_rls.sql` 一致的「已废弃·不含可执行语句」说明）。
- 实际：`.sql` 已去毒，`.py` 未处理，且脚本内直接调用可执行任意 SQL 的 RPC。
- 建议：删除上述 5 个脚本或下行改为纯说明；在 CI 增加一条 grep 门禁（`DISABLE ROW LEVEL SECURITY`、`Allow anonymous (insert|update|delete)` 不得出现在可执行代码中）。

### P1-2 依赖高危 SQL-RPC（`execute_sql`/`pg_execute`/`alter_table`/`disable_rls`），迁移未回收

- 位置：`fix_rls.py:27`（`rpc/execute_sql`）、`fix_and_import.py`（`rpc/pg_execute`）、`scripts/disable_rls_supabase.py:16`（`execute_rpc`）；RLS 迁移文件未包含任何 `REVOKE`/`DROP FUNCTION`。
- 风险：若这些函数仍存在于 Supabase 项目，任何持有 anon key 的人都能执行任意 SQL（等价数据库沦陷），本次 RLS 收效归零。
- 期望：迁移中 `REVOKE EXECUTE ... FROM anon, authenticated` 并 `DROP FUNCTION IF EXISTS public.execute_sql/pg_execute/alter_table/disable_rls`。
- 说明：无库权限，未能确认现网是否存在，需架构师在库侧核查（可作为 `verify_rls.sql` 的新增检查项）。

### P2-1 本地静态兜底数据「加载但不参与生成」，用户看到「暂无数据」却白白下载 908 kB

- 位置：`src/pages/HomePage.tsx:147-153`（云端为空时加载 `loadStaticSchoolData()` 存入 `localSchoolData`）；`:221`、`:319` 仅用于「可选院校数」统计；`:474-520` `handleGenerate` 只使用 store 的 `schoolData`，为空时再次 `loadFromSupabase()` 后直接报错（`:509`）。
- 复现步骤：
  1. 配置 Supabase（桩）并登录；
  2. 令 `admission_scores` 查询返回空（模拟数据未导入/网络抖动）；
  3. 清空 `localStorage` 后进入首页，观察加载 `schoolData-*.js`；
  4. 输入 650、选择物化生、点击「一键生成志愿方案」。
- 期望：既然加载了本地兜底数据，应能据此生成方案（或至少不下载该文件）。
- 实际：页面显示「海南暂无数据 / 请上传Excel文件导入该地区投档分数线数据」，点击生成报「海南地区暂无投档数据，请导入该地区数据后再使用志愿生成功能」；`schoolData` 908 kB 已下载但未被使用。
- 影响：数据未导入或云端瞬时失败时，功能不可用且多付 72.58 kB gzip 流量；也与「回退到本地静态数据模式」的产品承诺不符。
- 建议：将 `localSchoolData` 纳入 `handleGenerate`（`data = schoolData.length ? schoolData : localSchoolData`），或移除兜底逻辑并给出明确的「数据未就绪」引导。

### P2-2 零配置模式首屏会请求 908 kB `schoolData`，与「schoolData 不在首屏」的表述口径冲突

- 位置：`HomePage.tsx:142-153`；实测见 5.2。
- 说明：`dist/index.html` 与入口 chunk 确无重包预加载，生产（云端有数据）口径下 `schoolData` 不进入首屏；但**未配置 Supabase** 时首页挂载后会立即拉取 `schoolData`，且该模式不能登录/生成。
- 建议：明确「本地模式是否仍受支持」；若不再支持，去掉兜底可同时消除该首屏请求与 P2-1。

### P2-3 `get_email_by_nickname` 为 SECURITY DEFINER 且未限制调用者，可绕过 profiles 的 RLS 枚举邮箱

- 位置：`profiles_table_setup.sql:29-38`（`SECURITY DEFINER`，`SELECT email FROM public.profiles WHERE nickname = $1`），未 `REVOKE FROM anon`、未限制频率。
- 风险：匿名用户可按昵称逐个猜测并取得注册邮箱；与「profiles 仅本人可读」的 RLS 目标相冲突，属于本次收敛未覆盖的旁路。
- 建议：`REVOKE EXECUTE ON FUNCTION public.get_email_by_nickname(text) FROM anon`，改由登录后或 Edge Function（service_role）调用；或在函数内加入限速/审计。

### P3（低风险 / 优化建议）

| 编号 | 问题 | 位置 | 说明与建议 |
|---|---|---|---|
| P3-1 | CSP 仍放行已废弃的邮件服务域名 | `index.html:9` `connect-src ... https://api.resend.com` | Resend 已移除，建议收敛 CSP；同时 `frame-ancestors` 写在 meta 中无效（浏览器已提示），建议改由响应头下发 |
| P3-2 | 部署用 `npm install` 而非 `npm ci` | `.github/workflows/deploy.yml:33` | 存在 `package-lock.json` 时应使用 `npm ci` 保证可重复构建 |
| P3-3 | `scoreDistributionService` 同时静态/动态导入，动态导入无法分包 | `utils/dataUtils.ts:778,822` 与 `utils/volunteerUtils.ts:11` | 构建告警；当前模块体积小无实际损失，但该「懒加载」无效，建议择一 |
| P3-4 | 生成期一分一段查询偏多（31 次 + 4 次 stats = 35 次） | `scoreDistributionService` / `volunteerUtils.buildRankAnalysis` | 随院校参考分数量线性增长，缓存键维度为（省份、分数、年份、类别），建议按「省份+年份」整表缓存或本地插值，减少 RTT |
| P3-5 | `verify_rls.sql` 对「缺 `user_id` 列」的私表判 FAIL | `verify_rls.sql` 8.3 段 | 迁移对同类情况是「跳过并 NOTICE」，两处口径不一致，可能误报；建议 verify 同步识别「表存在但缺列」为 WARN |
| P3-6 | 结果页「志愿数量 30 个」与「为你智能生成 20 个志愿」并排出现 | `pages/ResultPage.tsx` 顶部统计 | 数据不足 30 时易误解，建议补充「受可匹配院校数限制」说明 |
| P3-7 | 3 个脚本硬编码 anon key（含真实项目 ref） | `scripts/check_and_update_rls.py:7`、`scripts/test_registration_flow.py:5`、`scripts/verify_database_setup.py:4` | anon key 设计上公开，但硬编码妨碍轮换；建议改读环境变量（与 `.env.example` 口径一致） |

---

## 9. 测试局限（如实声明）

1. **无真实 Supabase 项目与数据库权限**：RLS 迁移与 `verify_rls.sql` 仅做静态审查，未执行；`pg_policies` 实际状态、函数权限、现网 RPC 存废均未验证。
2. **基线不可复现**：仓库只有 1 个提交（`ca4b714`），无法重建 1943 kB 版本做同机对比；体积结论为绝对测量值 + 与声明值的一致性核对。
3. **功能路径使用桩后端**：为保证可测性，后端为同源桩（鉴权/PostgREST 形态与 supabase-js 一致），真实云端的延迟、分页规模、RLS 生效后的数据可见性未覆盖；桩数据的院校/分数为构造值，故「冲4/稳2/保14」等分布不代表真实业务分布。
4. **未做真机/弱网性能**：首屏指标为本地静态服务下的 DOMContentLoaded 与请求链，不含 CDN/网络抖动因素；LCP/INP 未测。
5. 验证码通过注入 `crypto.getRandomValues` 得到确定值（`AAAA`）以完成登录用例，未改变产品代码。

---

## 10. 建议的复测清单（修复后）

1. 删除/去毒 5 个 Python 脚本后：`grep -rn "DISABLE ROW LEVEL SECURITY"` 仅命中说明性注释。
2. 迁移新增 RPC 回收语句后：在库侧执行 `verify_rls.sql`，确认输出 `RLS 验证通过`，并单独确认 `execute_sql/pg_execute/alter_table/disable_rls` 已不存在。
3. P2-1 修复后：云端返回空数据场景下，生成应使用本地兜底成功产出方案（或明确报「数据未就绪」且不再下载 `schoolData`）。
4. 复跑 `npm run lint && npm run test && npm run build`，回归首屏请求链（应仍无 `schoolData`/`xlsx`/`exceljs`）。

---

## 附录：本次使用的验证手段

- 命令：`npm ci`、`npm run lint`、`CI=true npm run test -- --run --reporter=verbose`、`npm run build`、`npx vitest run`（二次）、`npx vite preview`、`npx vite-node`（批次线单测）。
- 浏览器自动化（Playwright + 本机 Chrome）：首屏请求链采集、登录、生成、导出（下载文件 OOXML 校验）、刷新、缓存 TTL（29/31 分钟注入）、省份切换、云端空数据降级。
- 静态审查：`dist/` 产物与 `index.html` 引用、入口 chunk 动态导入语句、RLS 迁移/校验脚本、`deploy.yml`、历史 SQL 与残留 Python 脚本、密钥扫描（`eyJ...` / `RESEND` / `SENDGRID` / `service_role`）。
