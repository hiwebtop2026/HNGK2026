#!/usr/bin/env bash
# ============================================================
# P0 双份 SQL 漂移校验
#   比较：
#     supabase/migrations/20261216000200_p0_auth_otps_lockdown.sql        （无事务，CLI）
#     data-governance/p3-p4/p0/sql_editor/20261216000200_p0_auth_otps_lockdown.sql（带事务，SQL Editor）
#   规则：
#     去掉独立的 BEGIN; / COMMIT; 行后，两份必须逐字一致。
#   只读：不改任何文件；差异写入临时目录并在退出时清理。
# ============================================================
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
MIG="$ROOT/supabase/migrations/20261216000200_p0_auth_otps_lockdown.sql"
EDITOR="$ROOT/data-governance/p3-p4/p0/sql_editor/20261216000200_p0_auth_otps_lockdown.sql"

for f in "$MIG" "$EDITOR"; do
  if [[ ! -f "$f" ]]; then
    echo "FAIL: 文件不存在: $f" >&2
    exit 1
  fi
done

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

# 删除独立的 BEGIN; / COMMIT; 行（允许行首尾空白），其余内容保持原样
norm() {
  sed -E '/^[[:space:]]*(BEGIN|COMMIT);[[:space:]]*$/d' "$1"
}
count_tx() {
  grep -cE '^[[:space:]]*(BEGIN|COMMIT);[[:space:]]*$' "$1" || true
}

norm "$MIG"    > "$TMP/mig.norm"
norm "$EDITOR" > "$TMP/editor.norm"

FAIL=0

if ! diff -u --label "migrations(no-tx)" --label "sql_editor(no-tx)" \
      "$TMP/mig.norm" "$TMP/editor.norm" > "$TMP/diff.txt"; then
  echo "FAIL: 去掉事务行后两份仍存在差异："
  cat "$TMP/diff.txt"
  FAIL=1
fi

MIG_TX="$(count_tx "$MIG")"
ED_BEGIN="$(grep -cE '^[[:space:]]*BEGIN;[[:space:]]*$' "$EDITOR" || true)"
ED_COMMIT="$(grep -cE '^[[:space:]]*COMMIT;[[:space:]]*$' "$EDITOR" || true)"

if [[ "$MIG_TX" -ne 0 ]]; then
  echo "FAIL: 迁移版不应包含 BEGIN;/COMMIT; 行，实际 $MIG_TX 行" >&2
  FAIL=1
fi
if [[ "$ED_BEGIN" -ne 1 || "$ED_COMMIT" -ne 1 ]]; then
  echo "FAIL: SQL Editor 版必须各含 1 行 BEGIN; 和 COMMIT;，实际 BEGIN=$ED_BEGIN COMMIT=$ED_COMMIT" >&2
  FAIL=1
fi

echo "migration tx lines : $MIG_TX (期望 0)"
echo "editor BEGIN lines : $ED_BEGIN (期望 1)"
echo "editor COMMIT lines: $ED_COMMIT (期望 1)"
echo "normalized sha256:"
sha256sum "$TMP/mig.norm" "$TMP/editor.norm"

if [[ "$FAIL" -ne 0 ]]; then
  echo "RESULT: FAIL"
  exit 1
fi

echo "RESULT: PASS（去掉事务行后逐字一致）"
