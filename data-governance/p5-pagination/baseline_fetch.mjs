#!/usr/bin/env node
/**
 * baseline_fetch.mjs — 分页收编改造前的只读基线采集（#3 admission_scores / #5 major_scores）
 *
 * 只读保证：
 *   * 只发 GET /rest/v1/<table>；
 *   * 不读取、不使用 SUPABASE_SERVICE_ROLE_KEY；
 *   * 凭据只从环境变量读取，日志/产物只保留脱敏指纹，不打印 URL 与密钥原文。
 *
 * 复刻口径：
 *   #3 admissionScoreService.getByProvinceAndYear：province + year、order id asc、页 500，
 *      出错 break 返回部分；无每页日志，仅 error(156) + 结束(173)。
 *   #5 majorScoreService.getByProvince：province、order id asc、页 500，
 *      出错 break 返回部分；error(119) + 每页(128) + 结束(137)。
 *
 * 用法见同目录 README.md；无凭据时可先跑：
 *   node baseline_fetch.mjs --self-test
 *   node baseline_fetch.mjs --static-only --out baseline/static
 */

import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(SCRIPT_DIR, '../..');
const CANONICAL_BATCH = '本科普通批';
const BATCH_ALIASES = new Set([CANONICAL_BATCH, '本科批']);
const DEFAULT_YEARS = [2023, 2024, 2025, 2026];
const DEFAULT_PAGE_SIZE = 500;
const MAX_PAGE_SIZE = 1000; // Supabase 默认 db-max-rows=1000，超过会被静默截断
const MAX_PAGES = 200;

class Fatal extends Error {
  constructor(message, code = 1) {
    super(message);
    this.name = 'Fatal';
    this.code = code;
  }
}

// ---------------------------------------------------------------------------
// 与应用逐字符对齐的纯函数（src/lib/schoolName.ts、supabaseDataLoader.ts）
// ---------------------------------------------------------------------------

function normalizeSchoolName(name) {
  return String(name ?? '')
    .replace(/\(\d+\)/g, '')
    .replace(/（\d+）/g, '')
    .trim();
}

function normalizeBatchType(rawBatchType) {
  const key = String(rawBatchType ?? '').trim();
  return BATCH_ALIASES.has(key) ? CANONICAL_BATCH : null;
}

// 与 supabaseDataLoader.ts:117-119 逐字对齐：group_number 走 JS truthy，
// 只有 null/undefined/'' 才回退；纯空白组号原样保留（不要 trim）。
function effectiveGroupNumber(row) {
  return (
    row.group_number ||
    (String(row.group_name ?? '').match(/\(\d+\)/) || [])[0] ||
    ''
  );
}

function scoreForYear(item, year) {
  if (year === 2026) return item.score2026 ?? null;
  if (year === 2025) return item.score2025;
  if (year === 2024) return item.score2024;
  return item.score2023;
}

function formatCountSummary(counts) {
  const text = [...counts.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([label, count]) => `${label}=${count}`)
    .join('，');
  return text || '无记录';
}

function md5(text) {
  return createHash('md5').update(text, 'utf8').digest('hex');
}

function sha256(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function parseCli() {
  const { values } = parseArgs({
    options: {
      help: { type: 'boolean', short: 'h', default: false },
      'self-test': { type: 'boolean', default: false },
      'static-only': { type: 'boolean', default: false },
      out: { type: 'string' },
      province: { type: 'string', default: '海南' },
      years: { type: 'string', default: DEFAULT_YEARS.join(',') },
      'page-size': { type: 'string', default: String(DEFAULT_PAGE_SIZE) },
      target: { type: 'string', default: 'both' },
      'dump-major-rows': { type: 'boolean', default: false },
      'static-data': { type: 'string', default: 'src/data/schoolData.ts' },
      'max-pages': { type: 'string', default: String(MAX_PAGES) },
      'throttle-ms': { type: 'string', default: '0' },
    },
    allowPositionals: false,
  });

  return {
    help: values.help,
    selfTest: values['self-test'],
    staticOnly: values['static-only'],
    out: values.out,
    province: values.province,
    years: values.years.split(',').map(value => Number(value.trim())),
    pageSize: Number(values['page-size']),
    target: values.target,
    dumpMajorRows: values['dump-major-rows'],
    staticData: values['static-data'],
    maxPages: Number(values['max-pages']),
    throttleMs: Number(values['throttle-ms']),
  };
}

function printHelp() {
  console.log(`用法：
  node baseline_fetch.mjs [选项]

只读基线（需要环境变量）：
  --target <both|admission|major>   默认 both
  --province <名称>                 默认 海南
  --page-size <1..1000>             默认 500（500=改造前口径；>1000 会被 Supabase 截断）
  --years <逗号分隔>                默认 2023,2024,2025,2026（admission 基线固定这四个年份）
  --out <目录>                      默认 data-governance/p5-pagination/runs/<runId>
  --dump-major-rows                 额外落盘 major_scores 全量 JSONL（体积较大）
  --throttle-ms <毫秒>              每页之间的等待，默认 0

无凭据可运行：
  --self-test                       用内存 fixture 验证分页边界（0/500/501/1234 等）
  --static-only                     只统计 src/data/schoolData.ts，不访问数据库
  --static-data <路径>              默认 src/data/schoolData.ts

凭据环境变量（任选一组，禁止 service_role）：
  BASELINE_SUPABASE_URL / BASELINE_SUPABASE_ANON_KEY
  VITE_SUPABASE_URL     / VITE_SUPABASE_ANON_KEY
  SUPABASE_URL          / SUPABASE_ANON_KEY

示例：
  node baseline_fetch.mjs --self-test
  node baseline_fetch.mjs --static-only --out baseline/static
  VITE_SUPABASE_URL='https://<ref>.supabase.co' \\
  VITE_SUPABASE_ANON_KEY='<anon-key>' \\
  node baseline_fetch.mjs --target both --out baseline/pre
`);
}

// ---------------------------------------------------------------------------
// 凭据解析与脱敏
// ---------------------------------------------------------------------------

function jwtRole(key) {
  const parts = String(key).split('.');
  if (parts.length !== 3) return null;
  try {
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    return typeof payload.role === 'string' ? payload.role : null;
  } catch {
    return null;
  }
}

function maskEndpoint(rawUrl) {
  try {
    const url = new URL(rawUrl);
    const isIpv4 = /^\d{1,3}(\.\d{1,3}){3}$/.test(url.hostname);
    const hostname = isIpv4
      ? '***'
      : url.hostname.includes('.')
        ? `***.${url.hostname.split('.').slice(1).join('.')}`
        : '***';
    const port = url.port ? `:${url.port}` : '';
    return `${url.protocol}//${hostname}${port}`;
  } catch {
    return '***';
  }
}

function sanitizeMessage(message) {
  return String(message)
    .replace(/https?:\/\/\S+/gi, '<url-redacted>')
    .replace(/[A-Za-z0-9_-]{40,}/g, '<redacted>')
    .slice(0, 500);
}

function resolveEnvironment() {
  const url =
    process.env.BASELINE_SUPABASE_URL ||
    process.env.VITE_SUPABASE_URL ||
    process.env.SUPABASE_URL;
  const key =
    process.env.BASELINE_SUPABASE_ANON_KEY ||
    process.env.VITE_SUPABASE_ANON_KEY ||
    process.env.SUPABASE_ANON_KEY;

  if (!url || !key) {
    throw new Fatal(
      '缺少环境变量：需要 Supabase URL 与 anon key（BASELINE_/VITE_/SUPABASE_ 前缀任一组）。' +
        '本脚本不会读取 SUPABASE_SERVICE_ROLE_KEY。',
      3
    );
  }

  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    throw new Fatal('Supabase URL 格式不合法（只从环境变量读取）。', 3);
  }
  if (!/^https?:$/.test(parsed.protocol)) {
    throw new Fatal('Supabase URL 必须是 http(s)。', 3);
  }

  const role = jwtRole(key);
  if (role === 'service_role') {
    throw new Fatal('检测到 service_role 密钥：本基线禁止使用 service_role，请改用 anon key。', 3);
  }
  if (String(key).startsWith('sb_secret_')) {
    throw new Fatal('检测到 Supabase secret key（sb_secret_*）：本基线禁止使用，请改用 publishable/anon key。', 3);
  }

  return {
    base: url.replace(/\/+$/, '').replace(/\/rest\/v1$/, ''),
    key,
    keyRole: role || 'unknown(non-JWT)',
    keyFingerprint: sha256(key).slice(0, 12),
    hostMasked: maskEndpoint(url),
  };
}

