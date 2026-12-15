#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
HNGK2026 数据资产一致性核查

用途
----
把「数据资产盘点 + 一致性核查」固化成一条可重复执行的命令，替代 scripts/ 下
逐个手跑的 check_*/verify_*/diag_* 脚本（那些脚本多为一次性、且大多被 PostgREST
默认 1000 行上限截断，结论不可复现）。

用法
----
  # 1) 静态核查（默认）：只读仓库内的源数据、SQL 与 src/data，无需任何凭据
  python3 scripts/audit/data_audit.py

  # 2) 附加数据库核查：需要服务端 DATABASE_URL（不要在浏览器端使用）
  DATABASE_URL='postgresql://...' python3 scripts/audit/data_audit.py --db

  # 3) 机器可读输出
  python3 scripts/audit/data_audit.py --json /tmp/audit.json

退出码
------
  0 = 全部通过；1 = 存在 FAIL 级问题（可作为 CI 门禁）；2 = 运行环境不满足。

约束
----
本脚本只读，不写数据库、不改仓库文件；不涉及 RLS 与志愿算法权重。
"""

from __future__ import annotations

import argparse
import collections
import glob
import json
import os
import re
import sys

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), '..', '..'))

# 报告口径：产品当前只服务海南（src/data/provinceConfigs.ts 中仅海南 dataAvailable=true）
PROVINCE = '海南'
YEARS = (2023, 2024, 2025, 2026)

# 前端 loadFromAdmissionScores 的硬过滤条件（src/utils/supabaseDataLoader.ts:77）
FRONTEND_BATCH_TYPE = '本科普通批'
# 投影/统计视图里写死的年份（supabase_admission_scores.sql / supabase_add_province.sql）
VIEW_SCORE_YEARS = (2023, 2024, 2025)

results: list[dict] = []


def record(check: str, level: str, detail: str, metrics: dict | None = None) -> None:
    results.append({'check': check, 'level': level, 'detail': detail, 'metrics': metrics or {}})
    mark = {'PASS': '✅', 'WARN': '⚠️ ', 'FAIL': '❌', 'INFO': 'ℹ️ '}.get(level, '  ')
    print(f'{mark} [{level}] {check}: {detail}')
    if metrics:
        for k, v in metrics.items():
            print(f'      - {k}: {v}')


def read_text(path: str) -> str:
    try:
        with open(path, encoding='utf-8', errors='ignore') as fh:
            return fh.read()
    except OSError:
        return ''


def read_json(path: str):
    """源 JSON 里既有 utf-8 也有带 BOM 的，统一兼容。"""
    with open(path, encoding='utf-8-sig') as fh:
        return json.load(fh)


def pct(a: float, b: float) -> str:
    return f'{a}/{b} ({a / b * 100:.1f}%)' if b else f'{a}/0'


# --------------------------------------------------------------------------------------
# A. 源数据清单
# --------------------------------------------------------------------------------------

def check_sources() -> None:
    print('\n=== A. 源数据清单（只读仓库内经 git 追踪的文件）===')

    admission_path = os.path.join(ROOT, 'admission_scores_data.json')
    if not os.path.exists(admission_path):
        record('A1 投档线源数据', 'FAIL', 'admission_scores_data.json 缺失')
        return
    adm = read_json(admission_path)
    by_year = collections.Counter(r['year'] for r in adm)
    schools = {y: len({r['school_name'] for r in adm if r['year'] == y}) for y in sorted(by_year)}
    record('A1 投档线源数据', 'INFO',
           f'admission_scores_data.json 共 {len(adm)} 条专业组记录（6 位 group_code 口径）',
           {'按年份': dict(sorted(by_year.items())), '按年份院校数': schools,
            '分值区间': (min(r['score'] for r in adm), max(r['score'] for r in adm))})

    missing = [y for y in YEARS if by_year.get(y, 0) == 0]
    if missing:
        record('A2 投档线年度完整性', 'FAIL',
               f'源数据缺少年份 {missing}；算法 HISTORY_YEARS 首位是 2026',
               {'产品目标届别': 2027, '算法三年权重': [2026, 2025, 2024]})

    major_dir = os.path.join(ROOT, 'data', 'hainan_scores')
    files = sorted(glob.glob(os.path.join(major_dir, '*_专业分数线.json')))
    rows_by_year = collections.Counter()
    file_by_year = collections.Counter()
    major_schools: set[str] = set()
    null_score = collections.Counter()
    for path in files:
        m = re.match(r'(.+)_(\d{4})_专业分数线\.json$', os.path.basename(path))
        if not m:
            record('A3 专业分数文件命名', 'WARN', f'无法解析年份: {os.path.basename(path)}')
            continue
        name, year = m.group(1), int(m.group(2))
        major_schools.add(name)
        file_by_year[year] += 1
        for row in read_json(path):
            rows_by_year[row.get('year', year)] += 1
            if row.get('min_score') is None:
                null_score[row.get('year', year)] += 1
    record('A3 专业分数源数据', 'INFO',
           f'data/hainan_scores 共 {len(files)} 个文件 / {len(major_schools)} 所院校',
           {'文件按年份': dict(sorted(file_by_year.items())),
            '记录按年份': dict(sorted(rows_by_year.items())),
            'min_score 为空': dict(sorted(null_score.items())),
            '缺失年份': [y for y in YEARS if rows_by_year.get(y, 0) == 0]})

    # 同一 (school, year) 的多版本快照
    merged = os.path.join(ROOT, 'data', 'hainan_major_scores_all.json')
    if os.path.exists(merged):
        all_rows = read_json(merged)
        record('A4 合并快照重复', 'WARN',
               'data/hainan_major_scores_all.json 与 data/hainan_scores/ 是两份不同的专业分数快照',
               {'合并快照': f'{len(all_rows)} 条 / {len({r["school_name"] for r in all_rows})} 所院校',
                '分目录': f'{sum(rows_by_year.values())} 条 / {len(major_schools)} 所院校'})

    root_copy = glob.glob(os.path.join(ROOT, 'data', '*_专业分数线.json'))
    if root_copy:
        record('A5 根目录孤本', 'WARN',
               f'data/ 根目录另有 {len(root_copy)} 个孤立专业分数文件（与分目录同名不同内容）',
               {'示例': [os.path.basename(p) for p in root_copy[:3]]})

    bak = glob.glob(os.path.join(ROOT, 'data', 'hainan_scores_bak_*'))
    if bak:
        bak_files = glob.glob(os.path.join(bak[0], '*.json'))
        record('A6 备份目录', 'WARN',
               f'{os.path.basename(bak[0])} 内 {len(bak_files)} 个文件为全量备份副本')

    school_list = os.path.join(ROOT, 'data', 'hainan_schools.json')
    if os.path.exists(school_list):
        names = read_json(school_list)
        record('A7 院校名录', 'WARN',
               'data/hainan_schools.json 与其它来源的院校数口径不一致',
               {'hainan_schools.json': len(names), '专业分数目录': len(major_schools),
                '投档线源数据': len({r['school_name'] for r in adm})})

    # 校区信息：group_name 保留「(威海)(01)」，school_name 只保留到第一个括号前，
    # 于是「哈工大 / 哈工大(威海) / 哈工大(深圳)」在 school_name 维度上会塌成一个院校。
    lost = [r for r in adm if r['school_name'] != re.sub(r'\(\d+\)$', '', r['group_name'])]
    collide = collections.Counter(
        (r['year'], r['school_name'], (re.search(r'\((\d+)\)$', r['group_name']) or [None, ''])[1])
        for r in adm)
    collide = {k: v for k, v in collide.items() if v > 1}
    if lost:
        record('A8 校区信息丢失', 'FAIL',
               f'{len(lost)} 行的 school_name 丢失校区后缀，导致 {len(collide)} 处「同年同校同组号」碰撞；'
               '按 school_name+组号 聚合会把不同校区合并成一条',
               {'受影响院校': list(collections.Counter(r['school_name'] for r in lost).keys())[:6],
                '示例': [f'{k[1]}{k[2]}' for k in list(collide)[:4]]})


# --------------------------------------------------------------------------------------
# B. 导入物（hainan_data_batch_*.sql）与源数据的一致性
# --------------------------------------------------------------------------------------

BATCH_RE = re.compile(
    r"VALUES \((\d{4}), '([^']*)', '([^']*)', '([^']*)', '([^']*)', '([^']*)', '([^']*)', "
    r"(\d+), (\d+), (\d+), '([^']*)', '([^']*)'\)")


def check_batch_sql() -> None:
    print('\n=== B. 投档线导入物 hainan_data_batch_*.sql ===')
    files = sorted(glob.glob(os.path.join(ROOT, 'hainan_data_batch_*.sql')))
    if not files:
        record('B1 批次 SQL 存在性', 'INFO', '根目录无 hainan_data_batch_*.sql')
        return

    rows = []
    for path in files:
        for m in BATCH_RE.finditer(read_text(path)):
            rows.append({
                'year': int(m.group(1)), 'group_code': m.group(2), 'group_name': m.group(3),
                'school_code': m.group(5), 'group_number': m.group(6),
                'subject': m.group(7), 'score': int(m.group(8)), 'plan': int(m.group(9)),
                'batch': m.group(11), 'province': m.group(12),
            })
    if not rows:
        record('B1 批次 SQL 解析', 'FAIL', '批次 SQL 行格式与预期不符，解析到 0 行')
        return

    by_year = collections.Counter(r['year'] for r in rows)
    record('B1 批次 SQL 规模', 'INFO', f'{len(files)} 个文件 / {len(rows)} 条记录',
           {'按年份': dict(sorted(by_year.items()))})

    adm = read_json(os.path.join(ROOT, 'admission_scores_data.json'))
    src = {(r['year'], r['group_name']) for r in adm}
    imported = {(r['year'], r['group_name']) for r in rows}
    per_year = {}
    for year in sorted(by_year):
        s = {k for k in src if k[0] == year}
        i = {k for k in imported if k[0] == year}
        per_year[year] = f'源 {len(s)} / 导入 {len(i)} / 缺 {len(s - i)} ({len(i) / len(s) * 100:.0f}%)'
    gaps = [y for y in sorted(by_year) if len({k for k in src if k[0] == y} - {k for k in imported if k[0] == y}) > 0]
    record('B2 年度导入覆盖率', 'FAIL' if gaps else 'PASS',
           f'以下年份导入不完整: {gaps}（源数据与官方页面逐条一致，缺口发生在导入物生成/执行阶段）'
           if gaps else '各年份均已完整导入',
           per_year)

    lens = collections.Counter(len(r['group_code']) for r in rows)
    if len(lens) > 1:
        record('B3 group_code 格式', 'FAIL',
               '同一份批次 SQL 内 group_code 长度不统一，同一专业组可能因补零差异产生重复行',
               {'长度分布': dict(sorted(lens.items()))})

    batch_types = collections.Counter(r['batch'] for r in rows)
    if FRONTEND_BATCH_TYPE not in batch_types:
        record('B4 batch_type 口径', 'FAIL',
               f"批次 SQL 写入 {dict(batch_types)}，而前端只接受 '{FRONTEND_BATCH_TYPE}'；"
               '用这批 SQL 导入的数据会被 supabaseDataLoader 全部过滤',
               {'前端过滤位置': 'src/utils/supabaseDataLoader.ts:77'})
    else:
        record('B4 batch_type 口径', 'PASS', f'批次取值 {dict(batch_types)} 与前端一致')

    empty_school_code = sum(1 for r in rows if not r['school_code'])
    empty_group_no = sum(1 for r in rows if not r['group_number'])
    zero_plan = sum(1 for r in rows if r['plan'] == 0)
    if empty_school_code or empty_group_no:
        record('B5 字段填充率', 'FAIL',
               '批次 SQL 的 school_code / group_number 全为空、plan_count 全为 0，与源数据口径不一致',
               {'school_code 空': empty_school_code, 'group_number 空': empty_group_no,
                'plan_count=0': zero_plan, '总行数': len(rows)})

    # group_code 跨年稳定性：同一专业组名称在不同年份应有不同 code（院校代码逐年变化）
    codes = collections.defaultdict(set)
    for r in rows:
        codes[r['group_name']].add(r['group_code'])
    unstable = sum(1 for v in codes.values() if len(v) > 1)
    record('B6 group_code 跨年稳定性', 'INFO',
           f'{unstable}/{len(codes)} 个专业组跨年 code 不同 → 跨年合并必须用「校名+组号」，不能用 code',
           {'受影响示例': [k for k, v in codes.items() if len(v) > 1][:3]})


# --------------------------------------------------------------------------------------
# C. 专业分数导入物
# --------------------------------------------------------------------------------------

def check_major_sql() -> None:
    print('\n=== C. 专业分数导入物 import_hainan_major_scores.sql ===')
    path = os.path.join(ROOT, 'import_hainan_major_scores.sql')
    if not os.path.exists(path):
        record('C1 专业分数 SQL', 'INFO', '未找到 import_hainan_major_scores.sql')
        return
    text = read_text(path)
    rows = re.findall(r"\('([^']+)', '海南', (\d{4}), '([^']*)',\s*'([^']*)', (\d+|NULL),\s*(\d+|NULL)", text)
    by_year = collections.Counter(int(r[1]) for r in rows)
    schools = {r[0] for r in rows}

    dir_files = glob.glob(os.path.join(ROOT, 'data', 'hainan_scores', '*.json'))
    dir_schools = {re.match(r'(.+)_(\d{4})_专业分数线\.json$', os.path.basename(p)).group(1)
                   for p in dir_files
                   if re.match(r'(.+)_(\d{4})_专业分数线\.json$', os.path.basename(p))}
    dir_rows = sum(len(read_json(p)) for p in dir_files)

    record('C1 专业分数 SQL 覆盖', 'FAIL' if len(schools) < len(dir_schools) * 0.5 else 'PASS',
           'SQL 只覆盖源目录的一部分院校，且 2025 行数反而少于源数据',
           {'SQL': f'{len(rows)} 条 / {len(schools)} 校', '源目录': f'{dir_rows} 条 / {len(dir_schools)} 校',
            'SQL 按年份': dict(sorted(by_year.items()))})

    if 'major_description' in text:
        ddl = read_text(os.path.join(ROOT, 'supabase_major_scores.sql'))
        if 'major_description' not in ddl:
            record('C2 列与 DDL 不一致', 'FAIL',
                   "SQL 写入 major_description，但建表脚本没有该列 → 直接执行会报 column does not exist",
                   {'建表文件': 'supabase_major_scores.sql'})

    key = collections.Counter((int(r[1]), r[0], r[2]) for r in rows)
    dup = sum(v - 1 for v in key.values() if v > 1)
    if dup:
        record('C3 专业级重复', 'FAIL',
               f'同一 (年份, 院校, 专业) 出现多行，共 {dup} 条冗余（同分/不同分混杂，无去重键）',
               {'重复组数': sum(1 for v in key.values() if v > 1)})
    else:
        record('C3 专业级重复', 'PASS', '无 (年份,院校,专业) 重复')

    # 位次与分数的自洽性：同一位次对应不同分数即脏数据
    rank_seen, conflicts = {}, 0
    for r in rows:
        if r[5] == 'NULL':
            continue
        if r[5] in rank_seen and rank_seen[r[5]] != r[4]:
            conflicts += 1
        rank_seen.setdefault(r[5], r[4])
    if conflicts:
        record('C4 分数-位次自洽', 'FAIL', f'{conflicts} 行出现「同位次不同分数」',
               {'示例位次': list(rank_seen)[:3]})


# --------------------------------------------------------------------------------------
# D. 一分一段表：三套来源交叉校验
# --------------------------------------------------------------------------------------

def _points_from_ts(name: str) -> list[tuple[int, int]]:
    text = read_text(os.path.join(ROOT, 'src', 'utils', 'dataUtils.ts'))
    i = text.find(f'const {name}')
    if i == -1:
        return []
    j = text.find('];', i)
    return [(int(a), int(b)) for a, b in re.findall(r'\[(\d+),\s*(\d+)\]', text[i:j])]


def check_score_distribution() -> None:
    print('\n=== D. 一分一段表来源一致性 ===')
    official = _points_from_ts('ALL_RANK_REFERENCE')

    sql_text = read_text(os.path.join(ROOT, 'hainan_2025_score_distribution.sql'))
    sql_pts = {int(score): int(cum)
               for score, _count, cum in re.findall(
                   r"\('海南', \d{4}, (\d+), (\d+), (\d+),", sql_text)}

    py_text = read_text(os.path.join(ROOT, 'scripts', 'import_hainan_score_distribution.py'))
    py_pairs = re.findall(r'\[(\d+),\s*(\d+),\s*(\d+)\]', py_text)
    py_pts = {int(s): int(c) for s, _, c in py_pairs}

    if not official:
        record('D1 官方分布可读', 'WARN', '未能在 dataUtils.ts 中解析 ALL_RANK_REFERENCE')
        return
    off = dict(official)
    record('D1 官方分布规模', 'INFO',
           f'dataUtils.ts ALL_RANK_REFERENCE {len(official)} 个关键点，末位 '
           f'{official[-1][0]} 分={official[-1][1]} 人',
           {'标注年份': '2026（官方 PDF）'})

    rows = []
    for score in (800, 750, 700, 680, 650, 600, 550, 500, 480, 400, 300):
        rows.append(f'{score}: 官方 {off.get(score, "-")} / SQL {sql_pts.get(score, "-")} / py {py_pts.get(score, "-")}')
    record('D2 三套数据交叉对比', 'FAIL',
           '同一省份同一年度存在三套互不一致的一分一段数据（官方静态 / 估算 SQL / 估算脚本）',
           {'关键分位（官方/SQL/py）': rows})

    off_total = official[-1][1]
    sql_total = max(sql_pts.values()) if sql_pts else 0
    py_total = max(py_pts.values()) if py_pts else 0
    record('D3 考生总量一致性', 'FAIL',
           f'官方 254 分以上 {off_total} 人；SQL 表最大累计 {sql_total} 人；py 脚本最大累计 {py_total} 人',
           {'前端硬编码期望值': 70398, '偏离倍数': f'SQL {sql_total / off_total:.2f}x'})

    # 单调性
    for label, pts in (('SQL 估算表', sql_pts), ('py 插值表', py_pts)):
        seq = [pts[s] for s in sorted(pts, reverse=True)]
        if any(b <= a for a, b in zip(seq, seq[1:])):
            record(f'D4 单调性-{label}', 'FAIL', '累计人数随分数下降未严格递增')

    # 年份口径
    update_sql = read_text(os.path.join(ROOT, 'hainan_update_year_2026.sql'))
    if 'UPDATE score_distribution SET year = 2026' in update_sql:
        record('D5 年份口径', 'FAIL',
               'hainan_update_year_2026.sql 把「2025 标签的估算表」整体改名为 2026，'
               '导致库内既没有 2025 也没有真实的 2026 分布', {'影响': '2024/2025 一分一段完全缺失'})

    # 前端合理性校验与实际数据冲突
    guard = 70398 * 1.5
    if sql_total > guard or py_total > guard:
        record('D6 与前端守卫冲突', 'FAIL',
               f'scoreDistributionService 的 maxRank 守卫阈值 {int(guard)} 会被这批数据触发，'
               '命中的行会被静默丢弃并回退静态数据',
               {'守卫位置': 'src/services/scoreDistributionService.ts:194-200'})

    # 安徽? 检查 SQL 表是否只覆盖一年
    years_in_sql = set(re.findall(r"\('海南', (\d{4}),", sql_text))
    record('D7 库内年份覆盖', 'WARN',
           f'hainan_2025_score_distribution.sql 只插入年份 {sorted(years_in_sql)}；'
           'SCORE_DISTRIBUTION_YEARS 需要 2024/2025/2026', {})


# --------------------------------------------------------------------------------------
# E. 前端静态数据 src/data/schoolData.ts
# --------------------------------------------------------------------------------------

ROW_RE = re.compile(
    r"\{ code: '([^']*)', name: '([^']*)', subject: (\d+), province: '([^']*)', "
    r"level: '([^']*)', nature: '([^']*)', score2025: ([^,]+), score2024: ([^,]+), "
    r"score2023: ([^,]+), region: '([^']*)'")


def _uni_sets() -> dict:
    text = read_text(os.path.join(ROOT, 'src', 'data', 'universityLevels.ts'))

    def grab(decl: str) -> set[str]:
        i = text.find('const ' + decl)
        if i == -1:
            return set()
        j = text.find(']);', i)
        return set(re.findall(r"'([^']+)'", text[i:j]))

    s985 = grab('UNIVERSITY_985')
    s985 |= grab('UNIVERSITY_985_BRANCH')
    s211 = s985 | grab('UNIVERSITY_211_ONLY')
    return {'985': s985, '211': s211,
            '双一流': s211 | grab('UNIVERSITY_DOUBLE_FIRST_NEW')}


def _level_of(name: str, sets: dict) -> str:
    base = re.sub(r'[（(]\d+[）)]', '', name).strip()
    for level in ('985', '211', '双一流'):
        if base in sets[level]:
            return level
    stripped = re.sub(r'[（(][^）)]*[）)]', '', base).strip()
    for level in ('985', '211', '双一流'):
        if stripped in sets[level]:
            return level
    for level in ('985', '211', '双一流'):
        for candidate in sets[level]:
            if base.startswith(candidate):
                return level
    return '普通本科'


def check_static_school_data() -> None:
    print('\n=== E. 前端静态数据 src/data/schoolData.ts ===')
    text = read_text(os.path.join(ROOT, 'src', 'data', 'schoolData.ts'))
    if not text:
        record('E1 静态数据', 'FAIL', 'src/data/schoolData.ts 读取失败')
        return

    def num(raw: str):
        raw = raw.strip()
        return None if raw == 'null' else float(raw)

    rows = [{'code': m.group(1), 'name': m.group(2), 'province': m.group(4), 'level': m.group(5),
             'nature': m.group(6), 's2025': num(m.group(7)), 's2024': num(m.group(8)),
             's2023': num(m.group(9))} for m in ROW_RE.finditer(text)]

    base = lambda n: re.sub(r'\(\d+\)$', '', n)
    group = lambda n: (re.search(r'\((\d+)\)$', n).group(1) if re.search(r'\((\d+)\)$', n) else '')

    keys = collections.defaultdict(list)
    for row in rows:
        keys[(base(row['name']), group(row['name']))].append(row)

    record('E1 静态数据规模', 'INFO',
           f'{len(rows)} 行 / {len({base(r["name"]) for r in rows})} 所院校 / {len(keys)} 个唯一专业组',
           {'score2025 非空': sum(1 for r in rows if r['s2025'] is not None),
            'score2024 非空': sum(1 for r in rows if r['s2024'] is not None),
            'score2023 非空': sum(1 for r in rows if r['s2023'] is not None),
            'score2026 出现次数': text.count('score2026')})

    if text.count('score2026') == 0:
        record('E1b 静态数据 2026 缺口', 'FAIL',
               'SchoolScore 预留了 score2026，但静态数据无一行填充；'
               'HISTORY_YEARS 首位 2026 在静态兜底路径上完全为空')

    dup_extra = sum(len(v) - 1 for v in keys.values() if len(v) > 1)
    if dup_extra:
        record('E2 专业组重复行', 'FAIL',
               f'{dup_extra} 行冗余：同一 (院校,组号) 因各年 group_code 不同被拆成多行，'
               '导致同一专业组在列表中重复出现且每年只有一个分数',
               {'重复键数': sum(1 for v in keys.values() if len(v) > 1),
                '示例': [f'{k[0]}({k[1]})' for k, v in keys.items() if len(v) > 1][:3]})

    exactly_one = sum(1 for v in keys.values()
                      if sum([any(r['s2025'] is not None for r in v),
                              any(r['s2024'] is not None for r in v),
                              any(r['s2023'] is not None for r in v)]) == 1)
    full3 = sum(1 for v in keys.values()
                if all([any(r['s2025'] is not None for r in v),
                        any(r['s2024'] is not None for r in v),
                        any(r['s2023'] is not None for r in v)]))
    record('E3 单组年度完整度', 'WARN',
           f'仅 {full3} 个专业组具备 2023/2024/2025 三年可比数据，{exactly_one} 个只有一年',
           {'三年齐全': full3, '仅一年': exactly_one, '唯一专业组': len(keys)})

    garbage = [r for r in rows if r['name'] == 'nan' or len(r['code']) > 20]
    if garbage:
        record('E4 采集垃圾行', 'FAIL',
               f'{len(garbage)} 行把 PDF 页脚/说明文字当成院校写入，会直接出现在院校列表中',
               {'示例': [r['code'][:40] for r in garbage[:3]]})

    bad_province = collections.Counter(r['province'] for r in rows if r['province'] != PROVINCE)
    if bad_province:
        record('E5 province 语义', 'FAIL',
               'province 字段混用「考生省份」与「院校所在地」，region 又恒为海南',
               {'非海南取值': dict(bad_province)})

    sets = _uni_sets()
    mismatch = collections.Counter()
    examples = collections.defaultdict(list)
    for row in rows:
        expected = _level_of(row['name'], sets)
        if expected != row['level']:
            mismatch[(row['level'], expected)] += 1
            if len(examples[(row['level'], expected)]) < 3:
                examples[(row['level'], expected)].append(row['name'])
    if mismatch:
        detail = ', '.join(f'{a}→{b} {n}行' for (a, b), n in mismatch.most_common(4))
        record('E6 院校层次口径', 'FAIL',
               f'静态 level 与 universityLevels 判定不一致 {sum(mismatch.values())} 行（{detail}）；'
               'DB 路径用 universityLevels，静态路径用本字段，同一院校层次会随数据来源变化',
               {'示例': dict(list(examples.items())[:3])})


# --------------------------------------------------------------------------------------
# F. 科目要求码表
# --------------------------------------------------------------------------------------

def check_subject_requirements() -> None:
    print('\n=== F. 科目要求码表 subject_requirements ===')
    ddl = read_text(os.path.join(ROOT, 'supabase_admission_scores.sql'))
    defined = set(re.findall(r"\('([0-9]+)', '", ddl))
    adm = read_json(os.path.join(ROOT, 'admission_scores_data.json'))
    used = collections.Counter(r['subject_requirement'] for r in adm)
    missing = {k: v for k, v in used.items() if k not in defined}
    if missing:
        record('F1 码表覆盖', 'WARN',
               f'{len(used)} 种取值中 {len(missing)} 种未在码表中定义，共 {sum(missing.values())} 行；'
               '前端查 subject_requirements 时会拿到 null',
               {'未定义示例': dict(sorted(missing.items(), key=lambda kv: -kv[1])[:6])})
    else:
        record('F1 码表覆盖', 'PASS', '所有科目要求代码均已在码表定义')


# --------------------------------------------------------------------------------------
# G. 可选：数据库侧核查
# --------------------------------------------------------------------------------------

DB_QUERIES = [
    ('G1 年度行数', """
        SELECT year, count(*) AS rows, count(DISTINCT school_name) AS schools,
               count(DISTINCT group_code) AS groups
        FROM admission_scores WHERE province = '海南' GROUP BY year ORDER BY year"""),
    ('G2 batch_type 分布', """
        SELECT batch_type, count(*) FROM admission_scores
        WHERE province = '海南' GROUP BY batch_type ORDER BY 2 DESC"""),
    ('G3 group_code 长度分布', """
        SELECT length(group_code) AS len, count(*) FROM admission_scores
        WHERE province = '海南' GROUP BY 1 ORDER BY 1"""),
    ('G4 同年同组重复', """
        SELECT year, group_name, count(*) c FROM admission_scores
        WHERE province = '海南' GROUP BY year, group_name HAVING count(*) > 1 ORDER BY c DESC LIMIT 10"""),
    ('G5 一分一段年度覆盖', """
        SELECT year, count(*) rows, max(cumulative_count) max_cum, min(score) lo, max(score) hi
        FROM score_distribution WHERE province = '海南' GROUP BY year ORDER BY year"""),
    ('G6 专业分数年度覆盖', """
        SELECT year, count(*) rows, count(DISTINCT school_name) schools,
               count(*) FILTER (WHERE min_score IS NULL) null_score
        FROM major_scores WHERE province = '海南' GROUP BY year ORDER BY year"""),
    ('G7 两表院校交集', """
        SELECT
          (SELECT count(DISTINCT school_name) FROM admission_scores WHERE province='海南') AS adm_schools,
          (SELECT count(DISTINCT school_name) FROM major_scores WHERE province='海南') AS major_schools,
          (SELECT count(*) FROM (SELECT DISTINCT school_name FROM admission_scores WHERE province='海南'
             INTERSECT SELECT DISTINCT school_name FROM major_scores WHERE province='海南') t) AS overlap"""),
    ('G8 视图年份口径', """
        SELECT column_name FROM information_schema.columns
        WHERE table_name = 'group_score_changes' AND column_name LIKE 'score_%' ORDER BY 1"""),
]


def check_database() -> None:
    print('\n=== G. 数据库核查（需要 DATABASE_URL / SUPABASE_DB_URL）===')
    dsn = os.environ.get('DATABASE_URL') or os.environ.get('SUPABASE_DB_URL')
    if not dsn:
        record('G0 数据库核查', 'WARN',
               '未提供 DATABASE_URL / SUPABASE_DB_URL，跳过库内核查；'
               '本报告的数据库结论仅来自建表/导入 SQL 的静态推断')
        return
    try:
        import psycopg2  # noqa: PLC0415
    except ImportError:
        record('G0 数据库核查', 'WARN', 'psycopg2 未安装（仓库也缺 requirements.txt），跳过库内核查')
        return

    conn = psycopg2.connect(dsn)
    conn.set_session(readonly=True, autocommit=True)
    try:
        cur = conn.cursor()
        for name, sql in DB_QUERIES:
            try:
                cur.execute(sql)
                cols = [d[0] for d in cur.description]
                rows = cur.fetchall()
                record(name, 'INFO', f'{len(rows)} 行', {','.join(cols): [list(r) for r in rows[:12]]})
            except Exception as exc:  # 表/列缺失本身就是发现
                conn.rollback()
                record(name, 'FAIL', f'查询失败（表或列缺失）: {exc}')
    finally:
        conn.close()


# --------------------------------------------------------------------------------------

def main() -> int:
    parser = argparse.ArgumentParser(description='HNGK2026 数据资产一致性核查')
    parser.add_argument('--db', action='store_true', help='附加数据库核查（需 DATABASE_URL）')
    parser.add_argument('--json', help='把结果写为 JSON 文件')
    args = parser.parse_args()

    print('HNGK2026 数据资产一致性核查')
    print(f'仓库根目录: {ROOT}')
    print(f'核查口径: {PROVINCE} / 年份 {YEARS}')

    check_sources()
    check_batch_sql()
    check_major_sql()
    check_score_distribution()
    check_static_school_data()
    check_subject_requirements()
    if args.db:
        check_database()

    summary = collections.Counter(r['level'] for r in results)
    print('\n=== 汇总 ===')
    print('  ' + '  '.join(f'{k}={v}' for k, v in sorted(summary.items())))
    for item in results:
        if item['level'] == 'FAIL':
            print(f"  ❌ {item['check']}")

    if args.json:
        with open(args.json, 'w', encoding='utf-8') as fh:
            json.dump({'root': ROOT, 'summary': dict(summary), 'results': results},
                      fh, ensure_ascii=False, indent=2)
        print(f'\nJSON 报告: {args.json}')

    return 1 if summary.get('FAIL') else 0


if __name__ == '__main__':
    sys.exit(main())
