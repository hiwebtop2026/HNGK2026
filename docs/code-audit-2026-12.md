# HNGK2026 代码体检报告与改进路线

- 体检对象：`HNGK2026`（`main` @ `69355ce`），3160 个受版本管理文件
- 体检日期：2026-12-15
- 体检范围：`src/`（前端主体）、`supabase/` 与根目录 SQL、`.github/workflows/`、构建与测试配置
- 明确不纳入评审：根目录一次性采集/调试产物（`import_*.py`、`hainan_data_batch_*.sql`、`debug_*.png`、`edge_profile/`、`data/hainan_scores/`、`backup/`、`test_page.html`），但会在「仓库卫生」中作为治理对象单列
- 本轮只做分析与建议，未修改任何业务代码

---

## 0. 结论摘要

系统功能完整度不低（冲稳保三档、位次等效分折算、概率回测校准、专业组粒度投档线都已落地），但存在三类**结构性问题**：

1. **安全面「有脚本、无事实依据」**：仓库里同时存在 4 套 RLS 相关脚本，其中 `enable_rls_score_distribution.sql` 仍向 `authenticated` 开放 `INSERT/UPDATE/DELETE ... USING(true)`，另两套在重复创建旧策略、且有一套语法无效；前端安全头写在 `<meta>` 里实际不生效；CI 还在向构建注入一个已废弃的邮件服务密钥变量。数据库真实策略状态无法从代码确认，这是最高风险项。
2. **首屏被 1MB 静态数据 + 零代码分割拖住**：`src/data/schoolData.ts` 单文件 1.0MB（5262 条记录）被首页与分析页静态 `import`，全部打进主包；实测主 JS **1943 kB（gzip 285 kB）**，构建直接报 500 kB 超限警告。同时缓存层存在 TTL 失效 + 每次进首页清空缓存的组合缺陷，等于「数据很重、缓存又形同虚设」。
3. **业务规则多份实现、彼此矛盾**：志愿生成算法在 `utils` 里有一套、首页「符合条件数量」里又复制了一套、分析页用第三套概率公式和第三份静态数据；本科批次线常量在 `dataUtils.ts`（2025=470）与 `volunteerUtils.ts`（2025=480、2026=486）互相冲突。这类不一致会直接产出**对用户可见的矛盾结论**（同一院校在结果页与分析页概率不同、预警误报）。

实测基线（本轮真实执行）：

| 指标 | 实测值 | 说明 |
|---|---|---|
| `npm run build` | 成功，9.6s | `tsc -b && vite build` |
| `dist` 总大小 | 3.3 MB | |
| 主 JS chunk | **1943.12 kB / gzip 285.01 kB** | 超 500 kB 阈值，无 manualChunks、无路由级拆分 |
| `xlsx` / `exceljs` chunk | 429.53 kB / 940.19 kB | 动态导入，方向正确，但两套并存 |
| CSS | 53.73 kB / gzip 9.09 kB | Tailwind 全量扫描，覆盖良好 |
| `index.html` | 26.81 kB | 体积因生产环境注入 badge 内联脚本而膨胀 |
| `npm run lint` | **52 errors**（`src/` 仅 2 个，`scripts/` 45，`backup/` 5） | lint 只 ignore 了 `dist`，把历史快照与爬虫脚本一起扫；说明 lint 范围与 CI 脱节 |
| `npx vitest run` | 43 passed / 2 files | 仅覆盖 `src/utils` 两个文件 |
| 构建警告 | `scoreDistributionService` 动态+静态双重导入；`schoolData.ts` 超 500KB 触发 Babel 降级 | |

---

## 1. 代码地图与核心数据流

### 1.1 模块划分

```
src/
├── main.tsx / App.tsx          HashRouter，5 条路由，全部静态 import（无 lazy）
├── pages/                      HomePage 1738 行、ResultPage 699、AuthPage 553、
│                               AnalysisPage 506、MajorScorePage 462  —— 页面即"逻辑层"
├── components/                 ProtectedRoute、ErrorBoundary、MajorSchoolModal(287)、Captcha(106)
├── store/                      appStore 443（输入参数+数据+结果+主题+偏好持久化）
│                               authStore 529（Supabase Auth 全流程）
│                               usageStore 148（埋点）
├── services/                   admissionScoreService 360、majorScoreService 375、
│                               scoreDistributionService 326、cacheService 127
├── utils/                      volunteerUtils 1807（算法+Excel 导出）、dataUtils 977（选科解析+位次）、
│                               majorRecommender 382、trendAnalyzer 298、supabaseDataLoader 177、
│                               inputSanitizer 56
├── data/                       schoolData 5365 行/1.0MB（5262 条）、majorData 1248、provinceConfigs 441、
│                               universityLevels 389、universityWebsites 208
├── config/                     examYearConfig、strategyConfig、probabilityCalibration
└── lib/                        supabase.ts（客户端单例 + TABLES 常量）、utils.ts（cn，仅被死代码使用）
```

