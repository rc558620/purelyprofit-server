import { ConflictException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type { PrismaService } from '../../../prisma/prisma.service';
import { CommissionCoreService } from '../commission/commission-core.service';
import { SpaceSessionSaleOrderService } from './space-session-sale-order.service';
import { SpaceSessionSettlementService } from './space-session-settlement.service';
import { buildCommissionServicesMapFromRows } from './space-session-settlement-commission.shared';
import { prepareSettlementInTransaction } from './space-session-settlement-prepare.shared';
import {
  createSalesOrderResponse,
  createSettleSpaceSessionParams,
  createSpaceTestUser,
  createSpaceTransactionClient,
  mockSettlementTxReads,
} from './space-session.spec-helpers';
import type { SettleSpaceSessionParams } from './space-session-settlement.types';

const createHarness = () => {
  const transactionClient = createSpaceTransactionClient();
  const prismaService = {
    $transaction: jest.fn(async (cb: (tx: unknown) => Promise<unknown>) =>
      cb(transactionClient),
    ),
    product: { findMany: jest.fn().mockResolvedValue([]) },
    staff: { findUnique: jest.fn().mockResolvedValue(null) },
    clubVoucherOrder: { findFirst: jest.fn() },
    selfOrder: {
      count: jest.fn().mockResolvedValue(0),
      findMany: jest.fn().mockResolvedValue([]),
    },
  };
  const salesRecordService = {
    create: jest.fn().mockResolvedValue({
      ...createSalesOrderResponse(),
      totalRevenue: 20,
    }),
  };
  const cacheInvalidatorService = {
    invalidateSalesDerived: jest.fn().mockResolvedValue(undefined),
    invalidateSpacesReadCaches: jest.fn().mockResolvedValue(undefined),
  };
  const redisClient = {
    set: jest.fn().mockResolvedValue('OK'),
    eval: jest.fn().mockResolvedValue(1),
  };
  const redisService = {
    getClient: () => redisClient,
    del: jest.fn().mockResolvedValue(undefined),
  };
  const reservationsStateService = {
    cancelMatchedReservationAfterCheckout: jest.fn().mockResolvedValue(null),
    resolveReservationBackStatus: jest.fn().mockResolvedValue('idle'),
  };
  const marketingConsumptionLinkService = {
    linkSpaceSettlementConsumption: jest.fn().mockResolvedValue(undefined),
    invalidateMarketingDerived: jest.fn().mockResolvedValue(undefined),
  };
  const commissionCoreService = {
    createSettledRecords: jest.fn().mockResolvedValue(undefined),
  };
  const careRecordWriterService = {
    writeAfterSettlement: jest.fn().mockResolvedValue({ status: 'created' }),
  };
  const realtimeService = { publishSpaceSessionSettled: jest.fn() };
  const service = new SpaceSessionSettlementService(
    prismaService as unknown as PrismaService,
    new SpaceSessionSaleOrderService(salesRecordService as never),
    cacheInvalidatorService as never,
    redisService as never,
    reservationsStateService as never,
    marketingConsumptionLinkService as never,
    commissionCoreService as never,
    careRecordWriterService as never,
    realtimeService as never,
  );
  return {
    service,
    transactionClient,
    prismaService,
    salesRecordService,
    cacheInvalidatorService,
    redisClient,
    reservationsStateService,
    marketingConsumptionLinkService,
    careRecordWriterService,
    realtimeService,
  };
};

const extractRawSqlText = (args: unknown[]): string => {
  const first = args[0];
  if (Array.isArray(first)) return first.join(' ');
  if (
    typeof first === 'object' &&
    first !== null &&
    'strings' in first &&
    Array.isArray((first as { strings?: unknown }).strings)
  ) {
    return (first as { strings: string[] }).strings.join(' ');
  }
  return typeof first === 'string' ? first : '';
};

describe('空间结算长事务瘦身：资金安全与新增分支', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('FOR UPDATE 锁顺序保持 space_sessions → spaces，且消除重复 findUnique / 深 include 回查', async () => {
    const params = createSettleSpaceSessionParams();
    const tx = createSpaceTransactionClient();
    mockSettlementTxReads(tx, params.session);
    const lockOrder: string[] = [];
    tx.$queryRaw.mockImplementation((...args: unknown[]) => {
      const sql = extractRawSqlText(args);
      if (sql.includes('FOR UPDATE')) lockOrder.push(sql);
      return Promise.resolve([
        sql.includes('space_sessions')
          ? {
              status: 'active',
              updatedAt: params.session.updatedAt,
              startTime: params.session.startTime,
            }
          : { id: params.session.spaceId, enableDirtyRoom: true },
      ]);
    });

    await prepareSettlementInTransaction(tx as never, params);

    expect(lockOrder).toHaveLength(2);
    expect(lockOrder[0]).toContain('FROM space_sessions');
    expect(lockOrder[1]).toContain('FROM spaces');
    expect(lockOrder[1]).toContain('FOR UPDATE OF s');
    expect(tx.spaceSession.findUnique).not.toHaveBeenCalled();
    expect(tx.space.findUnique).not.toHaveBeenCalled();
    expect(tx.spaceSessionItem.findMany).not.toHaveBeenCalled();
    expect(tx.spaceSessionRenewRecord.findMany).not.toHaveBeenCalled();
  });

  it('条件回写 status=active 命中 0 行：抛 409，且不执行预约取消/状态推导/事务后副作用并释放 Redis 锁', async () => {
    const h = createHarness();
    const params = createSettleSpaceSessionParams();
    mockSettlementTxReads(h.transactionClient, params.session);
    h.transactionClient.spaceSession.updateMany.mockResolvedValue({ count: 0 });

    await expect(
      h.service.settleSession(createSpaceTestUser(), params),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(h.salesRecordService.create).toHaveBeenCalledTimes(1);
    expect(
      h.reservationsStateService.cancelMatchedReservationAfterCheckout,
    ).not.toHaveBeenCalled();
    expect(
      h.reservationsStateService.resolveReservationBackStatus,
    ).not.toHaveBeenCalled();
    expect(
      h.careRecordWriterService.writeAfterSettlement,
    ).not.toHaveBeenCalled();
    expect(
      h.cacheInvalidatorService.invalidateSalesDerived,
    ).not.toHaveBeenCalled();
    expect(h.realtimeService.publishSpaceSessionSettled).not.toHaveBeenCalled();
    // Redis 锁在 finally 中通过 Lua CAS 释放
    expect(h.redisClient.eval).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['会话已被并发结算为 settled', { status: 'settled' }],
    ['会话 updatedAt 在预读后发生漂移', { updatedAt: new Date(2030, 0, 1) }],
  ])(
    '事务内复核拒绝：%s 时不创建销售单、不删除明细、不产生副作用',
    async (_label, override) => {
      const h = createHarness();
      const params = createSettleSpaceSessionParams();
      mockSettlementTxReads(h.transactionClient, params.session, {
        latestSession: override,
      });

      await expect(
        h.service.settleSession(createSpaceTestUser(), params),
      ).rejects.toBeInstanceOf(ConflictException);
      expect(h.salesRecordService.create).not.toHaveBeenCalled();
      expect(
        h.transactionClient.spaceSessionItem.deleteMany,
      ).not.toHaveBeenCalled();
      expect(
        h.transactionClient.spaceSession.updateMany,
      ).not.toHaveBeenCalled();
      expect(
        h.careRecordWriterService.writeAfterSettlement,
      ).not.toHaveBeenCalled();
      expect(h.redisClient.eval).toHaveBeenCalledTimes(1);
    },
  );

  it('合并 SQL 读出的提成配置经纯函数组装后与原 buildServicesMap 结果完全一致', async () => {
    const rows = [
      {
        id: 2,
        storeId: 18,
        name: '按摩',
        defaultCommission: 1200,
        enabled: true,
        sortOrder: 2,
        overrides: [{ technicianId: 8, commission: 1800 }],
        deletedAt: null,
      },
      {
        id: 1,
        storeId: 18,
        name: '已停用服务',
        defaultCommission: 500,
        enabled: false,
        sortOrder: 1,
        overrides: null,
        deletedAt: new Date('2026-06-01T00:00:00Z'),
      },
    ];
    const core = new CommissionCoreService({} as never);
    const fromRows = buildCommissionServicesMapFromRows(rows);
    const fromDb = await core.buildServicesMap(
      {
        commissionService: { findMany: jest.fn().mockResolvedValue(rows) },
      } as unknown as Prisma.TransactionClient,
      18,
    );

    expect(fromRows.defaultByServiceId).toEqual(fromDb.defaultByServiceId);
    expect(fromRows.nameByServiceId).toEqual(fromDb.nameByServiceId);
    expect(fromRows.openableServiceIds).toEqual(fromDb.openableServiceIds);
    expect(fromRows.overridesByServiceId).toEqual(fromDb.overridesByServiceId);
    expect(fromRows.openableServiceIds.has(2)).toBe(true);
    expect(fromRows.openableServiceIds.has(1)).toBe(false);
  });
});

describe('prepareSettlementInTransaction 参数快照不变式', () => {
  it('参数类型契约保持 SettleSpaceSessionParams', () => {
    const p: SettleSpaceSessionParams = createSettleSpaceSessionParams();
    expect(p.settlement.totalAmount).toBeGreaterThanOrEqual(0);
  });
});
