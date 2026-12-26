/**
 * 销售记录报表性能基准（真实 Service 路径 + 隔离的旧逻辑参考）。
 *
 * 主口径：直接调用真实 `SalesRecordReportService.getReport`（Mock Prisma 返回固定订单），
 * 覆盖真实 buildReport 的全部计算步骤；不再自行拼装另一套“优化版流程”。
 * 对照口径：脚本内仅保留旧版 buildReport 的调用序列（订单金额算两次）作为隔离参考。
 * 两者在同一轮里交替采样（AB / BA 轮换），避免固定先后顺序受 CPU / JIT 影响。
 *
 * 用法：
 *   node -r ts-node/register/transpile-only --expose-gc scripts/bench-sales-report.ts
 * 可选参数：
 *   --save=docs/performance/baseline-sales-report-service.json
 *   --compare=<同一快照文件>
 */
import { readFileSync, writeFileSync } from 'node:fs';
import type { AuthenticatedUser } from '../src/purely-profit/auth/strategies/jwt.strategy';
import { SalesRecordReportService } from '../src/purely-profit/operations/sales-record/sales-record-report.service';
import {
  accumulateSalesReportCsvSummary,
  buildCsvRowFromOrder,
} from '../src/purely-profit/operations/sales-record/sales-record-report-csv';
import { aggregateReportRows } from '../src/purely-profit/operations/sales-record/sales-record-report-aggregation';
import {
  resolveSalesRecordAmountsFromOrder,
  type SalesRecordOrderAmounts,
} from '../src/purely-profit/operations/sales-record/sales-record.domain';
import type { SalesReportOrder } from '../src/purely-profit/operations/sales-record/sales-record-report.query';
import type { SalesCsvOrder } from '../src/purely-profit/operations/sales-record/sales-record-export.query';
import type { SalesDailyRowDto } from '../src/purely-profit/operations/sales-record/dto/sales-record-response.dto';
import {
  createSeededRandom,
  hashText,
  median,
  readArg,
  round,
  type SampleStats,
} from './lib/perf-bench.utils';

const DAY_MS = 24 * 60 * 60 * 1000;
const RANGE_START = Date.UTC(2026, 2, 1);
const RANGE_END = Date.UTC(2026, 2, 31) - 1;
const PRODUCTS = Array.from({ length: 100 }, (_, index) => ({
  id: index + 200,
  name: `商品${index + 1}`,
  category: ['饮品', '小吃', '主食', '烧烤', '套餐'][index % 5],
  price: ((index % 12) + 1) * 500,
}));

interface ReportDataset {
  orders: SalesReportOrder[];
  csvOrders: SalesCsvOrder[];
}

