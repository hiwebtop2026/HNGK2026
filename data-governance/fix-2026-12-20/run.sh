#!/usr/bin/env bash
# 一键执行：备份 → 修正前基线 → 事务修正 → 修正后校验
# 用法：
#   export DATABASE_URL='postgresql://postgres.<ref>:<password>@<host>:5432/postgres?sslmode=require'
#   bash run.sh
set -euo pipefail
cd "$(dirname "$0")"

: "${DATABASE_URL:?请先 export DATABASE_URL（Supabase Dashboard → Settings → Database → Connection string；建议直连 5432，事务型 pooler 用 6543 亦可）}"
command -v psql >/dev/null || { echo "未找到 psql，请先安装 PostgreSQL 客户端"; exit 1; }

PSQL=(psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -X -q)
mkdir -p backup
STAMP="$(date +%Y%m%d_%H%M%S)"

echo "[1/4] 备份受影响行 -> backup/affected_before_${STAMP}.csv"
"${PSQL[@]}" -c "\copy (SELECT * FROM public.admission_scores WHERE (batch_type = '本科批' AND btrim(coalesce(group_number,'')) = '' AND group_code ~ '^[0-9]{3,5}\$') OR (year = 2026 AND btrim(coalesce(school_code,'')) = '' AND group_code ~ '^[0-9]{6}\$')) TO 'backup/affected_before_${STAMP}.csv' CSV HEADER"

echo "[2/4] 修正前基线 -> backup/verify_before_${STAMP}.txt"
"${PSQL[@]}" -f 02_verify.sql | tee "backup/verify_before_${STAMP}.txt"

echo "[3/4] 执行修正（事务 + 前置/后置断言）"
"${PSQL[@]}" -f 01_fix.sql

echo "[4/4] 修正后校验 -> backup/verify_after_${STAMP}.txt"
"${PSQL[@]}" -f 02_verify.sql | tee "backup/verify_after_${STAMP}.txt"

echo "完成。备份与日志：$(pwd)/backup/"
echo "如需回滚：psql \"\$DATABASE_URL\" -v ON_ERROR_STOP=1 -f 03_rollback.sql"