// ---------------------------------------------------------------------------
// 分页（与应用 while(true) 语义一致）
// ---------------------------------------------------------------------------

function sleep(ms) {
  return new Promise(resolvePromise => setTimeout(resolvePromise, ms));
}

async function httpPage(context, table, params, offset, pageSize) {
  const url = new URL(`${context.base}/rest/v1/${table}`);
  for (const [name, value] of Object.entries(params)) {
    url.searchParams.set(name, value);
  }
  url.searchParams.set('select', '*');

  const headers = {
    apikey: context.key,
    Authorization: `Bearer ${context.key}`,
    Accept: 'application/json',
    'Range-Unit': 'items',
    Range: `${offset}-${offset + pageSize - 1}`,
    Prefer: 'count=exact',
  };

  let lastError = null;
  for (let attempt = 0; attempt <= 2; attempt += 1) {
    try {
      const response = await fetch(url, {
        method: 'GET',
        headers,
        signal: AbortSignal.timeout(30000),
      });

      const total = parseContentRangeTotal(response.headers.get('content-range'));

      // PostgREST 对越界 Range 常返回 416（Content-Range: */total）。
      // 应用侧会把它当 error 并 break：数据仍完整，但会多打一条 error 日志。
      if (response.status === 416) {
        return { rows: [], total, status: 416, rangeError: true };
      }

      if (response.status === 401 || response.status === 403) {
        throw new Fatal(
          `HTTP ${response.status}：anon key 无法读取 ${table}（检查 RLS SELECT 策略与密钥）。`,
          2
        );
      }
      if (response.status === 404) {
        throw new Fatal(`HTTP 404：表 ${table} 不存在或未暴露给 REST。`, 2);
      }
      if (!response.ok) {
        const body = (await response.text()).slice(0, 300);
        if (response.status >= 500 && attempt < 2) {
          lastError = `HTTP ${response.status}`;
          await sleep(500 * (attempt + 1));
          continue;
        }
        throw new Fatal(
          `HTTP ${response.status} 读取 ${table} 失败：${sanitizeMessage(body)}`,
          2
        );
      }

      const payload = await response.json();
      if (!Array.isArray(payload)) {
        throw new Fatal(`响应不是数组（表 ${table}），无法作为分页数据。`, 2);
      }
      return { rows: payload, total, status: response.status, rangeError: false };
    } catch (error) {
      if (error instanceof Fatal) throw error;
      lastError = `${error.name}: ${error.message}`;
      if (attempt < 2) {
        await sleep(500 * (attempt + 1));
        continue;
      }
      throw new Fatal(
        `网络错误（表 ${table}，offset=${offset}）：${sanitizeMessage(lastError)}`,
        2
      );
    }
  }

  throw new Fatal(`读取 ${table} 失败：${sanitizeMessage(lastError || '未知错误')}`, 2);
}

function parseContentRangeTotal(header) {
  if (!header) return null;
  const match = String(header).match(/\/(\d+)\s*$/);
  return match ? Number(match[1]) : null;
}

async function collectPages({ pageSize, maxPages, fetchPage, onRows, throttleMs }) {
  const requests = [];
  const seenIds = new Set();
  let offset = 0;
  let cumulative = 0;
  let dataPages = 0;
  let duplicateIds = 0;
  let nullIds = 0;
  let total = null;
  let terminalEmpty = false;
  let terminalStatus = null;
  let terminalRangeError = false;
  let monotonic = true;
  let previousLastId = null;

  while (true) {
    if (requests.length >= maxPages) {
      throw new Fatal(`分页超过安全上限 ${maxPages} 页，已中止。`, 2);
    }
    if (throttleMs > 0 && requests.length > 0) {
      await sleep(throttleMs);
    }

    const response = await fetchPage(offset, pageSize);
    const requestIndex = requests.length + 1;

    if (response.total !== null && response.total !== undefined) {
      if (total !== null && total !== response.total) {
        throw new Fatal(
          `分页过程中总行数变化：${total} → ${response.total}（可能有并发写入），基线不成立。`,
          2
        );
      }
      total = response.total;
    }

    if (response.rows.length === 0) {
      terminalEmpty = true;
      terminalStatus = response.status ?? null;
      terminalRangeError = Boolean(response.rangeError);
      requests.push({
        requestIndex,
        pageNumber: null,
        rows: 0,
        cumulative,
        firstId: null,
        lastId: null,
        emptyTerminal: true,
        status: terminalStatus,
      });
      break;
    }

    dataPages += 1;
    const firstId = response.rows[0]?.id ?? null;
    const lastId = response.rows[response.rows.length - 1]?.id ?? null;

    if (previousLastId !== null && firstId !== null && String(previousLastId) > String(firstId)) {
      monotonic = false;
    }
    previousLastId = lastId;

    for (const row of response.rows) {
      if (row.id === null || row.id === undefined) {
        nullIds += 1;
      } else if (seenIds.has(row.id)) {
        duplicateIds += 1;
      } else {
        seenIds.add(row.id);
      }
    }

    cumulative += response.rows.length;
    requests.push({
      requestIndex,
      pageNumber: dataPages,
      rows: response.rows.length,
      cumulative,
      firstId,
      lastId,
      emptyTerminal: false,
      status: response.status ?? null,
    });

    if (onRows) onRows(response.rows);

    if (response.rows.length < pageSize) break;
    offset += pageSize;
  }

  return {
    pageSize,
    requests,
    dataPages,
    requestCount: requests.length,
    terminalEmpty,
    terminalStatus,
    terminalRangeError,
    total,
    cumulative,
    duplicateIds,
    nullIds,
    monotonic,
  };
}