const buildDataset = (orderCount: number, seed = 20261226): ReportDataset => {
  const random = createSeededRandom(seed);
  const randomInt = (maxExclusive: number): number =>
    Math.floor(random() * maxExclusive);
  const baseStart = Date.UTC(2026, 2, 1, 2, 0, 0);
  const orders: SalesReportOrder[] = [];
  const csvOrders: SalesCsvOrder[] = [];

  for (let index = 0; index < orderCount; index += 1) {
    const isRefunded = random() < 0.05;
    const isGroupon = !isRefunded && random() < 0.08;
    const isSpace = !isRefunded && random() < 0.12;
    const timestamp = baseStart + randomInt(30) * DAY_MS + randomInt(DAY_MS);
    const date = new Date(timestamp);
    const items: SalesReportOrder['items'] = [];

    if (isGroupon) {
      const tableFeeCents = 360000;
      items.push({
        id: index * 10 + 1,
        productId: 9001,
        productName: '台位费（固定）',
        categoryName: '空间费用',
        salePrice: tableFeeCents,
        profit: tableFeeCents,
        quantity: 1,
      });
      for (let itemIndex = 0; itemIndex < 2; itemIndex += 1) {
        const product = PRODUCTS[randomInt(PRODUCTS.length)];
        items.push({
          id: index * 10 + itemIndex + 2,
          productId: product.id,
          productName: product.name,
          categoryName: product.category,
          salePrice: product.price,
          profit: Math.round(product.price * 0.35),
          quantity: 1 + randomInt(2),
        });
      }
    } else {
      for (let itemIndex = 0; itemIndex < 3; itemIndex += 1) {
        const product = PRODUCTS[randomInt(PRODUCTS.length)];
        const rawPrice = product.price * (1 + randomInt(2) * 0.2);
        const salePrice = random() < 0.03 ? 0 : Math.round(rawPrice);
        items.push({
          id: index * 10 + itemIndex + 1,
          productId: product.id,
          productName: product.name,
          categoryName: product.category,
          salePrice,
          profit:
            salePrice === 0
              ? 0
              : Math.round(salePrice * (0.25 + random() * 0.2)),
          quantity: 1 + randomInt(3),
        });
      }
    }

    const order: SalesReportOrder = {
      id: index + 1,
      date,
      scanOrderId: null,
      paymentMethod: (isGroupon
        ? 'groupon_voucher'
        : ['cash', 'wechat', 'balance', 'card'][
            randomInt(4)
          ]) as SalesReportOrder['paymentMethod'],
      customerPaymentMethod: isGroupon ? 'groupon_voucher' : null,
      voucherFaceAmount: isGroupon ? 500000 : null,
      refund: isRefunded
        ? { refundedAt: new Date(timestamp + 3600_000) }
        : null,
      items,
      spaceSession:
        isSpace || isGroupon
          ? {
              hourlyRate: isGroupon ? 12000 : 8000,
              voucherOrderId: isGroupon ? 888 : null,
              packageSpacePolicy: null,
              packagePaidAmountFen: 0,
              packageNameSnapshot: null,
              space: { name: '大厅 A1' },
            }
          : null,
    };
    orders.push(order);

    csvOrders.push({
      ...order,
      orderNo: `#20260301-${String(index + 1).padStart(5, '0')}`,
      note: null,
      operatorNameSnapshot: '老板',
      grouponPlatform: isGroupon ? 'meituan' : null,
      voucherPlatform: isGroupon ? 'meituan' : null,
      voucherCode: isGroupon ? `VC-${index}` : null,
      cardDeductAmount: 0,
      balancePaidAmount: 0,
      spaceSession: order.spaceSession
        ? {
            ...order.spaceSession,
            autoCheckout: false,
            prepaidAmount: 0,
            prepaidPaymentMethod: null,
            prepaidCustomerPaymentMethod: null,
            sessionRenewRecords: [],
          }
        : null,
    } as unknown as SalesCsvOrder);
  }

  return { orders, csvOrders };
};

interface ReportOutput {
  summary: {
    totalQuantity: number;
    totalRevenue: number;
    orderCount: number;
    avgOrderValue: number;
  };
  dailySales: SalesDailyRowDto[];
}

const testUser = {
  id: 1,
  email: 'perf@example.com',
  currentMembership: { subjectType: 'owner' },
} as unknown as AuthenticatedUser;

/** 创建调用真实 Service 的上下文；Prisma 查询直接返回固定数据集（只读、无副作用） */
const createService = (dataset: ReportDataset): SalesRecordReportService => {
  const prismaStub = {
    saleOrder: {
      findMany: (): Promise<SalesReportOrder[]> =>
        Promise.resolve(dataset.orders),
    },
  };
  const cacheStub = {
    getOrLoadRefreshableJson: async <T>(options: {
      loadValue: () => Promise<T>;
    }): Promise<T> => options.loadValue(),
  };
  const commerceStub = {
    resolveViewStoreId: (): Promise<number> => Promise.resolve(18),
  };
  const membershipStub = {
    clampHistoryRange: (
      _storeId: number,
      range: { start: number; end: number },
    ): Promise<{
      start: number;
      end: number;
      clamped: boolean;
      empty: boolean;
    }> =>
      Promise.resolve({
        start: range.start,
        end: range.end,
        clamped: false,
        empty: false,
      }),
    ensureReportExportEnabled: (): Promise<void> => Promise.resolve(),
  };
  return new SalesRecordReportService(
    prismaStub as never,
    cacheStub as never,
    commerceStub as never,
    membershipStub as never,
  );
};

