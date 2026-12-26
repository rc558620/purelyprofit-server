/**
 * k6 压测脚本（purely-profit / purely-club / purely-pulse 真实路由版）
 *
 * 重点修正旧脚本：
 *  - 旧路由 `/profit/business-analysis/overview`、`/club/member/snapshot`、`/club/orders` 已不存在，
 *    改为当前真实 Controller 路由（/business-analysis、/club/member/account、/club/scan-ordering/*）。
 *  - 旧脚本用 `ramping-vus + sleep(1)`，把 VU 数当 QPS，且 2xx 即成功，业务错误/401/404 被当成功；
 *    现改用 constant-arrival-rate / ramping-arrival-rate 控制真实目标 QPS，并校验响应结构。
 *  - `res.timings.waiting` 只是 HTTP 首字节等待，不是数据库查询耗时；不再记为 db_query_duration。
 *  - 缺少鉴权 token / 会话数据的场景直接跳过并在报告中列出，不会请求后计为成功。
 *
 * 运行示例：
 *   k6 run scripts/loadtest-k6.js
 *   k6 run -e LOADTEST_PROFILE=G -e LOADTEST_TARGET_RPS=50 -e LOADTEST_DURATION=60s scripts/loadtest-k6.js
 *   k6 run -e LOADTEST_MODE=capacity -e LOADTEST_RATES=10,30,50,100,150,200 scripts/loadtest-k6.js
 *
 * 环境变量：
 *   LOADTEST_BASE_URL       默认 http://localhost:3000/api（全局前缀 /api）
 *   LOADTEST_MERCHANT_ACCOUNTS  多门店商家账号 JSON：`[{"storeId":1,"token":"...","periods":["month"]}]`
 *                               （多门店压测必须按门店配置各自 Token；未配置时单店回退 LOADTEST_B_TOKEN）
 *   LOADTEST_CLUB_ACCOUNTS      C 端账号 JSON：`[{"token":"...","sessionId":"12"}]`
 *                               （扫码菜单需要带 sessionId；未配置时回退 LOADTEST_C_TOKEN + LOADTEST_SESSION_ID）
 *   LOADTEST_B_TOKEN        单店商家端 JWT（回退；仅用于第一个门店）
 *   LOADTEST_C_TOKEN        单 C 端会员 JWT（回退）
 *   LOADTEST_SESSION_ID     C 端有效扫码会话 ID（回退，扫码菜单场景需要）
 *   LOADTEST_PULSE_TOKEN    Pulse 平台端 JWT（Pulse 场景需要）
 *   LOADTEST_STORE_IDS      回退单 Token 模式下的门店列表；多门店请使用 MERCHANT_ACCOUNTS
 *   LOADTEST_PERIODS        报表周期列表（逗号分隔，默认 today,week,month,quarter,year）
 *   LOADTEST_PROFILE        业务场景档位 A~I（默认 A，见 PROFILES）
 *   LOADTEST_MODE           mixed | individual | capacity | exports（默认 mixed）
 *   LOADTEST_TARGET_RPS     混合/逐接口场景目标 QPS（默认 30）
 *   LOADTEST_DURATION       单场景持续时间（默认 60s）
 *   LOADTEST_WARMUP_RPS     capacity 预热档 QPS（默认 10；设 0 关闭预热档）
 *   LOADTEST_WARMUP_DURATION capacity 预热档持续时间（默认 60s）
 *   LOADTEST_RATES          capacity 分档速率，逐档独立稳定负载（默认 30,50,100,150,200）
 *   LOADTEST_STAGE_DURATION capacity 每档稳定持续时间（默认 120s）
 *   LOADTEST_EXPORT_RPS     CSV 导出目标 QPS（默认 1）
 *   LOADTEST_PREALLOCATED_VUS / LOADTEST_MAX_VUS  VU 配置（默认按目标 QPS 自动估算）
 *   LOADTEST_CACHE_BASE_MS  F 场景（缓存未命中）自定义日期基准时间戳（毫秒）
 *   LOADTEST_P95_MS / LOADTEST_P99_MS  普通接口达标线（默认 300 / 500ms）
 *   LOADTEST_REPORT_P95_MS / LOADTEST_REPORT_P99_MS  复杂报表达标线（默认 500 / 800ms）
 *   LOADTEST_EXPORT_P95_MS / LOADTEST_EXPORT_P99_MS  CSV 导出达标线（默认 5000 / 10000ms）
 *   LOADTEST_TIER_P95_MS / LOADTEST_TIER_P99_MS      capacity 每档混合负载达标线
 *   LOADTEST_MIN_RPS_RATIO  稳定负载实际请求数达到目标次数的最低比例（默认 0.95）
 *   LOADTEST_MAX_DROPPED_ITERATIONS  允许丢弃的迭代数上限（默认 0）
 *   LOADTEST_CSV_EXPECT_ORDER_COUNT / LOADTEST_CSV_EXPECT_DETAIL_ROWS  已知数据下校验销售 CSV 汇总/明细完整性
 *   LOADTEST_PROFIT_CSV_EXPECT_ROWS  已知数据下校验利润 CSV 行数
 *   LOADTEST_SUMMARY_OUT    handleSummary 输出 JSON 文件路径
 */
import http from 'k6/http';
import { check } from 'k6';
import { Counter, Rate, Trend } from 'k6/metrics';
import exec from 'k6/execution';

const BASE_URL = (
  __ENV.LOADTEST_BASE_URL || 'http://localhost:3000/api'
).replace(/\/$/, '');
const B_TOKEN = __ENV.LOADTEST_B_TOKEN || '';
const C_TOKEN = __ENV.LOADTEST_C_TOKEN || '';
const PULSE_TOKEN = __ENV.LOADTEST_PULSE_TOKEN || '';
const SESSION_ID = __ENV.LOADTEST_SESSION_ID || '';
const STORE_IDS = (__ENV.LOADTEST_STORE_IDS || __ENV.LOADTEST_STORE_ID || '1')
  .split(',')
  .map((value) => value.trim())
  .filter((value) => value.length > 0);
const PERIODS = (__ENV.LOADTEST_PERIODS || 'today,week,month,quarter,year')
  .split(',')
  .map((value) => value.trim())
  .filter((value) => value.length > 0);
const PROFILE_KEY = (__ENV.LOADTEST_PROFILE || 'A').toUpperCase();
const MODE = (__ENV.LOADTEST_MODE || 'mixed').toLowerCase();
const TARGET_RPS = Number(__ENV.LOADTEST_TARGET_RPS || 30);
const DURATION = __ENV.LOADTEST_DURATION || '60s';
const RATES = (__ENV.LOADTEST_RATES || '30,50,100,150,200')
  .split(',')
  .map((value) => Number(value.trim()))
  .filter((value) => Number.isFinite(value) && value > 0);
