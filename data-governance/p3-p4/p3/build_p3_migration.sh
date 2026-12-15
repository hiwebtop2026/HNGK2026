#!/usr/bin/env bash
# ============================================================
# P3：从线上库只读导出 auth_otps / volunteer_plans 的 schema，
#      生成幂等建表迁移。
# ============================================================
# 前置条件（本次交付环境均不满足，故未执行）：
#   1) 已安装 pg_dump（postgresql-client，建议 15+，与 Supabase 服务端同主版本）；
#   2) 有服务端数据库直连串 SUPABASE_DB_URL，例如
#      postgresql://postgres.<ref>:<password>@<host>:5432/postgres
#      （只读导出只需要 SELECT + catalog 读取权限；生产库请使用只读账号）
#   3) 能访问数据库主机 5432（或 6543 pooler，但 pg_dump 建议直连 5432）。
#
# 用法：
#   SUPABASE_DB_URL='postgresql://...' bash build_p3_migration.sh
#   OUT=/path/to/20261214000000_p3_create_missing_tables.sql \
#     SUPABASE_DB_URL='postgresql://...' bash build_p3_migration.sh
#
# 离线/复核模式（用已有 dump 文件，不再连库）：
#   P3_DUMP_DIR=/path/to/dumps bash build_p3_migration.sh
#   （目录内需有 auth_otps.sql 与 volunteer_plans.sql）
#
# 产物：
#   $DUMP_DIR/auth_otps.sql            原始 pg_dump
#   $DUMP_DIR/volunteer_plans.sql      原始 pg_dump
#   $OUT                               幂等迁移（替换模板占位符）
# ============================================================
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../../.." && pwd)"
TEMPLATE="$SCRIPT_DIR/p3_create_missing_tables.template.sql"
OUT="${OUT:-$REPO_ROOT/supabase/migrations/20261214000000_p3_create_missing_tables.sql}"

if [ ! -f "$TEMPLATE" ]; then
  echo "找不到模板: $TEMPLATE" >&2
  exit 1
fi

if [ -n "${P3_DUMP_DIR:-}" ]; then
  DUMP_DIR="$P3_DUMP_DIR"
  echo "[1/4] 使用已有 dump 目录: $DUMP_DIR"
  for f in auth_otps.sql volunteer_plans.sql; do
    if [ ! -s "$DUMP_DIR/$f" ]; then
      echo "缺少或为空: $DUMP_DIR/$f" >&2
      exit 1
    fi
  done
else
  : "${SUPABASE_DB_URL:?必须设置 SUPABASE_DB_URL（服务端直连串，勿用 anon/service_role key 代替）}"
  if ! command -v pg_dump >/dev/null 2>&1; then
    echo "未找到 pg_dump。请安装 postgresql-client 后重试。" >&2
    echo "  Debian/Ubuntu: sudo apt-get install -y postgresql-client" >&2
    exit 1
  fi

  DUMP_DIR="$(mktemp -d -t p3-dump-XXXXXX)"
  echo "[1/4] pg_dump --schema-only -> $DUMP_DIR"

  dump_table() {
    local table="$1"
    local file="$DUMP_DIR/$table.sql"
    if ! pg_dump \
      --schema-only \
      --no-owner \
      --no-privileges \
      --table "public.$table" \
      "$SUPABASE_DB_URL" > "$file" 2>"$DUMP_DIR/$table.err"; then
      echo "pg_dump 导出 public.$table 失败：" >&2
      cat "$DUMP_DIR/$table.err" >&2
      echo "" >&2
      echo "如果错误是 'no matching tables were found'，说明该表在库中不存在。" >&2
      echo "volunteer_plans 在仓库与前端运行时代码中都没有写入方，" >&2
      echo "请先与架构师确认：是补建该表，还是把它从目标表清单移除。" >&2
      exit 1
    fi
    if ! grep -q 'CREATE TABLE' "$file"; then
      echo "$file 中没有 CREATE TABLE，拒绝生成迁移。" >&2
      exit 1
    fi
  }

  dump_table auth_otps
  dump_table volunteer_plans
fi

echo "[2/4] 过滤 psql 元命令与非 DDL 会话设置"
filter_dump() {
  local in_file="$1"
  local out_file="$2"
  # 去掉：psql 元命令、pg_dump 的 GUC 设置、\restrict/\unrestrict、
  #       以及可能截断 dollar-quote 的伪标记
  grep -vE '^[[:space:]]*$|^[[:space:]]*--|^\\(un)?restrict|^SELECT pg_catalog\.set_config|^[[:space:]]*SET ' "$in_file" \
    | grep -v '\$p3dump_' > "$out_file" || true

  if [ ! -s "$out_file" ]; then
    echo "过滤后为空: $in_file" >&2
    exit 1
  fi
}

AUTH_FILTERED="$DUMP_DIR/auth_otps.filtered.sql"
VPLAN_FILTERED="$DUMP_DIR/volunteer_plans.filtered.sql"
filter_dump "$DUMP_DIR/auth_otps.sql" "$AUTH_FILTERED"
filter_dump "$DUMP_DIR/volunteer_plans.sql" "$VPLAN_FILTERED"

echo "[3/4] 装配迁移: $OUT"
python3 - "$TEMPLATE" "$AUTH_FILTERED" "$VPLAN_FILTERED" "$OUT" <<'PY'
import sys

template_path, auth_path, vplan_path, out_path = sys.argv[1:5]

with open(template_path, encoding='utf-8') as f:
    sql = f.read()
with open(auth_path, encoding='utf-8') as f:
    auth = f.read().rstrip('\n')
with open(vplan_path, encoding='utf-8') as f:
    vplan = f.read().rstrip('\n')

sentinel = """-- __P3_TEMPLATE_SENTINEL__
DO $p3_sentinel$
BEGIN
  RAISE EXCEPTION
    'P3 模板未生成，禁止执行。请先运行 build_p3_migration.sh 生成含真实 pg_dump DDL 的迁移文件。';
END
$p3_sentinel$;
"""
if sentinel not in sql:
    raise SystemExit('模板中找不到 sentinel，模板可能已被改动')
sql = sql.replace(sentinel, '')

if '%%AUTH_OTPS_DDL%%' not in sql or '%%VOLUNTEER_PLANS_DDL%%' not in sql:
    raise SystemExit('模板占位符缺失')
sql = sql.replace('%%AUTH_OTPS_DDL%%', auth)
sql = sql.replace('%%VOLUNTEER_PLANS_DDL%%', vplan)

with open(out_path, 'w', encoding='utf-8') as f:
    f.write(sql)
print(f'written {out_path} ({len(sql)} chars)')
PY

echo "[4/4] 完成。请人工复核以下内容后再提交："
echo "  - $DUMP_DIR/auth_otps.sql"
echo "  - $DUMP_DIR/volunteer_plans.sql"
echo "  - $OUT"
echo ""
echo "复核后建议执行顺序："
echo "  1) $OUT（建表）"
echo "  2) supabase/migrations/20261215000000_rls_single_source.sql（策略单一真源）"
echo "  3) supabase/migrations/20261216000100_p4_views_single_source.sql（视图收敛）"
