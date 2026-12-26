/**
 * 利润明细性能基准（纯计算，无数据库依赖）。
 *
 * 覆盖：
 *  1. `resolveSelfOrderPairing`：当前生产实现 vs 脚本内嵌的优化前参考实现（差分校验 + 耗时对比）
 *  2. `aggregateSales`：完整利润明细聚合（含配对 + 金额/日趋势/商品排行）
 *
 * 用法：
 *   node -r ts-node/register/transpile-only --expose-gc scripts/bench-profit-detail.ts
 * 可选参数：
 *   --save=docs/performance/baseline-profit-detail.json    保存本次结果快照
 *   --compare=<同一快照文件>                                对比优化前后结果与提速倍数
 *
 * 数据为固定种子生成的确定性数据；只比较业务输出摘要（分金额 / 日趋势 / 商品排行）。
 */
import { readFileSync, writeFileSync } from 'node:fs';
import {
  resolveSelfOrderPairing,
  type SelfOrderPairingResult,
  type SelfOrderPairingRow,
} from '../src/purely-profit/commerce/sales-item-pairing.utils';
import { aggregateSales } from '../src/purely-profit/dashboard/profit-detail/profit-detail.domain';
import type { SaleOrderItemRow } from '../src/purely-profit/dashboard/profit-detail/profit-detail.types';
import {
  createSeededRandom,
  hashText,
  measureSync,
  readArg,
  round,
  type SampleStats,
} from './lib/perf-bench.utils';

const DAY_MS = 24 * 60 * 60 * 1000;
const BASE_NAMES = [
  '可口可乐 330ml',
  '百威啤酒',
  '青岛啤酒',
  '手工水饺',
  '烤鸡翅',
  '羊肉串',
  '牛肉拌饭',
  '鲜榨橙汁',
  '柠檬茶',
  '蛋炒饭',
  '麻辣小龙虾',
  '蒜蓉生蚝',
  '芝士薯条',
  '黑椒牛排',
  '烤茄子',
  '冰镇西瓜汁',
  '台位费（固定）',
  '台位费（按单价）',
  '欢聚套餐',
  '经典双人餐',
];
const SPEC_SUFFIXES = ['（大杯）', '（中杯）', '（小份）', '（大份）'];
const CATEGORIES = ['饮品', '小吃', '主食', '烧烤', '套餐', '空间费用'];
const SELF_ORDER_SUFFIX = ' · 自助下单抵扣';

/* -------------------------------------------------------------------------- */
/* 优化前参考实现（仅用于差分校验与对比，不参与生产路径）                       */
/* -------------------------------------------------------------------------- */

const legacyAbsCents = (
  value: { toString(): string } | number | string | null | undefined,
): number =>
  value === null || value === undefined ? 0 : Math.abs(Number(value));

const legacyMatchesName = (productName: string, baseName: string): boolean =>
  productName === baseName || productName.startsWith(`${baseName}（`);

const legacyIsDeductionName = (productName: string): boolean =>
  productName.endsWith(SELF_ORDER_SUFFIX);