const WARMUP_RPS = Number(__ENV.LOADTEST_WARMUP_RPS ?? 10);
const WARMUP_DURATION = __ENV.LOADTEST_WARMUP_DURATION || '60s';
const STAGE_DURATION = __ENV.LOADTEST_STAGE_DURATION || '120s';
const EXPORT_RPS = Number(__ENV.LOADTEST_EXPORT_RPS || 1);
const CACHE_BASE_MS = Number(__ENV.LOADTEST_CACHE_BASE_MS || 0);
const SUMMARY_OUT = __ENV.LOADTEST_SUMMARY_OUT || '';

const MIN_RPS_RATIO = Number(__ENV.LOADTEST_MIN_RPS_RATIO || 0.95);
const MAX_DROPPED_ITERATIONS = Number(
  __ENV.LOADTEST_MAX_DROPPED_ITERATIONS || 0,
);
const NORMAL_P95_MS = Number(__ENV.LOADTEST_P95_MS || 300);
const NORMAL_P99_MS = Number(__ENV.LOADTEST_P99_MS || 500);
const REPORT_P95_MS = Number(__ENV.LOADTEST_REPORT_P95_MS || 500);
const REPORT_P99_MS = Number(__ENV.LOADTEST_REPORT_P99_MS || 800);
const EXPORT_P95_MS = Number(__ENV.LOADTEST_EXPORT_P95_MS || 5000);
const EXPORT_P99_MS = Number(__ENV.LOADTEST_EXPORT_P99_MS || 10000);
const TIER_P95_MS = Number(__ENV.LOADTEST_TIER_P95_MS || REPORT_P95_MS);
const TIER_P99_MS = Number(__ENV.LOADTEST_TIER_P99_MS || REPORT_P99_MS);

const skippedScenarios = [];

function parseDurationSeconds(text) {
  const matched = /^(\d+(?:\.\d+)?)(ms|s|m|h)$/.exec(String(text).trim());
  if (!matched) return 60;
  const value = Number(matched[1]);
  if (!Number.isFinite(value) || value <= 0) return 60;
  const unit = matched[2];
  if (unit === 'ms') return value / 1000;
  if (unit === 'm') return value * 60;
  if (unit === 'h') return value * 3600;
  return value;
}

const CAPACITY_TIERS = [];
if (Number.isFinite(WARMUP_RPS) && WARMUP_RPS > 0) {
  CAPACITY_TIERS.push({
    name: `warmup_${WARMUP_RPS}rps`,
    targetRps: WARMUP_RPS,
    duration: WARMUP_DURATION,
    warmup: true,
  });
}
for (const rate of RATES) {
  CAPACITY_TIERS.push({
    name: `tier_${rate}rps`,
    targetRps: rate,
    duration: STAGE_DURATION,
    warmup: false,
  });
}

function parseMerchantAccounts() {
  const raw = (__ENV.LOADTEST_MERCHANT_ACCOUNTS || '').trim();
  if (raw) {
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (_error) {
      throw new Error(
        'LOADTEST_MERCHANT_ACCOUNTS 必须是 JSON 数组：[{storeId, token, periods?}]',
      );
    }
    if (!Array.isArray(parsed) || parsed.length === 0) {
      throw new Error('LOADTEST_MERCHANT_ACCOUNTS 必须是非空 JSON 数组');
    }
    return parsed.map((entry, index) => {
      if (
        !entry ||
        entry.storeId === undefined ||
        entry.storeId === null ||
        !entry.token
      ) {
        throw new Error(
          `LOADTEST_MERCHANT_ACCOUNTS[${index}] 必须包含 storeId 与 token`,
        );
      }
      const periods = Array.isArray(entry.periods)
        ? entry.periods.map((value) => String(value).trim()).filter(Boolean)
        : null;
      return {
        storeId: String(entry.storeId),
        token: String(entry.token),
        periods: periods && periods.length > 0 ? periods : null,
      };
    });
  }
  if (!B_TOKEN) return [];
  // 单 Token 只能访问其所属门店；多门店场景禁止默认共用同一 Token 造成大量 403
  for (const extraStoreId of STORE_IDS.slice(1)) {
    skippedScenarios.push({
      scenario: `store:${extraStoreId}`,
      reason:
        '未配置 LOADTEST_MERCHANT_ACCOUNTS 对应门店 Token，已跳过该门店（单 Token 仅用于第一个门店）',
    });
  }
  return [{ storeId: STORE_IDS[0] || '1', token: B_TOKEN, periods: null }];
}

function parseClubAccounts() {
  const raw = (__ENV.LOADTEST_CLUB_ACCOUNTS || '').trim();
  if (raw) {
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (_error) {
      throw new Error(
        'LOADTEST_CLUB_ACCOUNTS 必须是 JSON 数组：[{token, sessionId?}]',
      );
    }
    if (!Array.isArray(parsed) || parsed.length === 0) {
      throw new Error('LOADTEST_CLUB_ACCOUNTS 必须是非空 JSON 数组');
    }
    return parsed.map((entry, index) => {
      if (!entry || !entry.token) {
        throw new Error(`LOADTEST_CLUB_ACCOUNTS[${index}] 必须包含 token`);
      }
      return {
        token: String(entry.token),
        sessionId:
          entry.sessionId !== undefined && entry.sessionId !== null
            ? String(entry.sessionId)
            : '',
      };
    });
  }
  if (!C_TOKEN) return [];
  return [{ token: C_TOKEN, sessionId: SESSION_ID }];
}

const MERCHANT_ACCOUNTS = parseMerchantAccounts();
const CLUB_ACCOUNTS = parseClubAccounts();

const DEFAULT_WEIGHTS = {
  scan_menu: 25,
  sales_list: 20,
  member_account: 10,
  club_orders: 10,
  products: 5,
  spaces: 5,
  business_analysis: 8,
  profit_detail: 7,
  sales_report: 5,
  pulse_home: 5,
};

const PROFILES = {
  // A：普通日常业务（多门店/多周期轮询）
  A: { weights: DEFAULT_WEIGHTS, rotate: true, cacheBust: false },
  // B：多门店同时查看经营分析和月度报表
  B: {
    weights: {
      business_analysis: 35,
      sales_report: 35,
      profit_report: 15,
      sales_list: 15,
    },
    rotate: true,
    cacheBust: false,
  },
  // C：高峰期普通查询叠加大周期利润统计
  C: {
    weights: {
      sales_list: 25,
      scan_menu: 20,
      member_account: 10,
      business_analysis: 10,
      profit_detail: 15,
      profit_report: 10,
      sales_report: 10,
    },
    rotate: true,
    cacheBust: false,
  },
  // D：正常业务叠加大批量 CSV 导出
  D: {
    weights: DEFAULT_WEIGHTS,
    rotate: true,
    cacheBust: false,
    includeExport: true,
  },
  // E：缓存命中场景（固定门店 + 固定周期）
  E: { weights: DEFAULT_WEIGHTS, rotate: false, cacheBust: false },
  // F：缓存未命中场景（报表接口使用按迭代变化的单日 custom_range，避免共享缓存 Key）
  F: {
    weights: {
      sales_report: 40,
      profit_report: 40,
      profit_detail: 20,
    },
    rotate: true,
    cacheBust: true,
  },
  // G：同一门店同一周期并发报表请求（缓存击穿/请求合并）
  G: {
    weights: {
      sales_report: 35,
      profit_report: 35,
      profit_detail: 15,
      business_analysis: 15,
    },
    rotate: false,
    cacheBust: false,
  },
  // H：不同门店、不同周期同时请求报表
  H: {
    weights: {
      sales_report: 30,
      profit_report: 30,
      profit_detail: 20,
      business_analysis: 20,
    },
    rotate: true,
    cacheBust: false,
  },
  // I：长时间持续负载（配合 LOADTEST_DURATION=600s）
  I: { weights: DEFAULT_WEIGHTS, rotate: true, cacheBust: false },
};

