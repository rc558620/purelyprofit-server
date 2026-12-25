import { ForbiddenException, UnauthorizedException } from '@nestjs/common';
import { EmployeeStatus } from '@prisma/client';
import { Test, TestingModule } from '@nestjs/testing';
import { PrismaService } from '../../../prisma/prisma.service';
import { PlatformMembershipAccessService } from './platform-membership-access.service';

describe('PlatformMembershipAccessService', () => {
  let service: PlatformMembershipAccessService;

  const prismaService = {
    storeMembershipProfile: {
      findUnique: jest.fn(),
    },
    product: {
      count: jest.fn(),
    },
    productCategory: {
      count: jest.fn(),
    },
    employee: {
      count: jest.fn(),
    },
    space: {
      count: jest.fn(),
    },
  };

  beforeEach(async () => {
    jest.clearAllMocks();
    jest.useFakeTimers().setSystemTime(new Date('2026-05-23T12:00:00.000Z'));

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        PlatformMembershipAccessService,
        { provide: PrismaService, useValue: prismaService },
      ],
    }).compile();

    service = module.get<PlatformMembershipAccessService>(
      PlatformMembershipAccessService,
    );
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('免费版商品达到上限时阻止继续新增', async () => {
    prismaService.storeMembershipProfile.findUnique.mockResolvedValue(null);
    prismaService.product.count.mockResolvedValue(3);

    await expect(service.ensureProductQuotaAvailable(18)).rejects.toEqual(
      new ForbiddenException(
        '当前会员套餐最多可录入 3 个商品，请升级会员后继续添加',
      ),
    );
  });

  it('免费版商品分类达到上限时阻止继续新增', async () => {
    prismaService.storeMembershipProfile.findUnique.mockResolvedValue(null);
    prismaService.productCategory.count.mockResolvedValue(1);

    await expect(service.ensureCategoryQuotaAvailable(18)).rejects.toEqual(
      new ForbiddenException(
        '当前会员套餐最多可创建 1 个商品分类，请升级会员后继续添加',
      ),
    );
    expect(prismaService.productCategory.count).toHaveBeenCalledWith({
      where: { storeId: 18, deletedAt: null },
    });
  });

  it('月度会员商品分类未达到 20 个上限时允许新增', async () => {
    prismaService.storeMembershipProfile.findUnique.mockResolvedValue({
      currentPlanId: 'monthly',
      startsAt: new Date('2026-05-01T00:00:00.000Z'),
      expiresAt: new Date('2026-06-01T00:00:00.000Z'),
    });
    prismaService.productCategory.count.mockResolvedValue(19);

    await expect(
      service.ensureCategoryQuotaAvailable(18),
    ).resolves.toBeUndefined();
  });

  it('年度会员商品分类达到 100 个上限时阻止继续新增', async () => {
    prismaService.storeMembershipProfile.findUnique.mockResolvedValue({
      currentPlanId: 'yearly',
      startsAt: new Date('2026-01-01T00:00:00.000Z'),
      expiresAt: new Date('2027-01-01T00:00:00.000Z'),
    });
    prismaService.productCategory.count.mockResolvedValue(100);

    await expect(service.ensureCategoryQuotaAvailable(18)).rejects.toEqual(
      new ForbiddenException(
        '当前会员套餐最多可创建 100 个商品分类，请升级会员后继续添加',
      ),
    );
  });

  it('会员降级后存量商品分类超额时提示已有数量与上限', async () => {
    prismaService.storeMembershipProfile.findUnique.mockResolvedValue({
      currentPlanId: 'monthly',
      startsAt: new Date('2026-04-01T00:00:00.000Z'),
      expiresAt: new Date('2026-05-01T00:00:00.000Z'),
    });
    prismaService.productCategory.count.mockResolvedValue(5);

    await expect(service.ensureCategoryQuotaAvailable(18)).rejects.toEqual(
      new ForbiddenException(
        '当前已有 5 个商品分类，已超出当前会员套餐 1 个的上限；已录入的商品分类可正常使用，续费或升级会员后可继续新增',
      ),
    );
  });

  it('ensureProductQuotaAvailable / ensureSpaceQuotaAvailable 支持传入事务执行器', async () => {
    const transaction = {
      storeMembershipProfile: {
        findUnique: jest.fn().mockResolvedValue(null),
      },
      product: { count: jest.fn().mockResolvedValue(3) },
      space: { count: jest.fn().mockResolvedValue(1) },
    };

    await expect(
      service.ensureProductQuotaAvailable(18, transaction as never),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(transaction.product.count).toHaveBeenCalledWith({
      where: { storeId: 18, deletedAt: null },
    });

    await expect(
      service.ensureSpaceQuotaAvailable(18, transaction as never),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(transaction.space.count).toHaveBeenCalledWith({
      where: { storeId: 18, deletedAt: null },
    });
    expect(prismaService.product.count).not.toHaveBeenCalled();
    expect(prismaService.space.count).not.toHaveBeenCalled();
  });

  it('月度会员在职员工未达到上限时允许新增', async () => {
    prismaService.storeMembershipProfile.findUnique.mockResolvedValue({
      currentPlanId: 'monthly',
      startsAt: new Date('2026-05-01T00:00:00.000Z'),
      expiresAt: new Date('2026-06-01T00:00:00.000Z'),
    });
    prismaService.employee.count.mockResolvedValue(4);

    await expect(
      service.ensureEmployeeQuotaAvailable(18),
    ).resolves.toBeUndefined();
    expect(prismaService.employee.count).toHaveBeenCalledWith({
      where: {
        storeId: 18,
        deletedAt: null,
        status: EmployeeStatus.active,
      },
    });
  });

  it('免费版会返回近 7 天的历史窗口起点并裁剪范围', async () => {
    prismaService.storeMembershipProfile.findUnique.mockResolvedValue(null);

    await expect(service.getHistoryWindowStart(18)).resolves.toBe(
      new Date(2026, 4, 17, 0, 0, 0, 0).getTime(),
    );
    await expect(
      service.clampHistoryRange(18, {
        start: new Date(2026, 4, 1, 0, 0, 0, 0).getTime(),
        end: new Date(2026, 4, 23, 23, 59, 59, 999).getTime(),
      }),
    ).resolves.toEqual({
      start: new Date(2026, 4, 17, 0, 0, 0, 0).getTime(),
      end: new Date(2026, 4, 23, 23, 59, 59, 999).getTime(),
      clamped: true,
      empty: false,
    });
  });

  it('免费版不允许报表导出', async () => {
    prismaService.storeMembershipProfile.findUnique.mockResolvedValue(null);

    await expect(service.ensureReportExportEnabled(18)).rejects.toEqual(
      new ForbiddenException('当前会员套餐暂不支持报表导出，请升级会员后使用'),
    );
  });

  it('永久会员可继续使用财务能力', async () => {
    prismaService.storeMembershipProfile.findUnique.mockResolvedValue({
      currentPlanId: 'yearly',
      startsAt: new Date('2026-01-01T00:00:00.000Z'),
      expiresAt: null,
    });

    await expect(
      service.ensureFinanceFeatureEnabled(18),
    ).resolves.toBeUndefined();
    await expect(
      service.ensureReportExportEnabled(18),
    ).resolves.toBeUndefined();
    await expect(service.getHistoryWindowStart(18)).resolves.toBeNull();
  });

  it('正式 lifetime 运行态在有效期内沿用永久会员权益', async () => {
    prismaService.storeMembershipProfile.findUnique.mockResolvedValue({
      currentPlanId: 'lifetime',
      startsAt: new Date('2026-05-01T00:00:00.000Z'),
      expiresAt: new Date('2036-05-01T00:00:00.000Z'),
    });

    await expect(
      service.ensureFinanceFeatureEnabled(18),
    ).resolves.toBeUndefined();
    await expect(
      service.ensureReportExportEnabled(18),
    ).resolves.toBeUndefined();
    await expect(service.getHistoryWindowStart(18)).resolves.toBeNull();
  });

  it('子账号调用时免费版财务限制应直接通过', async () => {
    prismaService.storeMembershipProfile.findUnique.mockResolvedValue(null);

    await expect(
      service.ensureFinanceFeatureEnabled(18, true),
    ).resolves.toBeUndefined();
    expect(
      prismaService.storeMembershipProfile.findUnique,
    ).not.toHaveBeenCalled();
  });

  it('子账号调用时免费版营销限制应直接通过', async () => {
    prismaService.storeMembershipProfile.findUnique.mockResolvedValue(null);

    await expect(
      service.ensureMarketingFeatureEnabled(18, true),
    ).resolves.toBeUndefined();
    expect(
      prismaService.storeMembershipProfile.findUnique,
    ).not.toHaveBeenCalled();
  });

  it('子账号调用时报表导出限制应直接通过', async () => {
    prismaService.storeMembershipProfile.findUnique.mockResolvedValue(null);

    await expect(
      service.ensureReportExportEnabled(18, true),
    ).resolves.toBeUndefined();
    expect(
      prismaService.storeMembershipProfile.findUnique,
    ).not.toHaveBeenCalled();
  });

  it('子账号调用时 getHistoryWindowStart 应始终返回 null（无历史窗口限制）', async () => {
    prismaService.storeMembershipProfile.findUnique.mockResolvedValue(null);

    await expect(service.getHistoryWindowStart(18, true)).resolves.toBeNull();
    expect(
      prismaService.storeMembershipProfile.findUnique,
    ).not.toHaveBeenCalled();
  });

  it('子账号调用时 clampHistoryRange 应返回原始范围不裁剪', async () => {
    prismaService.storeMembershipProfile.findUnique.mockResolvedValue(null);

    const range = {
      start: new Date(2026, 4, 1, 0, 0, 0, 0).getTime(),
      end: new Date(2026, 4, 23, 23, 59, 59, 999).getTime(),
    };
    await expect(service.clampHistoryRange(18, range, true)).resolves.toEqual({
      start: range.start,
      end: range.end,
      clamped: false,
      empty: false,
    });
    expect(
      prismaService.storeMembershipProfile.findUnique,
    ).not.toHaveBeenCalled();
  });

  it('缺少 sub_account_quota 字段时拒绝请求，避免沿用旧能力快照', async () => {
    prismaService.storeMembershipProfile.findUnique.mockRejectedValueOnce(
      new Error('column "sub_account_quota" does not exist'),
    );

    await expect(service.getSubAccountBenefitSnapshot(18)).rejects.toEqual(
      new UnauthorizedException(
        '会员能力上下文未就绪，请联系管理员完成系统升级后重试',
      ),
    );
    expect(
      prismaService.storeMembershipProfile.findUnique,
    ).toHaveBeenCalledTimes(1);
    expect(
      prismaService.storeMembershipProfile.findUnique,
    ).toHaveBeenCalledWith({
      where: { storeId: 18 },
      select: {
        currentPlanId: true,
        previousPlanId: true,
        startsAt: true,
        expiresAt: true,
        subAccountQuota: true,
      },
    });
  });
});