const runActualService = async (
  service: SalesRecordReportService,
): Promise<ReportOutput> => {
  const result = await service.getReport(testUser, {
    storeId: 18,
    period: 'custom_range',
    rangeStartDate: RANGE_START,
    rangeEndDate: RANGE_END,
  });
  return {
    summary: {
      totalQuantity: result.summary.totalQuantity,
      totalRevenue: result.summary.totalRevenue,
      orderCount: result.summary.orderCount,
      avgOrderValue: result.summary.avgOrderValue,
    },
    dailySales: result.dailySales,
  };
};

/** 隔离的旧版 buildReport 调用序列（订单金额计算两次），仅用于同轮对照 */
const runLegacyPipeline = (orders: SalesReportOrder[]): ReportOutput => {
  const activeOrders = orders.filter((order) => !order.refund);
  const amountsByOrderId = new Map<number, SalesRecordOrderAmounts>();
  let totalQuantity = 0;
  for (const order of activeOrders) {
    const amounts = resolveSalesRecordAmountsFromOrder(order);
    amountsByOrderId.set(Number(order.id), amounts);
    totalQuantity += amounts.totalQuantity;
  }
  const totals = accumulateSalesReportCsvSummary(activeOrders);
  const dailySales = aggregateReportRows(activeOrders, amountsByOrderId);
  return {
    summary: {
      totalQuantity,
      totalRevenue: totals.totalRevenue,
      orderCount: totals.orderCount,
      avgOrderValue: totals.avgOrderValue,
    },
    dailySales,
  };
};

const serialize = (output: ReportOutput): string => JSON.stringify(output);

const medianStats = (
  durations: number[],
  cpuTotals: number[],
): SampleStats => ({
  medianMs: median(durations),
  minMs: Math.min(...durations),
  maxMs: Math.max(...durations),
  medianCpuMs: median(cpuTotals),
  medianRssDeltaBytes: 0,
  medianHeapUsedDeltaBytes: 0,
});

/** 交替采样：避免同一轮内固定先测旧/先测新造成的频率与 JIT 偏差 */
const measureAlternating = async <A, B>(
  runA: () => Promise<A>,
  runB: () => Promise<B>,
  warmups = 2,
  samples = 7,
): Promise<{ a: SampleStats; b: SampleStats; lastA: A; lastB: B }> => {
  for (let index = 0; index < warmups; index += 1) {
    await runA();
    await runB();
  }
  const durationsA: number[] = [];
  const durationsB: number[] = [];
  const cpuA: number[] = [];
  const cpuB: number[] = [];
  let lastA!: A;
  let lastB!: B;

  const measureOne = async <T>(
    run: () => Promise<T>,
  ): Promise<{ duration: number; cpu: number; result: T }> => {
    const beforeCpu = process.cpuUsage();
    const startedAt = process.hrtime.bigint();
    const result = await run();
    const duration = Number(process.hrtime.bigint() - startedAt) / 1e6;
    const cpu = process.cpuUsage(beforeCpu);
    return { duration, cpu: (cpu.user + cpu.system) / 1000, result };
  };

  for (let index = 0; index < samples; index += 1) {
    if (index % 2 === 0) {
      const first = await measureOne(runA);
      durationsA.push(first.duration);
      cpuA.push(first.cpu);
      lastA = first.result;
      const second = await measureOne(runB);
      durationsB.push(second.duration);
      cpuB.push(second.cpu);
      lastB = second.result;
    } else {
      const second = await measureOne(runB);
      durationsB.push(second.duration);
      cpuB.push(second.cpu);
      lastB = second.result;
      const first = await measureOne(runA);
      durationsA.push(first.duration);
      cpuA.push(first.cpu);
      lastA = first.result;
    }
  }
  return {
    a: medianStats(durationsA, cpuA),
    b: medianStats(durationsB, cpuB),
    lastA,
    lastB,
  };
};