function evaluatePagination(result, pageSize) {
  const expectedPages =
    result.total === null ? null : Math.ceil(result.total / pageSize);
  const dataRequests = result.requests.filter(request => !request.emptyTerminal);
  const lastData = dataRequests.length > 0 ? dataRequests[dataRequests.length - 1] : null;
  const lastPageRows = lastData ? lastData.rows : 0;
  const expectedLastPageRows =
    result.total === null || result.total === 0
      ? 0
      : result.total - (expectedPages - 1) * pageSize;
  const expectedRequests =
    result.total === null
      ? null
      : result.total === 0
        ? 1
        : result.total % pageSize === 0
          ? expectedPages + 1
          : expectedPages;

  // 416 契约：total 为 pageSize 整数倍时，末页之后必有一次越界 Range 请求。
  // PostgREST 常见返回 416；这是成功终止，error 日志数量不作为失败判据。
  const expectedTerminal416 =
    result.total !== null && result.total > 0 && result.total % pageSize === 0;
  const terminal416Matched = expectedTerminal416
    ? result.terminalStatus === 416
    : null;

  const checks = [
    {
      id: 'data_pages_equals_ceil_total',
      pass: expectedPages === null ? null : result.dataPages === expectedPages,
      actual: result.dataPages,
      expected: expectedPages,
    },
    {
      id: 'last_page_rows_in_range',
      pass:
        expectedPages === null
          ? null
          : lastPageRows === expectedLastPageRows && (lastPageRows === 0 || lastPageRows <= pageSize),
      actual: lastPageRows,
      expected: expectedLastPageRows,
    },
    {
      id: 'cumulative_equals_total',
      pass: result.total === null ? null : result.cumulative === result.total,
      actual: result.cumulative,
      expected: result.total,
    },
    {
      id: 'request_count_includes_terminal_page',
      pass: expectedRequests === null ? null : result.requestCount === expectedRequests,
      actual: result.requestCount,
      expected: expectedRequests,
    },
    {
      id: 'non_last_pages_full',
      pass: dataRequests
        .slice(0, -1)
        .every(request => request.rows === pageSize),
      actual: dataRequests.slice(0, -1).map(request => request.rows),
      expected: pageSize,
    },
    {
      id: 'no_duplicate_ids',
      pass: result.duplicateIds === 0,
      actual: result.duplicateIds,
      expected: 0,
    },
    {
      id: 'no_null_ids',
      pass: result.nullIds === 0,
      actual: result.nullIds,
      expected: 0,
    },
    {
      id: 'order_monotonic_by_id',
      pass: result.monotonic,
      level: 'warn',
      actual: result.monotonic,
      expected: true,
    },
  ];

  return {
    expectedPages,
    lastPageRows,
    expectedLastPageRows,
    expectedRequests,
    expectedTerminal416,
    terminal416Matched,
    terminalStatus: result.terminalStatus,
    checks,
  };
}

// ---------------------------------------------------------------------------
// #3 聚合复刻（supabaseDataLoader.ts:72-225）
// ---------------------------------------------------------------------------

function aggregateAdmission(rowsByYear, years, province) {
  const result = new Map();
  const latestYearMap = new Map();
  const yearRecordCount = new Map();
  const batchCounts = new Map();
  const unknownBatchCounts = new Map();
  const perYear = new Map();
  const schoolSet = new Set();

  for (const year of years) {
    perYear.set(year, { rawRows: 0, validRows: 0, groupKeys: new Set() });
  }

  for (const year of years) {
    const scores = rowsByYear.get(year) || [];
    yearRecordCount.set(year, scores.length);
    const yearStats = perYear.get(year);
    yearStats.rawRows = scores.length;

    for (const score of scores) {
      if (!score.school_name || !score.score) continue;
      if (score.province !== province) continue;

      const rawBatchType = String(score.batch_type ?? '').trim();
      const batchLabel = rawBatchType || '（空）';
      batchCounts.set(batchLabel, (batchCounts.get(batchLabel) || 0) + 1);

      const canonicalBatchType = normalizeBatchType(rawBatchType);
      if (canonicalBatchType === null) {
        unknownBatchCounts.set(batchLabel, (unknownBatchCounts.get(batchLabel) || 0) + 1);
        continue;
      }
      if (canonicalBatchType !== CANONICAL_BATCH) continue;

      const schoolKey = normalizeSchoolName(score.school_name);
      const groupNumber = effectiveGroupNumber(score);
      const key = `${schoolKey}#${groupNumber}`;

      yearStats.validRows += 1;
      yearStats.groupKeys.add(key);
      schoolSet.add(schoolKey);

      let item = result.get(key);
      if (!item) {
        item = {
          key,
          code: score.group_code || key,
          name: score.group_name || score.school_name,
          groupNumber,
          score2026: null,
          score2025: null,
          score2024: null,
          score2023: null,
        };
        result.set(key, item);
      }

      if (year === 2026) item.score2026 = score.score;
      else if (year === 2025) item.score2025 = score.score;
      else if (year === 2024) item.score2024 = score.score;
      else item.score2023 = score.score;

      // 应用只在“年份更大”时更新元数据；同年后行不覆盖 code/name/groupNumber。
      const previousYear = latestYearMap.get(key) || 0;
      if (year > previousYear) {
        latestYearMap.set(key, year);
        item.code = score.group_code || item.code;
        item.name = score.group_name || score.school_name;
        item.groupNumber = groupNumber;
      }
    }
  }

  const latestYear =
    [...yearRecordCount.entries()]
      .filter(([, count]) => count > 0)
      .map(([year]) => year)
      .sort((a, b) => b - a)[0] ?? 2025;

  const groups = [...result.values()];
  const active = groups.filter(item => scoreForYear(item, latestYear) !== null);
  const dropped = groups.filter(item => scoreForYear(item, latestYear) === null);
  const rekeyed = new Set(
    active.map(item => `${normalizeSchoolName(item.name)}#${item.groupNumber || item.code}`)
  );
  const recentYears = years.filter(year => year <= latestYear).slice(-3);
  const fullHistory = active.filter(item =>
    recentYears.every(year => scoreForYear(item, year) !== null)
  ).length;

  return {
    latestYear,
    recentYears,
    groupsTotalG: groups.length,
    activeGroupsM: active.length,
    activeGroupsA: active.length,
    droppedGroupsD: groups.length - active.length,
    rekeyedGroupsK: rekeyed.size,
    fullHistoryGroupsF: fullHistory,
    batchCountSize: batchCounts.size,
    batchDistribution: formatCountSummary(batchCounts),
    unknownBatchCount: [...unknownBatchCounts.values()].reduce((sum, value) => sum + value, 0),
    unknownBatchCounts: Object.fromEntries(unknownBatchCounts),
    yearRecordCount: Object.fromEntries(yearRecordCount),
    perYear: Object.fromEntries(
      [...perYear.entries()].map(([year, stats]) => [
        year,
        {
          rawRows: stats.rawRows,
          validRows: stats.validRows,
          groups: stats.groupKeys.size,
          duplicateKeyRows: stats.validRows - stats.groupKeys.size,
        },
      ])
    ),
    distinctSchools: schoolSet.size,
    active,
    dropped,
  };
}

