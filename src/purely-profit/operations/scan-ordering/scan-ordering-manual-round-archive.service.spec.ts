// 纯手工录入轮次自动归档服务单元测试
import { ConfigService } from '@nestjs/config';
import { Test, TestingModule } from '@nestjs/testing';
import { PrismaService } from '../../../prisma/prisma.service';
import { ScanOrderingManualRoundArchiveService } from './scan-ordering-manual-round-archive.service';

describe('ScanOrderingManualRoundArchiveService', () => {
  let service: ScanOrderingManualRoundArchiveService;

  const transaction = {
    scanOrders: {
      findMany: jest.fn(),
      updateMany: jest.fn(),
      count: jest.fn(),
    },
    scanOrderingSession: { count: jest.fn() },
    scanOrderStatusHistory: { createMany: jest.fn() },
    scanOrderingTable: { updateMany: jest.fn() },
  };
  const prisma = {
    scanOrders: { groupBy: jest.fn() },
    $transaction: jest.fn(),
  };

  beforeEach(async () => {
    jest.clearAllMocks();
    prisma.$transaction.mockImplementation(
      async (callback: (tx: typeof transaction) => Promise<unknown>) =>
        callback(transaction),
    );
    prisma.scanOrders.groupBy.mockResolvedValue([{ storeId: 37, tableId: 42 }]);
    transaction.scanOrders.count.mockResolvedValue(0);
    transaction.scanOrderingSession.count.mockResolvedValue(0);
    transaction.scanOrders.findMany.mockResolvedValue([
      {
        id: 1068,
        createdAt: new Date('2026-08-20T04:10:50Z'), // 北京 12:10
        servedAt: new Date('2026-08-20T04:13:20Z'),
      },
    ]);
    transaction.scanOrders.updateMany.mockResolvedValue({ count: 1 });
    transaction.scanOrderStatusHistory.createMany.mockResolvedValue({
      count: 1,
    });
    transaction.scanOrderingTable.updateMany.mockResolvedValue({ count: 1 });

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        ScanOrderingManualRoundArchiveService,
        { provide: PrismaService, useValue: prisma },
        { provide: ConfigService, useValue: { get: () => undefined } },
      ],
    }).compile();
    service = module.get(ScanOrderingManualRoundArchiveService);
  });

  it('纯录入轮次日间空闲超过 2 小时：自动完成 served 录入单并释放桌台', async () => {
    const count = await service.archiveEligibleManualRounds(
      new Date('2026-08-20T07:00:00Z'),
    );

    expect(count).toBe(1);
    expect(transaction.scanOrders.updateMany).toHaveBeenCalledWith({
      where: {
        storeId: 37,
        tableId: 42,
        manualEntry: true,
        deletedAt: null,
        status: 'served',
      },
      data: { status: 'completed', completedAt: expect.any(Date) },
    });
    expect(transaction.scanOrderStatusHistory.createMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: [
          expect.objectContaining({
            orderId: 1068,
            fromStatus: 'served',
            toStatus: 'completed',
            operatorType: 'system',
          }),
        ],
      }),
    );
    expect(transaction.scanOrderingTable.updateMany).toHaveBeenCalledWith({
      where: { id: 42, storeId: 37, status: { not: 'disabled' } },
      data: { status: 'empty', version: { increment: 1 } },
    });
  });

  it('出餐后仍不足 2 小时：不归档', async () => {
    const count = await service.archiveEligibleManualRounds(
      new Date('2026-08-20T05:30:00Z'), // 北京 13:30
    );

    expect(count).toBe(0);
    expect(transaction.scanOrders.updateMany).not.toHaveBeenCalled();
  });

  it('夜间窗口：22:10 首单需等到次日 04:10 之后才归档', async () => {
    transaction.scanOrders.findMany.mockResolvedValue([
      {
        id: 1068,
        createdAt: new Date('2026-08-19T14:10:50Z'), // 北京 22:10:50
        servedAt: new Date('2026-08-19T14:13:20Z'),
      },
    ]);

    const before = await service.archiveEligibleManualRounds(
      new Date('2026-08-19T19:00:00Z'), // 北京次日 03:00
    );
    expect(before).toBe(0);
    expect(transaction.scanOrders.updateMany).not.toHaveBeenCalled();

    const after = await service.archiveEligibleManualRounds(
      new Date('2026-08-19T21:00:00Z'), // 北京次日 05:00
    );
    expect(after).toBe(1);
    expect(transaction.scanOrders.updateMany).toHaveBeenCalled();
  });

  it('同桌存在未出餐手工录入单：不归档', async () => {
    transaction.scanOrders.count.mockResolvedValue(1);

    const count = await service.archiveEligibleManualRounds(
      new Date('2026-08-20T07:00:00Z'),
    );

    expect(count).toBe(0);
    expect(transaction.scanOrders.updateMany).not.toHaveBeenCalled();
  });

  it('同桌仍有有效扫码会话：不提前清桌', async () => {
    transaction.scanOrderingSession.count.mockResolvedValue(1);

    const count = await service.archiveEligibleManualRounds(
      new Date('2026-08-20T07:00:00Z'),
    );

    expect(count).toBe(0);
    expect(transaction.scanOrders.updateMany).not.toHaveBeenCalled();
  });

  it('没有已出餐手工录入单：不开启事务', async () => {
    prisma.scanOrders.groupBy.mockResolvedValue([]);

    const count = await service.archiveEligibleManualRounds(
      new Date('2026-08-20T07:00:00Z'),
    );

    expect(count).toBe(0);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });
});