const profile = PROFILES[PROFILE_KEY] || PROFILES.A;

// ── 指标：按接口拆分，避免全局平均值掩盖单接口劣化 ─────────────────────
const ENDPOINT_NAMES = [
  'scan_menu',
  'sales_list',
  'member_account',
  'club_orders',
  'products',
  'spaces',
  'business_analysis',
  'profit_detail',
  'profit_report',
  'sales_report',
  'pulse_home',
  'export_sales_csv',
  'export_profit_csv',
];

const endpointMetrics = {};
for (const name of ENDPOINT_NAMES) {
  endpointMetrics[name] = {
    duration: new Trend(`duration_${name}`, true),
    ttfb: new Trend(`ttfb_${name}`, true),
    requests: new Counter(`requests_${name}`),
    errors: new Rate(`errors_${name}`),
  };
}

const tierMetrics = {};
if (MODE === 'capacity') {
  for (const tier of CAPACITY_TIERS) {
    tierMetrics[tier.name] = {
      duration: new Trend(`duration_${tier.name}`, true),
      ttfb: new Trend(`ttfb_${tier.name}`, true),
      requests: new Counter(`requests_${tier.name}`),
      errors: new Rate(`errors_${tier.name}`),
    };
  }
}
const totalErrors = new Rate('errors');
const mixedBusinessRequests = new Counter('requests_mixed_business');

function authHeaders(token) {
  return {
    Authorization: `Bearer ${token}`,
    Accept: 'application/json',
    'Content-Type': 'application/json',
  };
}

function pickMerchantAccount() {
  if (MERCHANT_ACCOUNTS.length === 0) return null;
  // E/G 等固定场景（rotate=false）必须固定第一个门店，避免多账号被轮询分散
  if (!profile.rotate) return MERCHANT_ACCOUNTS[0];
  return MERCHANT_ACCOUNTS[(__VU + __ITER) % MERCHANT_ACCOUNTS.length];
}

function pickClubAccount(requireSession) {
  const candidates = requireSession
    ? CLUB_ACCOUNTS.filter((account) => account.sessionId)
    : CLUB_ACCOUNTS;
  if (candidates.length === 0) return null;
  if (!profile.rotate) return candidates[0];
  return candidates[(__VU + __ITER) % candidates.length];
}

function pickPeriodForAccount(account) {
  const periodPool =
    account && account.periods && account.periods.length > 0
      ? account.periods
      : PERIODS;
  if (!profile.rotate || periodPool.length <= 1)
    return periodPool[0] || 'month';
  const rotatedIndex = Math.floor(
    (__VU + __ITER) / Math.max(1, MERCHANT_ACCOUNTS.length),
  );
  return periodPool[rotatedIndex % periodPool.length];
}

function cacheBustedDayRange() {
  // 用「场景序号 × 固定步长 + 场景内全局迭代序号」生成秒级唯一时间窗：
  // 1) 单场景/跨 VU 不重复；2) capacity 各档 scenario 编号不同，跨档位也不重复；
  // 3) 窗口落在种子数据覆盖的最近 29 天内（默认今天 1~29 天前，1 小时窗口）。
  const referenceDayStart =
    Math.floor((CACHE_BASE_MS > 0 ? CACHE_BASE_MS : Date.now()) / 86400000) *
    86400000;
  const scenarioName = exec.scenario && exec.scenario.name;
  const scenarioIndex = Math.max(
    0,
    Object.keys(scenarioConfigs).indexOf(scenarioName),
  );
  const iterationIndex =
    exec.scenario && typeof exec.scenario.iterationInTest === 'number'
      ? exec.scenario.iterationInTest
      : __VU * 1000000 + __ITER;
  const slot = (scenarioIndex * 150000 + iterationIndex) % (29 * 86400);
  const dayOffset = 1 + Math.floor(slot / 86400);
  const secondOffset = slot % 86400;
  const start = referenceDayStart - dayOffset * 86400000 + secondOffset * 1000;
  return { start, end: start + 3599999 };
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isSuccessObject(value) {
  if (!isObject(value)) return false;
  // 错误响应（ExceptionFilter）带 statusCode/errorCode/message，且不会同时带业务主干字段
  if (value.statusCode !== undefined || value.errorCode !== undefined)
    return false;
  return true;
}

function parseJson(body) {
  try {
    return JSON.parse(body);
  } catch (_error) {
    return null;
  }
}

function parseOptionalNonNegativeIntEnv(name) {
  const raw = __ENV[name];
  if (raw === undefined || raw === '') return null;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0) {
    throw new Error(`${name} 必须是非负整数`);
  }
  return value;
}

const CSV_EXPECT_ORDER_COUNT = parseOptionalNonNegativeIntEnv(
  'LOADTEST_CSV_EXPECT_ORDER_COUNT',
);
const CSV_EXPECT_DETAIL_ROWS = parseOptionalNonNegativeIntEnv(
  'LOADTEST_CSV_EXPECT_DETAIL_ROWS',
);
const PROFIT_CSV_EXPECT_ROWS = parseOptionalNonNegativeIntEnv(
  'LOADTEST_PROFIT_CSV_EXPECT_ROWS',
);

const ENDPOINT_CATEGORY = {
  scan_menu: 'normal',
  sales_list: 'normal',
  member_account: 'normal',
  club_orders: 'normal',
  products: 'normal',
  spaces: 'normal',
  pulse_home: 'normal',
  business_analysis: 'report',
  profit_detail: 'report',
  profit_report: 'report',
  sales_report: 'report',
  export_sales_csv: 'export',
  export_profit_csv: 'export',
};

const usedEndpointNames = new Set();

function findCsvRecordEnd(text, startIndex) {
  let inQuotes = false;
  for (let index = startIndex; index < text.length; index += 1) {
    const ch = text[index];
    if (ch === '"') {
      if (inQuotes && text[index + 1] === '"') {
        index += 1;
      } else {
        inQuotes = !inQuotes;
      }
      continue;
    }
    if (!inQuotes && ch === '\r' && text[index + 1] === '\n') {
      return index + 2;
    }
  }
  return -1;
}