function buildAdmissionConsolePreview(aggregation, province, years) {
  const lines = [];
  lines.push(`[DEBUG] ==================== 开始加载${province}数据 ====================`);

  for (const year of years) {
    const count = aggregation.yearRecordCount[year] ?? 0;
    lines.push(
      `[DEBUG][admissionScoreService] 获取${province}${year}年投档分数线完成，总记录数: ${count}`
    );
    lines.push(`[DEBUG] admission_scores ${year}年原始记录数: ${count}`);
  }

  lines.push(
    `[batch_type][admission_scores] ${province} 批次分布：${aggregation.batchDistribution}；` +
      `归一为「${CANONICAL_BATCH}」后专业组数：${aggregation.groupsTotalG}`
  );

  const warnings = [];
  if (aggregation.unknownBatchCount > 0) {
    warnings.push(
      `有 ${aggregation.unknownBatchCount} 条记录的批次不在已知口径内（已知：本科批 / ${CANONICAL_BATCH}），` +
        `原始批次计数：${formatCountSummary(new Map(Object.entries(aggregation.unknownBatchCounts)))}，已忽略`
    );
  }
  if (aggregation.groupsTotalG === 0) {
    if (aggregation.batchCountSize === 0) {
      warnings.push('未取到任何投档记录（真无数据），需先完成数据导入');
    } else {
      warnings.push(
        `批次口径异常：原始记录存在，但归一为「${CANONICAL_BATCH}」后无可用的投档记录，` +
          `原始批次计数：${aggregation.batchDistribution}。请检查数据导入的 batch_type 口径，勿直接当作无数据处理`
      );
    }
  }
  if (warnings.length > 0) {
    lines.push(`[batch_type][admission_scores] ${province} ${warnings.join('；')}`);
  }

  lines.push(`[DEBUG] admission_scores聚合后专业组数: ${aggregation.groupsTotalG}`);
  lines.push(
    `[DEBUG] 剔除${aggregation.latestYear}年未招生专业组: ${aggregation.droppedGroupsD} 个，` +
      `保留在招专业组: ${aggregation.activeGroupsA} 个`
  );
  lines.push(
    `[DEBUG] ${aggregation.recentYears.join('/')} 数据齐全的在招专业组: ${aggregation.fullHistoryGroupsF} 个`
  );

  // 以下两行来自 loadAndAggregateSchoolData（在 loadFromAdmissionScores 返回后打印）
  lines.push(`[DEBUG] admission_scores表加载了 ${aggregation.activeGroupsM} 个院校专业组`);
  lines.push(`[DEBUG] 合并后共有 ${aggregation.rekeyedGroupsK} 个院校专业组`);
  lines.push(`[DEBUG] ==================== 加载${province}数据完成 ====================`);

  return `${lines.join('\n')}\n`;
}

// ---------------------------------------------------------------------------
// #5 汇总
// ---------------------------------------------------------------------------

function summarizeMajorRows(rows) {
  const perYear = new Map();
  let nullProvince = 0;
  let blankSchool = 0;
  let blankMajor = 0;
  let nullMinScore = 0;
  let nullMinRank = 0;
  const candidateKeys = new Set();
  const duplicateSamples = new Map();

  for (const row of rows) {
    const year = row.year;
    if (!perYear.has(year)) {
      perYear.set(year, {
        rawRows: 0,
        distinctIds: new Set(),
        blankSchool: 0,
        blankMajor: 0,
        nullMinScore: 0,
        nullMinRank: 0,
      });
    }
    const stats = perYear.get(year);
    stats.rawRows += 1;
    if (row.id !== null && row.id !== undefined) stats.distinctIds.add(row.id);

    if (row.province === null || row.province === undefined) nullProvince += 1;
    if (row.school_name === null || String(row.school_name).trim() === '') {
      blankSchool += 1;
      stats.blankSchool += 1;
    }
    if (row.major_name === null || String(row.major_name).trim() === '') {
      blankMajor += 1;
      stats.blankMajor += 1;
    }
    if (row.min_score === null || row.min_score === undefined) {
      nullMinScore += 1;
      stats.nullMinScore += 1;
    }
    if (row.min_rank === null || row.min_rank === undefined) {
      nullMinRank += 1;
      stats.nullMinRank += 1;
    }

    const candidateKey = [
      row.year,
      String(row.school_name ?? '').trim(),
      String(row.major_name ?? '').trim(),
      String(row.major_group ?? '').trim(),
      String(row.subject_requirement ?? '').trim(),
      row.min_score === null || row.min_score === undefined ? '' : String(row.min_score),
    ].join('|');
    candidateKeys.add(candidateKey);
    duplicateSamples.set(candidateKey, (duplicateSamples.get(candidateKey) || 0) + 1);
  }

  const duplicateTop = [...duplicateSamples.entries()]
    .filter(([, count]) => count > 1)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 20)
    .map(([key, count]) => ({ key, count }));

  return {
    totalRows: rows.length,
    candidateDistinctKeys: candidateKeys.size,
    candidateDuplicateRows: rows.length - candidateKeys.size,
    duplicateTop,
    nullProvince,
    blankSchool,
    blankMajor,
    nullMinScore,
    nullMinRank,
    perYear: Object.fromEntries(
      [...perYear.entries()]
        .sort((a, b) => Number(a[0]) - Number(b[0]))
        .map(([year, stats]) => [
          year,
          {
            rawRows: stats.rawRows,
            distinctIds: stats.distinctIds.size,
            blankSchool: stats.blankSchool,
            blankMajor: stats.blankMajor,
            nullMinScore: stats.nullMinScore,
            nullMinRank: stats.nullMinRank,
          },
        ])
    ),
  };
}

function buildMajorConsolePreview(pagination, province) {
  const lines = pagination.requests
    .filter(request => request.pageNumber !== null)
    .map(
      request =>
        `[DEBUG][majorScoreService] 获取${province}数据 - 页面${request.pageNumber}: ` +
        `${request.rows}条, 累计${request.cumulative}条`
    );
  lines.push(
    `[DEBUG][majorScoreService] 获取${province}数据完成，总记录数: ${pagination.cumulative}`
  );
  return `${lines.join('\n')}\n`;
}

// ---------------------------------------------------------------------------
// 静态数据对比（src/data/schoolData.ts）
// ---------------------------------------------------------------------------