const resolveSelfOrderPairingLegacy = (
  rows: readonly SelfOrderPairingRow[],
): SelfOrderPairingResult => {
  const pairedPositiveIndexes = new Set<number>();
  const deductionIndexes = new Set<number>();
  const usedPositiveIndexes = new Set<number>();

  rows.forEach((row, index) => {
    if (!legacyIsDeductionName(row.productName)) {
      return;
    }
    deductionIndexes.add(index);
    const baseName = row.productName.slice(0, -SELF_ORDER_SUFFIX.length);
    const deductionAmount = legacyAbsCents(row.salePrice) * row.quantity;
    const deductionProfit =
      row.profit === undefined || row.profit === null
        ? null
        : legacyAbsCents(row.profit) * row.quantity;
    let fallbackIndex: number | null = null;
    let matchedIndex: number | null = null;

    for (
      let candidateIndex = 0;
      candidateIndex < rows.length;
      candidateIndex++
    ) {
      const candidate = rows[candidateIndex];
      if (
        candidateIndex === index ||
        usedPositiveIndexes.has(candidateIndex) ||
        pairedPositiveIndexes.has(candidateIndex) ||
        legacyIsDeductionName(candidate.productName)
      ) {
        continue;
      }
      if (
        row.orderId != null &&
        candidate.orderId != null &&
        row.orderId !== candidate.orderId
      ) {
        continue;
      }
      if (!legacyMatchesName(candidate.productName, baseName)) {
        continue;
      }
      if (
        legacyAbsCents(candidate.salePrice) * candidate.quantity !==
        deductionAmount
      ) {
        continue;
      }
      if (deductionProfit !== null && candidate.profit !== undefined) {
        if (
          legacyAbsCents(candidate.profit) * candidate.quantity ===
          deductionProfit
        ) {
          matchedIndex = candidateIndex;
          break;
        }
        if (fallbackIndex === null) {
          fallbackIndex = candidateIndex;
        }
        continue;
      }
      matchedIndex = candidateIndex;
      break;
    }

    const pairIndex = matchedIndex ?? fallbackIndex;
    if (pairIndex !== null && !pairedPositiveIndexes.has(pairIndex)) {
      pairedPositiveIndexes.add(pairIndex);
      usedPositiveIndexes.add(pairIndex);
    }
  });

  return { pairedPositiveIndexes, deductionIndexes };
};

/* -------------------------------------------------------------------------- */
/* 确定性数据生成                                                              */
/* -------------------------------------------------------------------------- */

interface DatasetCase {
  name: string;
  rowCount: number;
  deductionCount: number;
  singleOrder?: boolean;
  /** 优化前实现为 O(抵扣 × 明细)，大组合只跑当前实现，不重复跑参考实现计时 */
  measureLegacyTiming?: boolean;
}

const CASES: DatasetCase[] = [
  { name: '1000-noded', rowCount: 1000, deductionCount: 0 },
  { name: '1000-low', rowCount: 1000, deductionCount: 50 },
  { name: '1000-high', rowCount: 1000, deductionCount: 300 },
  { name: '6000-noded', rowCount: 6000, deductionCount: 0 },
  { name: '6000-low', rowCount: 6000, deductionCount: 300 },
  { name: '6000-high', rowCount: 6000, deductionCount: 1800 },
  {
    name: '6000-single-order',
    rowCount: 6000,
    deductionCount: 300,
    singleOrder: true,
  },
  { name: '10000-noded', rowCount: 10000, deductionCount: 0 },
  { name: '10000-low', rowCount: 10000, deductionCount: 500 },
  {
    name: '10000-high',
    rowCount: 10000,
    deductionCount: 3000,
    measureLegacyTiming: false,
  },
  { name: '30000-noded', rowCount: 30000, deductionCount: 0 },
  { name: '30000-low', rowCount: 30000, deductionCount: 1000 },
  {
    name: '30000-single-order',
    rowCount: 30000,
    deductionCount: 1000,
    singleOrder: true,
  },
  {
    name: '30000-high',
    rowCount: 30000,
    deductionCount: 9000,
    measureLegacyTiming: false,
  },
  { name: '100000-noded', rowCount: 100000, deductionCount: 0 },
  { name: '100000-low', rowCount: 100000, deductionCount: 1000 },
];

const stripSpecSuffix = (name: string): string =>
  name.replace(/（[^（）]*）$/, '');