function analyzeCsvRecords(text, startIndex = 0) {
  let count = 0;
  let inQuotes = false;
  let recordHasContent = false;
  for (let index = startIndex; index < text.length; index += 1) {
    const ch = text[index];
    if (ch === '"') {
      if (inQuotes && text[index + 1] === '"') {
        index += 1;
      } else {
        inQuotes = !inQuotes;
      }
      recordHasContent = true;
      continue;
    }
    if (!inQuotes && ch === '\r' && text[index + 1] === '\n') {
      if (recordHasContent) {
        count += 1;
        recordHasContent = false;
      }
      index += 1;
      continue;
    }
    if (!inQuotes && ch === '\n') {
      if (recordHasContent) {
        count += 1;
        recordHasContent = false;
      }
      continue;
    }
    recordHasContent = true;
  }
  return {
    count,
    inQuotes,
    recordHasContent,
  };
}

function validateSalesCsvResponse(res) {
  const contentType =
    res.headers['Content-Type'] || res.headers['content-type'] || '';
  const body = res.body;
  if (
    contentType.indexOf('text/csv') === -1 ||
    typeof body !== 'string' ||
    body.indexOf('\uFEFF') !== 0 ||
    !body.endsWith('\r\n') ||
    body.indexOf('销售记录报表') === -1 ||
    body.indexOf('【统计汇总】') === -1 ||
    body.indexOf('【订单明细】') === -1
  ) {
    return false;
  }
  const summaryHeaderIndex = body.indexOf('筛选周期,');
  if (summaryHeaderIndex === -1) return false;
  const summaryHeaderEnd = findCsvRecordEnd(body, summaryHeaderIndex);
  if (summaryHeaderEnd === -1) return false;
  const summaryLineEnd = body.indexOf('\r\n', summaryHeaderEnd);
  if (summaryLineEnd === -1) return false;
  const summaryCells = body.slice(summaryHeaderEnd, summaryLineEnd).split(',');
  const orderCount = Number(summaryCells[3]);
  if (!Number.isInteger(orderCount) || orderCount < 0) return false;

  const detailMarkerIndex = body.indexOf('【订单明细】', summaryLineEnd);
  if (detailMarkerIndex === -1) return false;
  const detailHeaderIndex = body.indexOf('订单号,', detailMarkerIndex);
  if (detailHeaderIndex === -1) return false;
  const detailHeaderEnd = findCsvRecordEnd(body, detailHeaderIndex);
  if (detailHeaderEnd === -1) return false;
  const detailAnalysis = analyzeCsvRecords(body, detailHeaderEnd);
  // 引号未闭合、末条记录未以 CRLF 结束说明响应被截断
  if (detailAnalysis.inQuotes || detailAnalysis.recordHasContent) return false;
  const detailRows = detailAnalysis.count;

  // 汇总有效订单数 > 0 时，明细必须至少包含同等数量的订单行；避免回读失败只剩空表头
  if (orderCount > 0 && detailRows < orderCount) return false;
  // 已知数据精确校验必须先于任何提前返回，空数据也必须被判定失败
  if (
    CSV_EXPECT_ORDER_COUNT !== null &&
    orderCount !== CSV_EXPECT_ORDER_COUNT
  ) {
    return false;
  }
  if (
    CSV_EXPECT_DETAIL_ROWS !== null &&
    detailRows !== CSV_EXPECT_DETAIL_ROWS
  ) {
    return false;
  }
  return true;
}

function validateProfitCsvResponse(res) {
  const contentType =
    res.headers['Content-Type'] || res.headers['content-type'] || '';
  const body = res.body;
  const header = '商品名称,分类,销售数量,总收入,总利润,利润率(%)';
  if (
    contentType.indexOf('text/csv') === -1 ||
    typeof body !== 'string' ||
    body.indexOf('\uFEFF') !== 0 ||
    !body.endsWith('\r\n')
  ) {
    return false;
  }
  const headerIndex = body.indexOf(header);
  if (headerIndex === -1) return false;
  const headerEnd = findCsvRecordEnd(body, headerIndex);
  if (headerEnd === -1) return false;
  const dataAnalysis = analyzeCsvRecords(body, headerEnd);
  if (dataAnalysis.inQuotes || dataAnalysis.recordHasContent) return false;
  if (
    PROFIT_CSV_EXPECT_ROWS !== null &&
    dataAnalysis.count !== PROFIT_CSV_EXPECT_ROWS
  ) {
    return false;
  }
  return true;
}

