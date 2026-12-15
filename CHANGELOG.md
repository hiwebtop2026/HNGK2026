# 变更记录

本项目使用[语义化版本](https://semver.org/lang/zh-CN/)，版本号以 git tag 为准（历史版本如 `v1.0.0`）。

## [1.1.0] - 2026-12-15

首个版本化发布，包含全面体检后的四批存量改造。

### 安全

- RLS 策略收敛为单一真源 `supabase/migrations/20261215000000_rls_single_source.sql`：
  移除对 `authenticated` 的开放写策略，补齐 `profiles` / `usage_logs` / `volunteer_plans` /
  `auth_otps` 的策略覆盖，视图改用 `security_invoker` 继承基表 RLS。
- 移除 GitHub Actions 部署流程中已废弃的 `VITE_RESEND_API_KEY` 注入，避免密钥被打进前端产物。
- 新增 `supabase/verify_rls.sql`：把迁移文末的验证查询固化为可重复执行的只读校验脚本（含失败断言）。

### 性能

- 路由级代码分割与 `manualChunks`：`exceljs` / `xlsx` / Supabase / React / 图标拆为独立 chunk，
  主 JS chunk 由 1943 kB 降至约 305 kB。
- `src/data/schoolData.ts`（约 1 MB / 5262 条）改为按需动态加载，不再进入首屏包。
- `cacheService` 支持持久化 TTL 与同 key 并发请求去重；`supabaseDataLoader` 不再每次进首页无条件清空缓存。

### 数据层与算法

- 本科批次线统一到 `src/config/batchLines.ts` 单一真源（海南 2026 = 479、2025 = 480，
  依据海南省考试局公告），修正此前的 470/480 与基准年 486 矛盾。
- 修复专业分数查询误用“专业组名”匹配 `school_name` 的问题：每份方案约 63 次请求降至不超过 18 次。
- `majorRecommendations` 移出主生成路径（页面从未渲染该字段），专业展示继续使用 `matchedMajors`。
- 新增 `filterSchoolsAsync` 假 Supabase 集成测试，覆盖完整生成链路；测试总数由 43 例增至 87 例。

### 工程

- 清零 `src` 的 ESLint 错误；`scripts/`、`backup/` 的历史告警在配置中明确忽略并注明理由。
- 统一 `npm run test` / `npm run build` / `npm run lint` 三条门禁全部通过。
