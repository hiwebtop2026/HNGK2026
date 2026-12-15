# HNGK2026 体验盘点与优化优先级（v1.1.0）

> 版本：v1.1.0（commit `ca4b714`）｜作者：产品原型工程师｜类型：体验走查 + 基线定义（不含业务代码改动）
> 约束：本轮不改算法权重与阈值；涉及概率口径的表述变更，先与架构师确认后再落地。

---

## 0. 结论先行

1. **核心路径存在「不可恢复」级断点**：结果页刷新即掉登录、回到登录页，重新登录后方案为空。考生在招生季反复查询的场景下，这是一次性劝退。
2. **首屏把「还在加载」呈现成「没有数据」**：云端数据加载期间上传卡显示「暂无数据」、生成按钮禁用且不说明原因，考生会把系统判为「坏了」。
3. **移动端实际未适配**：五个页面共 3,992 行 JSX，全仓仅 27 处响应式前缀（`sm` 3 / `md` 16 / `lg` 8），首页主操作按钮位于第 5 屏之后（估算），结果页横向挤压。
4. **状态与无障碍是「零件缺失」而非「打磨不足」**：全仓 `aria-*` 仅 5 处、`role` 0 处、`htmlFor` 0 处、`aria-live` 0 处、`th scope` 0 处；空态组件仍是占位字符串「Empty」。
5. **建议本轮只做 3 件事**：P0-01 方案与登录态可恢复、P0-02 加载与禁用原因可解释、P0-03 结果页移动端可用。三项完成前，不建议投入 P2 的视觉打磨。

**优先级统计**：P0 3 项、P1 7 项、P2 4 项。P0 合计影响 2 个页面 + 2 个守卫/状态模块，预计可在一个批次内完成并验收。

---

## 1. 走查范围与方法

| 项目 | 说明 |
|---|---|
| 走查页面 | `HomePage`、`ResultPage`、`AuthPage`、`MajorScorePage`、`AnalysisPage`（含 `MajorSchoolModal`、`ProtectedRoute`、`ErrorBoundary`、`Empty`） |
| 走查路径 | 首页输入分数/选科/偏好 → 生成冲稳保方案 → 结果展示 → 导出 → 返回修改 → 刷新/重进 |
| 方法 | 逐行代码走查 + 状态机推演（含刷新、断网、未登录直达、数据为空、筛选过窄 5 类分支）+ 静态指标统计（响应式类、ARIA、对比度、DOM 规模） |
| 未做 | 未启动实机（工作区无 `node_modules`），视觉结论基于组件结构与样式类推演；建议开发实现后用真机 375px 截图复核 |
| 参照 | `DEV_DOCUMENTATION.md` §3、§10 优化清单；v1.1.0 变更记录 |

---

## 2. 五页走查：体验断点

### 2.1 HomePage（`src/pages/HomePage.tsx`，1758 行）

