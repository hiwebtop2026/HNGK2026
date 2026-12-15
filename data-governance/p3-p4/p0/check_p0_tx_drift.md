# check_p0_tx_drift.sh 脚本说明

> 适用对象：`data-governance/p3-p4/p0/check_p0_tx_drift.sh`
> 用途：校验 P0 止血 SQL 的 CLI 版与 SQL Editor 版**除事务行外逐字一致**。
> 本文只描述脚本现状，不改变 P0 迁移本身；供独立 pre-commit / PR CI 提案使用。

## 1. 用途与防漂移原理

P0 有两份 SQL，内容相同、仅事务行不同：

| 版本 | 路径 | 事务 |
| --- | --- | --- |
| CLI 版 | `supabase/migrations/20261216000200_p0_auth_otps_lockdown.sql` | 无 `BEGIN/COMMIT`，供 `supabase db push` |
| SQL Editor 版 | `data-governance/p3-p4/p0/sql_editor/20261216000200_p0_auth_otps_lockdown.sql` | 含 1 条 `BEGIN;` 和 1 条 `COMMIT;` |

脚本的判定逻辑：

1. 用 `sed -E` 删除两份文件中**独立成行**的 `BEGIN;` / `COMMIT;`（允许行首尾空白）；
2. 对归一化后的内容做 `diff`，必须完全一致；
3. 额外校验：CLI 版事务行数必须为 0，Editor 版 `BEGIN;`、`COMMIT;` 各必须为 1；
4. 打印归一化内容的 `sha256`，便于人工比对。

它只做“文本一致性”校验，不执行 SQL、不连接数据库、不修改任何文件。

## 2. 依赖与文件定位

### 2.1 依赖

- `bash`（使用了 `BASH_SOURCE`、`[[ ]]`，不能用 `sh` 运行）
- `diff`（diffutils）
- `sha256sum`（coreutils）
- `mktemp`、`sed`、`grep`、`cat`、`rm`
- `sed -E`（GNU sed 与 BSD sed 均支持）

### 2.2 文件定位规则（硬编码，不可配置）

脚本通过自身位置推导仓库根目录：

```bash
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
```

即脚本必须位于 `data-governance/p3-p4/p0/`，向上三级为仓库根，然后固定读取：

```text
$ROOT/supabase/migrations/20261216000200_p0_auth_otps_lockdown.sql
$ROOT/data-governance/p3-p4/p0/sql_editor/20261216000200_p0_auth_otps_lockdown.sql
```

因此：

- 必须在**本仓库**内运行；
- 复制到共享目录、临时目录或作为符号链接运行时，`ROOT` 会指向错误位置，脚本会以“文件不存在”退出 1；
- 不支持把脚本放到 CI 的其他路径后再调用。

## 3. 输入与输出

### 3.1 输入

- **不支持自定义路径**；
- **不读取任何脚本专属环境变量**；
- **不支持 `--help`**，传入任何参数（包括 `--help`）都会被忽略，脚本照常执行校验；
- 唯一的间接环境影响是 `TMPDIR`（`mktemp -d` 决定临时目录位置），不影响校验结果。

### 3.2 成功时的 stdout（实际格式）

```text
migration tx lines : 0 (期望 0)
editor BEGIN lines : 1 (期望 1)
editor COMMIT lines: 1 (期望 1)
normalized sha256:
e69cfd3e89bdd2ef378c96dfa4b160748fa2dc3a2784272772d5c095ca014538  /tmp/tmp.XXXXXXXX/mig.norm
e69cfd3e89bdd2ef378c96dfa4b160748fa2dc3a2784272772d5c095ca014538  /tmp/tmp.XXXXXXXX/editor.norm
RESULT: PASS（去掉事务行后逐字一致）
```

说明：

- `normalized sha256` 的两行路径是临时文件，每次运行都不同；两行哈希必须相同；
- 临时目录在脚本退出时自动清理。

### 3.3 失败时的输出

- 归一化后仍有差异：先打印 `FAIL: 去掉事务行后两份仍存在差异：`，随后 `cat` 出 `diff -u` 内容（带 `migrations(no-tx)` / `sql_editor(no-tx)` 标签）；
- 事务行数量不符：向 **stderr** 打印 `FAIL: ...`；
- 文件缺失：向 **stderr** 打印 `FAIL: 文件不存在: <绝对路径>`；
- 最后打印 `RESULT: FAIL` 并退出 1。

## 4. 退出码

| 退出码 | 含义 |
| --- | --- |
| `0` | 通过：两份归一化后逐字一致，且事务行数量符合约定 |
| `1` | 已定义的失败：任一文件不存在；归一化后 `diff` 不一致；CLI 版事务行数不为 0；Editor 版 `BEGIN;`/`COMMIT;` 数量不等于 1 |
| 其他非 0 | 未单独定义，仅来自环境或工具异常（如 `bash` 不是 bash、缺少 `diff`/`sha256sum`、`mktemp` 失败等）。CI 中建议统一按失败处理，不要依赖具体数值 |