const ENDPOINTS = {
  scan_menu: {
    weight: DEFAULT_WEIGHTS.scan_menu,
    enabled: CLUB_ACCOUNTS.some((account) => account.sessionId),
    missingReason:
      '需要 LOADTEST_CLUB_ACCOUNTS（含 token+sessionId）或 LOADTEST_C_TOKEN + LOADTEST_SESSION_ID',
    build() {
      const account = pickClubAccount(true);
      if (!account) return null;
      return {
        url: `${BASE_URL}/club/scan-ordering/menu?sessionId=${encodeURIComponent(account.sessionId)}`,
        headers: authHeaders(account.token),
      };
    },
    validate(json) {
      return isSuccessObject(json) && Object.keys(json).length > 0;
    },
  },
  sales_list: {
    weight: DEFAULT_WEIGHTS.sales_list,
    enabled: MERCHANT_ACCOUNTS.length > 0,
    missingReason:
      '需要 LOADTEST_MERCHANT_ACCOUNTS 或 LOADTEST_B_TOKEN（单店）',
    build() {
      const account = pickMerchantAccount();
      if (!account) return null;
      const period = pickPeriodForAccount(account);
      return {
        url: `${BASE_URL}/sales/orders?storeId=${encodeURIComponent(account.storeId)}&period=${encodeURIComponent(period)}&page=1&pageSize=20`,
        headers: authHeaders(account.token),
      };
    },
    validate(json) {
      return (
        isSuccessObject(json) &&
        Array.isArray(json.items) &&
        isObject(json.meta)
      );
    },
  },
  member_account: {
    weight: DEFAULT_WEIGHTS.member_account,
    enabled: CLUB_ACCOUNTS.length > 0,
    missingReason: '需要 LOADTEST_CLUB_ACCOUNTS 或 LOADTEST_C_TOKEN',
    build() {
      const account = pickClubAccount(false);
      if (!account) return null;
      return {
        url: `${BASE_URL}/club/member/account`,
        headers: authHeaders(account.token),
      };
    },
    validate(json) {
      return (
        isSuccessObject(json) &&
        json.id !== undefined &&
        json.memberCode !== undefined &&
        typeof json.balance === 'number'
      );
    },
  },
  club_orders: {
    weight: DEFAULT_WEIGHTS.club_orders,
    enabled: CLUB_ACCOUNTS.length > 0,
    missingReason: '需要 LOADTEST_CLUB_ACCOUNTS 或 LOADTEST_C_TOKEN',
    build() {
      const account = pickClubAccount(false);
      if (!account) return null;
      return {
        url: `${BASE_URL}/club/scan-ordering/orders?limit=20`,
        headers: authHeaders(account.token),
      };
    },
    validate(json) {
      return (
        isSuccessObject(json) &&
        (Array.isArray(json.items) || Array.isArray(json))
      );
    },
  },
  products: {
    weight: DEFAULT_WEIGHTS.products,
    enabled: MERCHANT_ACCOUNTS.length > 0,
    missingReason:
      '需要 LOADTEST_MERCHANT_ACCOUNTS 或 LOADTEST_B_TOKEN（单店）',
    build() {
      const account = pickMerchantAccount();
      if (!account) return null;
      return {
        url: `${BASE_URL}/products?storeId=${encodeURIComponent(account.storeId)}&page=1&pageSize=20`,
        headers: authHeaders(account.token),
      };
    },
    validate(json) {
      return (
        isSuccessObject(json) &&
        Array.isArray(json.items) &&
        isObject(json.meta)
      );
    },
  },
  spaces: {
    weight: DEFAULT_WEIGHTS.spaces,
    enabled: MERCHANT_ACCOUNTS.length > 0,
    missingReason:
      '需要 LOADTEST_MERCHANT_ACCOUNTS 或 LOADTEST_B_TOKEN（单店）',
    build() {
      const account = pickMerchantAccount();
      if (!account) return null;
      return {
        url: `${BASE_URL}/spaces?storeId=${encodeURIComponent(account.storeId)}`,
        headers: authHeaders(account.token),
      };
    },
    validate(json) {
      return Array.isArray(json);
    },
  },
  business_analysis: {
    weight: DEFAULT_WEIGHTS.business_analysis,
    enabled: MERCHANT_ACCOUNTS.length > 0,
    missingReason:
      '需要 LOADTEST_MERCHANT_ACCOUNTS 或 LOADTEST_B_TOKEN（单店）',
    build() {
      const account = pickMerchantAccount();
      if (!account) return null;
      const period = pickPeriodForAccount(account);
      return {
        url: `${BASE_URL}/business-analysis?storeId=${encodeURIComponent(account.storeId)}&period=${encodeURIComponent(period)}`,
        headers: authHeaders(account.token),
      };
    },
    validate(json) {
      return (
        isSuccessObject(json) &&
        isObject(json.heroSummary) &&
        Array.isArray(json.dailyTrend) &&
        Array.isArray(json.categoryShares)
      );
    },
  },
  profit_detail: {
    weight: DEFAULT_WEIGHTS.profit_detail,
    enabled: MERCHANT_ACCOUNTS.length > 0,
    missingReason:
      '需要 LOADTEST_MERCHANT_ACCOUNTS 或 LOADTEST_B_TOKEN（单店）',
    build() {
      const account = pickMerchantAccount();
      if (!account) return null;
      if (profile.cacheBust) {
        const range = cacheBustedDayRange();
        return {
          url: `${BASE_URL}/profit-detail?storeId=${encodeURIComponent(account.storeId)}&period=custom_range&rangeStartDate=${range.start}&rangeEndDate=${range.end}`,
          headers: authHeaders(account.token),
        };
      }
      const period = pickPeriodForAccount(account);
      return {
        url: `${BASE_URL}/profit-detail?storeId=${encodeURIComponent(account.storeId)}&period=${encodeURIComponent(period)}`,
        headers: authHeaders(account.token),
      };
    },
    validate(json) {
      return (
        isSuccessObject(json) &&
        isObject(json.summary) &&
        Array.isArray(json.dailyProfits) &&
        Array.isArray(json.productRanking)
      );
    },
  },
  profit_report: {
    weight: 0,
    enabled: MERCHANT_ACCOUNTS.length > 0,
    missingReason:
      '需要 LOADTEST_MERCHANT_ACCOUNTS 或 LOADTEST_B_TOKEN（单店）',
    build() {
      const account = pickMerchantAccount();
      if (!account) return null;
      if (profile.cacheBust) {
        const range = cacheBustedDayRange();
        return {
          url: `${BASE_URL}/profit-detail/report?storeId=${encodeURIComponent(account.storeId)}&period=custom_range&rangeStartDate=${range.start}&rangeEndDate=${range.end}`,
          headers: authHeaders(account.token),
        };
      }
      const period = pickPeriodForAccount(account);
      return {
        url: `${BASE_URL}/profit-detail/report?storeId=${encodeURIComponent(account.storeId)}&period=${encodeURIComponent(period)}`,
        headers: authHeaders(account.token),
      };
    },
    validate(json) {
      return (
        isSuccessObject(json) &&
        isObject(json.summary) &&
        Array.isArray(json.products)
      );
    },
  },
  sales_report: {
    weight: DEFAULT_WEIGHTS.sales_report,
    enabled: MERCHANT_ACCOUNTS.length > 0,
    missingReason:
      '需要 LOADTEST_MERCHANT_ACCOUNTS 或 LOADTEST_B_TOKEN（单店）',
    build() {
      const account = pickMerchantAccount();
      if (!account) return null;
      if (profile.cacheBust) {
        const range = cacheBustedDayRange();
        return {
          url: `${BASE_URL}/sales/orders/report?storeId=${encodeURIComponent(account.storeId)}&period=custom_range&rangeStartDate=${range.start}&rangeEndDate=${range.end}`,
          headers: authHeaders(account.token),
        };
      }
      const period = pickPeriodForAccount(account);
      return {
        url: `${BASE_URL}/sales/orders/report?storeId=${encodeURIComponent(account.storeId)}&period=${encodeURIComponent(period)}`,
        headers: authHeaders(account.token),
      };
    },
    validate(json) {
      return (
        isSuccessObject(json) &&
        isObject(json.summary) &&
        Array.isArray(json.dailySales)
      );
    },
  },
  pulse_home: {
    weight: DEFAULT_WEIGHTS.pulse_home,
    enabled: Boolean(PULSE_TOKEN),
    missingReason: '需要 LOADTEST_PULSE_TOKEN',
    build() {
      return {
        url: `${BASE_URL}/pulse/dashboard/home?revenuePeriod=month`,
        headers: authHeaders(PULSE_TOKEN),
      };
    },
    validate(json) {
      return isSuccessObject(json) && Object.keys(json).length > 0;
    },
  },
  export_sales_csv: {
    weight: 0,
    enabled: MERCHANT_ACCOUNTS.length > 0,
    kind: 'csv',
    missingReason:
      '需要 LOADTEST_MERCHANT_ACCOUNTS 或 LOADTEST_B_TOKEN（单店）',
    build() {
      const account = pickMerchantAccount();
      if (!account) return null;
      const period = pickPeriodForAccount(account);
      return {
        url: `${BASE_URL}/sales/orders/report?storeId=${encodeURIComponent(account.storeId)}&period=${encodeURIComponent(period)}&format=csv`,
        headers: authHeaders(account.token),
      };
    },
    validateCsv(res) {
      return validateSalesCsvResponse(res);
    },
  },
  export_profit_csv: {
    weight: 0,
    enabled: MERCHANT_ACCOUNTS.length > 0,
    kind: 'csv',
    missingReason:
      '需要 LOADTEST_MERCHANT_ACCOUNTS 或 LOADTEST_B_TOKEN（单店）',
    build() {
      const account = pickMerchantAccount();
      if (!account) return null;
      const period = pickPeriodForAccount(account);
      return {
        url: `${BASE_URL}/profit-detail/report?storeId=${encodeURIComponent(account.storeId)}&period=${encodeURIComponent(period)}&format=csv`,
        headers: authHeaders(account.token),
      };
    },
    validateCsv(res) {
      return validateProfitCsvResponse(res);
    },
  },
};