| 编号 | 现象 | 代码位置 | 考生影响 | 级别 |
|---|---|---|---|---|
| H-1 | 云端数据异步加载期间 `schoolData=[]`，上传卡直接显示「{地区}暂无数据 / 请上传Excel」，加载完成后才变「数据已加载」 | [HomePage.tsx#L850-L870](file:///workspace/HNGK2026-9iqymu9e/src/pages/HomePage.tsx#L850-L870)、加载逻辑 [L132-L161](file:///workspace/HNGK2026-9iqymu9e/src/pages/HomePage.tsx#L132-L161) | 数据返回前（常见数百毫秒至数秒）被判定为「无数据」，误以为要自己上传 Excel | P0 |
| H-2 | 生成按钮 `disabled` 条件含 `availableCount===0`、`!isSubjectSelectionValid` 等 5 个条件，只有选科不完整时才有文案；其余情况按钮灰掉但无原因 | [L1704](file:///workspace/HNGK2026-9iqymu9e/src/pages/HomePage.tsx#L1704)、[L1697-L1701](file:///workspace/HNGK2026-9iqymu9e/src/pages/HomePage.tsx#L1697-L1701) | 「为什么不能点」无解，只能反复试 | P0 |
| H-3 | 生成入口在页面最底部；移动端需依次穿过 ≥10 个区块（地区与选科、上传、分数、选科数量、策略、专业方向、专业偏好，以及右栏层次/性质/地域 3 张筛选卡） | [L1680-L1731](file:///workspace/HNGK2026-9iqymu9e/src/pages/HomePage.tsx#L1680-L1731) | 移动端主操作不可达（估算 ≥5 屏） | P0 |
| H-4 | 位次查询用固定 70% 宽度的脉冲条冒充进度，并写「正在从{省}省考试局获取位次信息」；实际读自建 `score_distribution` 表 | [L955-L965](file:///workspace/HNGK2026-9iqymu9e/src/pages/HomePage.tsx#L955-L965) | 假进度 + 假数据来源，破坏信任 | P1 |
| H-5 | 策略卡用「冲 +10 分 / 稳 ±3 分 / 保 -15 分」描述，但分档实际按概率阈值判定（`wenThreshold`/`baoThreshold`）；结果页参数条又写「按概率动态判定」 | [L1196-L1213](file:///workspace/HNGK2026-9iqymu9e/src/pages/HomePage.tsx#L1196-L1213) vs [strategyConfig.ts#L12-L17](file:///workspace/HNGK2026-9iqymu9e/src/config/strategyConfig.ts#L12-L17)、[ResultPage.tsx#L215](file:///workspace/HNGK2026-9iqymu9e/src/pages/ResultPage.tsx#L215) | 同一产品两套分档心智模型 | P1（口径待确认） |
| H-6 | 两套专业筛选并存：「重点专业方向」（按院校名匹配类目）与「专业偏好」（查 `major_scores`）；二者叠加过滤，易得 0 结果 | [L1216-L1266](file:///workspace/HNGK2026-9iqymu9e/src/pages/HomePage.tsx#L1216-L1266)、[L1268-L1488](file:///workspace/HNGK2026-9iqymu9e/src/pages/HomePage.tsx#L1268-L1488)、过滤逻辑 [L219-L312](file:///workspace/HNGK2026-9iqymu9e/src/pages/HomePage.tsx#L219-L312) | 选得越多结果越少且无解释 | P1 |
| H-7 | 62 个专业按钮一次性渲染在 `max-h-60`（240px）内滚动容器里；无搜索框 | [L1423-L1485](file:///workspace/HNGK2026-9iqymu9e/src/pages/HomePage.tsx#L1423-L1485)、[majorData.ts#L1180](file:///workspace/HNGK2026-9iqymu9e/src/data/majorData.ts#L1180) | 移动端内外滚动嵌套、手势冲突；按名称查找成本高 | P1 |
| H-8 | 顶部右侧同时放「用户邮箱 + 退出 + 专业分数线 + 主题」，无换行 | [L579-L639](file:///workspace/HNGK2026-9iqymu9e/src/pages/HomePage.tsx#L579-L639) | 375px 宽度横向溢出 | P0（并入移动端） |
| H-9 | 文件上传卡占据首屏黄金位置，但数据已自动从云端加载；Excel 导入属维护动作 | [L809-L872](file:///workspace/HNGK2026-9iqymu9e/src/pages/HomePage.tsx#L809-L872) | 考生被「要上传表格吗」误导 | P2 |
| H-10 | 所有错误都渲染在生成按钮下方，文件上传错误也在同一处 | [L1722-L1730](file:///workspace/HNGK2026-9iqymu9e/src/pages/HomePage.tsx#L1722-L1730) | 触发点在页面上方时，错误在屏幕外 | P1（并入状态基线） |

### 2.2 ResultPage（`src/pages/ResultPage.tsx`，699 行）

| 编号 | 现象 | 代码位置 | 考生影响 | 级别 |
|---|---|---|---|---|
| R-1 | `results` 只存在内存（Zustand 默认值 `[]`），无任何持久化 | [appStore.ts#L205](file:///workspace/HNGK2026-9iqymu9e/src/store/appStore.ts#L205)、[L365](file:///workspace/HNGK2026-9iqymu9e/src/store/appStore.ts#L365) | 刷新/切后台返回即丢方案 | P0 |
| R-2 | `/result` 被 `ProtectedRoute` 包裹，守卫同步读取 `isAuthenticated`（默认 `false`），而 `checkAuth()` 只在首页/登录页挂载时调用 | [ProtectedRoute.tsx#L11](file:///workspace/HNGK2026-9iqymu9e/src/components/ProtectedRoute.tsx#L11)、[App.tsx#L63-L70](file:///workspace/HNGK2026-9iqymu9e/src/App.tsx#L63-L70)、[HomePage.tsx#L126-L129](file:///workspace/HNGK2026-9iqymu9e/src/pages/HomePage.tsx#L126-L129) | 刷新结果页 → 直接跳登录页；重新登录后 `results=[]` → 「暂无志愿方案数据」 | P0 |
| R-3 | 无「保存方案 / 我的方案」能力：`TABLES.VOLUNTEER_PLANS` 仅是常量，无读写代码 | [lib/supabase.ts#L29](file:///workspace/HNGK2026-9iqymu9e/src/lib/supabase.ts#L29) | 无法留存、无法跨设备查看 | P1 |
| R-4 | 返回按钮调用 `clearResults()`，方案立即销毁；浏览器后退再前进无法恢复 | [L78-L82](file:///workspace/HNGK2026-9iqymu9e/src/pages/ResultPage.tsx#L78-L82)、[appStore.ts#L440-L442](file:///workspace/HNGK2026-9iqymu9e/src/store/appStore.ts#L440-L442) | 想「回去改一个条件」= 方案作废 | P1 |
| R-5 | 列表行 `flex gap-5` + 概率块固定 `w-32` + 历年线 `gap-6`，手机端挤压 | [L369-L421](file:///workspace/HNGK2026-9iqymu9e/src/pages/ResultPage.tsx#L369-L421)、[L497-L523](file:///workspace/HNGK2026-9iqymu9e/src/pages/ResultPage.tsx#L497-L523) | 院校名与概率互相挤占，需横向滚动 | P0 |
| R-6 | 导出无成功反馈（无 toast/文件名提示），失败仅 `console.error` 后静默降级 | [L61-L76](file:///workspace/HNGK2026-9iqymu9e/src/pages/ResultPage.tsx#L61-L76)、[volunteerUtils.ts#L1686-L1693](file:///workspace/HNGK2026-9iqymu9e/src/utils/volunteerUtils.ts#L1686-L1693) | 不确定是否导出成功，重复点击 | P1 |
| R-7 | 「录取概率」无口径说明；「趋势值 3.42」「波动 0.15」直接暴露算法内部量，无单位/解释 | [L403-L479](file:///workspace/HNGK2026-9iqymu9e/src/pages/ResultPage.tsx#L403-L479) | 考生无法判断这些数字该信到什么程度 | P1 |
| R-8 | 冲/稳/保颜色：首页策略卡冲=红、稳=琥珀、保=绿；`DEV_DOCUMENTATION` §4.2 表为红/黄/绿；结果页 `getTierStyle` 用 orange/yellow/green | [ResultPage.tsx#L84-L115](file:///workspace/HNGK2026-9iqymu9e/src/pages/ResultPage.tsx#L84-L115) | 文档、首页、结果页三处色值不完全一致 | P2 |

### 2.3 AuthPage（`src/pages/AuthPage.tsx`，553 行）

| 编号 | 现象 | 代码位置 | 考生影响 | 级别 |
|---|---|---|---|---|
| A-1 | 「忘记密码？」是纯按钮，无 `onClick`；`authStore` 也没有重置密码方法 | [L435-L437](file:///workspace/HNGK2026-9iqymu9e/src/pages/AuthPage.tsx#L435-L437) | 账号找回是死路（注册后忘记密码即永久失去方案保存能力） | P1 |
| A-2 | 注册依赖邮箱确认：`signUp` 无 session 时提示「请查收邮件完成验证后登录」，但页面无「去登录」引导；若项目关闭了邮件确认，则该分支为死路 | [authStore.ts#L211-L223](file:///workspace/HNGK2026-9iqymu9e/src/store/authStore.ts#L211-L223)、[AuthPage.tsx#L448-L453](file:///workspace/HNGK2026-9iqymu9e/src/pages/AuthPage.tsx#L448-L453) | 注册成功但用不了，不知道下一步 | P1 |
| A-3 | `sendOtp` / `verifyOtpAndRegister` 已在 store 实现，但页面从未调用（死代码）；UI 用「密码 + 图形验证码」 | [authStore.ts#L237-L379](file:///workspace/HNGK2026-9iqymu9e/src/store/authStore.ts#L237-L379) | 两套注册路径，只有一套可见，维护与口径分叉 | P1 |
| A-4 | 图形验证码无替代方案（无语音/无障碍），刷新只能点图片；失败后清空输入但不聚焦 | [Captcha.tsx](file:///workspace/HNGK2026-9iqymu9e/src/components/Captcha.tsx)、[AuthPage.tsx#L71-L78](file:///workspace/HNGK2026-9iqymu9e/src/pages/AuthPage.tsx#L71-L78) | 视障/色弱考生无法完成注册 | P1（并入无障碍） |
| A-5 | 「登录/注册」是普通 button 伪装 tab，无 `role="tablist"`/`aria-selected`；`label` 无 `htmlFor`，输入框无 `id`/`aria-invalid`/`aria-describedby` | [L236-L257](file:///workspace/HNGK2026-9iqymu9e/src/pages/AuthPage.tsx#L236-L257)、[L292-L368](file:///workspace/HNGK2026-9iqymu9e/src/pages/AuthPage.tsx#L292-L368) | 读屏不播报当前表单与错误归属 | P1 |
| A-6 | 注册引导弹窗无 `role="dialog"`、无 ESC、无焦点陷阱 | [L481-L550](file:///workspace/HNGK2026-9iqymu9e/src/pages/AuthPage.tsx#L481-L550) | 键盘用户被困或逃逸 | P1 |
| A-7 | 未登录时首页全量可填，点击生成才提示「请先注册」；`/majorscore`、`/analysis` 却被守卫直接拦截 | [HomePage.tsx#L474-L479](file:///workspace/HNGK2026-9iqymu9e/src/pages/HomePage.tsx#L474-L479)、[App.tsx#L79-L86](file:///workspace/HNGK2026-9iqymu9e/src/App.tsx#L79-L86) | 登录时机不可预期，中途跳转丢上下文 | P0（并入守卫） |

### 2.4 MajorScorePage（`src/pages/MajorScorePage.tsx`，462 行）

| 编号 | 现象 | 代码位置 | 考生影响 | 级别 |
|---|---|---|---|---|
| M-1 | 年份写死 `[2023, 2024, 2025]`、默认 2025；而 `TARGET_YEAR=2027`、`HISTORY_YEARS=[2026,2025,2024]`、首页上传卡写「2024-2026年」 | [L57](file:///workspace/HNGK2026-9iqymu9e/src/pages/MajorScorePage.tsx#L57)、[examYearConfig.ts#L17-L32](file:///workspace/HNGK2026-9iqymu9e/src/config/examYearConfig.ts#L17-L32) | 三个页面三个年份口径，考生不知道该看哪年 | P1 |
| M-2 | 省份下拉写死 `['海南','天津','宁夏','其他']`，与 `PROVINCES`（31 项）不一致；选科要求也是写死 5 项 | [L58-L60](file:///workspace/HNGK2026-9iqymu9e/src/pages/MajorScorePage.tsx#L58-L60)、[schoolMeta.ts#L21-L52](file:///workspace/HNGK2026-9iqymu9e/src/data/schoolMeta.ts#L21-L52) | 换省份后筛不到数据 | P1 |
| M-3 | 「查看全部」分页拉全表后一次性渲染进 DOM，无虚拟滚动、无分页控件；表格 9 列 | [L133-L181](file:///workspace/HNGK2026-9iqymu9e/src/pages/MajorScorePage.tsx#L133-L181)、[L373-L436](file:///workspace/HNGK2026-9iqymu9e/src/pages/MajorScorePage.tsx#L373-L436) | 低端机卡死；移动端必须横向拖 9 列 | P1 |
| M-4 | 查询异常与「无结果」共用同一个「未找到相关数据」空态，错误被吞 | [L105-L109](file:///workspace/HNGK2026-9iqymu9e/src/pages/MajorScorePage.tsx#L105-L109)、[L366-L371](file:///workspace/HNGK2026-9iqymu9e/src/pages/MajorScorePage.tsx#L366-L371) | 网络失败被理解为「确实没有」 | P1 |
| M-5 | 搜索需点按钮，输入不触发；`useEffect` 仅在筛选变化时刷新，输入院校名后不查 | [L184-L188](file:///workspace/HNGK2026-9iqymu9e/src/pages/MajorScorePage.tsx#L184-L188) | 输入后看到的仍是旧结果 | P2 |
| M-6 | 表头 `th` 无 `scope`；暗色下 `divide-gray-200`、`hover:bg-gray-50/50` 写死浅色 | [L388-L393](file:///workspace/HNGK2026-9iqymu9e/src/pages/MajorScorePage.tsx#L388-L393) | 读屏表头不关联；暗色下分隔线突兀 | P2 |
| M-7 | 主题切换按钮做成柱状图图标且无 `aria-label` | [L32-L42](file:///workspace/HNGK2026-9iqymu9e/src/pages/MajorScorePage.tsx#L32-L42) | 图标语义错误 | P2 |

### 2.5 AnalysisPage（`src/pages/AnalysisPage.tsx`，520 行）

| 编号 | 现象 | 代码位置 | 考生影响 | 级别 |
|---|---|---|---|---|
| N-1 | `schools.length === 0` 时计算占比 → `NaN%`（4 处），且数据加载失败只 `console.error`，无错误态 | [L215-L246](file:///workspace/HNGK2026-9iqymu9e/src/pages/AnalysisPage.tsx#L215-L246)、[L310](file:///workspace/HNGK2026-9iqymu9e/src/pages/AnalysisPage.tsx#L310)、[L57-L88](file:///workspace/HNGK2026-9iqymu9e/src/pages/AnalysisPage.tsx#L57-L88) | 页面出现「NaN%」，且无重试入口 | P1 |
| N-2 | 直达 `/analysis` 且 `baseScore=null` 时标题渲染「基于您的分数 null 分」；概率以 `null` 参与计算 | [L155](file:///workspace/HNGK2026-9iqymu9e/src/pages/AnalysisPage.tsx#L155) | 语义崩坏 | P1 |
| N-3 | 本页「录取概率」用 `calculateAdmissionProbability`（分差阶梯粗估），结果页用综合概率（等效分+位次+回测校准）；代码注释已承认口径不同 | [L66-L75](file:///workspace/HNGK2026-9iqymu9e/src/pages/AnalysisPage.tsx#L66-L75)、[probabilityCalibration.ts](file:///workspace/HNGK2026-9iqymu9e/src/config/probabilityCalibration.ts) | 同一院校两页数字不一致 | P1（需架构师拍板） |
| N-4 | 只展示前 20 所（`slice(0,20)`），无总数提示、无「更多」、无排序控件 | [L339](file:///workspace/HNGK2026-9iqymu9e/src/pages/AnalysisPage.tsx#L339) | 以为只有 20 所 | P2 |
| N-5 | 院校详情弹窗：遮罩不可点击关闭、无 ESC、无 `role="dialog"`/`aria-modal`、无焦点陷阱 | [L405-L517](file:///workspace/HNGK2026-9iqymu9e/src/pages/AnalysisPage.tsx#L405-L517) | 键盘/读屏不可用 | P1（并入无障碍） |
| N-6 | 页面背景使用写死深色渐变类，与 `index.css` 的 `.dark/.light` 变量体系并存 | [L130](file:///workspace/HNGK2026-9iqymu9e/src/pages/AnalysisPage.tsx#L130) | 主题切换表现与其他页不一致 | P2 |

### 2.6 通用组件

| 组件 | 问题 | 位置 | 级别 |
|---|---|---|---|
| `Empty` | 仍是脚手架占位，渲染字符串「Empty」 | [Empty.tsx#L4-L8](file:///workspace/HNGK2026-9iqymu9e/src/components/Empty.tsx#L4-L8) | P1 |
| `ErrorBoundary` | 无「重试当前页」、无错误上报；`window.location.hash` 硬编码跳首页 | [ErrorBoundary.tsx#L31-L35](file:///workspace/HNGK2026-9iqymu9e/src/components/ErrorBoundary.tsx#L31-L35) | P2 |
| `ProtectedRoute` | 无「认证检查中」态，同步判定导致闪跳；`state.from` 只记 pathname，不记 query/滚动 | [ProtectedRoute.tsx#L7-L15](file:///workspace/HNGK2026-9iqymu9e/src/components/ProtectedRoute.tsx#L7-L15) | P0 |
| `MajorSchoolModal` | 整卡写死深色（`bg-gray-900/95`），浅色模式下割裂；12 栅格在手机端挤压；关闭按钮无名称、无 ESC | [MajorSchoolModal.tsx#L149-L166](file:///workspace/HNGK2026-9iqymu9e/src/components/MajorSchoolModal.tsx#L149-L166) | P2（深色） / P1（模态可达性） |
| `ThemeToggle` | 在 5 个文件各写一份（首页/结果/登录用 DOM 结构，分析/专业分数用 SVG），表现与无障碍名称不一致 | 各页顶部 | P2 |

---

## 3. 跨页一致性问题（8 条）

1. **年份口径**：`TARGET_YEAR=2027`、`REFERENCE_YEAR=2026`、`HISTORY_YEARS=[2026,2025,2024]`；首页上传卡「2024-2026年」，专业分数页「2023-2025年」，分析页详情写「2026年分数线」，位次卡标题「{TARGET_YEAR}年位次参考」但「历年同位次」标签写 2025/2024/2023。→ 需统一为「以 `examYearConfig` 为唯一真源」的展示规则。
2. **分档心智**：首页策略卡用分数差描述，结果页按概率判定并声明「按概率动态判定」，文档 §4.2 用分数差。→ 文案与配置需对齐（口径变更须架构师确认）。
3. **登录门禁**：首页可填不可生成；`/result`、`/analysis`、`/majorscore` 直接跳登录。→ 应统一为「可浏览、需登录才可生成/保存」，并在触发点就地引导。
4. **错误呈现**：首页底部横幅、登录页表单内联、专业分数页空态冒充、分析页无呈现、导出静默。→ 需统一错误组件与就近原则。
5. **空态呈现**：结果页「暂无志愿方案数据」、专业分数页「未找到相关数据」、弹窗「暂无数据」、首页「{地区}暂无数据」四种文案四种结构，均缺少「下一步动作」。
6. **加载呈现**：分析页整页 spinner、专业分数页表内 spinner、首页假进度条、路由懒加载整页 spinner、生成过程无反馈。→ 需三档加载规范。
7. **主题实现**：`index.css` 变量体系（`--text-muted` 等）+ 各页 `isDark ?` 三元 + 写死渐变（分析页、上传弹窗）三套并存。
8. **组件复制**：`ThemeToggle` ×5、概率色阶函数（`getProbabilityColor` / 分析页内联 if 链 / 结果页 `tierColor`）三套阈值写法，易漂移。

---

## 4. 体验优化清单（P0 / P1 / P2）

> 验收标准均可量化、可复测；「影响面」按需改动的页面/模块计。所有条目**不改动** `volunteerUtils.ts` 的权重、阈值与校准表。

### P0-01 结果页方案与登录态可恢复

- **现状**：`results` 仅内存（`appStore.ts:205`）；守卫同步判 `isAuthenticated`（默认 `false`，`ProtectedRoute.tsx:11`）；`checkAuth()` 只在首页/登录页挂载时调用。刷新 `/result` → 跳 `/auth` → 登录后 `results=[]` → 「暂无志愿方案数据」（`ResultPage.tsx:142`）。
- **目标**：刷新、切后台、浏览器前进后退、断线重连后，同一方案可原样恢复；认证判定在守卫放行前完成，不出现「已登录却被踢回登录页」。
- **影响面**：`ProtectedRoute`、`authStore`、`appStore`、`ResultPage`、`App.tsx`；新增方案持久化层（建议 `zustand/persist` + 版本号 + TTL，云端 `volunteer_plans` 作为 P1 二期）。
- **验收标准**：
  1. 在 `/result` 按 F5，**≤1.5s** 内恢复同一方案：条数、顺序、`index`、`admissionProbability`、`tier` 与刷新前逐条一致（抽样 30 条全等）。
  2. 刷新期间不出现 `/auth` 页面闪现（连续 10 次刷新，0 次 URL 变为 `#/auth`）。
  3. 未登录直达 `/result` 时先显示「方案恢复中」骨架，随后落到「登录后查看」引导页，且登录成功后自动回到 `/result` 并呈现方案（1 次点击完成）。
  4. 方案缓存带 `schemaVersion`；版本不匹配时降级为「方案已过期，请重新生成」并提供按钮，不出现白屏或 `undefined`。
  5. 断网 5s 后恢复网络，方案仍在（localStorage 命中）。
- **约束**：持久化只存展示所需字段，不缓存 `schoolData`（约 1MB）。

### P0-02 首页加载态与「不可生成」原因可解释

- **现状**：数据加载期显示「暂无数据」；生成按钮 5 个禁用条件只有 1 个有文案；错误集中在页尾。
- **目标**：任何时刻用户都能回答「现在在做什么」和「我不能生成是因为哪一条、怎么改」。
- **影响面**：`HomePage`（数据卡、生成区）、新增 `Skeleton`/`InlineError`/`ReasonList` 组件。
- **验收标准**：
  1. 首屏进入后 **≤300ms** 出现数据卡骨架；加载完成前**不出现**「暂无数据」文案（回归 10 次，0 次闪现）。
  2. 按钮禁用时 100% 有内联原因，覆盖 5 种：未登录 / 未填分数 / 选科未完成 / 无可匹配院校 / 地区无数据；原因文案 `≤40` 字且含动作（如「去选科」「放宽浮动范围」）。
  3. 错误提示与触发容器垂直距离 **≤24px**（上传错误在上传卡内、生成错误在生成按钮上方），且 `role="alert"`。
  4. 生成中按钮文案变为「正在生成…」且保留尺寸不跳动；重复点击 **0** 次触发重复计算。
  5. 加载超过 **8s** 出现「仍在计算，请稍候」与「取消」；取消后回到可操作态且输入不丢。

### P0-03 移动端可用性（结果页优先，首页次之）

- **现状**：全仓响应式前缀 27 处（`sm`3/`md`16/`lg`8）；结果页行内固定 `w-32` + `gap-5`；首页头部 4 个元素不换行；主操作在第 5 屏之后（估算）。
- **目标**：360–414px 视口下，五页无横向滚动，核心动作在拇指区（底部 1/3 屏）可直接触达。
- **影响面**：`ResultPage`（列表行、参数条、头部）、`HomePage`（头部、生成区）、`MajorScorePage`（表格）、3 个模态。
- **验收标准**：
  1. 360/375/414px 三档，五页 `document.documentElement.scrollWidth ≤ innerWidth + 1`（0 次横向滚动）。
  2. 结果页首屏（375×667）内可见：院校名、档次、录取概率、分数差；概率与院校名不叠字（截图复核）。
  3. 结果页「返回 / 导出 / 筛选」在任意滚动位置 ≤1 次点击可达（底部固定操作条，含 `env(safe-area-inset-bottom)`）。
  4. 首页「一键生成」从页面顶部滚动到按钮的滚动距离 **≤1 屏**（移动端固定底部主按钮）。
  5. 所有可点击目标 ≥44×44px；相邻目标间距 ≥8px；输入框 `font-size ≥16px`（防 iOS 聚焦缩放）。
  6. 专业分数页在 <640px 转为卡片列表（或表格横向滚动 + 首列吸附 + 滚动提示），不出现 9 列硬挤。
- **约束**：不改信息层级，只改排布与容器；深色/浅色两套均需复核。

### P1-01 无障碍基线落地

- **现状**：`aria-*` 5 处（4 个主题 + 1 个关闭）、`role` 0、`htmlFor` 0、`th scope` 0、`aria-live` 0、`prefers-reduced-motion` 0；图标按钮无名称；三个弹窗均无对话框语义与焦点管理。
- **目标**：键盘可独立完成「输入分数 → 选科 → 生成 → 导出」；读屏可获知状态变化。
- **影响面**：全部页面 + `MajorSchoolModal`、`Captcha`、`ErrorBoundary`。
- **验收标准**：
  1. axe-core 扫描五页：`button-name`、`label`、`aria-dialog-name`、`html-has-lang`、`color-contrast` 违规 **= 0**（严重/重要级）。
  2. 纯键盘完成主流程：Tab 序列无死点、无焦点丢失，步数 ≤ 25；模态内焦点不逃逸，ESC 关闭后焦点回到触发元素。
  3. 正文对比度 ≥4.5:1（当前 `--text-muted` `#64748b` on `#0f172a` ≈ **3.75:1**，在页面渐变背景 `#1e1b4b` 上约 **3.36:1**，12px 文本不达标，须提亮至 ≥4.5）。
  4. 加载开始/结束、错误出现、导出成功均有 `aria-live` 播报（`polite`；错误用 `assertive`）。
  5. 所有选中态用 `aria-pressed` 或 `aria-selected` 表达；选科/策略/层次分组使用 `fieldset+legend` 或 `radiogroup`。
  6. 开启 `prefers-reduced-motion: reduce` 后，`animate-*`（23 处）与 `transition` 全部降级为无动画。

### P1-02 三态基线组件化（加载/空/错误）

- **现状**：`Empty.tsx` 是「Empty」占位；四页四种空态；错误分散；加载形态 5 种。
- **目标**：一套 `AsyncState` 契约，任何数据区块只用这 3 个组件。
- **影响面**：`components/` 新增 3 个组件 + 5 页替换。
- **验收标准**：
  1. 五个页面中，数据区块 100% 覆盖 `loading / empty / error / success` 四分支（代码评审 checklist 逐块勾选）。
  2. 空态统一 4 要素：原因说明 + 下一步按钮 + 相关数据范围 + 免责提示；缺一项即不合格。
  3. 「加载中」不得渲染为「空」或「错误」（专项用例：拦截网络 3s，页面期间 0 次出现空态文案）。
  4. 页面内不出现 `NaN`、`undefined`、`null`、`[object Object]`（正则全页扫描 0 命中）。
  5. 每个错误态提供「重试」，重试后成功率达 100%（断网恢复用例）。

### P1-03 登录 / 注册闭环

- **现状**：「忘记密码？」无处理函数；OTP 能力已实现但未接入；邮箱确认分支提示后无出路；验证码无替代。
- **目标**：账号全生命周期（注册 → 验证 → 登录 → 找回 → 退出）无死路。
- **影响面**：`AuthPage`、`authStore`；Supabase 邮件模板与重定向配置（运维侧）。
- **验收标准**：
  1. 所有可点击控件均产生可见结果（无「点了没反应」）；代码评审确认无空 `onClick`。
  2. 「忘记密码」→ 发送重置邮件 → 设置新密码 → 自动登录，全链路 ≤4 步，成功率 100%（测试邮箱）。
  3. 注册成功但需邮箱确认时，页面给出「去登录」与「重发邮件」两个动作，且重发有 60s 倒计时。
  4. 图形验证码提供非视觉替代（或改用无感校验），键盘可刷新（`Enter`/按钮）。
  5. 表单错误与字段关联（`aria-describedby` + `aria-invalid`），错误出现后焦点落到首个无效字段。

### P1-04 概率口径一致性（需架构师确认后实施）

- **现状**：结果页用综合概率（等效分 + 位次 + 历史达标率 + 批次线 + 回测校准，`probabilityCalibration.ts`）；分析页用分差阶梯粗估（`AnalysisPage.tsx:66-75` 注释已声明差异）；首页策略卡用分数差描述分档。
- **目标**：同一院校在不同页面给出的概率差异可解释，或统一到同一口径。
- **影响面**：`AnalysisPage`、`HomePage` 策略区文案、`ResultPage` 概率说明；**不涉及算法权重/阈值改动**。
- **验收标准**（A/B 由架构师择一）：
  - **A｜统一口径**：同院校同分数，两页概率差 **≤1 个百分点**。
  - **B｜保留差异 + 显式标注**：两页均出现口径标签（如「综合概率（含位次/回测校准）」/「分差粗估，仅用于横向排序」），页内 `ⓘ` 写明二者不可直接比较；抽查 10 所院校，标签覆盖率 100%。
  - **共同要求**：分档依据文案与 `strategyConfig` 的 `wenThreshold/baoThreshold` 一致，首页不再以「冲 +10 分」作为分档依据（分数差仅作筛选范围说明）。
- **约束**：先出 1 页口径对照（3 所院校 × 2 页），架构师签字后再改文案或换算。

### P1-05 首页信息架构收敛

- **现状**：两套专业筛选并存；62 个专业按钮一次性渲染；生成按钮在第 5 屏之后；上传卡占黄金位。
- **目标**：首页从「配置面板」变成「3 步决策」：分数/选科 → 偏好（可选）→ 生成。
- **影响面**：`HomePage` 重排 + 专业选择器重构（搜索 + 分组 + 已选 chips）。
- **验收标准**：
  1. 首屏（375×667）内完成「分数 + 选科 + 生成」三件事（不滚动即可见生成按钮或固定底栏）。
  2. 专业选择器提供名称搜索（输入 300ms 防抖），任一时刻可见专业按钮 **≤20** 个（分组折叠或搜索过滤），不再出现 240px 内嵌纵向滚动区。
  3. 两套专业筛选合并为 1 套（或明确「类目」与「具体专业」的从属关系并在 UI 标注层级），叠加过滤后 0 结果时必须说明「哪一条筛掉了多少」。
  4. 上传 Excel 降级为「数据维护」入口（折叠/次级页），默认不可见。
  5. 筛选变更后「符合条件院校数」刷新有 loading 指示，且 300ms 防抖（1 次输入 ≤1 次查询）。

### P1-06 专业分数页数据与性能

- **现状**：年份/省份/选科写死；「查看全部」全量渲染；错误吞成空态。
- **目标**：筛选选项来自配置真源；大结果集可流畅浏览。
- **影响面**：`MajorScorePage`。
- **验收标准**：
  1. 年份选项来自 `examYearConfig`，省份来自 `PROVINCES`，选科要求来自数据去重（不再硬编码）；与首页/结果页年份口径一致。
  2. 单次渲染行数 ≤100（分页或虚拟滚动）；「查看全部」在 2000 行数据下滚动 FPS ≥50（中端机型）。
  3. 查询错误有独立错误态 + 重试；空态与错误态文案/图标不同。
  4. 表格 `th` 带 `scope="col"`；移动端卡片化或首列吸附 + 「左右滑动查看更多」提示。

### P1-07 导出与方案的确认反馈

- **现状**：导出无反馈；无保存方案；返回即清空。
- **目标**：每个「可能失败/耗时」的动作都有开始—成功—失败三态反馈，且方案不因导航而丢失。
- **影响面**：`ResultPage`、`appStore`、新增 `Toast`。
- **验收标准**：
  1. 点击导出 → 按钮 loading → 成功 toast「已导出 30 个志愿（文件名）」；失败 toast 含「重试」；100% 有反馈。
  2. 「返回修改」不清空方案，重新生成时提示「覆盖当前方案？」（二次确认）。
  3. 已登录用户可「保存方案」，保存后出现在「我的方案」列表；保存失败有错误提示且不清空本地方案。

### P2-01 主题与组件去重

- 统一到 `index.css` 变量 + 1 个 `ThemeToggle` 组件；`MajorSchoolModal` 支持浅色；分析页去掉写死渐变。验收：切换主题后五页 + 两个模态无写死色残留（截图对比）；`ThemeToggle` 实现仅 1 处。

### P2-02 文案与年份一致性

- 建立「年份/数据来源」文案字典：`TARGET_YEAR`、`REFERENCE_YEAR`、`DISPLAY_SCORE_YEARS` 只从配置渲染。验收：全仓 grep 硬编码年份（2023–2027）仅出现在配置与数据层；页面上不再出现「从省考试局实时获取」等不实表述。

### P2-03 动效与信息可达性

- 增加 `prefers-reduced-motion` 降级；移除无限脉冲假进度；hover-only 信息（专业 pill 的外链图标、卡片操作）改为常显或 focus 可见。验收：reduce 模式下动画数 = 0；375px 触屏设备上所有信息无需 hover 即可获取。

### P2-04 表格语义与长列表

- `th scope`、`caption`、排序 `aria-sort`；长列表虚拟滚动（分析页 20 条上限解除并给「加载更多」）。验收：读屏播报「表头 + 单元格」；解除上限后滚动流畅。

---

## 5. 交互基线（可直接作为开发验收依据）

### 5.1 加载状态

| 场景 | 0–300ms | 300ms–1s | >1s | >8s |
|---|---|---|---|---|
| 页面/路由 | 不显示任何 loading（避免闪烁） | 局部骨架（保持布局尺寸） | 骨架 + 文案「正在加载{地区}投档数据…」 | 文案 + 「重试」 |
| 数据区块（列表/表格） | 不显示 | 骨架：结果卡片 3 个 / 表格 8 行 / 卡片网格 4 个 | 同上 + 顶部细进度条（不定态） | 同上 + 「重试」 |
| 生成方案 | 按钮进入 loading，文案「正在生成…」 | 遮罩 + 阶段文案（筛选 → 分档 → 专业匹配） | 「仍在计算，请稍候」+ 取消 | 允许取消并保留输入 |
| 位次查询 | 输入防抖 500ms 内不显示 | 位次卡骨架（3 个数字位） | 同上 + 「正在匹配一分一段表」 | 失败文案 + 「重试」 |

规则：
- 禁止假进度（固定百分比）；不确定进度用不定态条或阶段文案。
- 骨架尺寸与实际内容一致，`CLS < 0.1`。
- 骨架不改变容器高度；表格骨架列宽与真实列一致。
- 加载中不允许出现「空」「无数据」文案；按钮 loading 期间保留原宽度。
- 同一区块只允许一个 loading 指示（避免按钮 spinner + 整页遮罩 + 骨架三件套叠加）。

### 5.2 空状态

四要素模板（缺一不可）：
1. **为什么空**：区分「未生成 / 无匹配 / 地区无数据 / 无权限」；
2. **下一步**：1 个主按钮 + 最多 1 个次按钮；
3. **范围说明**：如「当前筛选：海南 · 物理类 · 985/211 · 分数 ±30」；
4. **免责/来源**：一句话。

| 场景 | 文案要点 | 主按钮 |
|---|---|---|
| 未生成方案 | 「还没有生成方案，输入分数即可开始」 | 去填写分数 |
| 筛选过窄 | 「当前条件下 0 个专业组，主要是『仅 985 + 仅计算机』叠加导致」 | 放宽条件（回退上一步筛选） |
| 地区无数据 | 「{地区}投档数据尚未录入」 | 切换到海南 / 查看专业分数 |
| 无权限（未登录） | 「登录后可查看并保存方案」 | 登录（登录后回跳） |

禁止：用空态承载错误；空态与错误态共用图标；空态出现技术细节。

### 5.3 错误状态

- **就近原则**：错误出现在触发容器内，距触发控件 ≤24px；跨区块的失败用顶部 banner + toast，不打断当前输入。
- **文案结构**：`发生了什么` + `可能原因` + `下一步`（含按钮）。示例：「数据加载失败｜网络不稳定或服务暂时不可用｜[重试]」。
- **分级**：可恢复（网络/超时）→ 重试；不可恢复（数据缺失/权限）→ 切换/登录；未知（500/渲染异常）→ 兜底页 + 返回。
- **保留现场**：错误后不清空用户输入、不清空已有结果。
- **技术细节**：仅 `import.meta.env.DEV` 展示；生产隐藏。
- **无障碍**：容器 `role="alert"`；错误出现不抢焦点（表单校验除外，表单聚焦首个无效字段并 `aria-invalid`）。
- **禁止**：`console.error` 代替用户提示；把错误渲染成「无数据」。

### 5.4 移动端适配

| 项 | 规范 |
|---|---|
| 断点 | `<640` 单列；`640–1023` 双列；`≥1024` 三栏；`≥1280` 最大宽 1200px |
| 容器 | 移动端左右 `16px`（现为 `24px`）；卡片内 `16px`；纵向间距 `16px` / `24px` |
| 触控 | 目标 ≥44×44px；间距 ≥8px；主操作固定底部（高 56px + 安全区） |
| 排版 | 正文 ≥14px，辅助 ≥12px；输入 `font-size ≥16px`；行高 ≥1.5；数字对齐用 `tabular-nums` |
| 溢出 | 禁止横向滚动；表格/图表横向滚动需有渐隐遮罩 + 「左右滑动」提示；长院校名 2 行截断 + 可展开 |
| 信息优先级 | 每张卡：院校名 → 档次 → 概率 → 分数差 → 专业；其余折叠 |
| 手势 | 禁止页面滚动容器内嵌纵向滚动区（专业列表改为抽屉/独立页） |
| 主题 | 深/浅两套均在 375px 复核；不出现写死浅色/深色块 |
| 性能 | 首屏可交互 ≤3s（4G 中端机）；长列表 ≤100 节点/屏 |

**首页移动端目标结构**：顶部（地区 + 分数 + 选科）→ 生成主按钮（固定底栏）→ 偏好折叠区 → 次级入口（专业分数/分析/数据维护）。

**结果页移动端目标结构**：头部（返回 + 标题 + 导出图标）→ 参数摘要（可折叠）→ 冲稳保分段切换（吸顶）→ 卡片列表（单列）→ 底部固定操作条（保存 / 导出）。

### 5.5 无障碍基线（WCAG 2.1 AA 关键项）

| 类别 | 规范 | 当前差距 |
|---|---|---|
| 语义结构 | 每页 1 个 `h1`，标题不跳级；`header/main/nav/footer` landmark；跳过导航链接 | 无 `h1` 的页（结果页用 `h1` OK，分析页 `h1` OK；弹窗标题非 heading 语义） |
| 名称 | 所有 `button`/`a` 有可访问名称；图标按钮 `aria-label`；装饰 `svg aria-hidden` | 5 处 aria，返回/关闭/主题按钮多处无名 |
| 状态 | 选中态 `aria-pressed`/`aria-selected`；展开 `aria-expanded`；加载 `aria-busy`；播报 `aria-live` | 全部缺失；选中仅靠颜色 |
| 表单 | `label htmlFor` + `input id`；错误 `aria-invalid` + `aria-describedby`；必填 `aria-required` | `htmlFor` 0 处 |
| 模态 | `role="dialog"` + `aria-modal="true"` + `aria-labelledby`；焦点陷阱；ESC 关闭；关闭后焦点归位 | 3 个弹窗（分析详情 / 专业院校 / 注册指引）均缺 |
| 键盘 | 全流程可 Tab；不依赖 hover；焦点可见（≥3:1） | `outline-none` 12 处，部分无替代焦点样式 |
| 对比度 | 正文 ≥4.5:1，大字 ≥3:1，UI 边界 ≥3:1 | `--text-muted` 3.36–3.75:1（12px 使用中） |
| 动效 | 尊重 `prefers-reduced-motion`；无 >3 次/秒闪烁 | 23 处动画无降级；位次卡无限脉冲 |
| 表格 | `th scope`、`caption`、排序 `aria-sort` | 0 处 `scope` |
| 语言 | `html lang="zh-CN"` 已有；控件名统一中文（分析页为英文 `Toggle theme`） | 1 处混用 |

---

## 6. 关键流程说明

### Flow A｜主流程：首页 → 生成 → 结果

```
[首页] 地区=海南（含考试模式/总分提示）
  → 输入分数（实时位次：加载→成功/无数据）        状态：无分数 / 查询中 / 有数据 / 无分布
  → 选择选科（3+3 必须满 3 门）                    状态：未选 / 部分 / 完成 / 超选（红色）
  →（可选）策略、志愿数量、层次/性质/地域、专业偏好
  → 点击「一键生成」                              前置校验：登录 → 选科 → 分数 → 数据 → 匹配数
       ├─ 未登录 → 就地登录引导（不跳空白页），登录后回到原位
       ├─ 选科不完整 → 按钮上方内联原因 + 「去选科」
       ├─ 无数据 → 「{地区}数据未录入」+ 切换地区
       ├─ 无匹配 → 「0 个专业组」+ 放宽建议（回退最近一次筛选）
       └─ 通过 → 生成中（按钮 loading + 阶段文案），>8s 可取消
[结果页] 方案 N 条（冲/稳/保 计数 + 风险指数 + 优化建议）
  → 分段筛选（全部/冲/稳/保）→ 单卡展开（历年线、专业推荐、推荐理由）
  → 导出 Excel（loading → 成功/失败 toast）
  → 返回修改（保留方案，二次确认覆盖）
```

验收：每步均有明确的「可做/不可做 + 原因 + 下一步」；无死路、无白屏、无静默失败。

### Flow B｜会话恢复（刷新 / 切后台 / 直达）

```
打开 /result
  → 认证检查中（骨架 ≤1.5s，不跳转）
      ├─ 有会话 + 有本地方案 → 渲染方案（条数/顺序/概率 100% 一致）
      ├─ 有会话 + 无方案 → 空态「还没有方案」+ 去生成
      ├─ 无会话 → 「登录后查看」页（说明 + 登录按钮）→ 登录成功回跳 /result
      └─ 方案版本不匹配 → 「方案已过期，请重新生成」+ 按钮
```

### Flow C｜登录 / 注册 / 找回

```
注册：昵称 → 邮箱 → 密码（≥8 位含字母数字）→ 确认密码 → 图形验证码（须有非视觉替代）
  ├─ 直接获得会话 → 回跳来源页
  └─ 需邮箱确认 → 「去登录」「重发邮件（60s 倒计时）」
登录：邮箱或昵称 → 密码 → 验证码 → 回跳来源页
找回：忘记密码 → 邮箱 → 重置链接/验证码 → 新密码 → 自动登录
退出：保留「记住邮箱」，清空方案缓存（询问是否保留）
```

### Flow D｜结果导出

```
点击导出 → 按钮 loading（≤5s）→ 生成 xlsx
  ├─ 成功 → toast「已导出 30 个志愿」+ 文件名
  └─ 失败 → toast「导出失败｜浏览器拦截或内存不足｜重试 / 复制为表格」
```
验收：100% 有反馈；导出内容与页面一致（条数、顺序、档次、概率）。

### Flow E｜专业分数查询

```
进入（需登录）→ 自动按「2026 + 全部批次」查询
  → 输入院校（300ms 防抖 / Enter）→ 筛选省份/年份/批次/选科
  → 结果：表格（≤100 行/页）或移动卡片
      ├─ 空 → 「该条件下无记录」+ 清除筛选
      └─ 错误 → 「查询失败」+ 重试（与空态区分）
```

### Flow F｜分析中心

```
进入（需登录 + 有分数）
  ├─ 无分数 → 引导页「先输入分数」（不渲染 null）
  ├─ 数据加载失败 → 错误态 + 重试（不出现 NaN）
  └─ 成功 → 汇总 4 卡 → 趋势/波动/概率分布 → 院校表（默认 20 + 加载更多）
       → 点击院校 → 详情弹窗（ESC/遮罩关闭，焦点归位）
```

---

## 7. 待架构师确认项（本轮不实施）

1. **概率口径统一**：分析页粗估 vs 结果页综合概率，选 A（统一）还是 B（双口径标注）。涉及 `trendAnalyzer` 与校准表使用范围，不改阈值。
2. **分档表述**：`strategyConfig` 同时存在 `*ScoreDiff` 与 `wenThreshold/baoThreshold`，确认对外文案以概率阈值为准（首页策略卡需改写）。
3. **年份展示**：`TARGET_YEAR=2027` 与数据覆盖到 2026 的错位，确认页面标题、图表横轴、「近三年」的统一表述。
4. **登录门禁范围**：专业分数页/分析页是否必须登录（当前强制），还是允许游客浏览、仅保存/导出需登录。

---

## 8. 交接计划

### 8.1 建议批次

| 批次 | 内容 | 依赖 | 出口标准 |
|---|---|---|---|
| 批 A（体验 P0） | P0-01 / P0-02 / P0-03 | 无（不动算法） | 6 条验收全部通过 + 五页 375px 截图复核 |
| 批 B（基线） | P1-01 / P1-02 / P1-07 | A 的组件落地 | axe 0 严重违规；三态覆盖 checklist 100% |
| 批 C（流程闭环） | P1-03 / P1-04 / P1-05 / P1-06 | 架构师口径确认（P1-04 前置） | 各条验收标准逐项签署 |
| 批 D（打磨） | P2-01 ~ P2-04 | B/C | 主题一致性截图；grep 硬编码年份 0 命中 |

### 8.2 测试验收清单（交给测试工程师）

- [ ] 刷新 `/result` 10 次：0 次跳登录、方案逐条一致、≤1.5s。
- [ ] 断网 → 恢复：首页不误报无数据；结果页方案仍在；错误可重试。
- [ ] 未登录：填写完整 → 点生成 → 就地登录 → 回跳且参数保留。
- [ ] 360/375/414px：五页无横向滚动；主操作 ≤1 次点击。
- [ ] 键盘全流程：输入分数 → 选科 → 生成 → 导出，无焦点丢失；模态 ESC 可关。
- [ ] axe 扫描五页：严重/重要违规 0。
- [ ] 空/错/加载专项：三种状态不互相冒充；页面无 `NaN/undefined/null`。
- [ ] 导出：成功/失败均有 toast；文件名与内容一致。
- [ ] 找回密码全链路可用。
- [ ] 采样 10 所院校：结果页与分析页概率标签齐全（或数值差 ≤1 个百分点）。

### 8.3 风险

| 风险 | 影响 | 缓解 |
|---|---|---|
| 持久化方案带来隐私/配额问题 | 方案含分数与偏好 | 只存展示字段；提供「清除本地数据」；TTL 7 天 |
| 移动端重排触碰信息层级 | 与设计稿/历史预期冲突 | 先做结果页与首页，截图对齐后再铺开 |
| 概率口径改动被误读为算法调整 | 违反本轮约束 | 只改文案/标注；数值统一另行评审 |
| 三态组件替换面广 | 回归范围大 | 按区块替换，每区块补 1 条渲染测试 |

---

## 9. 附录：静态指标快照（v1.1.0）

| 指标 | 数值 | 说明 |
|---|---|---|
| 页面 JSX 总行数 | 3,992 行（5 页） | Home 1758 / Result 699 / Auth 553 / Analysis 520 / MajorScore 462 |
| 响应式前缀 | 27（`sm`3 / `md`16 / `lg`8 / `xl`0） | 对照 3,992 行 JSX，移动端适配基本缺失 |
| `aria-*` | 5 | 4 个主题切换 + 1 个「关闭」 |
| `role=` / `htmlFor` / `th scope` / `aria-live` | 0 / 0 / 0 / 0 | 语义与状态播报全缺 |
| `prefers-reduced-motion` | 0 | 23 处 `animate-*` 无降级 |
| `hover:` 用法 | 114 处 | 其中含 hover-only 信息（外链图标） |
| `outline-none` | 12 处 | 部分缺少替代焦点样式 |
| 首页一次性渲染专业按钮 | 62 个 | `ALL_MAJORS`（62 条）全量 `map`，容器 `max-h-60` |
| 专业分数页表格列 | 9 列 | 移动端需横向滚动或卡片化 |
| 深色正文 muted 对比度 | ≈3.75:1（渐变底 3.36:1） | `#64748b` on `#0f172a`，12px 文本不达 AA |
| 方案持久化 | 无 | `results` 仅内存；`volunteer_plans` 表未接入 |

---

## 10. 本轮未做

- 未修改任何业务代码、算法权重、分档阈值、校准表。
- 未提交 commit（工作区新增 `docs/` 下两份交付物）。
- 未实机截图（无 `node_modules`）；移动端结论建议开发实现后按 §8.2 复核。
