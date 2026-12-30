import { NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Prisma } from '@prisma/client';
import { Test, TestingModule } from '@nestjs/testing';
import type { AuthenticatedUser } from '../../purely-profit/auth/strategies/jwt.strategy';
import { PrismaService } from '../../prisma/prisma.service';
import { ClubStoreAccessService } from '../stores/club-store-access.service';
import { ClubCurrentStoreContextService } from '../stores/club-current-store-context.service';
import { ClubScanOrderingQrTokenService } from './club-scan-ordering-qr-token.service';
import { ClubScanOrderingSessionService } from './club-scan-ordering-session.service';
import { createScanSessionSerialized } from './club-scan-ordering-session-create.helper';

/** 建会话幂等（qrToken 一步直传）与并发串行化专项回归。 */
describe('ClubScanOrderingSessionService - 会话创建幂等与并发安全', () => {
  let service: ClubScanOrderingSessionService;

  const prismaService = {
    scanOrderingTable: { findFirst: jest.fn() },
    scanOrderingSession: {
      findFirst: jest.fn(),
      create: jest.fn(),
      updateMany: jest.fn(),
    },
    $transaction: jest.fn(),
  };

  const txExecuteRaw = jest.fn();
  const txMock = {
    scanOrderingSession: prismaService.scanOrderingSession,
    $executeRaw: txExecuteRaw,
  };

  const qrTokenService = {
    resolveVerifiedTableContext: jest.fn(),
  };

  const storeAccessService = { ensureStoreMembership: jest.fn() };
  const currentStoreContextService = { ensureCurrentStore: jest.fn() };

  const user = { id: 215 } as unknown as AuthenticatedUser;

  beforeEach(async () => {
    jest.clearAllMocks();
    prismaService.$transaction.mockImplementation(
      async (callback: (tx: typeof txMock) => Promise<unknown>) =>
        callback(txMock),
    );
    txExecuteRaw.mockResolvedValue(1);
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        ClubScanOrderingSessionService,
        { provide: PrismaService, useValue: prismaService },
        { provide: ClubScanOrderingQrTokenService, useValue: qrTokenService },
        { provide: ClubStoreAccessService, useValue: storeAccessService },
        {
          provide: ClubCurrentStoreContextService,
          useValue: currentStoreContextService,
        },
        { provide: ConfigService, useValue: { get: () => undefined } },
      ],
    }).compile();
    service = module.get(ClubScanOrderingSessionService);
  });

  const prepareEntry = (): void => {
    qrTokenService.resolveVerifiedTableContext.mockResolvedValue({
      storeId: 100,
      tableId: 1,
      store: { id: 100, businessMode: 'catering', memberCareEnabled: true },
      table: {
        id: 1,
        tableCode: 'T001',
        name: '1号桌',
        capacity: 4,
        status: 'empty',
        area: { name: '大厅' },
      },
    });
    prismaService.scanOrderingTable.findFirst.mockResolvedValue({
      id: 1,
      tableCode: 'T001',
      name: '1号桌',
      capacity: 4,
      status: 'empty',
      area: { name: '大厅' },
    });
    prismaService.scanOrderingSession.updateMany.mockResolvedValue({
      count: 0,
    });
    prismaService.scanOrderingSession.findFirst.mockResolvedValue(null);
    prismaService.scanOrderingSession.create.mockResolvedValue({
      id: 295,
      guestCount: 1,
      status: 'active',
      expiresAt: new Date(Date.now() + 3600_000),
      diningRoundId: '7f1c2f52-7a1f-4a1e-9f2a-3f0a1b2c3d4e',
    });
    storeAccessService.ensureStoreMembership.mockResolvedValue({
      isNewMember: false,
    });
    currentStoreContextService.ensureCurrentStore.mockResolvedValue(undefined);
  };

  it('桌码权威校验失败时直接拒绝，不建档、不切店、不写库', async () => {
    qrTokenService.resolveVerifiedTableContext.mockRejectedValue(
      new NotFoundException('桌码无效'),
    );

    await expect(
      service.createOrRestoreSession(user, { qrToken: 'invalid-qr' }),
    ).rejects.toThrow(NotFoundException);
    expect(storeAccessService.ensureStoreMembership).not.toHaveBeenCalled();
    expect(
      currentStoreContextService.ensureCurrentStore,
    ).not.toHaveBeenCalled();
    expect(prismaService.scanOrderingSession.create).not.toHaveBeenCalled();
  });

  it('会员建档失败时不切店、不创建会话（qrToken 无一次性凭据，可直接重试）', async () => {
    prepareEntry();
    storeAccessService.ensureStoreMembership.mockRejectedValue(
      new NotFoundException('门店不存在'),
    );

    await expect(
      service.createOrRestoreSession(user, { qrToken: 'direct-table-token' }),
    ).rejects.toThrow(NotFoundException);
    expect(
      currentStoreContextService.ensureCurrentStore,
    ).not.toHaveBeenCalled();
    expect(prismaService.scanOrderingSession.create).not.toHaveBeenCalled();
  });

  it('qrToken 直传按「桌码校验 → 会员建档 → 切当前门店 → 建会话」顺序执行', async () => {
    prepareEntry();

    await service.createOrRestoreSession(user, {
      qrToken: 'direct-table-token',
    });

    expect(
      qrTokenService.resolveVerifiedTableContext.mock.invocationCallOrder[0],
    ).toBeLessThan(
      storeAccessService.ensureStoreMembership.mock.invocationCallOrder[0],
    );
    expect(
      storeAccessService.ensureStoreMembership.mock.invocationCallOrder[0],
    ).toBeLessThan(
      currentStoreContextService.ensureCurrentStore.mock.invocationCallOrder[0],
    );
    expect(prismaService.scanOrderingSession.create).toHaveBeenCalledTimes(1);
    expect(txExecuteRaw).toHaveBeenCalledTimes(1);
  });

  it('P2002 唯一冲突时读回并发方已建会话返回，绝不二次 updateMany 杀掉它', async () => {
    prepareEntry();
    const concurrentSession = {
      id: 888,
      guestCount: 1,
      status: 'active',
      expiresAt: new Date(Date.now() + 3600_000),
      diningRoundId: '7f1c2f52-7a1f-4a1e-9f2a-3f0a1b2c3d4e',
    };
    prismaService.scanOrderingSession.findFirst
      .mockReset()
      .mockResolvedValueOnce(null) // 事务内 existingRound 查询
      .mockResolvedValueOnce(concurrentSession); // catch 内读回有效 active 会话
    prismaService.scanOrderingSession.create.mockRejectedValue(
      new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
        code: 'P2002',
        clientVersion: '7.8.0',
      }),
    );

    const result = await service.createOrRestoreSession(user, {
      qrToken: 'direct-table-token',
    });

    expect(result).toMatchObject({ id: 888 });
    // 只有事务内那一次关旧 updateMany（且已随事务回滚），catch 不得再 updateMany 杀并发会话
    expect(prismaService.scanOrderingSession.updateMany).toHaveBeenCalledTimes(
      1,
    );
    expect(prismaService.scanOrderingSession.create).toHaveBeenCalledTimes(1);
  });

  it('非 P2002 异常原样抛出且不读回旧会话冒充成功', async () => {
    prepareEntry();
    prismaService.scanOrderingSession.create.mockRejectedValue(
      new Error('database connection lost'),
    );

    await expect(
      service.createOrRestoreSession(user, { qrToken: 'direct-table-token' }),
    ).rejects.toThrow('database connection lost');
    expect(prismaService.scanOrderingSession.findFirst).toHaveBeenCalledTimes(
      1,
    );
  });

  it('咨询锁串行化下并发两次建会话互不报错且最终只留 1 个 active 会话', async () => {
    // 内存态模拟真实唯一索引 + 串行临界区：并发请求若不被锁串行化会撞出 P2002 或产生多 active
    type Row = {
      id: number;
      status: string;
      deletedAt: Date | null;
      lastActiveAt: Date;
      diningRoundId: string;
    };
    const rows: Row[] = [];
    let nextId = 1;
    // 简易信号量模拟 PostgreSQL pg_advisory_xact_lock 的互斥临界区
    let locked = false;
    const waiters: Array<() => void> = [];
    const acquireLock = async (): Promise<void> => {
      if (!locked) {
        locked = true;
        return;
      }
      await new Promise<void>((resolve) => waiters.push(resolve));
      locked = true;
    };
    const releaseLock = (): void => {
      locked = false;
      waiters.shift()?.();
    };

    const tx = {
      $executeRaw: jest.fn().mockResolvedValue(1),
      scanOrderingSession: {
        updateMany: jest.fn().mockImplementation(() => {
          rows.forEach((r) => {
            if (r.status === 'active' && !r.deletedAt) {
              r.status = 'left';
              r.deletedAt = new Date();
            }
          });
          return Promise.resolve({ count: 1 });
        }),
        findFirst: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockImplementation(
          ({
            data,
          }: {
            data: {
              expiresAt: Date;
              lastActiveAt: Date;
              diningRoundId: string;
            };
          }) => {
            const activeExists = rows.some(
              (r) => r.status === 'active' && !r.deletedAt,
            );
            if (activeExists) {
              return Promise.reject(
                new Prisma.PrismaClientKnownRequestError(
                  'Unique constraint failed',
                  { code: 'P2002', clientVersion: '7.8.0' },
                ),
              );
            }
            const row: Row = {
              id: nextId++,
              status: 'active',
              deletedAt: null,
              lastActiveAt: data.lastActiveAt,
              diningRoundId: data.diningRoundId,
            };
            rows.push(row);
            return Promise.resolve({
              ...row,
              guestCount: 1,
              expiresAt: data.expiresAt,
            });
          },
        ),
      },
    };
    const fakePrisma = {
      $transaction: async (cb: (t: typeof tx) => Promise<unknown>) => {
        await acquireLock();
        try {
          return await cb(tx);
        } finally {
          releaseLock();
        }
      },
      scanOrderingSession: {
        findFirst: jest
          .fn()
          .mockImplementation(() =>
            Promise.resolve(
              rows.find((r) => r.status === 'active' && !r.deletedAt) ?? null,
            ),
          ),
      },
    };

    const now = new Date();
    const results = await Promise.all([
      createScanSessionSerialized(fakePrisma as never, 14_400_000, {
        storeId: 100,
        tableId: 1,
        clubUserId: 215,
        guestCount: 1,
        expiresAt: new Date(now.getTime() + 14_400_000),
        now,
      }),
      createScanSessionSerialized(fakePrisma as never, 14_400_000, {
        storeId: 100,
        tableId: 1,
        clubUserId: 215,
        guestCount: 2,
        expiresAt: new Date(now.getTime() + 14_400_000),
        now,
      }),
    ]);

    expect(results.map((r) => r.id)).toEqual([1, 2]);
    expect(rows.filter((r) => r.status === 'active')).toHaveLength(1);
    expect(tx.$executeRaw).toHaveBeenCalledTimes(2);
  });
});
