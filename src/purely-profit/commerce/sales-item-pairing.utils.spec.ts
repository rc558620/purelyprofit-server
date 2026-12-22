import { resolveSelfOrderPairing } from './sales-item-pairing.utils';

describe('resolveSelfOrderPairing', () => {
  it('同名手动加购与自助已付并存时，只配对金额相等的自助正向行', () => {
    const result = resolveSelfOrderPairing([
      {
        productName: '百威啤酒',
        salePrice: 1200,
        profit: 400,
        quantity: 3,
      },
      {
        productName: '百威啤酒',
        salePrice: 1200,
        profit: 400,
        quantity: 2,
      },
      {
        productName: '百威啤酒 · 自助下单抵扣',
        salePrice: 2400,
        profit: 800,
        quantity: 1,
      },
      {
        productName: '欢聚套餐（团购套餐）',
        salePrice: 19800,
        profit: 3800,
        quantity: 1,
      },
    ]);

    expect(Array.from(result.deductionIndexes)).toEqual([2]);
    expect(Array.from(result.pairedPositiveIndexes)).toEqual([1]);
  });

  it('跨订单同名同金额不互配；历史负数抵扣行也能按绝对值配对', () => {
    const result = resolveSelfOrderPairing([
      {
        productName: '可乐',
        salePrice: 2400,
        profit: 800,
        quantity: 1,
        orderId: 1,
      },
      {
        productName: '可乐 · 自助下单抵扣',
        salePrice: -2400,
        profit: -800,
        quantity: 1,
        orderId: 2,
      },
      {
        productName: '可乐',
        salePrice: 2400,
        profit: 800,
        quantity: 1,
        orderId: 2,
      },
    ]);

    expect(Array.from(result.pairedPositiveIndexes)).toEqual([2]);
    expect(Array.from(result.deductionIndexes)).toEqual([1]);
  });

  it('规格正向行按括号后缀兼容匹配；未找到正向行时仅标记抵扣行', () => {
    const matched = resolveSelfOrderPairing([
      {
        productName: '可乐（大杯）',
        salePrice: 1200,
        profit: 300,
        quantity: 2,
      },
      {
        productName: '可乐 · 自助下单抵扣',
        salePrice: 2400,
        profit: 600,
        quantity: 1,
      },
    ]);
    expect(Array.from(matched.pairedPositiveIndexes)).toEqual([0]);

    const unmatched = resolveSelfOrderPairing([
      {
        productName: '可乐 · 自助下单抵扣',
        salePrice: 2400,
        quantity: 1,
      },
    ]);
    expect(Array.from(unmatched.pairedPositiveIndexes)).toEqual([]);
    expect(Array.from(unmatched.deductionIndexes)).toEqual([0]);
  });
});
