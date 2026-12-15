#!/usr/bin/env bash
# ============================================================
# p0/sql_editor 与 supabase/migrations 一致性校验（防漂移）
# ============================================================
# 背景：P0 的 3 份 RPC 收权迁移各有两个副本——
#   * supabase/migrations/<name>.sql   —— CLI 用，不含 BEGIN/COMMIT
#   * p0/sql_editor/<name>.sql         —— Dashboard 用，正文必须与 CLI 版逐字一致，
#                                         额外只有首部 BEGIN; 与尾部 COMMIT;
# 本脚本剥离 Dashboard 版的 SQL_EDITOR_ONLY 区块后与 CLI 版做 diff，
# 用于在 CI / pre-commit / 人工改动后确认两份没有漂移。
#
# 用法：bash p0/sql_editor/check_parity.sh
# 退出码：0 = 全部一致；1 = 存在漂移或结构问题（输出会指出具体文件与差异）
# ============================================================
set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
DASH_DIR="$ROOT/p0/sql_editor"
CLI_DIR="$ROOT/supabase/migrations"
BEGIN_MARK='-- >>> SQL_EDITOR_ONLY_BEGIN'
END_MARK='-- <<< SQL_EDITOR_ONLY_END'

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

fail=0

echo "== 1/3 Dashboard 版剥离包装后应与 CLI 版逐字一致 =="
shopt -s nullglob
for dash in "$DASH_DIR"/*.sql; do
  base="$(basename "$dash")"
  cli="$CLI_DIR/$base"

  if [ ! -f "$cli" ]; then
    echo "  FAIL $base：缺少对应的 CLI 迁移 $cli"
    fail=1
    continue
  fi

  awk -v b="$BEGIN_MARK" -v e="$END_MARK" '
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

echo "== 2/3 CLI 版不得包含事务控制语句（BEGIN/COMMIT/ROLLBACK） =="
for cli in "$CLI_DIR"/*_p0_*.sql; do
  if grep -nE '^[[:space:]]*(BEGIN|COMMIT|ROLLBACK)[[:space:]]*;' "$cli"; then
    echo "  FAIL $(basename "$cli")：CLI 迁移不应带事务控制语句"
    fail=1
  else
    echo "  OK   $(basename "$cli") 无 BEGIN/COMMIT"
  fi
done

echo "== 3/3 Dashboard 版结构检查（2 组标记 + 首尾 BEGIN;/COMMIT;） =="
for dash in "$DASH_DIR"/*.sql; do
  base="$(basename "$dash")"
  b_count="$(grep -cF -- "$BEGIN_MARK" "$dash")"
  e_count="$(grep -cF -- "$END_MARK" "$dash")"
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
    echo "  FAIL $base：CLI 迁移缺少 Dashboard 版 p0/sql_editor/$base"
    fail=1
  fi
done

echo
if [ "$fail" -ne 0 ]; then
  echo "结果：FAIL —— 两份副本已漂移，请先修正再提交（正文只改 CLI 版，然后重新生成 Dashboard 版）"
  exit 1
fi
echo "结果：PASS —— 3 份迁移的 CLI 版与 Dashboard 版正文一致"
exit 0