async function collectStaticSummary(relativeOrAbsolutePath) {
  const path = resolve(REPO_ROOT, relativeOrAbsolutePath);
  const text = await readFile(path, 'utf8');

  let entries = 0;
  let allScoresNull = 0;
  const schools = new Set();
  const nonNullByYear = { 2023: 0, 2024: 0, 2025: 0, 2026: 0 };
  const regionCounts = new Map();
  const provinceCounts = new Map();
  let hasBatchType = false;
  let hasGroupNumber = false;
  let hasScore2026Field = false;

  for (const line of text.split('\n')) {
    if (!/^\s*\{ code:/.test(line)) continue;
    entries += 1;

    if (line.includes('batch_type:')) hasBatchType = true;
    if (line.includes('groupNumber:')) hasGroupNumber = true;

    const nameMatch = line.match(/name:\s*'([^']*)'/);
    if (nameMatch) schools.add(normalizeSchoolName(nameMatch[1]));

    let anyScore = false;
    for (const year of [2023, 2024, 2025, 2026]) {
      const match = line.match(new RegExp(`score${year}:\\s*([^,}]+)`));
      if (year === 2026 && match) hasScore2026Field = true;
      if (match && match[1].trim() !== 'null') {
        nonNullByYear[year] += 1;
        anyScore = true;
      }
    }
    if (!anyScore) allScoresNull += 1;

    const regionMatch = line.match(/region:\s*'([^']*)'/);
    if (regionMatch) {
      regionCounts.set(regionMatch[1], (regionCounts.get(regionMatch[1]) || 0) + 1);
    }
    const provinceMatch = line.match(/province:\s*'([^']*)'/);
    if (provinceMatch) {
      provinceCounts.set(provinceMatch[1], (provinceCounts.get(provinceMatch[1]) || 0) + 1);
    }
  }

  return {
    source: 'src/data/schoolData.ts',
    entries,
    uniqueNormalizedSchools: schools.size,
    nonNullScoreRowsByYear: nonNullByYear,
    allScoresNullEntries: allScoresNull,
    hasScore2026Field,
    hasBatchType,
    hasGroupNumber,
    regionCounts: Object.fromEntries([...regionCounts.entries()].sort((a, b) => b[1] - a[1])),
    provinceCounts: Object.fromEntries(
      [...provinceCounts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 10)
    ),
    notes: [
      '静态文件的 province 是院校所在地，region 才是招生省份；数据库 province 表示招生省份，二者不可直接相加。',
      '静态文件无 batch_type / group_number 字段，无法复现应用的批次过滤与专业组键。',
      '静态文件注释覆盖 2023-2025，无 score2026 字段；数据库覆盖 2023-2026。',
      '静态条目是跨年合并后的专业组快照，包含已停招组；数据库 A 是最近招生年在招组，口径不可直接比。',
    ],
  };
}

// ---------------------------------------------------------------------------
// 输出
// ---------------------------------------------------------------------------

function runIdNow() {
  return new Date().toISOString().replace(/[:.]/g, '-');
}

function gitCommit() {
  try {
    return execFileSync('git', ['rev-parse', '--short', 'HEAD'], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
    }).trim();
  } catch {
    return null;
  }
}

async function writeJson(path, value) {
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

async function writeText(path, value) {
  await writeFile(path, value, 'utf8');
}

async function writeChecksums(outDir, files) {
  const lines = [];
  for (const file of files) {
    const content = await readFile(join(outDir, file));
    lines.push(`${sha256(content.toString('utf8'))}  ${file}`);
  }
  await writeText(join(outDir, 'sha256sums.txt'), `${lines.join('\n')}\n`);
}

function isHardFailure(check) {
  return check.pass === false && check.level !== 'warn';
}

function isWarning(check) {
  return check.level === 'warn' ? check.pass === false : check.pass === null;
}

// ---------------------------------------------------------------------------
// 主流程
// ---------------------------------------------------------------------------

async function runStaticOnly(args) {
  const summary = await collectStaticSummary(args.staticData);
  const outDir = args.out
    ? resolve(process.cwd(), args.out)
    : join(SCRIPT_DIR, 'runs', `static-${runIdNow()}`);
  await mkdir(outDir, { recursive: true });
  await writeJson(join(outDir, 'static-summary.json'), summary);

  console.log(`[static] entries=${summary.entries}`);
  console.log(`[static] uniqueNormalizedSchools=${summary.uniqueNormalizedSchools}`);
  console.log(
    `[static] nonNullScoreRowsByYear=${JSON.stringify(summary.nonNullScoreRowsByYear)}`
  );
  console.log(`[static] hasScore2026Field=${summary.hasScore2026Field}`);
  console.log(`[static] 输出：${join(outDir, 'static-summary.json')}`);
  return 0;
}

async function runSelfTest(pageSize) {
  if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > MAX_PAGE_SIZE) {
    throw new Fatal(`--page-size 必须是 1..${MAX_PAGE_SIZE} 的整数。`, 3);
  }

  const fixtures = [0, 1, 499, 500, 501, 999, 1000, 1001, 1234];
  let failed = 0;

  console.log(`[self-test] pageSize=${pageSize}`);
  for (const total of fixtures) {
    const rows = Array.from({ length: total }, (_, index) => ({
      id: String(index + 1).padStart(6, '0'),
    }));

    const result = await collectPages({
      pageSize,
      maxPages: 10000,
      fetchPage: async (offset, size) => ({
        rows: rows.slice(offset, offset + size),
        total,
        status: 200,
        rangeError: false,
      }),
    });
    const evaluation = evaluatePagination(result, pageSize);
    const expectedPages = Math.ceil(total / pageSize);
    const expectedRequests =
      total === 0 ? 1 : total % pageSize === 0 ? expectedPages + 1 : expectedPages;
    const expectedLastRows =
      total === 0 ? 0 : total - (expectedPages - 1) * pageSize;

    const pass =
      result.dataPages === expectedPages &&
      result.requestCount === expectedRequests &&
      result.cumulative === total &&
      evaluation.lastPageRows === expectedLastRows;

    if (!pass) failed += 1;
    console.log(
      `${pass ? 'PASS' : 'FAIL'} total=${total} dataPages=${result.dataPages} ` +
        `requests=${result.requestCount} last=${evaluation.lastPageRows} ` +
        `expectedPages=${expectedPages} expectedRequests=${expectedRequests} ` +
        `expectedLast=${expectedLastRows}`
    );
  }

  console.log(
    failed === 0
      ? '[self-test] 全部通过（覆盖 total=0 / 刚好一页 / 一页+1 / 末页不满 / 整页整数倍）'
      : `[self-test] ${failed} 个用例失败`
  );
  return failed === 0 ? 0 : 1;
}