// 根据 profile 权重与可用鉴权筛选场景
const weightedEndpoints = Object.keys(profile.weights)
  .filter((name) => profile.weights[name] > 0)
  .filter((name) => {
    if (ENDPOINTS[name] && ENDPOINTS[name].enabled) return true;
    skippedScenarios.push({
      scenario: name,
      reason: (ENDPOINTS[name] && ENDPOINTS[name].missingReason) || '未知场景',
    });
    return false;
  });

const weightTotal = weightedEndpoints.reduce(
  (sum, name) => sum + profile.weights[name],
  0,
);

if (weightTotal <= 0) {
  throw new Error(
    '没有可用压测场景：至少提供 LOADTEST_MERCHANT_ACCOUNTS / LOADTEST_B_TOKEN / LOADTEST_CLUB_ACCOUNTS / LOADTEST_C_TOKEN / LOADTEST_PULSE_TOKEN 之一；' +
      '扫码菜单还需有效 sessionId。已跳过：' +
      JSON.stringify(skippedScenarios),
  );
}

function pickWeightedEndpoint() {
  let roll = Math.random() * weightTotal;
  for (const name of weightedEndpoints) {
    roll -= profile.weights[name];
    if (roll <= 0) return name;
  }
  return weightedEndpoints[weightedEndpoints.length - 1];
}

function requestEndpoint(name) {
  const endpoint = ENDPOINTS[name];
  const metrics = endpointMetrics[name];
  const request = endpoint.build();
  if (!request) {
    metrics.errors.add(true);
    totalErrors.add(true);
    return { valid: false, durationMs: 0, ttfbMs: 0 };
  }
  const res = http.get(request.url, {
    headers: request.headers,
    tags: { endpoint: name },
  });

  const ttfb = res.timings.waiting;
  metrics.duration.add(res.timings.duration, { endpoint: name });
  metrics.ttfb.add(ttfb, { endpoint: name });
  metrics.requests.add(1);

  let valid = res.status === 200;
  if (valid) {
    if (endpoint.kind === 'csv') {
      valid = endpoint.validateCsv(res);
    } else {
      valid = endpoint.validate(parseJson(res.body));
    }
  }
  metrics.errors.add(!valid);
  totalErrors.add(!valid);
  check(res, {
    [`${name}: status=200 且响应结构有效`]: () => valid,
  });
  return {
    valid,
    durationMs: res.timings.duration,
    ttfbMs: ttfb,
  };
}

export function mixedBusiness() {
  mixedBusinessRequests.add(1);
  requestEndpoint(pickWeightedEndpoint());
}

export function runCapacityTier() {
  const scenarioName = exec.scenario && exec.scenario.name;
  const result = requestEndpoint(pickWeightedEndpoint());
  const tier = tierMetrics[scenarioName];
  if (tier) {
    tier.duration.add(result.durationMs);
    tier.ttfb.add(result.ttfbMs);
    tier.requests.add(1);
    tier.errors.add(!result.valid);
  }
}

export function runScanMenu() {
  requestEndpoint('scan_menu');
}
export function runSalesList() {
  requestEndpoint('sales_list');
}
export function runMemberAccount() {
  requestEndpoint('member_account');
}
export function runClubOrders() {
  requestEndpoint('club_orders');
}
export function runProducts() {
  requestEndpoint('products');
}
export function runSpaces() {
  requestEndpoint('spaces');
}
export function runBusinessAnalysis() {
  requestEndpoint('business_analysis');
}
export function runProfitDetail() {
  requestEndpoint('profit_detail');
}
export function runProfitReport() {
  requestEndpoint('profit_report');
}
export function runSalesReport() {
  requestEndpoint('sales_report');
}
export function runPulseHome() {
  requestEndpoint('pulse_home');
}
export function runExportSalesCsv() {
  requestEndpoint('export_sales_csv');
}
export function runExportProfitCsv() {
  requestEndpoint('export_profit_csv');
}

const INDIVIDUAL_EXEC = {
  scan_menu: 'runScanMenu',
  sales_list: 'runSalesList',
  member_account: 'runMemberAccount',
  club_orders: 'runClubOrders',
  products: 'runProducts',
  spaces: 'runSpaces',
  business_analysis: 'runBusinessAnalysis',
  profit_detail: 'runProfitDetail',
  profit_report: 'runProfitReport',
  sales_report: 'runSalesReport',
  pulse_home: 'runPulseHome',
  export_sales_csv: 'runExportSalesCsv',
  export_profit_csv: 'runExportProfitCsv',
};

function resolveVus(targetRps) {
  const autoPre = Math.max(10, Math.ceil(targetRps * 1.5));
  const pre = Number(__ENV.LOADTEST_PREALLOCATED_VUS || autoPre);
  const max = Number(__ENV.LOADTEST_MAX_VUS || Math.max(pre * 4, pre + 10));
  return { preAllocatedVUs: pre, maxVUs: max };
}

const scenarioConfigs = {};

/** k6 要求 arrival-rate 的 rate 为整数：统一用 10s 时间窗，保留 0.1 QPS 精度 */
function arrivalRateConfig(ratePerSecond) {
  const safeRate =
    Number.isFinite(ratePerSecond) && ratePerSecond > 0 ? ratePerSecond : 0.1;
  return {
    rate: Math.max(1, Math.round(safeRate * 10)),
    timeUnit: '10s',
  };
}

function arrivalScenario(execName, ratePerSecond, extra) {
  const vus = resolveVus(ratePerSecond);
  const rateConfig = arrivalRateConfig(ratePerSecond);
  return {
    executor: 'constant-arrival-rate',
    exec: execName,
    rate: rateConfig.rate,
    timeUnit: rateConfig.timeUnit,
    duration: DURATION,
    preAllocatedVUs: vus.preAllocatedVUs,
    maxVUs: vus.maxVUs,
    ...extra,
  };
}

function registerArrivalScenario(
  scenarios,
  name,
  execName,
  ratePerSecond,
  extra,
) {
  const scenario = arrivalScenario(execName, ratePerSecond, extra);
  scenarios[name] = scenario;
  scenarioConfigs[name] = {
    executor: scenario.executor,
    targetRps: Number(ratePerSecond.toFixed(2)),
    rate: scenario.rate,
    timeUnit: scenario.timeUnit,
    duration: scenario.duration,
    ...(extra && extra.startTime ? { startTime: extra.startTime } : {}),
  };
}

