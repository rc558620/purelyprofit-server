// 团购券读取/开台校验回归：过期与退款占位必须在读取阶段就拦住，不能只依赖状态翻转
import {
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