const buildDataset = (
  spec: DatasetCase,
  seed = 20261226,
): {
  rows: SaleOrderItemRow[];
  rangeStart: number;
  rangeEnd: number;
} => {
  const random = createSeededRandom(seed);
  const randomInt = (maxExclusive: number): number =>
    Math.floor(random() * maxExclusive);
  const positiveCount = spec.rowCount - spec.deductionCount;
  const orderCount = spec.singleOrder
    ? 1
    : Math.max(1, Math.floor(positiveCount / 4));
  const baseStart = Date.UTC(2026, 0, 1, 2, 0, 0);

  const draftRows: SaleOrderItemRow[] = [];
  for (let index = 0; index < positiveCount; index += 1) {
    const orderIndex = spec.singleOrder ? 0 : randomInt(orderCount);
    const nameBase = BASE_NAMES[randomInt(BASE_NAMES.length)];
    const withSpec = random() < 0.25;
    const productName = withSpec
      ? `${nameBase}${SPEC_SUFFIXES[randomInt(SPEC_SUFFIXES.length)]}`
      : nameBase;
    const salePrice = (randomInt(76) + 5) * 100;
    const profitRatio = 0.2 + random() * 0.45;
    const profit = Math.round(salePrice * profitRatio);
    const quantity = 1 + randomInt(3);
    const timestamp = baseStart + randomInt(30) * DAY_MS + randomInt(DAY_MS);
    draftRows.push({
      id: index + 1,
      productId: 100 + randomInt(40),
      productName,
      categoryName: CATEGORIES[randomInt(CATEGORIES.length)],
      salePrice: salePrice,
      profit: profit,
      quantity,
      image: null,
      order: {
        id: orderIndex + 1,
        date: new Date(timestamp),
        spaceSession: null,
      },
    });
  }

  if (positiveCount === 0) {
    throw new Error('数据集至少需要一条正向商品行');
  }

  for (let index = 0; index < spec.deductionCount; index += 1) {
    const source = draftRows[randomInt(draftRows.length)];
    const baseName = stripSpecSuffix(source.productName);
    const sign = random() < 0.15 ? -1 : 1;
    draftRows.push({
      id: positiveCount + index + 1,
      productId: null,
      productName: `${baseName}${SELF_ORDER_SUFFIX}`,
      categoryName: '自助下单',
      salePrice: sign * Number(source.salePrice),
      profit: sign * Number(source.profit),
      quantity: source.quantity,
      image: null,
      order: source.order,
    });
  }

  // 固定种子洗牌，模拟真实查询结果中抵扣行与正向行交错的顺序
  for (let index = draftRows.length - 1; index > 0; index -= 1) {
    const swapIndex = randomInt(index + 1);
    const current = draftRows[index];
    draftRows[index] = draftRows[swapIndex];
    draftRows[swapIndex] = current;
  }

  const dates = draftRows.map((row) => row.order.date.getTime());
  return {
    rows: draftRows,
    rangeStart: Math.min(...dates) - 1,
    rangeEnd: Math.max(...dates) + 1,
  };
};

const toPairingRows = (rows: SaleOrderItemRow[]): SelfOrderPairingRow[] =>
  rows.map((row) => ({
    productName: row.productName,
    salePrice: row.salePrice,
    profit: row.profit,
    quantity: row.quantity,
    orderId: row.order.id,
  }));

const pairingDigest = (result: SelfOrderPairingResult): string =>
  hashText(
    JSON.stringify({
      paired: Array.from(result.pairedPositiveIndexes).sort(
        (left, right) => left - right,
      ),
      deduction: Array.from(result.deductionIndexes).sort(
        (left, right) => left - right,
      ),
    }),
  );