依赖方向：`pages → store → utils → services → lib/supabase`。
**问题**：`pages` 直接 import `services` 和 `data`（[HomePage.tsx#L19](file:///workspace/HNGK2026-ssgala9x/src/pages/HomePage.tsx#L19)、[AnalysisPage.tsx#L9](file:///workspace/HNGK2026-ssgala9x/src/pages/AnalysisPage.tsx#L9)、[MajorScorePage.tsx#L9](file:///workspace/HNGK2026-ssgala9x/src/pages/MajorScorePage.tsx#L9)），`utils` 反向依赖 `services`，形成「UI 直接拼 SQL 查询」的越层；`store` 反向 import `data` 与 `utils`。没有真正的领域层。

> 逐层走查（四条核心链路到文件与行号、依赖违规 V1–V6、16 个可拆分点、uicraft 审计量表）见配套文档：[code-map-2026-12.md](./code-map-2026-12.md)。

### 1.2 核心链路（首页输入 → 结果页）

```
HomePage(输入分数/选科/策略)
  ├─ effect#1  loadFromSupabase(region)                     appStore:396
  │     └─ supabaseDataLoader:19  → cacheService.clear()  → 4 年 × 分页拉 admission_scores
  │                                 → 按"学校#专业组"聚合 → 剔除最近一年未招生组
  ├─ effect#2  fetchRankInfo(score)  (500ms 防抖)            dataUtils:775
  │     └─ scoreDistributionService.getRankByScore ×(4 年 × ≤4 category)  → 本地插值兜底
  ├─ effect#3  calculateAvailableCount()  ← 与算法重复的筛选器  HomePage:199-292
  └─ handleGenerate → filterSchoolsAsync                    volunteerUtils:1242
        └─ filterSchoolsWithMajors                          volunteerUtils:736-1171
              ├─ 选科校验 → 层次/性质/地域/专业类别过滤
              ├─ 条件性拉全省 major_scores（约 1.7 万条）      :797-835
              ├─ 拉 3 年 score_distribution（每省每年一次）     :840-858
              ├─ 跨年等效分折算 getRefScore → 概率 → 冲稳保     :871-985
              ├─ 名额分配/等距抽样 pickSpread                   :423-475, 1011-1056
              ├─ Promise.all 每所院校 generateMajorRecommendations（1 次网络/校）:1077-1093
              └─ ResultPage ←─ setResults（仅内存）              appStore:205
        └─ 再对每所院校查一次 major_scores 做 matchedMajors    :1283-1397
```

`ResultPage` 渲染 `matchedMajors`（真实数据），而 `majorRecommendations` / `majorSuggestion` 实际没有展示（见 P1-6）。

---

## 2. 问题清单

排序原则：先「安全与数据正确性」，再「性能与可维护性」，最后「体验与卫生」。每项标注影响范围与回归方式。

### 2.1 P0 — 安全与正确性（建议本周内处理）

#### P0-1 RLS 策略多套并存，含危险写权限，真实状态不可验证
- 位置：[security_fix_rls.sql#L1-L95](file:///workspace/HNGK2026-ssgala9x/security_fix_rls.sql#L1-L95)（唯一正确版本）、[enable_rls_all_tables.sql#L1-L45](file:///workspace/HNGK2026-ssgala9x/enable_rls_all_tables.sql#L1-L45)、[enable_rls_score_distribution.sql#L13-L30](file:///workspace/HNGK2026-ssgala9x/enable_rls_score_distribution.sql#L13-L30)、[enable_rls_score_distribution_view.sql#L6-L11](file:///workspace/HNGK2026-ssgala9x/enable_rls_score_distribution_view.sql#L6-L11)
- 现象：
  - `enable_rls_score_distribution.sql` 为 `authenticated` 开放 `INSERT/UPDATE/DELETE ... WITH CHECK(true)`，即任意注册用户可篡改一分一段表；`enable_rls_all_tables.sql` 也在重复创建旧策略。
  - 两套历史脚本虽已加「勿直接执行」注释，但仍在仓库根目录、仍可被误复制执行。
  - `security_fix_rls.sql` 只覆盖 5 张业务表，**未覆盖** `profiles`、`usage_logs`、`volunteer_plans`、`auth_otps`；而 `usage_logs` 的写路径直接来自前端（[usageStore.ts#L82-L91](file:///workspace/HNGK2026-ssgala9x/src/store/usageStore.ts#L82-L91)）。
  - `enable_rls_score_distribution_view.sql#L6` 对普通视图执行 `ALTER VIEW ... ENABLE ROW LEVEL SECURITY`，PostgreSQL 不支持该语法，脚本必然报错（视图安全应使用 `security_invoker` 或 `security_barrier`）。
  - 代码里没有任何「RLS 是否启用」的可验证产物（无迁移目录、无 CI 校验），只能靠人工在 Dashboard 执行。
- 影响：数据完整性 + 越权写入，一旦被利用会污染全部推荐结论，且无法从代码追溯。
- 建议：
  1. 只保留 `security_fix_rls.sql` 一个真源，其余脚本移入 `docs/legacy-sql/`（不删除，保留审计痕迹），文件首行改为「已归档」。
  2. 把 RLS 收敛为幂等迁移：`supabase/migrations/000X_rls.sql`，包含 `ALTER TABLE ... ENABLE RLS` + 仅 `SELECT` 策略 + `profiles`/`usage_logs`/`volunteer_plans` 的 owner 策略。
  3. 增加一次性校验脚本（用 `service_role` 在本地/CI 手动触发）：查 `pg_class.relrowsecurity` 与 `pg_policies`，输出「表 → RLS 开关 → 策略数」，作为体检证据留档。
  4. 修正视图脚本为 `ALTER VIEW ... SET (security_invoker = true)`（PG15+）。
- 回归：校验脚本输出中 9 张表全部 `relrowsecurity = true`，且不存在 `cmd in (INSERT/UPDATE/DELETE)` 且 `roles` 含 `anon` 的策略。

#### P0-2 安全响应头以 `<meta>` 形式声明，实际无效；CSP 又放开 `unsafe-eval`
- 位置：[index.html#L9-L12](file:///workspace/HNGK2026-ssgala9x/index.html#L9-L12)
- 现象：`X-Frame-Options` / `X-Content-Type-Options` 写在 `<meta>` 中浏览器不生效（必须走 HTTP 响应头）；`Content-Security-Policy` 虽可用 meta 生效，但 `frame-ancestors` 在 meta 中同样被忽略；`script-src 'self' 'unsafe-inline' 'unsafe-eval'` 等于放弃 XSS 防护；`connect-src` 仍残留 `https://api.resend.com`（前端已不使用 Resend）。
- 影响：点击劫持与第三方脚本注入风险、XSS 防线形同虚设；同时 CSP 白名单与实际依赖不一致，后续收紧时容易误伤。
- 建议：GitHub Pages 无自定义头能力，两条路任选 —
  - A（推荐）：把静态托管迁到支持 headers 的平台，或在 `gh-pages` 前面加一层 Cloudflare/Netlify（配 `_headers`）；
  - B（最小改动）：保留 meta CSP，但去掉 `'unsafe-eval'`（当前代码不需要 eval；需清理 `vite-plugin-trae-solo-badge` 内联脚本与 `babel-plugin-react-dev-locator`，见 P1-1），并删除 `api.resend.com`；把「需要真正响应头」的部分写进部署文档作为已知限制。
- 回归：`npm run build` 后 `dist/index.html` 无 `unsafe-eval`；浏览器控制台无 CSP 报错，首页/结果页/分析页功能正常。

#### P0-3 CI 向前端构建注入已废弃的邮件服务密钥变量
- 位置：[.github/workflows/deploy.yml#L36-L41](file:///workspace/HNGK2026-ssgala9x/.github/workflows/deploy.yml#L36-L41)
- 现象：构建步骤传入 `VITE_RESEND_API_KEY`、`VITE_RESEND_FROM_EMAIL`，但 `src/` 中已无任何 `RESEND` 引用（前端改用 Supabase 内置 OTP）。`VITE_` 前缀意味着「打包进客户端」，这类变量一旦被引用即公开。
- 影响：把服务端密钥置于「可能被打进产物」的位置，属于高风险的配置债；且与 [.env.example#L1-L12](file:///workspace/HNGK2026-ssgala9x/.env.example#L1-L12) 的说明（「无需配置第三方邮件服务密钥」）自相矛盾。
- 建议：删除这两行 secret 注入；在仓库 Secrets 中吊销该 key；在 `.env.example` 增加一行注释「禁止新增任何 `VITE_` 前缀的服务端密钥」。
- 回归：`grep -r "VITE_RESEND" .` 无结果；构建产物中检索 `re_` 前缀字符串无命中。

#### P0-4 昵称→邮箱 RPC 允许匿名枚举
- 位置：[authStore.ts#L129-L149](file:///workspace/HNGK2026-ssgala9x/src/store/authStore.ts#L129-L149)、[profiles_table_setup.sql#L38-L51](file:///workspace/HNGK2026-ssgala9x/profiles_table_setup.sql#L38-L51)
- 现象：`public.get_email_by_nickname(p_nickname)` 为 `SECURITY DEFINER` 且未设置 `search_path`，`anon` 可直接调用并把任意昵称映射为邮箱；配合前端「该昵称未注册」提示，可批量确认用户是否存在。
- 影响：用户隐私泄露 + 账号枚举，属于合规敏感项；`search_path` 缺失还有函数劫持风险。
- 建议：
  1. 短期：函数加 `SET search_path = public, pg_temp`，并改为 `RETURNS TABLE` 只返回布尔「昵称是否可用」，不返回邮箱；
  2. 中期：昵称登录改为「昵称 → 服务端换取一次性登录票据」（Edge Function），前端不再拿到邮箱；
  3. 前端提示统一为「昵称或密码错误」，避免差异性提示。
- 回归：用 anon key 调 RPC 只得到布尔值；登录失败提示无枚举差异。

#### P0-5 登录态与生成结果都不持久，刷新即「掉线 / 空方案」
- 位置：[ProtectedRoute.tsx#L7-L15](file:///workspace/HNGK2026-ssgala9x/src/components/ProtectedRoute.tsx#L7-L15)、[appStore.ts#L30-L50](file:///workspace/HNGK2026-ssgala9x/src/store/appStore.ts#L30-L50)、[appStore.ts#L205](file:///workspace/HNGK2026-ssgala9x/src/store/appStore.ts#L205)、[ResultPage.tsx#L142-L157](file:///workspace/HNGK2026-ssgala9x/src/pages/ResultPage.tsx#L142-L157)
- 现象：
  - `ProtectedRoute` 只读 `isAuthenticated`，不触发 `checkAuth()` 也不等 `isLoading`。在 `/result` 直接刷新时 store 初始为 `false`，用户会被弹到 `/auth`（其实 Supabase 会话仍然有效）。
  - `results` 只存在内存；`/result` 刷新后命中「暂无志愿方案数据」空态，用户必须回首页重算（重算要重新拉全量投档数据）。
- 影响：核心流程（输入 → 生成 → 查看/导出）在刷新、分享链接、移动端切后台被回收时直接中断，属于体验层面的「硬伤」。
- 建议：
  - `ProtectedRoute` 改为「先 `checkAuth()`，`isLoading` 期间渲染骨架屏，再决定放行/跳转」；
  - `results` 落 `sessionStorage`（带 `schemaVersion` 与生成时间），`/result` 优先读存储；导出前提示「数据生成于 x 分钟前」。
- 回归：登录后在 `/result` 按 F5，仍停留结果页且列表完整；未登录直接访问 `/result` 时先看到骨架屏再跳 `/auth`。

### 2.2 P1 — 性能与功能正确性

#### P1-1 首屏主包 1.94 MB：1 MB 静态数据 + 零代码分割 + 开发插件进生产
- 位置：[schoolData.ts#L19](file:///workspace/HNGK2026-ssgala9x/src/data/schoolData.ts#L19)（5262 条记录，文件 1.0 MB）、[HomePage.tsx#L16](file:///workspace/HNGK2026-ssgala9x/src/pages/HomePage.tsx#L16)、[AnalysisPage.tsx#L9](file:///workspace/HNGK2026-ssgala9x/src/pages/AnalysisPage.tsx#L9)、[App.tsx#L3-L9](file:///workspace/HNGK2026-ssgala9x/src/App.tsx#L3-L9)、[vite.config.ts#L8-L28](file:///workspace/HNGK2026-ssgala9x/vite.config.ts#L8-L28)
- 现象与证据：
  - `SCHOOL_DATA` 是被 `import` 的 TS 字面量数组，必然进主 chunk；构建日志出现 `[BABEL] ... deoptimised the styling of schoolData.ts as it exceeds the max of 500KB`，说明连编译都在为此付出代价。
  - 5 个页面全部静态 import，无 `React.lazy`；`vite.config.ts` 无 `manualChunks`。
  - `build` 里挂了 `babel-plugin-react-dev-locator`（开发定位器）与 `traeBadgePlugin`（生产注入内联脚本 → `index.html` 从 ~1 KB 涨到 26.8 KB），两者都进入生产产物。
- 影响：首屏 JS 下载 + 解析成本高，中低端安卓机上白屏时间明显拉长；静态数据无法被 HTTP 缓存单独命中/更新。
- 建议（低风险、可分步）：
  1. `SCHOOL_DATA` 迁移为 `public/data/schools.json`，运行时 `fetch` + `Cache-Control` 缓存；`HomePage` 只在「云端数据为空」时才按需拉取；
  2. 路由级 `React.lazy` + `manualChunks`（`react`、`supabase`、`router` 分包），`AnalysisPage`/`MajorScorePage` 独立 chunk；
  3. `vite.config.ts` 仅在 `command === 'serve'` 时启用 dev-locator，生产关闭 badge；
  4. 加体积预算（见 P1-13）。
- 回归：`dist/assets/index-*.js` < 500 kB（gzip < 150 kB）；三页主要功能走查通过；Lighthouse 首屏 LCP 有可对比的前后值。

#### P1-2 缓存层「三重失效」：TTL 只对内存生效、每次进首页被清空、大对象写 localStorage
- 位置：[cacheService.ts#L14-L37](file:///workspace/HNGK2026-ssgala9x/src/services/cacheService.ts#L14-L37)（TTL 只检查内存）、[cacheService.ts#L39-L50](file:///workspace/HNGK2026-ssgala9x/src/services/cacheService.ts#L39-L50)（全量 `JSON.stringify` 写 localStorage）、[cacheService.ts#L52-L63](file:///workspace/HNGK2026-ssgala9x/src/services/cacheService.ts#L52-L63)、[supabaseDataLoader.ts#L22-L24](file:///workspace/HNGK2026-ssgala9x/src/utils/supabaseDataLoader.ts#L22-L24)（每次加载都 `clear()`）
- 现象：
  - `getFromCache` 命中 localStorage 分支时**不校验 `timestamp`**，过期数据会一直被返回（`HomePage.tsx#L128-L141` 的注释也承认踩过「坏缓存」坑）。
  - 每次 `loadSchoolDataFromSupabase` 先 `cacheService.clear()`，把刚缓存的 `score_distribution`、`major_scores` 一并清掉；而这条路径在首页每次挂载都会走。
  - `getByProvince` 的专业数据（约 1.7 万条，数 MB JSON）会整块 `JSON.stringify` 写入 localStorage（配额通常 5 MB），失败只 `console.warn`，同时这一步是**主线程同步**。
- 影响：缓存既不可靠又拖慢主线程；换来的网络节省接近零，还会出现「数据更新了但页面还是旧的」。
- 建议：内存缓存为主（Map + TTL），localStorage 只放「小且稳定」的字典（如省份配置）；命中 localStorage 必须校验 TTL；`clear()` 改为 `invalidateByPrefix`，仅在显式「刷新数据」时清理；为单条缓存设置容量上限（如 > 200 KB 不落盘）。
- 回归：连续两次进入首页，第二次网络请求数应显著下降；DevTools → Application 中 `gaokao_cache:*` 总大小 < 1 MB；无 `QuotaExceededError`。

#### P1-3 投档分数线全表拉取：4 年 × 分页 × `select('*')`，且不走缓存
- 位置：[admissionScoreService.ts#L136-L176](file:///workspace/HNGK2026-ssgala9x/src/services/admissionScoreService.ts#L136-L176)（多数方法同构，L53-L133 亦然）、[supabaseDataLoader.ts#L46-L149](file:///workspace/HNGK2026-ssgala9x/src/utils/supabaseDataLoader.ts#L46-L149)
- 现象：`for (const year of ADMISSION_YEARS)` 串行发请求，每年分页 500 条，按 `id` 排序；`select('*')` 取全部列；这三/四年的数据在 `appStore` 中只用于 `refScore` 计算与展示，但每次都全量重来，且**没有任何缓存层**（`cacheService` 只包了 major/score_distribution）。
- 影响：生成方案前的首屏等待主要耗在这里；数据量随年份增长线性放大（4 年 × N/500 次往返）。
- 建议：
  1. 只 `select` 算法与 UI 真正需要的列（`school_name, group_name, group_code, group_number, subject_requirement, score, year, batch_type, province, plan_count`）；
  2. 一次查询用 `year=in.(2023..2026)` 代替 4 次串行；
  3. 在服务端（Supabase）建 `admission_scores_active` 视图或物化视图，直接返回「最近一年仍在招」的聚合结果，把聚合逻辑从浏览器搬到数据库；
  4. 接入 P1-2 修好的缓存。
- 回归：首屏投档数据请求数从「4 年 × 页数」降到 1–2 次；`schoolData.length` 与线上现网一致（对比 `console` 中聚合后条数）。

#### P1-4 专业分数线「全量加载」把主线程拖住
- 位置：[volunteerUtils.ts#L797-L835](file:///workspace/HNGK2026-ssgala9x/src/utils/volunteerUtils.ts#L797-L835)、[HomePage.tsx#L235-L286](file:///workspace/HNGK2026-ssgala9x/src/pages/HomePage.tsx#L235-L286)、[majorScoreService.ts#L99-L141](file:///workspace/HNGK2026-ssgala9x/src/services/majorScoreService.ts#L99-L141)
- 现象：只要用户勾选/排除了任意一个专业，就会 `getByProvince` 拉全省 `major_scores`（代码注释自述约 36 次分页、1.7 万条），随后在渲染线程里做多层 `filter`；首页的 `calculateAvailableCount` 每次参数变化都会重复这一套。
- 影响：勾选专业后输入框明显卡顿；内存占用高；移动端可能触发标签页重载。
- 建议：把「专业 → 院校」映射改为服务端聚合（`major_schools` 视图：`province, school_name, major_names[]`），前端只拿「命中的院校名集合」；首页计数改用防抖 + `useDeferredValue`，避免每次输入都全量计算。
- 回归：勾选 5 个专业后连续修改分数，输入无可感知卡顿（Performance 面板长任务 < 100 ms）。

#### P1-5 单次生成触发 N+1 查询，且其中一个字段完全没有被展示
- 位置：[volunteerUtils.ts#L1077-L1093](file:///workspace/HNGK2026-ssgala9x/src/utils/volunteerUtils.ts#L1077-L1093)、[volunteerUtils.ts#L1283-L1397](file:///workspace/HNGK2026-ssgala9x/src/utils/volunteerUtils.ts#L1283-L1397)、[majorRecommender.ts#L187-L200](file:///workspace/HNGK2026-ssgala9x/src/utils/majorRecommender.ts#L187-L200)
- 现象：
  - 30 个志愿 → `Promise.all` 内每校 1 次 `getBySchoolAndProvince`（`generateMajorRecommendations`）；随后 `filterSchoolsAsync` 又对每校查一次同样的接口（虽有缓存，但仍是 30 次调用 + 30 次缓存读写）。
  - `generateMajorRecommendations(s.name, ...)` 传入的是**专业组名**（如 `清华大学(03)`），而 `ilike '%清华大学(03)%'` 与 `major_scores.school_name`（纯校名）匹配不上；同文件另一处已明确用 `extractSchoolName(result.name)` 去掉组号（[volunteerUtils.ts#L1285](file:///workspace/HNGK2026-ssgala9x/src/utils/volunteerUtils.ts#L1285)），两处口径不一致。命中失败后回落到 `getSchoolMajors()` 静态表，也按组名查不到 → `majorSuggestion` 退化为「请参考院校招生章程选择专业」。
  - 而 `majorRecommendations`/`majorSuggestion` 在 UI 中**从未渲染**（仅 Excel 兜底用到 `majorSuggestion`）。
- 影响：每次生成多出约 30 次网络请求与大量无效计算；用户看到的「推荐专业」来源单一（只靠 `matchedMajors`）。
- 建议：合并为一次批量查询（`school_name in (...)`），按校分组后复用；确认 `majorRecommendations` 的定位——要么在结果页展示（补口径修正），要么删除字段与调用（推荐后者，先降复杂度）。
- 回归：生成方案时的请求数从「2×N」降到 1–2 批；结果页专业区块内容不变。

#### P1-6 同一算法存在三份实现，且首页「符合条件数」与真正生成口径不同
- 位置：[HomePage.tsx#L199-L292](file:///workspace/HNGK2026-ssgala9x/src/pages/HomePage.tsx#L199-L292)（UI 内复制筛选）、[volunteerUtils.ts#L736-L985](file:///workspace/HNGK2026-ssgala9x/src/utils/volunteerUtils.ts#L736-L985)（真正算法）、[dataUtils.ts#L313-L393](file:///workspace/HNGK2026-ssgala9x/src/utils/dataUtils.ts#L313-L393)（`getRefScore`/`getTier`/`getRecommendationReason`）
- 现象：首页卡片的「符合条件 N 个」用一套简化的 `filter`（未做等效分折算、未做下界深度约束、未考虑概率档位），真实的 `filterSchoolsWithMajors` 又是另一套；结果是「显示可填 120 个，点生成后只有 30 个」或反过来「显示 0 个导致按钮禁用」。
- 影响：用户对系统「可信度」的第一个数字就不可靠；也导致维护时双重修改。
- 建议：抽出 `services/volunteerPlanService.ts`（纯函数 + 注入数据），首页只调用同一个 `buildPlan(...)` 的「预估模式」（`countOnly: true`），页面不再持有筛选逻辑。
- 回归：同一组输入下，「符合条件数」≥ 实际生成数，且两处使用同一函数（可用同一测试用例断言）。

#### P1-7 本科批次线常量互相矛盾（数据正确性）
- 位置：[dataUtils.ts#L514-L527](file:///workspace/HNGK2026-ssgala9x/src/utils/dataUtils.ts#L514-L527)（2025 = 470）vs [volunteerUtils.ts#L99-L105](file:///workspace/HNGK2026-ssgala9x/src/utils/volunteerUtils.ts#L99-L105)（2025 = 480，基准年 486）
- 现象：两处都自称「海南省考试局官方」，数值不一致；`dataUtils` 那份还按「物理类/历史类」拆分（注释同时承认海南普通类不分文理），并用 `batch2026 - batch2025` 直接做分差来推历年分数。
- 影响：同一考生在首页位次卡片与结果页「低于本科批线」预警（[volunteerUtils.ts#L1098-L1100](file:///workspace/HNGK2026-ssgala9x/src/utils/volunteerUtils.ts#L1098-L1100)）可能得到相反结论；`batchFactor` 概率下调（[volunteerUtils.ts#L351-L355](file:///workspace/HNGK2026-ssgala9x/src/utils/volunteerUtils.ts#L351-L355)）也随之偏移。
- 建议：批次线收敛为 `src/config/admissionLines.ts` 单一真源（含年份、省份、类别、来源链接、更新日期），删除两份硬编码；补一条测试断言「所有年份的批次线唯一」。
- 回归：新增单测覆盖批次线唯一性与「低于批线」预警；人工核对海南考试局 2025 本科线。

#### P1-8 分析页使用静态数据 + 另一套概率公式，与结果页数字不一致
- 位置：[AnalysisPage.tsx#L57-L74](file:///workspace/HNGK2026-ssgala9x/src/pages/AnalysisPage.tsx#L57-L74)、[trendAnalyzer.ts#L92-L130](file:///workspace/HNGK2026-ssgala9x/src/utils/trendAnalyzer.ts#L92-L130)
- 现象：分析页对 `SCHOOL_DATA`（内置 5262 条静态数据）同步 `map` 计算，使用 `calculateAdmissionProbability`（trendAnalyzer），与结果页的 `calculateComprehensiveAdmissionProbability`（含位次、历史达标率、校准表）完全不同的模型；且 `refRank` 从未赋值，弹窗里「参考位次」永远显示 `-`。数据源也不是云端加载结果。
- 影响：同一院校两页概率不同 → 用户信任崩塌；静态数据与线上库不同步时，分析页会「凭空」展示已不存在的专业组。
- 建议：分析页改为消费 `appStore.schoolData`，概率统一调用 P1-6 抽出的服务；`refRank` 接入 `buildRankAnalysis`；加载态改为真实异步态。
- 回归：随机取 3 所院校，结果页与分析页概率一致；未登录态/空数据态有明确提示。

#### P1-9 「查看全部」把整表渲染进 DOM
- 位置：[MajorScorePage.tsx#L133-L181](file:///workspace/HNGK2026-ssgala9x/src/pages/MajorScorePage.tsx#L133-L181)、[MajorScorePage.tsx#L389-L433](file:///workspace/HNGK2026-ssgala9x/src/pages/MajorScorePage.tsx#L389-L433)
- 现象：`fetchAllData` 分页拉全表（`major_scores` 全量）后 `setData(allData)`，表格无分页、无虚拟滚动，一次渲染上万 `<tr>`；同时筛选下拉的年份 `[2023,2024,2025]`、省份 `['海南','天津','宁夏','其他']` 与 `config/examYearConfig.ts` 的年份口径各自维护。
- 影响：点击「查看全部」大概率卡死/崩溃标签页；年份口径漂移（代码里 `TARGET_YEAR=2027`）。
- 建议：改服务端分页（`range` + `count: 'exact'`）+ 前端分页器；或只允许「按院校/专业检索」；年份与省份从 `examYearConfig`/`provinceConfigs` 派生。
- 回归：点「查看全部」首屏 ≤ 50 行，翻页正常，内存曲线平稳。

#### P1-10 一分一段表查询无分页上限（静默截断风险）
- 位置：[scoreDistributionService.ts#L19-L41](file:///workspace/HNGK2026-ssgala9x/src/services/scoreDistributionService.ts#L19-L41)、[scoreDistributionService.ts#L242-L257](file:///workspace/HNGK2026-ssgala9x/src/services/scoreDistributionService.ts#L242-L257)
- 现象：`select('*')` 且无 `range`，依赖 Supabase 默认返回上限（1000 行）；海南普通类约 650 行暂时安全，但一旦按「省份 × 年份 × 多类别」入库或扩展到 3+1+2 省份，就会静默少行 → 等效分折算错位。
- 影响：位次/等效分/冲稳保在数据量增长时**无报错地变差**。
- 建议：统一分页工具函数；加分页完整性断言（返回行数 == `count`），不足时打日志告警。
- 回归：断言海南 2026 普通类返回行数与 `score_distribution_stats` 一致。

#### P1-11 位次查询失败时没有 `catch`，加载态永久卡住
- 位置：[HomePage.tsx#L143-L197](file:///workspace/HNGK2026-ssgala9x/src/pages/HomePage.tsx#L143-L197)
- 现象：`fetchRankInfo(...).then(...)` 无 `.catch`；`isQuerying` 在请求前被置 `true`，异常时不复位 → 卡片一直转圈，且产生未处理的 Promise rejection。
- 建议：`try/finally` + `AbortController`（输入变化时取消上一次），失败时展示「位次暂不可用 + 重试」。
- 回归：断网后输入分数，卡片出现错误态且可重试。

#### P1-12 类型安全与 CI 门禁缺失
- 位置：[tsconfig.json#L19-L21](file:///workspace/HNGK2026-ssgala9x/tsconfig.json#L19-L21)（`strict:false`、`noUnusedLocals:false`、`noUnusedParameters:false`）、[eslint.config.js#L8](file:///workspace/HNGK2026-ssgala9x/eslint.config.js#L8)（只忽略 `dist`）、[deploy.yml#L32-L34](file:///workspace/HNGK2026-ssgala9x/.github/workflows/deploy.yml#L32-L34)（只有 `npm install` + `build`）
- 现象：全仓库 `strict:false`，`src` 内 2 个 lint error（`_subject` 未使用、`schoolsWithValidMajors` 应为 const）；`scripts/` 45 个、`backup/` 历史快照 5 个 error 让「`npm run lint` 必红」→ 团队自然就不跑 lint；CI 不跑 lint、不跑 test，只在 push 后直接部署。
- 影响：类型与规范问题只能靠人肉，回归风险随改动放大；坏代码可直接上线。
- 建议：lint 只扫 `src`（`scripts/` 单列 ignore 或独立 config）；`deploy.yml` 增加 `lint` + `test` + 体积断言，任一失败不部署；`tsconfig` 分两步收紧（先 `noUnusedLocals/Parameters`，再 `strict`，并对 `src/data` 大文件保持 exclude）。
- 回归：本地 `npm run lint && npm test` 全绿；故意引入一个类型错误，CI 应失败。

#### P1-13 测试只覆盖工具函数，生产路径未被验证；覆盖率脚本不可用
- 位置：[volunteerUtils.test.ts#L1-L40](file:///workspace/HNGK2026-ssgala9x/src/utils/volunteerUtils.test.ts#L1-L40)、[vitest.config.ts#L14-L24](file:///workspace/HNGK2026-ssgala9x/vitest.config.ts#L14-L24)、`package.json`（`test:coverage`）
- 现象：43 个用例集中在 `dataUtils`/`volunteerUtils`，且测的是 `filterSchools`、`analyzeRank`、`getSmartTier` 这些**生产不调用**的函数（生产走 `filterSchoolsAsync`）；两个核心服务在测试里被整体 `vi.mock` 掉，等于网络与聚合逻辑零覆盖；`vitest.config.ts` 的 coverage `exclude` 把 `pages/store/components` 全部排除，`test:coverage` 脚本依赖的 `@vitest/coverage-v8` 并未安装（执行必报错）。
- 影响：绿灯不代表线上路径可用；重构（如 P1-6）没有安全网。
- 建议：
  1. 补 `filterSchoolsWithMajors` 的「假 Supabase」（内存表）集成测试：给定 20 条院校 + 3 年分布，断言冲稳保数量、档位与概率区间；
  2. 补「等效分折算」边界用例（分布缺失、只有一年数据、低于批线）；
  3. 移除对 `filterSchools/analyzeRank/getSmartTier` 的测试或删除这些死函数（见 P2-1）；
  4. 安装覆盖率插件，并给 `services/`、`utils/` 设 60% 起步阈值。
- 回归：`npm run test:coverage` 可执行并输出报告；新增用例覆盖「分数低于批线」「无历史数据」两条分支。

### 2.3 P2 — 可维护性与体验

| 编号 | 位置 | 问题 | 建议 |
|---|---|---|---|
| P2-1 | [volunteerUtils.ts#L229](file:///workspace/HNGK2026-ssgala9x/src/utils/volunteerUtils.ts#L229)、[#L493](file:///workspace/HNGK2026-ssgala9x/src/utils/volunteerUtils.ts#L493)、[#L664](file:///workspace/HNGK2026-ssgala9x/src/utils/volunteerUtils.ts#L664)、[#L1242](file:///workspace/HNGK2026-ssgala9x/src/utils/volunteerUtils.ts#L1242)、[dataUtils.ts#L252](file:///workspace/HNGK2026-ssgala9x/src/utils/dataUtils.ts#L252)、[majorRecommender.ts#L376](file:///workspace/HNGK2026-ssgala9x/src/utils/majorRecommender.ts#L376)、[trendAnalyzer.ts#L243-L299](file:///workspace/HNGK2026-ssgala9x/src/utils/trendAnalyzer.ts#L243-L299)、[useTheme.ts](file:///workspace/HNGK2026-ssgala9x/src/hooks/useTheme.ts)、[Empty.tsx](file:///workspace/HNGK2026-ssgala9x/src/components/Empty.tsx)、[lib/supabase.ts#L27-L32](file:///workspace/HNGK2026-ssgala9x/src/lib/supabase.ts#L27-L32) | 死代码：`analyzeRank`/`getSmartTier`/`isSubjectMatchExtended`/`getMajorDetailText`/`getSmartConfig`+`getScoreLevel`+`getConfigRecommendation` 仅测试或无人调用；`useTheme`/`Empty`/`cn`/`TABLES.VOLUNTEER_PLANS` 未被使用；`loadSchoolDataFromSupabaseByScoreRange` 无人调用 | 一次性删除，并让 lint 的 `no-unused-vars` 覆盖导出面（如 `knip`）防止回潮 |
| P2-2 | 5 处 `ThemeToggle`（[HomePage.tsx#L40](file:///workspace/HNGK2026-ssgala9x/src/pages/HomePage.tsx#L40)、[ResultPage.tsx#L15](file:///workspace/HNGK2026-ssgala9x/src/pages/ResultPage.tsx#L15)、[AuthPage.tsx#L11](file:///workspace/HNGK2026-ssgala9x/src/pages/AuthPage.tsx#L11)、[AnalysisPage.tsx#L21](file:///workspace/HNGK2026-ssgala9x/src/pages/AnalysisPage.tsx#L21)、[MajorScorePage.tsx#L32](file:///workspace/HNGK2026-ssgala9x/src/pages/MajorScorePage.tsx#L32)） | 同一控件 5 份实现，图标/尺寸/无障碍属性各不相同（有的 `aria-label="Toggle theme"` 英文、有的无 aria） | 抽 `components/ThemeToggle.tsx` + `components/AppHeader.tsx`（返回、标题、主题、用户区），页面只传 props |
| P2-3 | [volunteerUtils.ts#L15-L18](file:///workspace/HNGK2026-ssgala9x/src/utils/volunteerUtils.ts#L15-L18) vs [supabaseDataLoader.ts#L8-L11](file:///workspace/HNGK2026-ssgala9x/src/utils/supabaseDataLoader.ts#L8-L11) | `extractSchoolNameKey` 重复实现（且正则口径一致，属于纯复制） | 收敛到 `utils/schoolName.ts`，两处引用 |
| P2-4 | [index.css](file:///workspace/HNGK2026-ssgala9x/src/index.css)（209 行） | 无 `:focus-visible`、无 `prefers-reduced-motion`、无 `.sr-only`；页面中大量 `div/span` 可点击（如专业标签、院校行 `onClick`）无键盘可达性 | 增加全局 focus 样式与动效降级；可点击 `div` 改 `button`；表格行加 `tabIndex` + `role` |
| P2-5 | [MajorScorePage.tsx#L201-L211](file:///workspace/HNGK2026-ssgala9x/src/pages/MajorScorePage.tsx#L201-L211)、[ResultPage.tsx#L169-L201](file:///workspace/HNGK2026-ssgala9x/src/pages/ResultPage.tsx#L169-L201) | 移动端：页头一行挤 4–5 个按钮；返回按钮为纯图标无 `aria-label`；概率条固定 `w-32`；表格仅靠横向滚动 | 页头改两行/抽屉菜单；图标按钮补 `aria-label`；表格在 `<md` 下改卡片列表 |
| P2-6 | [HomePage.tsx#L1702-L1710](file:///workspace/HNGK2026-ssgala9x/src/pages/HomePage.tsx#L1702-L1710) | 所有错误（含文件上传校验、云端加载失败）都只在页面最底部展示，用户在上传卡片处看不到反馈；首屏加载中也会先显示「暂无数据」 | 错误就地展示（上传卡片内联 + Toast）；加载态改用骨架屏，区分「加载中/无数据/加载失败」 |
| P2-7 | [AuthPage.tsx#L432-L436](file:///workspace/HNGK2026-ssgala9x/src/pages/AuthPage.tsx#L432-L436) | 「忘记密码？」是死按钮（无 `onClick`）；无 `resetPasswordForEmail` 流程 | 接入 Supabase 重置密码邮件，或先隐藏该入口 |
| P2-8 | [Captcha.tsx#L12-L21](file:///workspace/HNGK2026-ssgala9x/src/components/Captcha.tsx#L12-L21)、[AuthPage.tsx#L71-L78](file:///workspace/HNGK2026-ssgala9x/src/pages/AuthPage.tsx#L71-L78) | 纯前端 Canvas 验证码，答案在客户端内存中比对，无任何防机器能力（可被脚本绕过），却增加了真人的操作成本 | 交给 Supabase Auth 内置限流；如确需人机校验，接 Turnstile/hCaptcha 服务端校验 |
| P2-9 | [supabase/functions/send-otp/index.ts](file:///workspace/HNGK2026-ssgala9x/supabase/functions/send-otp/index.ts)、[auth_otps_table_setup.sql](file:///workspace/HNGK2026-ssgala9x/auth_otps_table_setup.sql) | 存在第二套 OTP 实现（自建 `auth_otps` 表 + SendGrid），但前端已改用 `signInWithOtp`；`auth_otps_table_setup.sql` 是 0 字节空文件 | 明确保留一套（推荐 Supabase 内置），另一套归档到 `docs/legacy/`；空文件删除 |
| P2-10 | [volunteerUtils.ts#L1465-L1807](file:///workspace/HNGK2026-ssgala9x/src/utils/volunteerUtils.ts#L1465-L1807) | 导出逻辑同时打包 `exceljs`（940 kB）与 `xlsx`（430 kB）两套库，失败回退无用户提示；导出代码与算法同处一个 1807 行文件 | 抽 `utils/exportPlan.ts`，统一用 `exceljs`，`xlsx` 仅保留在 Excel 导入路径；失败时 Toast 提示 |
| P2-11 | [index.html](file:///workspace/HNGK2026-ssgala9x/index.html)、[vite.config.ts#L8](file:///workspace/HNGK2026-ssgala9x/vite.config.ts#L8) | `base: '/HNGK2026/'` 与仓库名强耦合，换仓库/自定义域名需改代码；`lang="zh-CN"` 正确，但缺 `theme-color`、缺 PWA/离线能力 | 用 `VITE_BASE` 环境变量注入；补充 `theme-color`；是否上 PWA 另议 |
| P2-12 | `README.md` | 仍是 Vite 模板文案，与项目无关；真实说明在 `DEV_DOCUMENTATION.md`（28 KB）与 `.trae/documents/` 4 份计划文档中 | README 重写为「30 秒跑起来 + 架构图 + 命令 + 环境变量 + 已知限制」，其余文档加索引 |
| P2-13 | 仓库根目录 | 3160 个受管文件中包含 `edge_profile/`（310 个浏览器配置文件）、`data/hainan_scores/`（约 2900 个 JSON）、`admission_scores_data.json`（2.4 MB）、`import_hainan_major_scores.sql`（1.7 MB）、12 个 `hainan_data_batch_*.sql`、26 个根目录 `*.py`、`debug_*.png`、`test_page.html` | 按团队边界「不改内容」但**移出版本管理**：迁到独立 `hainan-data` 仓库或对象存储，本仓库用 `.gitignore` + 一份 `data/README` 说明来源；`.git` 已 6.7 MB 且会继续膨胀 |
| P2-14 | [package.json#L14-L37](file:///workspace/HNGK2026-ssgala9x/package.json#L14-L37) | `@playwright/test`、`playwright`、`axios`、`dotenv`、`exceljs`、`xlsx` 放在 `dependencies`（其中 playwright/axios/dotenv 前端完全未引用），`name` 仍是 `trae-project` | 依赖归位（爬虫/脚本依赖移 devDeps 或独立 workspace）；项目名改为 `hngk2026` |
| P2-15 | [appStore.ts#L225-L361](file:///workspace/HNGK2026-ssgala9x/src/store/appStore.ts#L225-L361) | 每次 toggle 都同步 `JSON.stringify` 写 localStorage；`HomePage` 用 `useAppStore()` 解构整个 store（[HomePage.tsx#L70-L114](file:///workspace/HNGK2026-ssgala9x/src/pages/HomePage.tsx#L70-L114)），任一字段变化会重渲染 1700 行组件树 | 偏好写入改 `debounce`/`requestIdleCallback`；改用细粒度 selector（`useAppStore(s => s.baseScore)`）或 `useShallow` |
| P2-16 | [appStore.ts#L52-L132](file:///workspace/HNGK2026-ssgala9x/src/store/appStore.ts#L52-L132)、[HomePage.tsx#L61-L1738](file:///workspace/HNGK2026-ssgala9x/src/pages/HomePage.tsx#L61-L1738) | 单 store 承载主题/地区/输入/数据/结果/位次 6 类状态；页面 1738 行混合 12 个卡片区块、3 个 effect 内的业务计算与 1 处算法复制 | 拆 `stores/preferences`、`stores/dataset`、`stores/plan`；页面按卡片拆子组件（`ScoreCard`/`SubjectPicker`/`MajorPicker`/`TierPicker`） |
| P2-17 | [schoolData.ts#L5358-L5385](file:///workspace/HNGK2026-ssgala9x/src/data/schoolData.ts#L5358-L5385)、[volunteerUtils.ts#L87-L124](file:///workspace/HNGK2026-ssgala9x/src/utils/volunteerUtils.ts#L87-L124)、[dataUtils.ts#L338-L350](file:///workspace/HNGK2026-ssgala9x/src/utils/dataUtils.ts#L338-L350) | 「31 个地区可选」但只有海南/天津有数据、批次线与考生规模常量；`isHighScoreSystem` 只认海南；`['海南'].includes(...)` 共 14 处（HomePage 8、volunteerUtils 3、dataUtils 2、ResultPage 1），海南的 900 分制特例散落在 UI 与算法中 | 建 `config/provinceProfiles.ts`（满分制、批次线、考生规模、是否 3+3、分数区间），页面与算法只读 profile；`AVAILABLE_REGIONS` 由「有数据的省份」派生，避免给出会 500 的选项 |

---

## 3. 分批次改进路线（高价值低风险优先）

原则：每批独立可发布、可回滚；先「止血与门禁」，再「性能」，最后「重构」。**不建议**在第一、二批里动 `volunteerUtils` 的概率权重与档位逻辑——那需要在测试网铺好之后做。

### 批次 0：安全止血（预计改动 6 个文件，1 人日内）

| 项 | 动作 | 涉及文件 |
|---|---|---|
| 0-1 | 归档 3 个历史 RLS 脚本，只留 `security_fix_rls.sql`；补 `profiles/usage_logs/volunteer_plans` 策略；修正视图脚本语法 | `enable_rls_*.sql`、`security_fix_rls.sql` |
| 0-2 | 用 service_role 跑一次「RLS 实际状态」核查并把输出存档 | 新增 `scripts/audit_rls.sql`（只读） |
| 0-3 | 删除 `VITE_RESEND_*` 注入并吊销密钥；`.env.example` 增加「禁止 VITE_ 前缀服务端密钥」注释 | `deploy.yml`、`.env.example` |
| 0-4 | CSP 去 `unsafe-eval` 与 `api.resend.com`；标注 meta 头限制 | `index.html` |
| 0-5 | `get_email_by_nickname` 加 `search_path`、改为只返回布尔 | `profiles_table_setup.sql`（新迁移） |
| 0-6 | `ProtectedRoute` 等 `checkAuth`/`isLoading`；`results` 落 `sessionStorage` | `ProtectedRoute.tsx`、`appStore.ts`、`ResultPage.tsx` |

验收：RLS 核查输出 9 张表全绿且无 `anon` 写策略；刷新 `/result` 不掉登录、不丢方案；构建产物无机密特征串。
回滚：`deploy.yml`/`index.html` 单文件 revert 即可；数据库侧所有改动为「加策略」，回滚用 `DROP POLICY`。

### 批次 1：工程门禁与仓库卫生（2 人日）

| 项 | 动作 | 涉及文件 |
|---|---|---|
| 1-1 | lint 范围收敛到 `src`，`scripts/`、`backup/` 独立 ignore 或独立 config；修掉 `src` 2 个 error | `eslint.config.js`、`volunteerUtils.ts#L122/#L795` |
| 1-2 | CI 增加 `lint` + `test` + 产物体积断言；`npm install` → `npm ci` | `deploy.yml` |
| 1-3 | 打开 `noUnusedLocals/Parameters`；`strict` 暂不动，按目录分批 | `tsconfig.json` |
| 1-4 | 装 `@vitest/coverage-v8`，修 `test:coverage`，设 60% 阈值 | `package.json`、`vitest.config.ts` |
| 1-5 | 删除 P2-1 死代码；删除 `Empty.tsx`/`useTheme.ts`/`lib/utils.ts`（若无引用） | 多文件 |
| 1-6 | 大文件与采集产物移出版本管理（保留历史，不改内容） | `.gitignore`、`docs/` 说明 |
| 1-7 | README 重写 | `README.md` |

验收：`npm run lint && npm run test && npm run build` 本地全绿；CI 在 PR 上拦截；仓库文件数从 3160 降到 ~150。
回滚：均为配置/删除类改动，`git revert` 单提交即可。

### 批次 2：首屏性能（3–4 人日，收益最大）

| 项 | 动作 | 预计收益 |
|---|---|---|
| 2-1 | `SCHOOL_DATA` → `public/data/schools.json` + 按需 `fetch`（仅在云端无数据/分析页降级时加载） | 主包 −900 kB 量级 |
| 2-2 | 路由级 `React.lazy` + `manualChunks`（react / supabase / router / excel） | 首屏 JS 再降，缓存友好 |
| 2-3 | `vite.config.ts` 生产环境移除 `react-dev-locator` 与 badge 插件 | `index.html` 26.8 kB → ~1 kB，去掉内联脚本（配合 P0-2 CSP） |
| 2-4 | 修 `cacheService`：内存 TTL 统一校验、`clear()` 改按前缀失效、大对象不落盘 | 二次进入接近 0 请求 |
| 2-5 | `admissionScoreService` 列裁剪 + `year in (...)` + 接缓存 | 首屏请求数与传输量明显下降 |
| 2-6 | 首页 `availableCount` 防抖 + `useDeferredValue`；store 改细粒度 selector | 输入不卡顿 |

验收：主 chunk < 500 kB（gzip < 150 kB）；`index.html` < 3 kB；连续两次进首页，第二次网络请求数下降 ≥ 70%；首页输入分数无明显掉帧。
回滚：2-1/2-2 若出问题，`SCHOOL_DATA` 仍保留导出（先并存一段时间，切换后再删）。

### 批次 3：数据访问层重构（4–5 人日）

1. 新建 `src/services/repository/`：统一 `pagedSelect()`（列裁剪、分页、`count` 校验、重试），替换 4 个 service 里 12 处几乎相同的 `while + range` 循环（可删掉约 300 行重复代码）。
2. 服务端聚合：`admission_scores_active`（最近在招专业组）、`major_schools`（专业→院校集合）、`score_distribution_stats` 保持；前端不再传 1.7 万条专业数据。
3. 生成链路批量化：`school_name in (...)` 一次拿 30 所院校的专业数据，替代 2×N 次调用（P1-5）。
4. 保存方案：`volunteer_plans` 表落库（`lib/supabase.ts#L29` 已声明但未使用），为「刷新/多端」提供第二道保险。

验收：生成 30 个志愿的请求数 ≤ 8；专业勾选场景内存 < 50 MB；`ResultPage` 刷新可恢复。
回滚：新仓库层与旧 service 并存，按页面灰度切换。

### 批次 4：算法与 UI 解耦（5–6 人日，风险最高）

1. 抽 `services/volunteerPlanService.ts`：入参显式化（`PlanInput`），数据由调用方注入 → 可测试、可复用；首页计数与结果页共用（P1-6）。
2. 统一概率模型：只保留 `calculateComprehensiveAdmissionProbability` 一条链路，`trendAnalyzer.calculateAdmissionProbability` 降级为内部工具或删除（P1-8）。
3. 批次线/考生规模/年份口径收敛到 `config/`（P1-7、P1-9）。
4. `volunteerUtils` 拆分为 `plan/filter.ts`、`plan/tier.ts`、`plan/probability.ts`、`export/plan.ts`，单文件 ≤ 300 行。
5. 补集成测试：内存假数据 → 断言冲稳保数量、概率区间、等效分结果；再加「回测脚本」进 CI（`scripts/backtestProbability.ts` 已有，改为可重复执行的 test）。

验收：结果页与分析页对同一院校概率一致；批次线唯一且可追溯到来源；单测覆盖 `services/` ≥ 60%；`volunteerUtils.ts` 消失（拆为 4 个文件）。
回滚：每个抽取步骤独立提交，保留旧函数作为薄包装直至测试通过。

### 批次 5：体验与无障碍（3–4 人日）

- 骨架屏 / 空态 / 错误重试三态标准化（`components/AsyncState.tsx`）；
- 移动端页头与筛选区重排，宽表改卡片；
- `focus-visible` + `prefers-reduced-motion` + 表单 `label/id` 关联 + 图标按钮 `aria-label`；
- 「忘记密码」接通 Supabase 重置邮件；客户端验证码下线（P2-7/P2-8）；
- 导出统一 `exceljs`，失败给 Toast；
- 结果页增加「生成时间 + 数据版本」提示，降低用户对概率的过度信任。

验收：Lighthouse Accessibility ≥ 90；iPhone SE 宽度（375px）无横向滚动；键盘可完成「输入分数 → 选科 → 生成 → 导出」。

---

## 4. 通用回归清单（每批发布前执行）

1. `npm ci && npm run lint && npm run test && npm run build` 全绿；看构建日志是否有新的 chunk 超限/重复导入警告。
2. 首屏：未登录 → 选海南 + 3 门选科 + 分数 600 → 「符合条件」数字 > 0 且生成按钮可用。
3. 生成：结果数量 == 所选志愿数；冲/稳/保比例贴近策略配置（±1）；每校专业组 ≤ 2。
4. 一致性抽查 3 所院校：结果页概率与「风险评估」数值关系合理；分析页同院校概率一致（批次 4 后）。
5. 导出：Excel 可打开，基准分数 == 用户输入分数，两个工作表都在。
6. 刷新与回退：`/result` 刷新不丢数据；返回首页保留输入；切地区后选科被清空。
7. 断网/慢网：位次卡片与数据卡片出现错误态而非无限转圈。
8. 安全：`dist` 产物中检索 `service_role`、`re_`、`eyJ` 无命中；未登录直接访问 `/analysis` 跳登录。

---

## 5. 附：目标指标（建议写入 README 并在 CI 断言）

| 指标 | 现状 | 目标 |
|---|---|---|
| 主 JS chunk (gzip) | 285.01 kB | ≤ 150 kB |
| 最大 chunk | 1943 kB | ≤ 500 kB |
| `index.html` | 26.81 kB | ≤ 3 kB |
| `npm run lint` 错误 | 52 | 0（`src` 先行，`scripts` 隔离） |
| 单测文件 / 用例 | 2 / 43 | ≥ 8 / ≥ 120，覆盖 `services` ≥ 60% |
| 生成方案网络请求数 | 约 2×N + 投档全表 | ≤ 8 |
| 重复/死代码文件 | 5 个 ThemeToggle、2 份 `extractSchoolNameKey`、7 个未调用导出 | 0 |
| 受版本管理文件数 | 3160 | ≤ 200（数据/采集产物外置） |

> 说明：本报告所有行号基于 `main@69355ce`；批次实施后请以当次 diff 为准更新引用。
