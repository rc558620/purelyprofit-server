import { ForbiddenException } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import type { AuthenticatedUser } from '../../auth/strategies/jwt.strategy';
import type { CommerceAccessService } from '../../commerce/commerce-access.service';
import type { PrismaService } from '../../../prisma/prisma.service';
import type { RefreshableCacheService } from '../../../redis/refreshable-cache.service';
import type { RefreshableCacheLoadOptions } from '../../../redis/refreshable-cache.types';
import type { SpaceSessionPreviewService } from './space-session-preview.service';
import type { SpaceSessionReadStateService } from './space-session-read-state.service';
import { SpaceSessionReadService } from './space-session-read.service';

const user = {} as AuthenticatedUser;
const startedAt = new Date('2026-12-22T10:00:00.000Z');

const buildSessionRow = (
  id: number,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> => ({
  id,
  storeId: 18,
  spaceId: 7,
  guestName: null,
  guestPhone: null,
  guestCount: null,
  startTime: startedAt,
  endTime: null,
  billingMode: 'timed',
  hourlyRate: 6000,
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
  settlementStatus: null,
  platformReceivable: null,
  platformSettledAmount: null,
  platformFee: null,
  timeFeeMode: null,
  itemsCost: 0,
  commissionAssignments: null,
  voucherOrderId: null,
  packageSpacePolicy: null,
  packageIncludedMinutes: null,
  packageHourlyRateFen: null,
  packagePaidAmountFen: null,
  packageCostFen: null,
  packageNameSnapshot: null,
  packageItems: [],
  status: 'active',
  saleOrderId: null,
  createdAt: startedAt,
  updatedAt: startedAt,
  space: { id: 7, name: '包厢 A', type: { name: '包厢' } },
  sessionItems: [],
  sessionRenewRecords: [],
  ...overrides,
});

const buildService = (
  rows: Array<Record<string, unknown>>,
  resolveStoreId: jest.Mock = jest.fn().mockResolvedValue(18),
) => {
  const spaceSessionFindMany = jest.fn().mockResolvedValue(rows);
  const prisma = {
    spaceSession: { findMany: spaceSessionFindMany },
  } as unknown as PrismaService;
  const commerceAccess = {
    resolveViewStoreId: resolveStoreId,
    canAccessStoreWithPermission: jest.fn().mockResolvedValue(true),
  } as unknown as CommerceAccessService;
  const configService = {
    get: jest.fn((key: string) => {
      if (key === 'app.defaultPageSize') return 20;
      if (key === 'app.maxPageSize') return 100;
      return undefined;
    }),
  } as unknown as ConfigService;
  const readState = {} as unknown as SpaceSessionReadStateService;
  const refreshableCache = {
    getOrLoadRefreshableJson: jest.fn(
      (options: RefreshableCacheLoadOptions<unknown>) => options.loadValue(),
    ),
  } as unknown as RefreshableCacheService;
  const previewService = {
    getLivePreviewsForSessions: jest.fn().mockResolvedValue(new Map()),
  };
  const service = new SpaceSessionReadService(
    prisma,
    commerceAccess,
    configService,
    readState,
    refreshableCache,
    previewService as unknown as SpaceSessionPreviewService,
  );
  return {
    service,
    spaceSessionFindMany,
    commerceAccess,
    previewService,
  };
};

describe('SpaceSessionReadService 首屏快照内嵌 livePreview', () => {
  it('仅本店活跃套餐会话附带 livePreview，非套餐/已结账会话不下发', async () => {
    const preview = { asOf: 1_765_000_000_000, totalAmount: 35 };
    const { service, spaceSessionFindMany, previewService } = buildService([
      buildSessionRow(9, {
        voucherOrderId: 501,
        packageSpacePolicy: 'included_minutes',
        packageNameSnapshot: '欢聚套餐',
        packagePaidAmountFen: 39_800,
      }),
      buildSessionRow(10),
      buildSessionRow(11, {
        status: 'settled',
        voucherOrderId: 502,
        packageSpacePolicy: 'included_minutes',
        packageNameSnapshot: '已结账套餐',
      }),
    ]);
    previewService.getLivePreviewsForSessions.mockResolvedValueOnce(
      new Map([[9, preview]]),
    );

    const result = await service.listStoreSpaceSessions(user, {});

    // 只对活跃套餐会话发起批量预览计算，门店来自当前登录上下文
    expect(previewService.getLivePreviewsForSessions).toHaveBeenCalledWith(
      18,
      [9],
    );
    // 会话查询本身限定在当前门店
    const queryArgs = spaceSessionFindMany.mock.calls[0][0] as {
      where: Record<string, unknown>;
    };
    expect(queryArgs.where).toEqual({
      AND: expect.arrayContaining([
        { storeId: 18, space: { deletedAt: null } },
        { status: 'active' },
      ]),
    });
    const byId = new Map(result.map((item) => [item.id, item]));
    expect(byId.get('9')?.livePreview).toEqual(preview);
    expect(byId.get('10')?.livePreview).toBeUndefined();
    expect(byId.get('11')?.livePreview).toBeUndefined();
  });

  it('权限校验沿用 space:view 与当前门店解析，无权限不返回数据', async () => {
    const { service, spaceSessionFindMany, commerceAccess, previewService } =
      buildService([], jest.fn().mockResolvedValue(null));

    await expect(service.listStoreSpaceSessions(user, {})).resolves.toEqual([]);

    expect(commerceAccess.resolveViewStoreId).toHaveBeenCalledWith(
      user,
      undefined,
      'space:view',
      '无权查看该门店空间会话',
    );
    expect(spaceSessionFindMany).not.toHaveBeenCalled();
    expect(previewService.getLivePreviewsForSessions).not.toHaveBeenCalled();
  });

  it('无 space:view 权限时直接拒绝，不查询会话也不计算预览', async () => {
    const resolveStoreId = jest
      .fn()
      .mockRejectedValue(new ForbiddenException('无权查看该门店空间会话'));
    const { service, spaceSessionFindMany, previewService } = buildService(
      [],
      resolveStoreId,
    );

    await expect(service.listStoreSpaceSessions(user, {})).rejects.toThrow(
      ForbiddenException,
    );
    expect(spaceSessionFindMany).not.toHaveBeenCalled();
    expect(previewService.getLivePreviewsForSessions).not.toHaveBeenCalled();
  });

  it('无可预览会话时不发起批量预览计算', async () => {
    const { service, previewService } = buildService([buildSessionRow(10)]);

    const result = await service.listStoreSpaceSessions(user, {});

    expect(previewService.getLivePreviewsForSessions).not.toHaveBeenCalled();
    expect(result[0]?.livePreview).toBeUndefined();
  });

  it('预览结果只回填请求集合内的会话，不越权携带他店数据', async () => {
    const preview = { asOf: 1_765_000_000_000, totalAmount: 12 };
    const { service, previewService } = buildService([
      buildSessionRow(9, {
        voucherOrderId: 501,
        packageSpacePolicy: 'no_fee',
        packageNameSnapshot: '套餐',
      }),
    ]);
    previewService.getLivePreviewsForSessions.mockResolvedValueOnce(
      new Map([
        [9, preview],
        [999, { asOf: 1, totalAmount: 999 }],
      ]),
    );

    const result = await service.listStoreSpaceSessions(user, {});

    expect(result).toHaveLength(1);
    expect(result[0]?.livePreview).toEqual(preview);
    expect(JSON.stringify(result)).not.toContain('999');
  });
});
