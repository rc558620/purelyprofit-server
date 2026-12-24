import { Test, TestingModule } from '@nestjs/testing';
import { Prisma } from '@prisma/client';
import type { AuthenticatedUser } from '../../auth/strategies/jwt.strategy';
import { CommerceAccessService } from '../../commerce/commerce-access.service';
import { PrismaService } from '../../../prisma/prisma.service';
import { CacheInvalidatorService } from '../../../redis/invalidator';
import { SpaceReservationsStateService } from './space-reservations-state.service';
import { SpaceSessionTransferService } from './space-session-transfer.service';
import { SpaceSessionLivePreviewPublisherService } from './space-session-live-preview-publisher.service';
import { createSpaceSessionRecord } from './space-session.spec-helpers';

describe('SpaceSessionTransferService', () => {
  let service: SpaceSessionTransferService;

  const transaction = {
    $queryRaw: jest.fn(),
    spaceSession: {
      findUnique: jest.fn(),
      update: jest.fn(),
      findFirst: jest.fn(),
    },
    space: {
      findUnique: jest.fn(),
      update: jest.fn(),
    },
    clubVoucherOrder: {
      findUnique: jest.fn(),
    },
  };

  const prismaService = {
    spaceSession: {
      findUnique: jest.fn(),
      findFirst: jest.fn(),
    },
    space: {
      findFirst: jest.fn(),
      findUnique: jest.fn(),
    },
    clubVoucherOrder: {
      findUnique: jest.fn(),
    },
    $transaction: jest.fn(),
  };

  const commerceAccessService = {
    ensureCanAccessStore: jest.fn(),
    canAccessStoreWithPermission: jest.fn().mockResolvedValue(true),
  };

  const reservationsStateService = {
    resolveReservationBackStatus: jest.fn(),
  };

  const cacheInvalidatorService = {
    invalidateSpacesReadCaches: jest.fn().mockResolvedValue(undefined),
  };

  const livePreviewPublisher = {
    publishForSession: jest.fn().mockResolvedValue(undefined),
    publishFromSessionRecord: jest.fn().mockResolvedValue(undefined),
  };

  const user: AuthenticatedUser = {
    id: 1,
    email: 'boss@example.com',
    phone: '13800138000',
    name: '老板',
    createdAt: new Date('2026-05-12T00:00:00.000Z'),
    updatedAt: new Date('2026-05-13T00:00:00.000Z'),
    lastActiveAt: null,
    currentMembership: {
      staffId: 8,
      storeId: 18,
      role: 'owner',
      permissions: ['*'],
      isActive: true,
      subjectType: 'owner',
      linkedEmployeeId: null,
      subAccountId: null,
      subAccountRole: null,
      subAccountStatus: null,
      subAccountAssigned: false,
      canAccessHome: true,
      canUseHandover: true,
    },
  };

  /**
   * 源会话快照。服务已改用 `spaceSession.findFirst` 查询会话
   * （与 checkout / list / detail 的 deletedAt: null 口径一致）。
   */
  const sourceSession = {
    id: 5,
    storeId: 18,
    spaceId: 7,
    autoCheckout: false,
    status: 'active',
    space: {
      id: 7,
      name: 'A01',
      storeId: 18,
      enableDirtyRoom: false,
      autoCheckout: false,
      type: { id: 101, name: '台球桌' },
    },
  };

  beforeEach(async () => {
    jest.clearAllMocks();
    commerceAccessService.ensureCanAccessStore.mockResolvedValue(undefined);
    reservationsStateService.resolveReservationBackStatus.mockResolvedValue(
      'reserved',
    );
    // 同一个 findFirst 承担两次查询：先按 where.id 查源会话，
    // 再查目标空间是否有活跃会话（返回 null 表示空闲可换房）
    prismaService.spaceSession.findFirst.mockImplementation(
      ({ where }: { where?: { id?: number } }) =>
        Promise.resolve(where?.id === 5 ? sourceSession : null),
    );
    prismaService.$transaction.mockImplementation((callback) =>
      Promise.resolve(callback(transaction)),
    );
    // FOR UPDATE 现在同时返回锁后复检所需的标量（id / spaceId），
    // 不再额外发一条 findUnique 读同一行。
    transaction.$queryRaw.mockResolvedValue([{ id: 5, spaceId: 7 }]);

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        SpaceSessionTransferService,
        { provide: PrismaService, useValue: prismaService },
        { provide: CommerceAccessService, useValue: commerceAccessService },
        {
          provide: SpaceReservationsStateService,
          useValue: reservationsStateService,
        },
        {
          provide: CacheInvalidatorService,
          useValue: cacheInvalidatorService,
        },
        {
          provide: SpaceSessionLivePreviewPublisherService,
          useValue: livePreviewPublisher,
        },
      ],
    }).compile();

    service = module.get<SpaceSessionTransferService>(
      SpaceSessionTransferService,
    );
  });

  it('换房时源空间回退状态委托预约状态服务计算', async () => {
    const now = new Date('2026-06-07T10:00:00.000Z');
    // 源会话由 beforeEach 的 findFirst mock 提供
    // B1: transfer targetSpace 改用 findFirst
    prismaService.space.findFirst.mockResolvedValue({
      id: 11,
      storeId: 18,
      name: 'A02',
      status: 'idle',
      typeId: 101,
      enableDirtyRoom: false,
      autoCheckout: false,
    });
    transaction.spaceSession.findUnique.mockResolvedValueOnce({
      id: 5,
      storeId: 18,
      spaceId: 7,
      autoCheckout: false,
      status: 'active',
      space: {
        id: 7,
        name: 'A01',
        storeId: 18,
        enableDirtyRoom: false,
        autoCheckout: false,
        type: {
          id: 101,
          name: '台球桌',
        },
      },
    });
    transaction.space.findUnique.mockResolvedValue({
      id: 11,
      storeId: 18,
      status: 'idle',
      typeId: 101,
      enableDirtyRoom: false,
      autoCheckout: false,
    });
    transaction.spaceSession.update.mockResolvedValue({
      id: 5,
      storeId: 18,
      spaceId: 11,
      reservationId: null,
      guestName: '张三',
      guestPhone: '13800138000',
      guestCount: 2,
      startTime: now,
      endTime: null,
      billingMode: 'timed',
      hourlyRate: new Prisma.Decimal(68),
      timeCost: null,
      countdownMinutes: null,
      autoCheckout: false,
      prepaidPaymentMethod: null,
      prepaidCustomerPaymentMethod: null,
      prepaidSettlementChannel: null,
      prepaidGrouponCode: null,
      prepaidGrouponPlatform: null,
      prepaidVoucherCode: null,
      prepaidVoucherPlatform: null,
      prepaidNote: null,
      prepaidAmount: null,
      prepaidVoucherFaceAmount: null,
      sessionItems: [],
      itemsCost: new Prisma.Decimal(0),
      sessionRenewRecords: [],
      status: 'active',
      saleOrderId: null,
      createdAt: now,
      updatedAt: now,
      space: {
        id: 11,
        name: 'A02',
        type: { name: '台球桌' },
      },
    });
    transaction.space.update.mockResolvedValue(undefined);

    const result = await service.transferSession(user, 5, {
      targetSpaceId: 11,
    });

    // 1 条会话行锁 + 2 条空间行锁（源/目标按 id 升序）：
    // 会话行不再额外发一次 findUnique 复检（标量随 FOR UPDATE 一起返回）
    expect(transaction.$queryRaw).toHaveBeenCalledTimes(3);
    expect(transaction.spaceSession.findUnique).toHaveBeenCalledTimes(1);
    expect(
      reservationsStateService.resolveReservationBackStatus,
    ).toHaveBeenCalledWith(transaction, 7, false);
    expect(result.sourceSpaceStatus).toBe('reserved');
    expect(result.targetSpaceStatus).toBe('occupied');
    // 换房事务提交后复用事务记录推送最新实时预览
    expect(livePreviewPublisher.publishFromSessionRecord).toHaveBeenCalledWith(
      expect.objectContaining({ id: 5 }),
      { force: true },
    );
  });

  it('换房时若锁内发现目标空间已软删应阻止继续换房', async () => {
    prismaService.space.findFirst.mockResolvedValue({
      id: 11,
      storeId: 18,
      name: 'A02',
      status: 'idle',
      typeId: 101,
      enableDirtyRoom: false,
      autoCheckout: false,
    });
    transaction.spaceSession.findUnique.mockResolvedValueOnce({
      id: 5,
      storeId: 18,
      spaceId: 7,
      autoCheckout: false,
      status: 'active',
      space: {
        id: 7,
        name: 'A01',
        storeId: 18,
        enableDirtyRoom: false,
        autoCheckout: false,
        type: { id: 101, name: '台球桌' },
      },
    });
    transaction.space.findUnique.mockResolvedValue({
      id: 11,
      storeId: 18,
      typeId: 101,
      enableDirtyRoom: false,
      autoCheckout: false,
      deletedAt: new Date('2026-06-07T10:00:00.000Z'),
    });

    await expect(
      service.transferSession(user, 5, { targetSpaceId: 11 }),
    ).rejects.toThrow('目标空间不存在或已删除');

    expect(transaction.spaceSession.update).not.toHaveBeenCalled();
    expect(
      livePreviewPublisher.publishFromSessionRecord,
    ).not.toHaveBeenCalled();
  });

  it('空间套餐换台：目标空间类型不在冻结适用范围内时拒绝', async () => {
    prismaService.spaceSession.findFirst.mockImplementation(
      ({ where }: { where?: { id?: number } }) =>
        Promise.resolve(
          where?.id === 5 ? { ...sourceSession, voucherOrderId: 501 } : null,
        ),
    );
    prismaService.space.findFirst.mockResolvedValue({
      id: 11,
      storeId: 18,
      name: 'A02',
      typeId: 101,
      enableDirtyRoom: false,
      autoCheckout: false,
    });
    prismaService.clubVoucherOrder.findUnique.mockResolvedValue({
      spacePackageSpaceTypes: [{ spaceTypeId: 999 }],
    });

    await expect(
      service.transferSession(user, 5, { targetSpaceId: 11 }),
    ).rejects.toThrow('该团购券不适用于当前空间类型，无法开台');
    expect(prismaService.$transaction).not.toHaveBeenCalled();
    expect(transaction.spaceSession.update).not.toHaveBeenCalled();
  });

  it('空间套餐换台：目标空间容量小于套餐人数时拒绝', async () => {
    prismaService.spaceSession.findFirst.mockImplementation(
      ({ where }: { where?: { id?: number } }) =>
        Promise.resolve(
          where?.id === 5
            ? { ...sourceSession, voucherOrderId: 501, guestCount: null }
            : null,
        ),
    );
    prismaService.space.findFirst.mockResolvedValue({
      id: 11,
      storeId: 18,
      name: 'A02',
      typeId: 101,
      capacity: 2,
      enableDirtyRoom: false,
      autoCheckout: false,
    });
    prismaService.clubVoucherOrder.findUnique.mockResolvedValue({
      personCount: 4,
      spacePackageSpaceTypes: [{ spaceTypeId: 101 }],
    });

    await expect(
      service.transferSession(user, 5, { targetSpaceId: 11 }),
    ).rejects.toThrow('目标空间容量不足');
    expect(prismaService.$transaction).not.toHaveBeenCalled();
    expect(transaction.spaceSession.update).not.toHaveBeenCalled();
  });

  it('普通会话换房：实际人数超过目标空间容量时拒绝', async () => {
    prismaService.spaceSession.findFirst.mockImplementation(
      ({ where }: { where?: { id?: number } }) =>
        Promise.resolve(
          where?.id === 5 ? { ...sourceSession, guestCount: 5 } : null,
        ),
    );
    prismaService.space.findFirst.mockResolvedValue({
      id: 11,
      storeId: 18,
      name: 'A02',
      typeId: 101,
      capacity: 4,
      enableDirtyRoom: false,
      autoCheckout: false,
    });

    await expect(
      service.transferSession(user, 5, { targetSpaceId: 11 }),
    ).rejects.toThrow('目标空间容量不足');
    expect(prismaService.$transaction).not.toHaveBeenCalled();
  });

  it('换房锁内复检目标空间容量变化后仍拒绝', async () => {
    prismaService.spaceSession.findFirst.mockImplementation(
      ({ where }: { where?: { id?: number } }) =>
        Promise.resolve(
          where?.id === 5 ? { ...sourceSession, guestCount: 3 } : null,
        ),
    );
    // 事务外预检时目标容量足够
    prismaService.space.findFirst.mockResolvedValue({
      id: 11,
      storeId: 18,
      name: 'A02',
      typeId: 101,
      capacity: 6,
      enableDirtyRoom: false,
      autoCheckout: false,
    });
    transaction.spaceSession.findUnique.mockResolvedValueOnce({
      ...sourceSession,
      guestCount: 3,
      space: {
        ...sourceSession.space,
        type: { id: 101, name: '台球桌' },
      },
    });
    // 锁内复检时目标容量已被改为 2
    transaction.space.findUnique.mockResolvedValue({
      id: 11,
      storeId: 18,
      typeId: 101,
      capacity: 2,
      enableDirtyRoom: false,
      autoCheckout: false,
      deletedAt: null,
    });

    await expect(
      service.transferSession(user, 5, { targetSpaceId: 11 }),
    ).rejects.toThrow('目标空间容量不足');
    expect(transaction.spaceSession.update).not.toHaveBeenCalled();
  });

  it('空间套餐换台：目标类型符合冻结范围时保持原会话/起算点/权益不变', async () => {
    const packageSource = { ...sourceSession, voucherOrderId: 501 };
    prismaService.spaceSession.findFirst.mockImplementation(
      ({ where }: { where?: { id?: number } }) =>
        Promise.resolve(where?.id === 5 ? packageSource : null),
    );
    prismaService.space.findFirst.mockResolvedValue({
      id: 11,
      storeId: 18,
      name: 'A02',
      typeId: 101,
      enableDirtyRoom: false,
      autoCheckout: false,
    });
    prismaService.clubVoucherOrder.findUnique.mockResolvedValue({
      spacePackageSpaceTypes: [{ spaceTypeId: 101 }],
    });
    transaction.clubVoucherOrder.findUnique.mockResolvedValue({
      spacePackageSpaceTypes: [{ spaceTypeId: 101 }],
    });
    transaction.spaceSession.findUnique.mockResolvedValue({
      ...packageSource,
      packageSpacePolicy: 'waived',
      packageIncludedMinutes: null,
      packageHourlyRateFen: null,
      packagePaidAmountFen: 39800,
      packageCostFen: 12000,
      packageNameSnapshot: '欢聚套餐',
      sessionItems: [],
      sessionRenewRecords: [],
      packageItems: [],
      space: {
        ...sourceSession.space,
        type: { id: 101, name: '台球桌' },
      },
    });
    transaction.space.findUnique.mockResolvedValue({
      id: 11,
      storeId: 18,
      typeId: 101,
      enableDirtyRoom: false,
      autoCheckout: false,
    });
    transaction.spaceSession.update.mockResolvedValue({
      ...createSpaceSessionRecord(),
      id: 5,
      storeId: 18,
      spaceId: 11,
      reservationId: null,
      status: 'active',
      billingMode: 'items',
      hourlyRate: null,
      voucherOrderId: 501,
      packageSpacePolicy: 'waived',
      packageIncludedMinutes: null,
      packageHourlyRateFen: null,
      packagePaidAmountFen: 39800,
      packageCostFen: 12000,
      packageNameSnapshot: '欢聚套餐',
      sessionItems: [],
      sessionRenewRecords: [],
      packageItems: [],
      space: {
        id: 11,
        name: 'A02',
        enableDirtyRoom: false,
        type: { name: '台球桌' },
      },
    });

    const result = await service.transferSession(user, 5, {
      targetSpaceId: 11,
    });

    expect(result.ok).toBe(true);
    expect(transaction.spaceSession.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: { spaceId: 11, reservationId: null },
      }),
    );
  });

  it('换房时若锁内发现会话已结账应阻止继续写入', async () => {
    // 源会话由 beforeEach 的 findFirst mock 提供
    // B1: transfer targetSpace 改用 findFirst
    prismaService.space.findFirst.mockResolvedValue({
      id: 11,
      storeId: 18,
      name: 'A02',
      status: 'idle',
      typeId: 101,
      enableDirtyRoom: false,
      autoCheckout: false,
    });
    transaction.spaceSession.findUnique.mockResolvedValueOnce({
      id: 5,
      storeId: 18,
      spaceId: 7,
      autoCheckout: false,
      status: 'settled',
      space: {
        id: 7,
        name: 'A01',
        storeId: 18,
        enableDirtyRoom: false,
        autoCheckout: false,
        type: {
          id: 101,
          name: '台球桌',
        },
      },
    });

    await expect(
      service.transferSession(user, 5, {
        targetSpaceId: 11,
      }),
    ).rejects.toThrow('当前会话已结账，无法换房');
    expect(transaction.spaceSession.update).not.toHaveBeenCalled();
  });
});