async function main() {
  const args = parseCli();

  if (args.help) {
    printHelp();
    return 0;
  }
  if (args.selfTest) {
    return runSelfTest(args.pageSize);
  }
  if (args.staticOnly) {
    return runStaticOnly(args);
  }

  if (!Number.isInteger(args.pageSize) || args.pageSize < 1 || args.pageSize > MAX_PAGE_SIZE) {
    throw new Fatal(`--page-size 必须是 1..${MAX_PAGE_SIZE} 的整数。`, 3);
  }
  if (!['both', 'admission', 'major'].includes(args.target)) {
    throw new Fatal('--target 只能是 both / admission / major。', 3);
  }
  if (
    args.years.some(
      year => !Number.isInteger(year) || year < 2000 || year > 2100
    )
  ) {
    throw new Fatal('--years 必须是逗号分隔的 2000..2100 整数年份。', 3);
  }
  if (
    args.target !== 'major' &&
    args.years.join(',') !== DEFAULT_YEARS.join(',')
  ) {
    throw new Fatal(
      'admission 基线与 ADMISSION_YEARS 绑定，必须使用 2023,2024,2025,2026；子集请用 SQL Q1/Q3。',
      3
    );
  }
  if (!Number.isInteger(args.maxPages) || args.maxPages < 1) {
    throw new Fatal('--max-pages 必须是正整数。', 3);
  }
  if (!Number.isFinite(args.throttleMs) || args.throttleMs < 0) {
    throw new Fatal('--throttle-ms 必须是非负数。', 3);
  }

  const environment = resolveEnvironment();
  const runId = runIdNow();
  const outDir = args.out
    ? resolve(process.cwd(), args.out)
    : join(SCRIPT_DIR, 'runs', runId);
  await mkdir(outDir, { recursive: true });

  const startedAt = new Date().toISOString();
  const manifest = {
    runId,
    status: 'RUNNING',
    startedAt,
    finishedAt: null,
    gitCommit: gitCommit(),
    nodeVersion: process.version,
    endpoint: {
      kind: 'supabase-rest',
      hostMasked: environment.hostMasked,
      keyRole: environment.keyRole,
      keyFingerprintSha256_12: environment.keyFingerprint,
    },
    readOnly: true,
    writesPerformed: 0,
    province: args.province,
    pageSize: args.pageSize,
    canonicalPageSize: args.pageSize === DEFAULT_PAGE_SIZE,
    years: args.years,
    contract: {
      mergeGate:
        'main 与分支结果等价 + 分页/排序/计数与 DB 一致；数据完整性不在此判定',
      dataIntegrity: '2026/2024 数据完整性由 D0 负责，③ 基线只标记 DATA_DEFECT/WARN',
      terminal416: {
        rule:
          'total > 0 且 total % pageSize == 0 时：dataPages = ceil(total/pageSize)，' +
          'requests = dataPages + 1，terminalStatus = 416 属成功终止',
        errorLogCountIsFailure: false,
      },
      metrics: 'M = A；G = M + D；K <= M；F <= M',
      devSmoke: {
        version: 'B5',
        branchHead: 'ffc3ef9f7c35e1496104d08ffa86bdaa64f599f7',
        note:
          'B5 baseline.sql 已采用 group_number 不 trim 口径；smoke.mjs::aggregateGroups 仍 trim，' +
          '且 smoke.mjs 未实现 expectedTerminal416；若真实数据有纯空白 group_number 或整数倍末页，' +
          'groups_total / 416 判定可能与 B5 SQL 不一致，需开发侧修正后作为 ③ 证据',
      },
      devSmokeFields: {
        groups_total: 'G（跨年合并、剔除前）',
        groups_active: 'A = M（最近招生年在招）',
        groups_dropped: 'D = groups_total - groups_active',
        groups_rekeyed: 'K（二次键去重；smoke 需补充或从明细复算）',
        groups_full3y: 'F（最近三年齐全；smoke 需补充或从明细复算）',
      },
    },
    checks: [],
    failures: [],
    admission: null,
    major: null,
    staticComparison: null,
  };

  let exitCode = 0;
  try {
    if (args.target !== 'major') {
      console.log(`[admission] province=${args.province} years=${args.years.join(',')} pageSize=${args.pageSize}`);
      const rowsByYear = new Map();
      const admissionPagination = {};

      for (const year of args.years) {
        const collected = [];
        const pagination = await collectPages({
          pageSize: args.pageSize,
          maxPages: args.maxPages,
          fetchPage: (offset, size) =>
            httpPage(
              environment,
              'admission_scores',
              {
                province: `eq.${args.province}`,
                year: `eq.${year}`,
                order: 'id.asc',
              },
              offset,
              size
            ),
          onRows: rows => collected.push(...rows),
          throttleMs: args.throttleMs,
        });
        rowsByYear.set(year, collected);

        const evaluation = evaluatePagination(pagination, args.pageSize);
        const codes = collected.map(row => row.group_code ?? null);
        const nonNullCodes = codes.filter(code => code !== null);
        // 与 SQL Q6 对齐：没有非空 code 时 md5 为 null（string_agg 空集返回 NULL）。
        const codeSeqMd5 =
          nonNullCodes.length > 0 ? md5(nonNullCodes.join('|')) : null;

        await writeText(
          join(outDir, `codes-${year}.txt`),
          codes.length > 0
            ? `${codes.map(code => (code === null ? '' : code)).join('\n')}\n`
            : ''
        );
        await writeText(
          join(outDir, `admission-${year}.jsonl`),
          collected.length > 0 ? `${collected.map(row => JSON.stringify(row)).join('\n')}\n` : ''
        );

        const summary = {
          year,
          rawRows: pagination.cumulative,
          totalFromContentRange: pagination.total,
          dataPages: pagination.dataPages,
          requests: pagination.requestCount,
          terminalEmptyRequest: pagination.terminalEmpty,
          terminalStatus: pagination.terminalStatus,
          terminalRangeError: pagination.terminalRangeError,
          expectedTerminal416: evaluation.expectedTerminal416,
          terminal416Matched: evaluation.terminal416Matched,
          codeSeqMd5,
          pagination: evaluation,
        };
        admissionPagination[year] = summary;

        for (const check of evaluation.checks) {
          manifest.checks.push({
            ...check,
            id: `admission.${year}.${check.id}`,
          });
        }

        console.log(
          `[admission] ${year}: rows=${pagination.cumulative} total=${pagination.total} ` +
            `pages=${pagination.dataPages} requests=${pagination.requestCount} ` +
            `terminal=${pagination.terminalStatus}${pagination.terminalRangeError ? '(416)' : ''}`
        );
      }

      const aggregation = aggregateAdmission(rowsByYear, args.years, args.province);

      manifest.admission = {
        province: args.province,
        years: args.years,
        pageSize: args.pageSize,
        perYear: admissionPagination,
        aggregation: {
          latestYear: aggregation.latestYear,
          recentYears: aggregation.recentYears,
          groupsTotalG: aggregation.groupsTotalG,
          activeGroupsM: aggregation.activeGroupsM,
          droppedGroupsD: aggregation.droppedGroupsD,
          activeGroupsA: aggregation.activeGroupsA,
          rekeyedGroupsK: aggregation.rekeyedGroupsK,
          fullHistoryGroupsF: aggregation.fullHistoryGroupsF,
          distinctSchools: aggregation.distinctSchools,
          yearRecordCount: aggregation.yearRecordCount,
          perYear: aggregation.perYear,
          batchDistribution: aggregation.batchDistribution,
          unknownBatchCount: aggregation.unknownBatchCount,
          unknownBatchCounts: aggregation.unknownBatchCounts,
          identity: 'M = A（loader 日志“加载了 M 个”取的是 activeGroups.length）；G = M + D',
        },
      };

      await writeJson(join(outDir, 'admission-pagination.json'), {
        province: args.province,
        years: args.years,
        pageSize: args.pageSize,
        perYear: admissionPagination,
      });
      await writeText(
        join(outDir, 'admission-console-log-preview.txt'),
        buildAdmissionConsolePreview(aggregation, args.province, args.years)
      );
      await writeText(
        join(outDir, 'active-codes.txt'),
        aggregation.active.length > 0
          ? `${aggregation.active.map(item => item.code).join('\n')}\n`
          : ''
      );
      await writeText(
        join(outDir, 'active-codes-sorted.txt'),
        aggregation.active.length > 0
          ? `${aggregation.active
              .map(item => item.code)
              .sort((a, b) => String(a).localeCompare(String(b), 'zh-Hans-CN'))
              .join('\n')}\n`
          : ''
      );
      await writeText(
        join(outDir, 'dropped-groups.jsonl'),
        aggregation.dropped.length > 0
          ? `${aggregation.dropped
              .map(item =>
                JSON.stringify({
                  key: item.key,
                  code: item.code,
                  name: item.name,
                  groupNumber: item.groupNumber,
                  scores: {
                    2023: item.score2023,
                    2024: item.score2024,
                    2025: item.score2025,
                    2026: item.score2026,
                  },
                })
              )
              .join('\n')}\n`
          : ''
      );

      manifest.checks.push(
        {
          id: 'admission.G_equals_M_plus_D',
          pass:
            aggregation.groupsTotalG ===
            aggregation.activeGroupsM + aggregation.droppedGroupsD,
          actual: aggregation.groupsTotalG,
          expected: aggregation.activeGroupsM + aggregation.droppedGroupsD,
        },
        {
          id: 'admission.K_lte_M',
          pass: aggregation.rekeyedGroupsK <= aggregation.activeGroupsM,
          actual: aggregation.rekeyedGroupsK,
          expected: `<= ${aggregation.activeGroupsM}`,
        },
        {
          id: 'admission.A_equals_M',
          pass: aggregation.activeGroupsA === aggregation.activeGroupsM,
          actual: aggregation.activeGroupsA,
          expected: aggregation.activeGroupsM,
        },
        {
          id: 'admission.2026_raw_but_no_valid',
          pass: !(
            (aggregation.yearRecordCount[2026] ?? 0) > 0 &&
            (aggregation.perYear[2026]?.validRows ?? 0) === 0
          ),
          level: 'warn',
          category: 'DATA_DEFECT',
          actual: {
            raw2026: aggregation.yearRecordCount[2026] ?? 0,
            valid2026: aggregation.perYear[2026]?.validRows ?? 0,
          },
          expected: 'DATA_DEFECT：2026 有原始行但无本科普通批有效行；留给 D0，不作为 ③ 硬失败',
        }
      );

      for (const year of [2023, 2024, 2025]) {
        manifest.checks.push({
          id: `admission.${year}_has_rows`,
          pass: (aggregation.yearRecordCount[year] ?? 0) > 0,
          level: 'warn',
          category: 'DATA_DEFECT',
          actual: aggregation.yearRecordCount[year] ?? 0,
          expected: '> 0（数据完整性归 D0，不作为 ③ 硬失败）',
        });
      }
      manifest.checks.push({
        id: 'admission.2026_has_rows',
        pass: (aggregation.yearRecordCount[2026] ?? 0) > 0,
        level: 'warn',
        category: 'DATA_DEFECT',
        actual: aggregation.yearRecordCount[2026] ?? 0,
        expected: '> 0（允许未入库；数据完整性归 D0，不作为 ③ 硬失败）',
      });

      console.log(
        `[admission] G=${aggregation.groupsTotalG} M=${aggregation.activeGroupsM} ` +
          `D=${aggregation.droppedGroupsD} A=${aggregation.activeGroupsA} ` +
          `K=${aggregation.rekeyedGroupsK} F=${aggregation.fullHistoryGroupsF} ` +
          `latest=${aggregation.latestYear}`
      );
    }

    if (args.target !== 'admission') {
      console.log(`[major] province=${args.province} pageSize=${args.pageSize}`);
      const collected = [];
      const pagination = await collectPages({
        pageSize: args.pageSize,
        maxPages: args.maxPages,
        fetchPage: (offset, size) =>
          httpPage(
            environment,
            'major_scores',
            {
              province: `eq.${args.province}`,
              order: 'id.asc',
            },
            offset,
            size
          ),
        onRows: rows => collected.push(...rows),
        throttleMs: args.throttleMs,
      });

      const evaluation = evaluatePagination(pagination, args.pageSize);
      const summary = summarizeMajorRows(collected);

      manifest.major = {
        province: args.province,
        pageSize: args.pageSize,
        totalRows: pagination.cumulative,
        totalFromContentRange: pagination.total,
        dataPages: pagination.dataPages,
        requests: pagination.requestCount,
        terminalEmptyRequest: pagination.terminalEmpty,
        terminalStatus: pagination.terminalStatus,
        terminalRangeError: pagination.terminalRangeError,
        expectedTerminal416: evaluation.expectedTerminal416,
        terminal416Matched: evaluation.terminal416Matched,
        pageLog: pagination.requests,
        summary,
        pagination: evaluation,
        consoleLogMapping: {
          pageLogLine: 'src/services/majorScoreService.ts:128（每页，非空页）',
          errorLine: 'src/services/majorScoreService.ts:119（仅请求出错/416 终止页）',
          finishLine: 'src/services/majorScoreService.ts:137（循环结束后必打，即使部分数据）',
        },
      };

      for (const check of evaluation.checks) {
        manifest.checks.push({ ...check, id: `major.${check.id}` });
      }
      manifest.checks.push({
        id: 'major.has_rows',
        pass: pagination.cumulative > 0,
        level: 'warn',
        category: 'DATA_DEFECT',
        actual: pagination.cumulative,
        expected: '> 0（数据完整性归 D0，不作为 ③ 硬失败）',
      });

      await writeJson(join(outDir, 'major-page-log.json'), {
        province: args.province,
        pageSize: args.pageSize,
        totalRows: pagination.cumulative,
        totalFromContentRange: pagination.total,
        dataPages: pagination.dataPages,
        requests: pagination.requestCount,
        terminalEmptyRequest: pagination.terminalEmpty,
        terminalStatus: pagination.terminalStatus,
        terminalRangeError: pagination.terminalRangeError,
        expectedTerminal416: evaluation.expectedTerminal416,
        terminal416Matched: evaluation.terminal416Matched,
        pageLog: pagination.requests,
        checks: evaluation.checks,
      });
      await writeText(
        join(outDir, 'major-console-log-preview.txt'),
        buildMajorConsolePreview(pagination, args.province)
      );
      await writeJson(join(outDir, 'major-summary.json'), summary);

      if (args.dumpMajorRows) {
        await writeText(
          join(outDir, 'major-scores.jsonl'),
          collected.length > 0
            ? `${collected.map(row => JSON.stringify(row)).join('\n')}\n`
            : ''
        );
      }

      console.log(
        `[major] rows=${pagination.cumulative} total=${pagination.total} ` +
          `pages=${pagination.dataPages} requests=${pagination.requestCount} ` +
          `terminal=${pagination.terminalStatus}${pagination.terminalRangeError ? '(416)' : ''}`
      );
    }

    const staticSummary = await collectStaticSummary(args.staticData);
    const admissionAggregation = manifest.admission?.aggregation ?? null;
    manifest.staticComparison = {
      static: staticSummary,
      database: admissionAggregation
        ? {
            activeGroupsA: admissionAggregation.activeGroupsA,
            distinctSchools: admissionAggregation.distinctSchools,
            years: args.years,
          }
        : null,
      comparable: false,
      reasons: [
        '静态 province 是院校所在地，数据库 province 是招生省份；静态招生省份看 region。',
        '静态无 batch_type / group_number / score2026，无法复现批次过滤与专业组键。',
        '静态是跨年专业组快照（含停招），数据库 A 是最近招生年在招组。',
      ],
    };
    await writeJson(join(outDir, 'static-summary.json'), staticSummary);
  } catch (error) {
    manifest.status = 'FAILED';
    manifest.finishedAt = new Date().toISOString();
    manifest.failures.push({
      message: sanitizeMessage(error instanceof Error ? error.message : String(error)),
      code: error instanceof Fatal ? error.code : 1,
    });
    await writeJson(join(outDir, 'run-failed.json'), manifest);
    console.error(`[FATAL] ${manifest.failures[0].message}`);
    return error instanceof Fatal ? error.code : 1;
  }

  const hardFailures = manifest.checks.filter(isHardFailure);
  const warnings = manifest.checks.filter(isWarning);
  manifest.status = hardFailures.length > 0 ? 'FAIL' : warnings.length > 0 ? 'WARN' : 'PASS';
  manifest.failures = hardFailures.map(check => ({
    check: check.id,
    actual: check.actual,
    expected: check.expected,
  }));
  manifest.finishedAt = new Date().toISOString();

  await writeJson(join(outDir, 'manifest.json'), manifest);
  await writeText(join(outDir, 'summary.md'), buildSummaryMarkdown(manifest));

  const files = [
    'manifest.json',
    'summary.md',
    'static-summary.json',
    ...(manifest.admission
      ? [
          'admission-pagination.json',
          'admission-console-log-preview.txt',
          'active-codes.txt',
          'active-codes-sorted.txt',
          'dropped-groups.jsonl',
          ...args.years.map(year => `codes-${year}.txt`),
          ...args.years.map(year => `admission-${year}.jsonl`),
        ]
      : []),
    ...(manifest.major
      ? ['major-page-log.json', 'major-console-log-preview.txt', 'major-summary.json']
      : []),
    ...(args.dumpMajorRows && manifest.major ? ['major-scores.jsonl'] : []),
  ];

  await writeChecksums(outDir, files);

  console.log(`[baseline] status=${manifest.status}`);
  if (manifest.failures.length > 0) {
    for (const failure of manifest.failures) {
      console.error(`[FAIL] ${failure.check}: actual=${JSON.stringify(failure.actual)} expected=${JSON.stringify(failure.expected)}`);
    }
  }
  if (warnings.length > 0) {
    for (const warning of warnings) {
      console.warn(`[WARN] ${warning.id}: actual=${JSON.stringify(warning.actual)} expected=${JSON.stringify(warning.expected)}`);
    }
  }
  console.log(`[baseline] 输出目录：${outDir}`);
  console.log('[baseline] 只读：仅 GET /rest/v1，未执行任何写操作；产物不含 URL/密钥原文。');

  exitCode = manifest.status === 'FAIL' ? 1 : 0;
  return exitCode;
}