function buildScenarios() {
  const scenarios = {};

  if (MODE === 'capacity') {
    // 逐档独立稳定负载：预热档 + 每个速率档各自 constant-arrival-rate 顺序执行，
    // 每档独立统计实际 QPS / P50 / P95 / P99 / 错误率，而不是连续爬坡平均值。
    let elapsedSeconds = 0;
    for (const tier of CAPACITY_TIERS) {
      const rateConfig = arrivalRateConfig(tier.targetRps);
      const vus = resolveVus(tier.targetRps);
      const startTime = `${elapsedSeconds}s`;
      const scenario = {
        executor: 'constant-arrival-rate',
        exec: 'runCapacityTier',
        rate: rateConfig.rate,
        timeUnit: rateConfig.timeUnit,
        duration: tier.duration,
        startTime,
        gracefulStop: '10s',
        preAllocatedVUs: vus.preAllocatedVUs,
        maxVUs: vus.maxVUs,
      };
      scenarios[tier.name] = scenario;
      scenarioConfigs[tier.name] = {
        executor: scenario.executor,
        targetRps: tier.targetRps,
        rate: scenario.rate,
        timeUnit: scenario.timeUnit,
        duration: tier.duration,
        startTime,
        warmup: tier.warmup,
      };
      elapsedSeconds += parseDurationSeconds(tier.duration);
    }
    for (const endpointName of weightedEndpoints) {
      usedEndpointNames.add(endpointName);
    }
    if (profile.includeExport || __ENV.LOADTEST_INCLUDE_EXPORT === 'true') {
      for (const exportKey of ['export_sales_csv', 'export_profit_csv']) {
        if (!ENDPOINTS[exportKey].enabled) continue;
        registerArrivalScenario(
          scenarios,
          exportKey,
          INDIVIDUAL_EXEC[exportKey],
          Math.max(EXPORT_RPS / 2, 0.1),
          { startTime: '0s' },
        );
        usedEndpointNames.add(exportKey);
      }
    }
    return scenarios;
  }

  if (MODE === 'exports') {
    for (const exportKey of ['export_sales_csv', 'export_profit_csv']) {
      if (!ENDPOINTS[exportKey].enabled) {
        skippedScenarios.push({
          scenario: exportKey,
          reason: ENDPOINTS[exportKey].missingReason,
        });
        continue;
      }
      registerArrivalScenario(
        scenarios,
        exportKey,
        INDIVIDUAL_EXEC[exportKey],
        Math.max(EXPORT_RPS / 2, 0.1),
      );
      usedEndpointNames.add(exportKey);
    }
    return scenarios;
  }

  if (MODE === 'individual') {
    const individualWeights = {};
    let individualWeightTotal = 0;
    for (const name of Object.keys(ENDPOINTS)) {
      if (name.indexOf('export_') === 0) continue;
      if (!ENDPOINTS[name].enabled) {
        skippedScenarios.push({
          scenario: name,
          reason: ENDPOINTS[name].missingReason,
        });
        continue;
      }
      const weight = profile.weights[name] > 0 ? profile.weights[name] : 5;
      individualWeights[name] = weight;
      individualWeightTotal += weight;
    }
    for (const name of Object.keys(individualWeights)) {
      const rate = Math.max(
        0.1,
        (TARGET_RPS * individualWeights[name]) / individualWeightTotal,
      );
      registerArrivalScenario(
        scenarios,
        name,
        INDIVIDUAL_EXEC[name],
        Number(rate.toFixed(2)),
      );
      usedEndpointNames.add(name);
    }
    if (profile.includeExport) {
      for (const exportKey of ['export_sales_csv', 'export_profit_csv']) {
        if (!ENDPOINTS[exportKey].enabled) continue;
        registerArrivalScenario(
          scenarios,
          exportKey,
          INDIVIDUAL_EXEC[exportKey],
          Math.max(EXPORT_RPS / 2, 0.1),
        );
        usedEndpointNames.add(exportKey);
      }
    }
    return scenarios;
  }

  // 默认 mixed：按权重真实混合流量；导出作为可选独立低频场景叠加
  registerArrivalScenario(
    scenarios,
    'mixed_business',
    'mixedBusiness',
    Math.max(0.1, TARGET_RPS),
  );
  for (const endpointName of weightedEndpoints) {
    usedEndpointNames.add(endpointName);
  }
  if (profile.includeExport || __ENV.LOADTEST_INCLUDE_EXPORT === 'true') {
    for (const exportKey of ['export_sales_csv', 'export_profit_csv']) {
      if (!ENDPOINTS[exportKey].enabled) continue;
      registerArrivalScenario(
        scenarios,
        exportKey,
        INDIVIDUAL_EXEC[exportKey],
        Math.max(EXPORT_RPS / 2, 0.1),
      );
      usedEndpointNames.add(exportKey);
    }
  }
  return scenarios;
}

const builtScenarios = buildScenarios();
if (Object.keys(builtScenarios).length === 0) {
  throw new Error(
    '没有可注册的压测场景：请检查 LOADTEST_MODE / 鉴权账号 / 跳过原因：' +
      JSON.stringify(skippedScenarios),
  );
}

function buildThresholds() {
  const thresholds = {
    http_req_failed: ['rate<0.001'],
    errors: ['rate<0.001'],
    dropped_iterations: [`count<${MAX_DROPPED_ITERATIONS + 1}`],
  };
  const limitsByCategory = {
    normal: [NORMAL_P95_MS, NORMAL_P99_MS],
    report: [REPORT_P95_MS, REPORT_P99_MS],
    export: [EXPORT_P95_MS, EXPORT_P99_MS],
  };
  // 分类延迟阈值：普通接口 / 复杂报表 / CSV 导出分别达标，互不掩盖
  for (const endpointName of usedEndpointNames) {
    const category = ENDPOINT_CATEGORY[endpointName] || 'normal';
    const [p95, p99] = limitsByCategory[category];
    thresholds[`duration_${endpointName}`] = [`p(95)<${p95}`, `p(99)<${p99}`];
    thresholds[`errors_${endpointName}`] = ['rate<0.001'];
  }
  // 实际吞吐量达标：每个稳定负载场景的请求数不得低于目标次数 × MIN_RPS_RATIO
  for (const [scenarioName, config] of Object.entries(scenarioConfigs)) {
    const metricName =
      scenarioName === 'mixed_business'
        ? 'requests_mixed_business'
        : `requests_${scenarioName}`;
    const plannedSeconds = parseDurationSeconds(config.duration || DURATION);
    const minCount = Math.max(
      1,
      Math.floor(config.targetRps * plannedSeconds * MIN_RPS_RATIO),
    );
    thresholds[metricName] = [`count>=${minCount}`];
  }
  if (MODE === 'capacity') {
    for (const tier of CAPACITY_TIERS) {
      thresholds[`duration_${tier.name}`] = [
        `p(95)<${TIER_P95_MS}`,
        `p(99)<${TIER_P99_MS}`,
      ];
      thresholds[`errors_${tier.name}`] = ['rate<0.001'];
    }
  }
  return thresholds;
}

const builtThresholds = buildThresholds();

export const options = {
  scenarios: builtScenarios,
  summaryTrendStats: ['avg', 'min', 'med', 'max', 'p(90)', 'p(95)', 'p(99)'],
  thresholds: builtThresholds,
};

