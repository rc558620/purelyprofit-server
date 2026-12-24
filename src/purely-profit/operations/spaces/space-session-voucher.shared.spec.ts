// 团购券读取/开台校验回归：过期与退款占位必须在读取阶段就拦住，不能只依赖状态翻转
import {
  assertOrdinaryVoucherBillingConfirmed,
  assertVoucherReadable,
  bindVoucherOnOpen,
  VOUCHER_CATERING_SCAN_ONLY_MESSAGE,
  VOUCHER_EXPIRED_MESSAGE,
  VOUCHER_REFUNDING_MESSAGE,
} from './space-session-voucher.shared';

const HOUR = 60 * 60 * 1000;

function buildStore(order: Record<string, unknown>): {
  clubVoucherOrder: {
    findFirst: jest.Mock;
    updateMany: jest.Mock;
  };
} {
  return {
    clubVoucherOrder: {
      findFirst: jest.fn().mockResolvedValue(order),
      updateMany: jest.fn(),
    },
  };
}

function buildOrder(
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    id: 1,
    customerId: null,
    voucherCode: 'VC-1',
    platform: 'purely-club',
    productId: 10,
    productName: '团购套餐',
    personCount: null,
    guestName: null,
    guestPhone: null,
    guestType: 'member',
    paidAmountFen: 9900,
    status: 'pending',
    usedSessionId: null,
    quantity: 1,
    expiresAt: new Date(Date.now() + HOUR),
    refundNo: null,
    ...overrides,
  };
}

describe('assertOrdinaryVoucherBillingConfirmed', () => {
  const convertedOrder = (overrides: Record<string, unknown> = {}) => ({
    usage: 'space',
    status: 'pending',
    expiresAt: new Date(Date.now() + HOUR),
    refundNo: null,
    usedSessionId: null,
    usedScanOrderId: null,
    packageVersionId: null,
    packageVersion: null,
    billingModeSnapshot: null,
    product: { usage: 'space', packageVersion: 2 },
    ...overrides,
  });

  it('商品已转套餐且旧券无计费快照时，未人工确认拒绝开台', async () => {
    const store = {
      clubVoucherOrder: {
        findFirst: jest.fn().mockResolvedValue(convertedOrder()),
      },
    };

    await expect(
      assertOrdinaryVoucherBillingConfirmed(store as never, {
        storeId: 1,
        voucherCode: 'VC-1',
      }),
    ).rejects.toThrow(
      '该旧团购券缺少历史计费配置，请人工确认开台计费方式后再开台',
    );
    await expect(
      assertOrdinaryVoucherBillingConfirmed(store as never, {
        storeId: 1,
        voucherCode: 'VC-1',
        billingConfigConfirmed: true,
      }),
    ).resolves.toBeUndefined();
  });

  it('有计费快照、未转套餐或已过期券不要求人工确认', async () => {
    for (const order of [
      convertedOrder({
        billingModeSnapshot: 'timed',
        hourlyRateSnapshot: 6000,
      }),
      convertedOrder({ product: { usage: 'space', packageVersion: 0 } }),
      convertedOrder({ status: 'expired' }),
      convertedOrder({ expiresAt: new Date(Date.now() - HOUR) }),
    ]) {
      const store = {
        clubVoucherOrder: {
          findFirst: jest.fn().mockResolvedValue(order),
        },
      };
      await expect(
        assertOrdinaryVoucherBillingConfirmed(store as never, {
          storeId: 1,
          voucherCode: 'VC-1',
        }),
      ).resolves.toBeUndefined();
    }
  });
});

describe('assertVoucherReadable', () => {
  it('有效期已过但状态仍为 pending（未被惰性翻转）时，读取即拒绝', async () => {
    const store = buildStore(
      buildOrder({ expiresAt: new Date(Date.now() - HOUR) }),
    );

    await expect(
      assertVoucherReadable(store as never, 'VC-1', 1),
    ).rejects.toThrow(VOUCHER_EXPIRED_MESSAGE);
  });

  it('退款占位（refundNo 非空）期间禁止读取与开台', async () => {
    const store = buildStore(buildOrder({ refundNo: 'RFVC-1' }));

    await expect(
      assertVoucherReadable(store as never, 'VC-1', 1),
    ).rejects.toThrow(VOUCHER_REFUNDING_MESSAGE);
  });

  it('未过期且未占位的 pending 券可正常读取', async () => {
    const store = buildStore(buildOrder());

    await expect(
      assertVoucherReadable(store as never, 'VC-1', 1),
    ).resolves.toMatchObject({ id: 1, status: 'pending' });
  });

  it('餐饮固定套餐券禁止空间读券与开台绑定，必须走扫码点餐录入核销', async () => {
    const store = buildStore(
      buildOrder({ usage: 'scan_ordering', usedScanOrderId: null }),
    );

    await expect(
      assertVoucherReadable(store as never, 'VC-1', 1),
    ).rejects.toThrow(VOUCHER_CATERING_SCAN_ONLY_MESSAGE);
    await expect(
      bindVoucherOnOpen(store as never, {
        voucherCode: 'VC-1',
        voucherPlatform: 'chunlibao',
        storeId: 1,
        sessionId: 9,
      }),
    ).rejects.toThrow(VOUCHER_CATERING_SCAN_ONLY_MESSAGE);
    expect(store.clubVoucherOrder.updateMany).not.toHaveBeenCalled();
  });

  it('空间开台绑定条件同时带 usage=space 与 usedScanOrderId=null，防止误绑餐饮绑定券', async () => {
    const store = buildStore(buildOrder());
    store.clubVoucherOrder.updateMany.mockResolvedValue({ count: 1 });

    const result = await bindVoucherOnOpen(store as never, {
      voucherCode: 'VC-1',
      voucherPlatform: 'chunlibao',
      storeId: 1,
      sessionId: 9,
    });

    expect(result).toMatchObject({ bound: true, orderNo: undefined });
    expect(store.clubVoucherOrder.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          id: 1,
          usage: 'space',
          usedSessionId: null,
          usedScanOrderId: null,
          refundNo: null,
        }),
      }),
    );
  });
});
