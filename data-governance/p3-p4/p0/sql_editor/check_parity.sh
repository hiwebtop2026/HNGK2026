#!/usr/bin/env bash
# ============================================================
# p0/sql_editor 与 supabase/migrations 一致性校验（防漂移）
# ============================================================
# 背景：P0 的 RPC 收权迁移各有两个副本——
#   * <repo>/supabase/migrations/<name>.sql   —— CLI 用，不含 BEGIN/COMMIT
#   * <repo>/<p0 目录>/sql_editor/<name>.sql  —— Dashboard 用，正文必须与 CLI 版逐字一致，
#                                                额外只有首部 BEGIN; 与尾部 COMMIT;
# 本脚本剥离 Dashboard 版的 SQL_EDITOR_ONLY 区块后与 CLI 版做 diff，
# 用于在 CI / pre-commit / 人工改动后确认两份没有漂移。
#
# 仓库根目录定位（不再用 "../.." 硬算，避免 p0 目录迁移后 CLI_DIR 指错）：
#   1) 命令行显式指定：bash check_parity.sh --root /path/to/repo
#   2) git rev-parse --show-toplevel（脚本所在目录在仓库内时）
#   3) 从脚本目录向上查找包含 supabase/migrations 的目录
# 因此本脚本在
#   * 共享目录布局   s0-rpc/data-governance/p3-p4/p0/sql_editor/
#   * 进仓库后的布局 data-governance/p3-p4/data-governance/p3-p4/p0/sql_editor/
# 两种位置都能正确定位 CLI 迁移目录。
#
# 额外守护：data-governance/p3-p4/p0/deferred/ 下的草案（等解禁的收权草案、rls_auto_enable 的 DROP 草案）
# 不得同时出现在 supabase/migrations/，否则会被 db push 自动应用。
#
# 用法：bash <p0>/sql_editor/check_parity.sh [--root <repo>]
# 退出码：0 = 全部一致；1 = 存在漂移、结构问题或定位失败
# ============================================================
set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DASH_DIR="$SCRIPT_DIR"
P0_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
DEFERRED_DIR="$P0_DIR/deferred"

# ---------- 解析参数 ----------
CLI_ROOT=""
while [ $# -gt 0 ]; do
  case "$1" in
    --root)    CLI_ROOT="${2:-}"; shift 2 || shift ;;
    --root=*)  CLI_ROOT="${1#--root=}"; shift ;;
    -h|--help)
      echo "用法: bash $0 [--root <repo 根目录>]"
      exit 0 ;;
    *) shift ;;
  esac
done

# ---------- 定位仓库根 ----------
ROOT_SOURCE="--root 参数"
ROOT="${CLI_ROOT:-}"
if [ -z "$ROOT" ]; then
  ROOT="$(git -C "$SCRIPT_DIR" rev-parse --show-toplevel 2>/dev/null || true)"
  ROOT_SOURCE="git rev-parse --show-toplevel"
fi
if [ -z "$ROOT" ]; then
  probe="$SCRIPT_DIR"
  while [ "$probe" != "/" ] && [ ! -d "$probe/supabase/migrations" ]; do
    probe="$(dirname "$probe")"
  done
  if [ -d "$probe/supabase/migrations" ]; then
    ROOT="$probe"
    ROOT_SOURCE="向上查找 supabase/migrations"
  fi
fi
if [ -z "$ROOT" ] || [ ! -d "$ROOT/supabase/migrations" ]; then
  echo "FAIL 无法定位仓库根目录（需要包含 supabase/migrations）。"
  echo "     脚本目录：$SCRIPT_DIR"
  echo "     请用 bash $0 --root <repo 根目录> 显式指定。"
  exit 1
fi

CLI_DIR="$ROOT/supabase/migrations"

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

fail=0

echo "仓库根：$ROOT（来源：$ROOT_SOURCE）"
echo "CLI 迁移目录：$CLI_DIR"
echo "Dashboard 目录：$DASH_DIR"
echo "deferred 目录：$DEFERRED_DIR"
echo

