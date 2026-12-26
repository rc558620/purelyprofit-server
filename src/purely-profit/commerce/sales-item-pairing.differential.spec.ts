import { Prisma } from '@prisma/client';
import {
  resolveSelfOrderPairing,
  type SelfOrderPairingResult,
  type SelfOrderPairingRow,
} from './sales-item-pairing.utils';

/**
 * 优化前实现的隔离参考副本：只在本差分测试中使用，
 * 用于与当前实现逐条比对配对下标与抵扣下标。
 */
const legacyAbsCents = (
  value: { toString(): string } | number | string | null | undefined,
): number =>
  value === null || value === undefined ? 0 : Math.abs(Number(value));

const legacyMatchesName = (productName: string, baseName: string): boolean =>
  productName === baseName || productName.startsWith(`${baseName}（`);

const legacyIsDeduction = (productName: string): boolean =>
  productName.endsWith(' · 自助下单抵扣');

const resolvePairingLegacy = (
  rows: readonly SelfOrderPairingRow[],
): SelfOrderPairingResult => {
  const pairedPositiveIndexes = new Set<number>();
  const deductionIndexes = new Set<number>();
  const usedPositiveIndexes = new Set<number>();

  rows.forEach((row, index) => {
    if (!legacyIsDeduction(row.productName)) return;
    deductionIndexes.add(index);
    const baseName = row.productName.slice(0, -' · 自助下单抵扣'.length);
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
        legacyIsDeduction(candidate.productName)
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
      if (!legacyMatchesName(candidate.productName, baseName)) continue;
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
        if (fallbackIndex === null) fallbackIndex = candidateIndex;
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

const sortedIndexes = (set: ReadonlySet<number>): number[] =>
  Array.from(set).sort((left, right) => left - right);

const expectEquivalent = <T extends SelfOrderPairingRow>(
  rows: readonly T[],
  getOrderId?: (row: T) => number | null | undefined,
): void => {
  const actual = resolveSelfOrderPairing(rows, getOrderId);
  const expected = resolvePairingLegacy(rows);
  expect(sortedIndexes(actual.pairedPositiveIndexes)).toEqual(
    sortedIndexes(expected.pairedPositiveIndexes),
  );
  expect(sortedIndexes(actual.deductionIndexes)).toEqual(
    sortedIndexes(expected.deductionIndexes),
  );
};

const createRandom = (seed: number): (() => number) => {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
};

const productNames = [
  '可乐',
  '可乐（大杯）',
  '可乐（中杯）（冰）',
  '百威啤酒',
  '台位费（固定）',
  '台位费（按单价）',
  '欢聚套餐（团购套餐）',
  '自助下单专用商品',
];
const suffixes = ['', ' · 自助下单抵扣'];

const buildRandomRows = (
  seed: number,
  count: number,
  deductionRate: number,
  allowMissingOrderId: boolean,
): SelfOrderPairingRow[] => {
  const random = createRandom(seed);
  const randomInt = (max: number): number => Math.floor(random() * max);
  const rows: SelfOrderPairingRow[] = [];
  for (let index = 0; index < count; index += 1) {
    const baseName = productNames[randomInt(productNames.length)];
    const isDeduction = random() < deductionRate;
    const productName = isDeduction
      ? `${baseName.replace(/（[^（）]*）$/, '')}${suffixes[1]}`
      : `${baseName}${suffixes[0]}`;
    const orderId =
      allowMissingOrderId && random() < 0.25 ? null : 1 + randomInt(4);
    const priceMode = randomInt(4);
    const numericPrice = randomInt(5) * 500;
    const salePrice =
      priceMode === 0
        ? numericPrice
        : priceMode === 1
          ? new Prisma.Decimal(numericPrice)
          : priceMode === 2
            ? String(numericPrice)
            : numericPrice;
    const profitMode = randomInt(5);
    const numericProfit = randomInt(5) * 100;
    const profit =
      profitMode === 0
        ? undefined
        : profitMode === 1
          ? null
          : profitMode === 2
            ? new Prisma.Decimal(numericProfit)
            : profitMode === 3
              ? String(numericProfit)
              : numericProfit;
    rows.push({
      productName,
      salePrice,
      profit,
      quantity: 1 + randomInt(3),
      ...(orderId === null ? {} : { orderId }),
    });
  }
  return rows;
};

describe('resolveSelfOrderPairing 差分验证', () => {
  it('空数组、纯抵扣、无抵扣', () => {
    expectEquivalent([]);
    expectEquivalent([
      { productName: '可乐 · 自助下单抵扣', salePrice: 100, quantity: 1 },
    ]);
    expectEquivalent([
      { productName: '可乐', salePrice: 100, quantity: 1 },
      { productName: '雪碧', salePrice: 200, quantity: 2 },
    ]);
  });

  it('同订单一对一、多对多与部分匹配失败', () => {
    expectEquivalent([
      {
        productName: '可乐',
        salePrice: 1200,
        quantity: 2,
        profit: 400,
        orderId: 1,
      },
      {
        productName: '可乐 · 自助下单抵扣',
        salePrice: 1200,
        quantity: 2,
        profit: 400,
        orderId: 1,
      },
    ]);
    expectEquivalent([
      {
        productName: '可乐',
        salePrice: 1200,
        quantity: 1,
        profit: 100,
        orderId: 1,
      },
      {
        productName: '可乐',
        salePrice: 1200,
        quantity: 1,
        profit: 100,
        orderId: 1,
      },
      {
        productName: '可乐 · 自助下单抵扣',
        salePrice: 1200,
        quantity: 1,
        profit: 100,
        orderId: 1,
      },
      {
        productName: '可乐 · 自助下单抵扣',
        salePrice: 1200,
        quantity: 1,
        profit: 100,
        orderId: 1,
      },
      {
        productName: '可乐 · 自助下单抵扣',
        salePrice: 1200,
        quantity: 1,
        profit: 100,
        orderId: 1,
      },
    ]);
    // 金额不匹配时无法配对（部分配对失败）
    expectEquivalent([
      {
        productName: '可乐',
        salePrice: 1500,
        quantity: 1,
        profit: 100,
        orderId: 1,
      },
      {
        productName: '可乐 · 自助下单抵扣',
        salePrice: 1200,
        quantity: 1,
        profit: 100,
        orderId: 1,
      },
    ]);
  });

  it('跨订单同名同价不互配；同名同价不同利润优先精确匹配', () => {
    expectEquivalent([
      {
        productName: '可乐',
        salePrice: 1000,
        quantity: 1,
        profit: 200,
        orderId: 1,
      },
      {
        productName: '可乐',
        salePrice: 1000,
        quantity: 1,
        profit: 500,
        orderId: 2,
      },
      {
        productName: '可乐 · 自助下单抵扣',
        salePrice: 1000,
        quantity: 1,
        profit: 500,
        orderId: 2,
      },
    ]);
    expectEquivalent([
      {
        productName: '可乐',
        salePrice: 1000,
        quantity: 1,
        profit: 111,
        orderId: 1,
      },
      {
        productName: '可乐',
        salePrice: 1000,
        quantity: 1,
        profit: 500,
        orderId: 1,
      },
      {
        productName: '可乐',
        salePrice: 1000,
        quantity: 1,
        profit: 333,
        orderId: 1,
      },
      {
        productName: '可乐 · 自助下单抵扣',
        salePrice: 1000,
        quantity: 1,
        profit: 500,
        orderId: 1,
      },
      // 精确利润候选已用尽后回退到首个金额匹配候选
      {
        productName: '可乐 · 自助下单抵扣',
        salePrice: 1000,
        quantity: 1,
        profit: 500,
        orderId: 1,
      },
    ]);
  });

  it('规格后缀兼容、历史负数金额与缺失/混合 orderId', () => {
    expectEquivalent([
      {
        productName: '可乐（大杯）',
        salePrice: 1200,
        quantity: 2,
        profit: 300,
        orderId: 1,
      },
      {
        productName: '可乐 · 自助下单抵扣',
        salePrice: -1200,
        quantity: 2,
        profit: -300,
        orderId: 1,
      },
    ]);
    // 双方都缺 orderId：退化为单订单语义（可互配）
    expectEquivalent([
      { productName: '可乐', salePrice: 1000, quantity: 1, profit: 200 },
      {
        productName: '可乐 · 自助下单抵扣',
        salePrice: 1000,
        quantity: 1,
        profit: 200,
      },
    ]);
    // 混合存在/缺失 orderId：缺失方与任意订单兼容
    expectEquivalent([
      {
        productName: '可乐',
        salePrice: 1000,
        quantity: 1,
        profit: 200,
        orderId: 1,
      },
      { productName: '可乐', salePrice: 1000, quantity: 1, profit: 200 },
      {
        productName: '可乐 · 自助下单抵扣',
        salePrice: 1000,
        quantity: 1,
        profit: 200,
        orderId: 2,
      },
      {
        productName: '可乐 · 自助下单抵扣',
        salePrice: 1000,
        quantity: 1,
        profit: 200,
      },
    ]);
    // 抵扣有 orderId、候选全部缺失 orderId
    expectEquivalent([
      { productName: '可乐', salePrice: 1000, quantity: 1, profit: 200 },
      {
        productName: '可乐 · 自助下单抵扣',
        salePrice: 1000,
        quantity: 1,
        profit: 200,
        orderId: 9,
      },
    ]);
  });

  it('Decimal / number / string 金额表示与 profit 缺失兜底', () => {
    expectEquivalent([
      {
        productName: '可乐',
        salePrice: new Prisma.Decimal(1000),
        profit: undefined,
        quantity: 2,
        orderId: 3,
      },
      {
        productName: '可乐 · 自助下单抵扣',
        salePrice: '500',
        profit: new Prisma.Decimal(999),
        quantity: 2,
        orderId: 3,
      },
    ]);
    expectEquivalent([
      {
        productName: '可乐',
        salePrice: 1000,
        profit: 200,
        quantity: 1,
        orderId: 1,
      },
      {
        productName: '可乐 · 自助下单抵扣',
        salePrice: new Prisma.Decimal(-1000),
        profit: undefined,
        quantity: 1,
        orderId: 1,
      },
    ]);
  });

  it('超 10000 行、超大单订单、高抵扣比例场景与参考实现一致', () => {
    expectEquivalent(buildRandomRows(11, 10500, 0.02, false));
    const singleOrder = buildRandomRows(12, 2000, 0.3, false).map((row) => ({
      ...row,
      orderId: 1,
    }));
    expectEquivalent(singleOrder);
    expectEquivalent(buildRandomRows(13, 900, 0.5, true));
  });

  it('100 组固定种子随机数据全量差分（含 getOrderId 读取器路径）', () => {
    for (let seed = 1; seed <= 100; seed += 1) {
      const count = 5 + (seed % 80);
      const deductionRate = ((seed % 5) + 1) / 10;
      const rows = buildRandomRows(
        seed * 97,
        count,
        deductionRate,
        seed % 2 === 0,
      );
      expectEquivalent(rows);

      // 模拟利润明细调用方：行对象不带 orderId，通过读取器取订单号
      const rowsWithCarrier = rows.map((row) => ({
        ...row,
        carriedOrderId: row.orderId,
      }));
      expectEquivalent(rowsWithCarrier, (row) => row.carriedOrderId);
    }
  });
});