const aggregateDigest = (
  rows: SaleOrderItemRow[],
  start: number,
  end: number,
) => {
  const sales = aggregateSales(
    rows as unknown as Parameters<typeof aggregateSales>[0],
    start,
    end,
  );
  const payload = {
    revenue: sales.revenue.toDbCents(),
    profit: sales.totalProfit.toDbCents(),
    goodsCost: sales.goodsCost.toDbCents(),
    orderCount: sales.orderCount,
    dailyRevenue: Array.from(sales.dailyRevenueMap.entries())
      .sort(([left], [right]) => left - right)
      .map(([day, value]) => [day, value.toDbCents()]),
    dailyProfit: Array.from(sales.dailyProfitMap.entries())
      .sort(([left], [right]) => left - right)
      .map(([day, value]) => [day, value.toDbCents()]),
    dailyCost: Array.from(sales.dailyGoodsCostMap.entries())
      .sort(([left], [right]) => left - right)
      .map(([day, value]) => [day, value.toDbCents()]),
    rank: Array.from(sales.rankMap.entries())
      .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
      .map(([key, value]) => [
        key,
        value.quantity,
        value.totalRevenue.toDbCents(),
        value.totalProfit.toDbCents(),
      ]),
  };
  return {
    sales,
    digest: hashText(JSON.stringify(payload)),
    revenueCents: payload.revenue,
    profitCents: payload.profit,
  };
};

interface PairingRunResult {
  digest: string;
  pairedCount: number;
  deductionCount: number;
}

interface CaseResult {
  name: string;
  rowCount: number;
  deductionCount: number;
  singleOrder: boolean;
  pairing: {
    current: SampleStats;
    legacy: SampleStats | null;
  };
  pairingResult: PairingRunResult;
  legacyPairingResult: PairingRunResult | null;
  pairingConsistent: boolean;
  aggregate: {
    current: SampleStats;
    digest: string;
    revenueCents: number;
    profitCents: number;
  };
}

const runCase = (spec: DatasetCase, skipLegacyTiming: boolean): CaseResult => {
  const { rows, rangeStart, rangeEnd } = buildDataset(spec);
  const pairingRows = toPairingRows(rows);

  const currentPairing = measureSync(
    () => {
      const result = resolveSelfOrderPairing(pairingRows);
      return {
        digest: pairingDigest(result),
        pairedCount: result.pairedPositiveIndexes.size,
        deductionCount: result.deductionIndexes.size,
      };
    },
    { warmups: 2, samples: 7 },
  );

  const legacyPairing =
    skipLegacyTiming || spec.measureLegacyTiming === false
      ? null
      : measureSync(
          () => {
            const result = resolveSelfOrderPairingLegacy(pairingRows);
            return {
              digest: pairingDigest(result),
              pairedCount: result.pairedPositiveIndexes.size,
              deductionCount: result.deductionIndexes.size,
            };
          },
          { warmups: 2, samples: 7 },
        );

  // 参考实现在大组合上耗时较长，仍执行一次用于差分校验
  let legacyReferenceDigest: PairingRunResult | null = null;
  if (!legacyPairing) {
    const result = resolveSelfOrderPairingLegacy(pairingRows);
    legacyReferenceDigest = {
      digest: pairingDigest(result),
      pairedCount: result.pairedPositiveIndexes.size,
      deductionCount: result.deductionIndexes.size,
    };
  }

  const legacyResult = legacyPairing?.result ?? legacyReferenceDigest;

  const aggregateRun = measureSync(
    () => {
      const result = aggregateDigest(rows, rangeStart, rangeEnd);
      return {
        digest: result.digest,
        revenueCents: result.revenueCents,
        profitCents: result.profitCents,
      };
    },
    { warmups: 2, samples: 7 },
  );

  return {
    name: spec.name,
    rowCount: spec.rowCount,
    deductionCount: spec.deductionCount,
    singleOrder: spec.singleOrder === true,
    pairing: {
      current: currentPairing.stats,
      legacy: legacyPairing?.stats ?? null,
    },
    pairingResult: currentPairing.result,
    legacyPairingResult: legacyResult,
    pairingConsistent:
      legacyResult !== null &&
      legacyResult.digest === currentPairing.result.digest,
    aggregate: {
      current: aggregateRun.stats,
      digest: aggregateRun.result.digest,
      revenueCents: aggregateRun.result.revenueCents,
      profitCents: aggregateRun.result.profitCents,
    },
  };
};