const measureMemoryDelta = async <T>(
  run: () => Promise<T>,
): Promise<{ rssDeltaBytes: number; heapUsedDeltaBytes: number }> => {
  global.gc?.();
  const before = process.memoryUsage();
  await run();
  const after = process.memoryUsage();
  return {
    rssDeltaBytes: after.rss - before.rss,
    heapUsedDeltaBytes: after.heapUsed - before.heapUsed,
  };
};

interface CaseResult {
  name: string;
  orderCount: number;
  actualService: SampleStats;
  legacyReference: SampleStats;
  reductionPercent: number;
  digestActual: string;
  digestLegacy: string;
  outputConsistent: boolean;
  memory: {
    actualRssDeltaBytes: number;
    legacyRssDeltaBytes: number;
  };
  csvRenderMs: number;
  csvDigest: string;
  csvBytes: number;
}

const runCase = async (orderCount: number): Promise<CaseResult> => {
  const dataset = buildDataset(orderCount);
  const service = createService(dataset);

  const measured = await measureAlternating(
    () => runActualService(service),
    () => Promise.resolve(runLegacyPipeline(dataset.orders)),
  );
  const digestLegacy = hashText(serialize(measured.lastB));
  const digestActual = hashText(serialize(measured.lastA));

  const actualMemory = await measureMemoryDelta(() =>
    runActualService(service),
  );
  const legacyMemory = await measureMemoryDelta(() =>
    Promise.resolve(runLegacyPipeline(dataset.orders)),
  );

  // CSV 行渲染单趟：与流式导出相同的 buildCsvRowFromOrder，复用订单金额
  global.gc?.();
  const csvStarted = process.hrtime.bigint();
  const csvText = dataset.csvOrders
    .map((order) => {
      const amounts = resolveSalesRecordAmountsFromOrder(order);
      return buildCsvRowFromOrder(order, undefined, amounts).join(',');
    })
    .join('\n');
  const csvRenderMs = Number(process.hrtime.bigint() - csvStarted) / 1e6;

  return {
    name: `${orderCount}-orders`,
    orderCount,
    actualService: measured.a,
    legacyReference: measured.b,
    reductionPercent:
      measured.b.medianMs > 0
        ? ((measured.b.medianMs - measured.a.medianMs) / measured.b.medianMs) *
          100
        : 0,
    digestActual,
    digestLegacy,
    outputConsistent: digestActual === digestLegacy,
    memory: {
      actualRssDeltaBytes: actualMemory.rssDeltaBytes,
      legacyRssDeltaBytes: legacyMemory.rssDeltaBytes,
    },
    csvRenderMs,
    csvDigest: hashText(csvText),
    csvBytes: Buffer.byteLength(csvText),
  };
};

const findFirstDiff = (
  left: unknown,
  right: unknown,
  path = '$',
): string | null => {
  if (left === right) return null;
  if (
    left === null ||
    right === null ||
    typeof left !== 'object' ||
    typeof right !== 'object'
  ) {
    return `${path}: ${JSON.stringify(left)} !== ${JSON.stringify(right)}`;
  }
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right)) {
      return `${path}: array mismatch`;
    }
    if (left.length !== right.length) {
      return `${path}.length: ${left.length} !== ${right.length}`;
    }
    for (let index = 0; index < left.length; index += 1) {
      const diff = findFirstDiff(
        left[index],
        right[index],
        `${path}[${index}]`,
      );
      if (diff) return diff;
    }
    return null;
  }
  const leftRecord = left as Record<string, unknown>;
  const rightRecord = right as Record<string, unknown>;
  const keys = new Set([
    ...Object.keys(leftRecord),
    ...Object.keys(rightRecord),
  ]);
  for (const key of keys) {
    const diff = findFirstDiff(
      leftRecord[key],
      rightRecord[key],
      `${path}.${key}`,
    );
    if (diff) return diff;
  }
  return null;
};

