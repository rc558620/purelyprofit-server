import { ConflictException, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test, TestingModule } from '@nestjs/testing';
import type { AuthenticatedUser } from '../../purely-profit/auth/strategies/jwt.strategy';
import { PrismaService } from '../../prisma/prisma.service';
import { ClubStoreAccessService } from '../stores/club-store-access.service';
import { ClubCurrentStoreContextService } from '../stores/club-current-store-context.service';
import { ClubScanOrderingQrTokenService } from './club-scan-ordering-qr-token.service';
import { ClubScanOrderingSessionService } from './club-scan-ordering-session.service';

/**
 * 桌台会话建立测试（qrToken 一步直传唯一链路）。
 *
 * 覆盖 createOrRestoreSession() 的入店副作用：桌码链路必须同时补齐门店会员关系
 * 并把「当前门店」切到桌台所属门店，否则商家端看不到顾客、以当前门店为前提的
 * 接口会 404、点餐历史按错门店过滤。
 */
describe('ClubScanOrderingSessionService - createOrRestoreSession', () => {
  let service: ClubScanOrderingSessionService;

  const prismaService = {
    scanOrderingTable: {
      findFirst: jest.fn(),
    },
    scanOrderingSession: {
      findFirst: jest.fn(),
      create: jest.fn(),
      updateMany: jest.fn(),
      update: jest.fn(),
    },
    $transaction: jest.fn(),
  };

  const txMock = {
    scanOrderingSession: prismaService.scanOrderingSession,
    $executeRaw: jest.fn().mockResolvedValue(1),
  };

  const qrTokenService = {
    resolveVerifiedTableContext: jest.fn(),
  };

  const storeAccessService = {
    ensureStoreMembership: jest.fn(),
  };

  const currentStoreContextService = {
    ensureCurrentStore: jest.fn().mockResolvedValue(undefined),
  };

  const user: AuthenticatedUser = {
    id: 215,
    email: 'club_wechat_o6Al43fTTP77c@purelyprofit.local',
    phone: 'club_wechat:o6Al43fTTP77c',
    name: null,
    createdAt: new Date('2026-09-18T00:00:00.000Z'),
    updatedAt: new Date('2026-09-18T00:00:00.000Z'),
    lastActiveAt: null,
    accountScope: 'purely_club',
    currentMembership: null,
  };

  beforeEach(async () => {
    jest.clearAllMocks();
    txMock.$executeRaw.mockResolvedValue(1);
    prismaService.$transaction.mockImplementation(
      async (callback: (tx: typeof txMock) => Promise<unknown>) =>
        callback(txMock),
    );
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        ClubScanOrderingSessionService,
        { provide: PrismaService, useValue: prismaService },
        {
          provide: ClubScanOrderingQrTokenService,
          useValue: qrTokenService,
        },
        { provide: ClubStoreAccessService, useValue: storeAccessService },
        {
          provide: ClubCurrentStoreContextService,
          useValue: currentStoreContextService,
        },
        { provide: ConfigService, useValue: { get: () => undefined } },
      ],
    }).compile();
    service = module.get<ClubScanOrderingSessionService>(
      ClubScanOrderingSessionService,
    );
  });

  const prepareSessionCreation = (): void => {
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
    prismaService.scanOrderingSession.updateMany.mockResolvedValue({
      count: 0,
    });
    prismaService.scanOrderingSession.findFirst.mockResolvedValue(null);
    prismaService.scanOrderingSession.create.mockResolvedValue({
      id: 295,
      guestCount: 1,
      status: 'active',
      expiresAt: new Date(),
      diningRoundId: '7f1c2f52-7a1f-4a1e-9f2a-3f0a1b2c3d4e',
    });
  };

  it('按桌码门店补齐会员关系，否则商家端看不到顾客且以当前门店为前提的接口会 404', async () => {
    prepareSessionCreation();
    storeAccessService.ensureStoreMembership.mockResolvedValue({
      isNewMember: true,
    });

    await service.createOrRestoreSession(user, {
      qrToken: 'direct-table-token',
    });

    expect(storeAccessService.ensureStoreMembership).toHaveBeenCalledWith(
      user,
      100,
    );
  });

  it('桌码进店即入店：把当前门店切到桌台所属门店', async () => {
    prepareSessionCreation();
    storeAccessService.ensureStoreMembership.mockResolvedValue({
      isNewMember: true,
    });

    await service.createOrRestoreSession(user, {
      qrToken: 'direct-table-token',
    });

    expect(currentStoreContextService.ensureCurrentStore).toHaveBeenCalledWith(
      user,
      100,
    );
  });

  it('会员关系补齐失败时直接失败，不切店、不创建会话', async () => {
    prepareSessionCreation();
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

  it('桌码权威校验失败（如桌台清台中抛 409）→ 原样透传且不建档不切店', async () => {
    qrTokenService.resolveVerifiedTableContext.mockRejectedValue(
      new ConflictException('当前桌台暂不可点餐'),
    );

    await expect(
      service.createOrRestoreSession(user, { qrToken: 'clearing-table-token' }),
    ).rejects.toThrow(ConflictException);
    expect(storeAccessService.ensureStoreMembership).not.toHaveBeenCalled();
    expect(prismaService.scanOrderingSession.create).not.toHaveBeenCalled();
  });

  it('qrToken 一步建会话：不二次查桌台，返回体附带门店业态/护理档案档位与桌台信息', async () => {
    prepareSessionCreation();
    storeAccessService.ensureStoreMembership.mockResolvedValue({
      isNewMember: false,
    });

    const result = await service.createOrRestoreSession(user, {
      qrToken: 'direct-table-token',
      guestCount: 2,
    });

    expect(qrTokenService.resolveVerifiedTableContext).toHaveBeenCalledWith(
      'direct-table-token',
    );
    expect(prismaService.scanOrderingTable.findFirst).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      id: 295,
      guestCount: 1,
      store: { id: 100, businessMode: 'catering', memberCareEnabled: true },
      table: { id: 1, areaName: '大厅' },
    });
  });

  describe('会话查询与离桌口径', () => {
    it('getCurrentSession 与订单追踪同口径：过期但含 refunding 订单的会话仍可查', async () => {
      const expiresAt = new Date(Date.now() + 3600_000);
      prismaService.scanOrderingSession.findFirst.mockResolvedValue({
        id: 300,
        guestCount: 2,
        status: 'active',
        expiresAt,
        table: {
          id: 1,
          tableCode: 'T001',
          name: '1号桌',
          capacity: 4,
          status: 'dining',
          area: { name: '大厅' },
          type: { name: '四人桌' },
        },
      });

      await service.getCurrentSession(user);

      const whereArg =
        prismaService.scanOrderingSession.findFirst.mock.calls[0][0].where;
      expect(JSON.stringify(whereArg)).toContain('refunding');
      expect(whereArg).toMatchObject({
        clubUserId: user.id,
        status: 'active',
        deletedAt: null,
      });
    });

    it('leaveCurrentSession 同时写入 deletedAt 与 endedAt', async () => {
      prismaService.scanOrderingSession.findFirst.mockResolvedValue({ id: 42 });
      prismaService.scanOrderingSession.update.mockResolvedValue({ id: 42 });

      await service.leaveCurrentSession(user);

      const dataArg =
        prismaService.scanOrderingSession.update.mock.calls[0][0].data;
      expect(dataArg.status).toBe('left');
      expect(dataArg.deletedAt).toBeInstanceOf(Date);
      expect(dataArg.endedAt).toBeInstanceOf(Date);
    });
  });
});