interface Snapshot {
  generatedAt: string;
  node: string;
  cpuModel: string;
  cases: CaseResult[];
}

const main = (): void => {
  const savePath = readArg('save');
  const comparePath = readArg('compare');
  const skipLegacyTiming = process.argv.includes('--skip-legacy-timing');
  const results = CASES.map((spec) => runCase(spec, skipLegacyTiming));

  const snapshot: Snapshot = {
    generatedAt: new Date().toISOString(),
    node: process.version,
    cpuModel: `${process.arch} / ${process.platform}`,
    cases: results,
  };

  console.log(
    'case | rows | ded | pairing-current(ms) | pairing-legacy(ms) | speedup | aggregate(ms) | consistent | digest',
  );
  for (const item of results) {
    const legacyMs = item.pairing.legacy?.medianMs;
    const speedup =
      legacyMs !== undefined && item.pairing.current.medianMs > 0
        ? round(legacyMs / item.pairing.current.medianMs, 2)
        : '-';
    console.log(
      [
        item.name,
        item.rowCount,
        item.deductionCount,
        round(item.pairing.current.medianMs, 3),
        legacyMs === undefined ? '-' : round(legacyMs, 3),
        speedup,
        round(item.aggregate.current.medianMs, 3),
        item.pairingConsistent ? 'yes' : 'NO',
        item.aggregate.digest,
      ].join(' | '),
    );
    if (item.pairing.current.medianRssDeltaBytes !== 0) {
      console.log(
        `  mem: rssΔ=${(item.pairing.current.medianRssDeltaBytes / 1024 / 1024).toFixed(2)}MB heapΔ=${(item.pairing.current.medianHeapUsedDeltaBytes / 1024 / 1024).toFixed(2)}MB aggregateRssΔ=${(item.aggregate.current.medianRssDeltaBytes / 1024 / 1024).toFixed(2)}MB`,
      );
    }
  }

  const inconsistent = results.filter((item) => !item.pairingConsistent);
  if (inconsistent.length > 0) {
    console.error(
      '差分校验失败：',
      inconsistent.map((item) => item.name).join(', '),
    );
    process.exitCode = 1;
  }

  if (comparePath) {
    const baseline = JSON.parse(readFileSync(comparePath, 'utf8')) as Snapshot;
    console.log('\n=== 与基线对比（' + comparePath + '）===');
    console.log(
      'case | pairing before(ms) | after(ms) | speedup | aggregate before(ms) | after(ms) | speedup | output',
    );
    let compareFailed = false;
    for (const item of results) {
      const before = baseline.cases.find((entry) => entry.name === item.name);
      if (!before) {
        compareFailed = true;
        console.log(`${item.name} | 基线缺失`);
        continue;
      }
      const beforePairing =
        before.pairing.legacy?.medianMs ?? before.pairing.current.medianMs;
      const beforeAggregate = before.aggregate.current.medianMs;
      const outputSame =
        before.aggregate.digest === item.aggregate.digest &&
        before.pairingResult.digest === item.pairingResult.digest;
      if (!outputSame) compareFailed = true;
      console.log(
        [
          item.name,
          round(beforePairing, 3),
          round(item.pairing.current.medianMs, 3),
          beforePairing > 0
            ? round(beforePairing / item.pairing.current.medianMs, 2)
            : '-',
          round(beforeAggregate, 3),
          round(item.aggregate.current.medianMs, 3),
          beforeAggregate > 0
            ? round(beforeAggregate / item.aggregate.current.medianMs, 2)
            : '-',
          outputSame ? 'same' : 'DIFF',
        ].join(' | '),
      );
    }
    if (compareFailed) {
      console.error('基线对比失败：存在缺失或输出摘要不一致的数据');
      process.exitCode = 1;
    }
  }

  if (savePath) {
    writeFileSync(savePath, JSON.stringify(snapshot, null, 2), 'utf8');
    console.log(`\n已保存基线快照：${savePath}`);
  }
};

main();