export function setup() {
  return {
    profile: PROFILE_KEY,
    mode: MODE,
    targetRps:
      MODE === 'capacity'
        ? CAPACITY_TIERS.map((tier) => ({
            tier: tier.name,
            targetRps: tier.targetRps,
            duration: tier.duration,
          }))
        : scenarioConfigs,
    duration:
      MODE === 'capacity' ? `${CAPACITY_TIERS.length} 档稳定负载` : DURATION,
    baseUrl: BASE_URL,
    merchantStoreIds: MERCHANT_ACCOUNTS.map((account) => account.storeId),
    merchantAccountCount: MERCHANT_ACCOUNTS.length,
    clubAccountCount: CLUB_ACCOUNTS.length,
    clubScanSessionCount: CLUB_ACCOUNTS.filter((account) => account.sessionId)
      .length,
    periods: PERIODS,
    thresholds: builtThresholds,
    skipped: skippedScenarios,
  };
}

function metricValues(metric) {
  return (metric && metric.values) || {};
}

function summarizeMetricGroup(metrics, prefix, durationSeconds) {
  const requests = metricValues(metrics[`requests_${prefix}`]).count || 0;
  const duration = metricValues(metrics[`duration_${prefix}`]);
  const failures = metricValues(metrics[`errors_${prefix}`]).rate || 0;
  return {
    requests,
    actualRps:
      durationSeconds > 0 ? Number((requests / durationSeconds).toFixed(2)) : 0,
    errorRate: Number(failures.toFixed(5)),
    p50Ms: Number((duration.med || 0).toFixed(1)),
    p95Ms: Number((duration['p(95)'] || 0).toFixed(1)),
    p99Ms: Number((duration['p(99)'] || 0).toFixed(1)),
    avgMs: Number((duration.avg || 0).toFixed(1)),
    ttfbP95Ms: Number(
      (metricValues(metrics[`ttfb_${prefix}`])['p(95)'] || 0).toFixed(1),
    ),
  };
}

export function handleSummary(data) {
  const durationMs = (data.state && data.state.testRunDurationMs) || 0;
  const durationSeconds = durationMs / 1000;
  const requests = metricValues(data.metrics.http_reqs).count || 0;
  const metrics = data.metrics;
  const droppedIterations = metricValues(metrics.dropped_iterations).count || 0;
  const thresholdResults = {};
  for (const metricName of Object.keys(metrics)) {
    const metric = metrics[metricName];
    if (metric && metric.thresholds) {
      thresholdResults[metricName] = metric.thresholds;
    }
  }
  const scenarioThroughput = Object.entries(scenarioConfigs).map(
    ([scenarioName, config]) => {
      const metricName =
        scenarioName === 'mixed_business'
          ? 'requests_mixed_business'
          : `requests_${scenarioName}`;
      const scenarioRequests = metricValues(metrics[metricName]).count || 0;
      const plannedSeconds = parseDurationSeconds(config.duration || DURATION);
      const requiredRequests = Math.max(
        1,
        Math.floor(config.targetRps * plannedSeconds * MIN_RPS_RATIO),
      );
      return {
        scenario: scenarioName,
        targetRps: config.targetRps,
        plannedSeconds,
        requests: scenarioRequests,
        actualRps:
          plannedSeconds > 0
            ? Number((scenarioRequests / plannedSeconds).toFixed(2))
            : 0,
        requiredRequests,
        minRpsRatio: MIN_RPS_RATIO,
        throughputPassed: scenarioRequests >= requiredRequests,
      };
    },
  );

  // 注意：必须从 k6 传入的 data.metrics 按指标名读取；初始化阶段的 Metrics 对象
  // 不包含运行时累计值（旧写法会导致 byEndpoint 恒为空对象）。
  const endpoints = {};
  for (const name of ENDPOINT_NAMES) {
    const reqCount = metricValues(metrics[`requests_${name}`]).count || 0;
    if (reqCount > 0) {
      endpoints[name] = summarizeMetricGroup(metrics, name, durationSeconds);
    }
  }

  const capacityTiers =
    MODE === 'capacity'
      ? CAPACITY_TIERS.map((tier) => {
          const plannedSeconds = parseDurationSeconds(tier.duration);
          const stats = summarizeMetricGroup(
            metrics,
            tier.name,
            plannedSeconds,
          );
          return {
            tier: tier.name,
            targetRps: tier.targetRps,
            plannedSeconds,
            warmup: tier.warmup,
            ...stats,
          };
        })
      : undefined;

  const summary = {
    config: {
      profile: PROFILE_KEY,
      mode: MODE,
      baseUrl: BASE_URL,
      targetRps: scenarioConfigs,
      capacityTiers:
        MODE === 'capacity'
          ? CAPACITY_TIERS.map((tier) => ({
              tier: tier.name,
              targetRps: tier.targetRps,
              duration: tier.duration,
              warmup: tier.warmup,
            }))
          : undefined,
      durationSeconds: Number(durationSeconds.toFixed(1)),
    },
    skippedScenarios,
    totals: {
      httpRequests: requests,
      actualRps:
        durationSeconds > 0
          ? Number((requests / durationSeconds).toFixed(2))
          : 0,
      httpReqFailedRate: Number(
        (metricValues(metrics.http_req_failed).rate || 0).toFixed(5),
      ),
      businessErrorRate: Number(
        (metricValues(metrics.errors).rate || 0).toFixed(5),
      ),
      droppedIterations,
      droppedRate: Number(
        (droppedIterations / Math.max(1, requests + droppedIterations)).toFixed(
          5,
        ),
      ),
      maxAllowedDroppedIterations: MAX_DROPPED_ITERATIONS,
      minRpsRatio: MIN_RPS_RATIO,
      thresholdsPassed: Object.values(thresholdResults).every((entry) =>
        Array.isArray(entry)
          ? entry.every((item) => item && item.ok !== false)
          : Object.values(entry || {}).every(
              (item) => item && item.ok !== false,
            ),
      ),
      maxVus:
        metricValues(metrics.vus_max).value ||
        metricValues(metrics.vus_max).max ||
        0,
      httpDuration: {
        p50Ms: Number(
          (metricValues(metrics.http_req_duration).med || 0).toFixed(1),
        ),
        p95Ms: Number(
          (metricValues(metrics.http_req_duration)['p(95)'] || 0).toFixed(1),
        ),
        p99Ms: Number(
          (metricValues(metrics.http_req_duration)['p(99)'] || 0).toFixed(1),
        ),
        maxMs: Number(
          (metricValues(metrics.http_req_duration).max || 0).toFixed(1),
        ),
      },
      thresholds: thresholdResults,
    },
    byEndpoint: endpoints,
    capacityTiers,
    scenarioThroughput,
  };

  const text = JSON.stringify(summary, null, 2);
  const output = { stdout: text };
  if (SUMMARY_OUT) {
    output[SUMMARY_OUT] = text;
  }
  return output;
}