脚本没有“警告但通过”的退出码；任何漂移都会失败。

## 5. 本地运行

```bash
cd <repo-root>
bash data-governance/p3-p4/p0/check_p0_tx_drift.sh
echo "exit=$?"
```

预期：输出 `RESULT: PASS（去掉事务行后逐字一致）`，`exit=0`。

修改任意一份 SQL 后，建议先跑一次：

```bash
bash data-governance/p3-p4/p0/check_p0_tx_drift.sh || {
  echo "P0 两份 SQL 已漂移：请同步修改 CLI 版与 SQL Editor 版"
  exit 1
}
```

脚本只检测、不自动修复；需要手工把改动同步到另一份，或从一份重新生成另一份。

## 6. pre-commit hook 片段

### 6.1 原生 Git hook（`.git/hooks/pre-commit`）

```bash
#!/usr/bin/env bash
set -euo pipefail

# 只在 P0 两份 SQL 或校验脚本被暂存时运行
if git diff --cached --name-only --diff-filter=ACM | grep -qE \
  '(^supabase/migrations/20261216000200_p0_auth_otps_lockdown\.sql$|^data-governance/p3-p4/p0/sql_editor/20261216000200_p0_auth_otps_lockdown\.sql$|^data-governance/p3-p4/p0/check_p0_tx_drift\.sh$)'; then
  bash data-governance/p3-p4/p0/check_p0_tx_drift.sh
fi
```

记得 `chmod +x .git/hooks/pre-commit`。

### 6.2 pre-commit 框架（`.pre-commit-config.yaml`）

```yaml
repos:
  - repo: local
    hooks:
      - id: p0-tx-drift
        name: P0 migration / SQL Editor drift
        entry: bash data-governance/p3-p4/p0/check_p0_tx_drift.sh
        language: system
        pass_filenames: false
        files: '(20261216000200_p0_auth_otps_lockdown\.sql|check_p0_tx_drift\.sh)$'
```

`pass_filenames: false` 是必要的：脚本不接收文件参数，路径是硬编码的。

## 7. PR CI 运行方式

脚本只依赖 bash 与 coreutils/diffutils，不需要 Node、npm 或数据库。GitHub Actions job 示例：

```yaml
name: p0-tx-drift

on:
  pull_request:
    paths:
      - 'supabase/migrations/20261216000200_p0_auth_otps_lockdown.sql'
      - 'data-governance/p3-p4/p0/sql_editor/20261216000200_p0_auth_otps_lockdown.sql'
      - 'data-governance/p3-p4/p0/check_p0_tx_drift.sh'

jobs:
  check:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - name: Check P0 transaction drift
        run: bash data-governance/p3-p4/p0/check_p0_tx_drift.sh
```

若已有统一 CI 工作流，只加一个 step 即可：

```yaml
      - name: Check P0 transaction drift
        run: bash data-governance/p3-p4/p0/check_p0_tx_drift.sh
```

## 8. 已知限制

1. **共享目录副本不能直接运行**：脚本按自身位置推导仓库根；在 `/trae/shared/.../p0/` 下会找不到 `supabase/migrations/...`，以退出码 1 失败。共享目录里的副本仅作参考，实际校验必须在仓库内执行。
2. **事务行必须独立成行且格式严格**：只识别行首可选空白 + `BEGIN;` / `COMMIT;` + 行尾可选空白。`BEGIN ;`（分号前有空格）、`BEGIN; -- 注释`、行内 `BEGIN;` 都不会被归一化，可能被误判为漂移。
3. **归一化会删除任意同格式的独立事务行**：如果 SQL 正文中合法出现独立 `BEGIN;`/`COMMIT;`（当前 P0 没有），也会被删除，存在“误通过”的可能。
4. **只校验文本一致性，不校验插入位置**：脚本不检查 Editor 版的 `BEGIN;` 是否在头部之后、`COMMIT;` 是否在末尾；只要归一化后相同就通过。
5. **不校验 SQL 语义**：不解析 SQL、不执行、不验证幂等性、自检逻辑或权限效果；这些需在 PG/Supabase 环境另行验证。
6. **不自动修复**：只报漂移，不会同步两份文件。
7. **只覆盖 P0 这一对文件**：不检查其他迁移，也不检查 P3/P4。
8. **依赖固定文件名**：重命名任一 SQL 或脚本目录后，脚本需同步修改。
9. **临时路径不可复用**：输出的 `sha256` 路径每次不同，只能比对哈希值本身。
