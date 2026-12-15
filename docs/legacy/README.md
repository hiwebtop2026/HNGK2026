# docs/legacy — 已归档脚本（勿执行）

本目录保存已停用的一次性脚本，**仅保留原文供追溯，不具备可执行性**。

- 这些脚本曾通过 psycopg2、REST `execute_sql` / `pg_execute`、RLS 相关 RPC（`disable_rls`、`disable_rls_on_table`、`alter_table(action=disable_rls)`、`remove_unsafe_policy`）关闭 RLS、创建开放匿名读写策略，属于高危操作。
- 归档后统一改名为 `.py.txt` / `.js.txt` / `.mjs.txt`：不再被 `*.py` 通配，不被 import，IDE 与工具链也不识别为可执行模块。
- **不要改回 `.py` / `.js` / `.mjs`，也不要复制回仓库根目录或 `scripts/`。**
- RLS 的唯一权威来源是 `security_fix_rls.sql` 与 `supabase/migrations/20261215000000_rls_single_source.sql`；如需调整 RLS，请走这两个文件并先与架构师确认。

归档日期：2026-12-16（分支 `security/s1-downgrade-rls-scripts`，commit `5293424`、`28e59a4`）

## 归档对照

| 归档文件 | 原路径 | 可执行风险 |
| --- | --- | --- |
| `fix_rls.py.txt` | `fix_rls.py` | `execute_sql` RPC 关闭 admission_scores / subject_requirements 的 RLS |
| `fix_and_import.py.txt` | `fix_and_import.py` | 关闭 RLS 或创建 anon 增删改策略 |
| `disable_rls_v2.py.txt` | `scripts/disable_rls_v2.py` | 遍历 4 张表关闭 RLS |
| `disable_rls_supabase.py.txt` | `scripts/disable_rls_supabase.py` | 通过 RPC / 直连 REST 关闭 RLS 并插入测试数据 |
| `import_major_scores_rest.py.txt` | `import_major_scores_rest.py` | 建表 SQL 内含 DISABLE RLS |
| `disable_rls.py.txt` | `scripts/disable_rls.py` | psycopg2 直连，4 张表 DISABLE RLS 并 commit |
| `update_rls_policy.py.txt` | `scripts/update_rls_policy.py` | RPC `remove_unsafe_policy` 修改 profiles 策略 |
| `fix_data_with_psycopg2.py.txt` | `scripts/fix_data_with_psycopg2.py` | psycopg2 关闭 3 张表 RLS 后写数据 |
| `fix_hainan_score_distribution.py.txt` | `scripts/fix_hainan_score_distribution.py` | REST RPC 执行 DISABLE RLS |
| `import_hainan_score_distribution.py.txt` | `scripts/import_hainan_score_distribution.py` | psycopg2 关闭 score_distribution 的 RLS |
| `check_rls.js.txt` | `scripts/check_rls.js` | 检测到 anon 无权限时自动 `alter_table` 关 RLS |
| `check_rls.mjs.txt` | `scripts/check_rls.mjs` | 自动 `disable_rls_on_table` |
| `simple_diagnose2.mjs.txt` | `scripts/simple_diagnose2.mjs` | 直接 `disable_rls` |
| `import_final.py.txt` | `import_final.py` | `pg_execute` 关闭 2 张表 RLS |
| `import_fixed.py.txt` | `import_fixed.py` | `execute_sql` 关闭 2 张表 RLS |
| `import_major_scores_complete.py.txt` | `import_major_scores_complete.py` | `pg_execute` 执行含 DISABLE RLS 的建表语句 |
| `import_major_scores_to_supabase.py.txt` | `import_major_scores_to_supabase.py` | `pg_execute` 执行含 DISABLE RLS 的 SQL |
| `import_with_service_role.py.txt` | `import_with_service_role.py` | service_role 执行 DISABLE RLS |

## 归档核验用命令

在仓库根目录执行：

```bash
grep -rn --exclude-dir=.git --exclude-dir=node_modules --exclude-dir=dist "DISABLE ROW LEVEL SECURITY" .
grep -rn --exclude-dir=.git --exclude-dir=node_modules --exclude-dir=dist "ENABLE ROW LEVEL SECURITY" .
grep -rn --exclude-dir=.git --exclude-dir=node_modules --exclude-dir=dist "CREATE POLICY" .
grep -rn --exclude-dir=.git --exclude-dir=node_modules --exclude-dir=dist "DROP POLICY" .
grep -rni --exclude-dir=.git --exclude-dir=node_modules --exclude-dir=dist -E "GRANT .* TO (anon|public)" .
grep -rn --include=*.py --include=*.js --include=*.mjs --include=*.ts --exclude-dir=.git --exclude-dir=node_modules --exclude-dir=dist --exclude-dir=legacy -E "disable_rls_on_table|rpc\('disable_rls'|action: 'disable_rls'|remove_unsafe_policy" .
```

预期：`docs/legacy/` 外仅剩 `print` / `console.log` 输出的提示文案与只读 `SELECT pg_policies`；`GRANT ... TO anon` 应无命中。

## 配套待办

- `scripts/check_and_update_rls.py`（仍留在原位）仅有只读 `SELECT pg_policies` 与 `print` 建议，不执行 RLS 变更；但它硬编码了 anon key，已单列「密钥清理」backlog，与 service_role 排查一并处理。
