// 购卡落账闸门：状态抢占、重复支付识别与事务内限购复核
import { ConflictException } from '@nestjs/common';
import { CLUB_CARD_ERROR_CODE } from './club-cards.errors';
import { ClubCardSettlementService } from './club-card-settlement.service';

const ORDER_ROW = {
  id: 900,
  planId: 7,
  customerId: 55,
  storeId: 11,
  kind: 'times',
  quantity: 1,
  unitAmount: 19900,
  amount: 19900,
  orderNo: 'MC900',
  planNameSnapshot: '十次卡',
  clubUserId: null,
};

const createService = (options?: {
  claimedCount?: number;
  currentStatus?: string;
  currentTransactionId?: string | null;
  planLimit?: number | null;
  ownedCards?: number;
}) => {
  const claimedCount = options?.claimedCount ?? 0;
  const planLimit = options?.planLimit ?? null;
  let orderReadCount = 0;
  const tx = {
    $queryRaw: jest.fn().mockResolvedValue([{ id: 7 }]),
    memberCardOrder: {
      findUnique: jest.fn().mockImplementation(() => {
        orderReadCount += 1;
        return Promise.resolve(
          orderReadCount === 1
            ? ORDER_ROW
            : {
                status: options?.currentStatus ?? 'paid',
                transactionId:
                  options && 'currentTransactionId' in options
                    ? options.currentTransactionId
                    : 'tx-1',
                cards: [{ id: 501 }],
              },
        );
      }),
      updateMany: jest.fn().mockResolvedValue({ count: claimedCount }),
      update: jest.fn(),
    },
    memberCardPlan: {
      findUnique: jest
        .fn()
        .mockResolvedValueOnce({
          validDays: 30,
          totalTimes: 10,
          purchaseLimit: planLimit,
        })
        .mockResolvedValue({ purchaseLimit: planLimit }),
    },
    memberCard: {
      count: jest.fn().mockResolvedValue(options?.ownedCards ?? 0),
      createManyAndReturn: jest.fn(),
    },
    memberCardTransaction: { createMany: jest.fn() },
  };
  const prisma = {
    $transaction: jest
      .fn()
      .mockImplementation((cb: (client: unknown) => Promise<unknown>) =>
        cb(tx),
      ),
    memberCardOrder: {
      findUnique: jest.fn().mockResolvedValue({ orderNo: 'MC900' }),
    },
  };
  const cacheInvalidator = {
    invalidateMarketingCustomerDerived: jest.fn().mockResolvedValue(undefined),
  };
  const alertService = { send: jest.fn().mockResolvedValue(undefined) };
  const service = new ClubCardSettlementService(
    prisma as never,
    cacheInvalidator as never,
    alertService as never,
  );
  return { service, tx, alertService };
};

describe('ClubCardSettlementService 抢占状态口径', () => {
  it('微信落账抢占条件允许 unpaid 与 closed', async () => {
    const { service, tx } = createService();

    await service.settlePaidOrder(900, 19900, { transactionId: 'tx-1' });

    expect(tx.memberCardOrder.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 900, status: { in: ['unpaid', 'closed'] } },
      }),
    );
  });

  it('余额支付落账仍只允许 status=unpaid', async () => {
    const { service, tx } = createService();

    await service.settlePaidOrderByBalance(900);

    expect(tx.memberCardOrder.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 900, status: 'unpaid' } }),
    );
  });
});

describe('ClubCardSettlementService 重复支付识别', () => {
  it('已 paid 订单收到同一 transactionId 重投：幂等成功，不告警', async () => {
    const { service, alertService } = createService({
      currentTransactionId: 'tx-1',
    });

    const outcome = await service.settlePaidOrder(900, 19900, {
      transactionId: 'tx-1',
    });

    expect(outcome.settled).toBe(false);
    expect(alertService.send).not.toHaveBeenCalled();
  });

  it('已 paid 订单收到不同 transactionId（两个微信单都被付）：幂等不重复发卡并告警人工退款', async () => {
    const { service, alertService } = createService({
      currentTransactionId: 'tx-1',
    });

    const outcome = await service.settlePaidOrder(900, 19900, {
      transactionId: 'tx-2',
    });

    expect(outcome.settled).toBe(false);
    expect(alertService.send).toHaveBeenCalledTimes(1);
    expect(alertService.send).toHaveBeenCalledWith(
      expect.objectContaining({
        level: 'error',
        title: '购卡订单重复支付，需人工退款',
        suppressKey: 'card-duplicate-paid:MC900:tx-2',
      }),
    );
    const content = alertService.send.mock.calls[0][0].content as string;
    expect(content).toContain('tx-1');
    expect(content).toContain('tx-2');
  });

  it('重复支付告警通道抛错不影响幂等返回', async () => {
    const { service, alertService } = createService({
      currentTransactionId: 'tx-1',
    });
    alertService.send.mockRejectedValueOnce(new Error('alert down'));

    await expect(
      service.settlePaidOrder(900, 19900, { transactionId: 'tx-2' }),
    ).resolves.toMatchObject({ settled: false });
  });
});

describe('ClubCardSettlementService 事务内限购复核', () => {
  it('锁卡模板行后计数超限：抛限购业务码、不发卡，微信链路触发人工退款告警', async () => {
    const { service, tx, alertService } = createService({
      claimedCount: 1,
      planLimit: 1,
      ownedCards: 1,
    });

    await expect(
      service.settlePaidOrder(900, 19900, { transactionId: 'wx-paid-1' }),
    ).rejects.toMatchObject({
      response: { code: CLUB_CARD_ERROR_CODE.RULE_PURCHASE_LIMIT_EXCEEDED },
    });

    expect(tx.$queryRaw).toHaveBeenCalledTimes(1);
    expect(tx.memberCard.count).toHaveBeenCalledWith({
      where: {
        customerId: 55,
        planId: 7,
        status: { notIn: ['refunded', 'voided'] },
      },
    });
    expect(tx.memberCard.createManyAndReturn).not.toHaveBeenCalled();
    expect(alertService.send).toHaveBeenCalledWith(
      expect.objectContaining({
        title: '购卡订单超限购已扣款，需人工退款',
        suppressKey: 'card-limit-paid:MC900:wx-paid-1',
      }),
    );
  });

  it('余额支付超限：同样回滚抛限购错误，但余额未扣不发资金退款告警', async () => {
    const { service, tx, alertService } = createService({
      claimedCount: 1,
      planLimit: 1,
      ownedCards: 1,
    });

    await expect(service.settlePaidOrderByBalance(900)).rejects.toBeInstanceOf(
      ConflictException,
    );
    expect(tx.memberCard.createManyAndReturn).not.toHaveBeenCalled();
    expect(alertService.send).not.toHaveBeenCalled();
  });
});