interface Snapshot {
  generatedAt: string;
  node: string;
  cases: CaseResult[];
}

const main = async (): Promise<void> => {
  const savePath = readArg('save');
  const comparePath = readArg('compare');
  const cases: CaseResult[] = [];
  const sizesArg = readArg('sizes');
  const sizes = sizesArg
    ? sizesArg
        .split(',')
        .map((value) => Number(value.trim()))
        .filter((value) => Number.isFinite(value) && value > 0)
    : [1000, 5000, 10000, 30000];
  for (const orderCount of sizes) {
    cases.push(await runCase(orderCount));
  }

  console.log(
    'case | actual-service(ms) | legacy-ref(ms) | reduce% | rssΔ actual/legacy | csv(ms) | consistent',
  );
  for (const item of cases) {
    console.log(
      [
        item.name,
        round(item.actualService.medianMs, 2),
        round(item.legacyReference.medianMs, 2),
        round(item.reductionPercent, 1),
        `${(item.memory.actualRssDeltaBytes / 1048576).toFixed(2)}/${(item.memory.legacyRssDeltaBytes / 1048576).toFixed(2)}MB`,
        round(item.csvRenderMs, 2),
        item.outputConsistent ? 'yes' : 'NO',
      ].join(' | '),
    );
  }
  const inconsistent = cases.filter((item) => !item.outputConsistent);
  if (inconsistent.length > 0) {
    const probeDataset = buildDataset(inconsistent[0].orderCount);
    const diff = findFirstDiff(
      await runActualService(createService(probeDataset)),
      runLegacyPipeline(probeDataset.orders),
    );
    console.error(
      '输出不一致：',
      inconsistent.map((item) => item.name).join(', '),
      diff ?? '',
    );
    process.exitCode = 1;
  }

  const snapshot: Snapshot = {
    generatedAt: new Date().toISOString(),
    node: process.version,
    cases,
  };
  if (comparePath) {
    const baseline = JSON.parse(readFileSync(comparePath, 'utf8')) as Snapshot;
    console.log(`\n=== 与快照对比（${comparePath}）===`);
    console.log(
      'case | before(ms) | after(ms) | json-diff | csv-diff | result',
    );
    let compareFailed = false;
    for (const item of cases) {
      const before = baseline.cases.find((entry) => entry.name === item.name);
      if (!before) {
        compareFailed = true;
        console.log(`${item.name} | 快照缺失 | FAILED`);
        continue;
      }
      const jsonSame =
        before.digestActual === item.digestActual &&
        before.legacyReference !== undefined;
      const csvSame = before.csvDigest === item.csvDigest;
      if (!jsonSame || !csvSame) compareFailed = true;
      console.log(
        [
          item.name,
          round(before.actualService.medianMs, 2),
          round(item.actualService.medianMs, 2),
          jsonSame ? 'same' : 'DIFF',
          csvSame ? 'same' : 'DIFF',
          jsonSame && csvSame ? 'PASS' : 'FAILED',
        ].join(' | '),
      );
    }
    if (compareFailed) {
      console.error('基准快照对比失败：存在缺失或不一致的数据');
      process.exitCode = 1;
    }
  }
  if (savePath) {
    writeFileSync(savePath, JSON.stringify(snapshot, null, 2), 'utf8');
    console.log(`\n已保存基准快照：${savePath}`);
  }
};

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