echo "== 1/4 Dashboard 版剥离包装后应与 CLI 版逐字一致 =="
shopt -s nullglob
for dash in "$DASH_DIR"/*.sql; do
  base="$(basename "$dash")"
  cli="$CLI_DIR/$base"

  if [ ! -f "$cli" ]; then
    echo "  FAIL $base：缺少对应的 CLI 迁移 $cli"
    fail=1
    continue
  fi

  awk -v b='-- >>> SQL_EDITOR_ONLY_BEGIN' -v e='-- <<< SQL_EDITOR_ONLY_END' '
    $0 == b { inblk = 1; next }
    $0 == e { inblk = 0; next }
    !inblk  { print }
  ' "$dash" > "$tmp/$base.stripped"

  if diff -u "$cli" "$tmp/$base.stripped" > "$tmp/$base.diff"; then
    echo "  OK   $base"
  else
    echo "  FAIL $base：正文与 CLI 版不一致（diff 中 - 为 CLI 版，+ 为 Dashboard 版）"
    sed -n '1,40p' "$tmp/$base.diff"
    fail=1
  fi
done

echo "== 2/4 CLI 版不得包含事务控制语句（BEGIN/COMMIT/ROLLBACK） =="
for cli in "$CLI_DIR"/*_p0_*.sql; do
  if grep -nE '^[[:space:]]*(BEGIN|COMMIT|ROLLBACK)[[:space:]]*;' "$cli"; then
    echo "  FAIL $(basename "$cli")：CLI 迁移不应带事务控制语句"
    fail=1
  else
    echo "  OK   $(basename "$cli") 无 BEGIN/COMMIT"
  fi
done

echo "== 3/4 Dashboard 版结构检查（2 组标记 + 首尾 BEGIN;/COMMIT;） =="
for dash in "$DASH_DIR"/*.sql; do
  base="$(basename "$dash")"
  b_count="$(grep -cF -- '-- >>> SQL_EDITOR_ONLY_BEGIN' "$dash")"
  e_count="$(grep -cF -- '-- <<< SQL_EDITOR_ONLY_END' "$dash")"
  has_begin="$(grep -cE '^BEGIN;[[:space:]]*$' "$dash")"
  has_commit="$(grep -cE '^COMMIT;[[:space:]]*$' "$dash")"

  if [ "$b_count" -ne 2 ] || [ "$e_count" -ne 2 ] || [ "$has_begin" -ne 1 ] || [ "$has_commit" -ne 1 ]; then
    echo "  FAIL $base：标记 BEGIN=$b_count END=$e_count BEGIN;=$has_begin COMMIT;=$has_commit（期望 2/2/1/1）"
    fail=1
  else
    echo "  OK   $base"
  fi
done

# 反向覆盖：新增 p0_rpc_* 迁移时必须同步 Dashboard 版
for cli in "$CLI_DIR"/*_p0_rpc_*.sql; do
  base="$(basename "$cli")"
  if [ ! -f "$DASH_DIR/$base" ]; then
    echo "  FAIL $base：CLI 迁移缺少 Dashboard 版 $DASH_DIR/$base"
    fail=1
  fi
done

echo "== 4/4 data-governance/p3-p4/p0/deferred/ 草案不得进入 supabase/migrations（防误应用） =="
if [ -d "$DEFERRED_DIR" ]; then
  for def in "$DEFERRED_DIR"/*.sql; do
    base="$(basename "$def")"
    if [ -f "$CLI_DIR/$base" ]; then
      echo "  FAIL $base：同名文件同时存在于 data-governance/p3-p4/p0/deferred/ 与 supabase/migrations/，会被 db push 自动应用"
      fail=1
    else
      echo "  OK   $base 仅在 data-governance/p3-p4/p0/deferred/"
    fi
  done
else
  echo "  SKIP 未找到 $DEFERRED_DIR（非 p0 布局时可忽略）"
fi

echo
if [ "$fail" -ne 0 ]; then
  echo "结果：FAIL —— 副本已漂移、结构不符或 deferred 草案误入迁移目录，请先修正再提交（正文只改 CLI 版，然后重新生成 Dashboard 版）"
  exit 1
fi
echo "结果：PASS —— CLI 版与 Dashboard 版正文一致，deferred 草案未进入迁移目录"
exit 0