function buildSummaryMarkdown(manifest) {
  const lines = [];
  lines.push('# 基线采集结果（脱敏）');
  lines.push('');
  lines.push(`- runId: ${manifest.runId}`);
  lines.push(`- status: ${manifest.status}`);
  lines.push(`- startedAt: ${manifest.startedAt}`);
  lines.push(`- finishedAt: ${manifest.finishedAt}`);
  lines.push(`- gitCommit: ${manifest.gitCommit ?? 'null'}`);
  lines.push(`- node: ${manifest.nodeVersion}`);
  lines.push(`- endpoint: ${manifest.endpoint.hostMasked}（${manifest.endpoint.keyRole}）`);
  lines.push(`- keyFingerprint: ${manifest.endpoint.keyFingerprintSha256_12}`);
  lines.push(`- province: ${manifest.province}`);
  lines.push(`- pageSize: ${manifest.pageSize}${manifest.canonicalPageSize ? '' : '（非 500，仅边界实验）'}`);
  if (manifest.contract) {
    lines.push(`- mergeGate: ${manifest.contract.mergeGate}`);
    lines.push(`- dataIntegrity: ${manifest.contract.dataIntegrity}`);
    lines.push(`- terminal416: ${manifest.contract.terminal416.rule}；error 日志数不作为失败判据`);
    lines.push(`- metrics: ${manifest.contract.metrics}`);
  }
  lines.push('');
  if (manifest.admission) {
    const aggregation = manifest.admission.aggregation;
    lines.push('## admission_scores');
    lines.push('');
    lines.push(`- latestYear: ${aggregation.latestYear}`);
    lines.push(`- G / M / D / A / K / F: ${aggregation.groupsTotalG} / ${aggregation.activeGroupsM} / ${aggregation.droppedGroupsD} / ${aggregation.activeGroupsA} / ${aggregation.rekeyedGroupsK} / ${aggregation.fullHistoryGroupsF}`);
    lines.push(`- distinctSchools: ${aggregation.distinctSchools}`);
    lines.push('');
    lines.push('| year | raw | valid | groups | dupKeyRows | pages | requests | terminalStatus | expected416 | codeSeqMd5 |');
    lines.push('| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |');
    for (const year of manifest.admission.years) {
      const yearRows = manifest.admission.perYear[year];
      const stats = aggregation.perYear[year];
      lines.push(
        `| ${year} | ${stats.rawRows} | ${stats.validRows} | ${stats.groups} | ${stats.duplicateKeyRows} | ${yearRows.dataPages} | ${yearRows.requests} | ${yearRows.terminalStatus ?? 'null'} | ${yearRows.expectedTerminal416} | ${yearRows.codeSeqMd5} |`
      );
    }
    lines.push('');
  }
  if (manifest.major) {
    lines.push('## major_scores');
    lines.push('');
    lines.push(`- totalRows: ${manifest.major.totalRows}`);
    lines.push(`- dataPages / requests: ${manifest.major.dataPages} / ${manifest.major.requests}`);
    lines.push(`- terminalStatus: ${manifest.major.terminalStatus}${manifest.major.terminalRangeError ? '（416 越界；应用会多打一条 error 日志，但数据完整）' : manifest.major.terminalStatus === null ? '（末页不满，无额外空页请求）' : ''}`);
    lines.push(`- expectedTerminal416 / matched: ${manifest.major.expectedTerminal416} / ${manifest.major.terminal416Matched}`);
    lines.push(`- candidateDuplicateRows: ${manifest.major.summary.candidateDuplicateRows}`);
    lines.push('');
  }
  if (manifest.staticComparison) {
    const staticData = manifest.staticComparison.static;
    lines.push('## 静态数据（不可直接比）');
    lines.push('');
    lines.push(`- entries: ${staticData.entries}`);
    lines.push(`- uniqueNormalizedSchools: ${staticData.uniqueNormalizedSchools}`);
    lines.push(`- nonNullScoreRowsByYear: ${JSON.stringify(staticData.nonNullScoreRowsByYear)}`);
    lines.push(`- hasScore2026Field: ${staticData.hasScore2026Field}`);
    lines.push('');
  }
  lines.push('## 检查');
  lines.push('');
  for (const check of manifest.checks) {
    const state =
      check.pass === true
        ? 'PASS'
        : check.category === 'DATA_DEFECT'
          ? 'DATA_DEFECT'
          : check.pass === false
            ? 'FAIL'
            : 'WARN';
    lines.push(`- ${state} ${check.id}（actual=${JSON.stringify(check.actual)}，expected=${JSON.stringify(check.expected)}）`);
  }
  lines.push('');
  return `${lines.join('\n')}\n`;
}

main()
  .then(code => {
    process.exitCode = code;
  })
  .catch(error => {
    console.error(`[FATAL] ${sanitizeMessage(error instanceof Error ? error.message : String(error))}`);
    process.exitCode = error instanceof Fatal ? error.code : 1;
  });
