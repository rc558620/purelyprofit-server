import { ExecutionContext, ForbiddenException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { BusinessModeGuard } from '../stores/business-mode.guard';
import { BUSINESS_MODE_KEY } from '../stores/business-mode.decorator';
import { StoreBusinessCapabilityService } from '../stores/store-business-capability.service';
import type { AuthenticatedUser } from '../auth/strategies/jwt.strategy';
import { MarketingProductsController } from './marketing-products.controller';
import { MarketingProductCategoriesController } from './marketing-product-categories.controller';
import { MarketingOverviewController } from './marketing-overview.controller';
import { MarketingPromotionsController } from './marketing-promotions.controller';
import { MarketingTransactionsController } from './marketing-transactions.controller';

/**
 * 营销商品/分类业态接口保护测试。
 *
 * 覆盖：
 * - 营销商品/分类控制器声明 any：餐饮、非餐饮均可访问，但仍由账号权限拦截
 * - 定时计费计算接口保持 general：餐饮门店仍被 403
 * - `any` 模式下业态未知/数据库失败仍 403
 * - 营销中心其他接口（充值、会员、优惠活动）不受业态限制
 */
describe('营销商品上架业态接口保护', () => {
  let reflector: Reflector;
  let guard: BusinessModeGuard;
  let storeBusinessCapabilityService: {
    getCapabilities: jest.Mock;
  };

  const buildUser = (
    overrides: Partial<AuthenticatedUser> = {},
  ): AuthenticatedUser => ({
    id: 1,
    email: 'boss@example.com',
    phone: '13800138000',
    name: '老板',
    createdAt: new Date(),
    updatedAt: new Date(),
    lastActiveAt: null,
    currentMembership: {
      staffId: 1,
      storeId: 100,
      role: 'staff',
      permissions: ['*'],
      isActive: true,
      subjectType: 'owner',
      linkedEmployeeId: null,
      subAccountId: null,
      subAccountRole: null,
      subAccountStatus: null,
      subAccountAssigned: false,
      canAccessHome: true,
      canUseHandover: false,
    },
    ...overrides,
  });

  const buildExecutionContext = (user: AuthenticatedUser) =>
    ({
      getHandler: () => 'listProducts',
      getClass: () => MarketingProductsController,
      switchToHttp: () => ({
        getRequest: () => ({ user }),
      }),
    }) as unknown as ExecutionContext;

  beforeEach(() => {
    storeBusinessCapabilityService = {
      getCapabilities: jest.fn(),
    };
    reflector = new Reflector();
    guard = new BusinessModeGuard(
      reflector,
      storeBusinessCapabilityService as unknown as StoreBusinessCapabilityService,
    );
  });

  const mockRequirement = (requirement: 'general' | 'any') => {
    jest
      .spyOn(reflector, 'getAllAndOverride')
      .mockImplementation((key: string) => {
        if (key === BUSINESS_MODE_KEY) return requirement;
        return undefined;
      });
  };

  it('any 模式下餐饮门店可通过营销商品接口（权限由 PermissionsGuard 单独校验）', async () => {
    mockRequirement('any');
    storeBusinessCapabilityService.getCapabilities.mockResolvedValue({
      businessMode: 'catering',
      isCateringStore: true,
      isGeneralStore: false,
      canUseMarketingProductListing: true,
    });

    await expect(
      guard.canActivate(buildExecutionContext(buildUser())),
    ).resolves.toBe(true);
  });

  it('any 模式下非餐饮门店可通过', async () => {
    mockRequirement('any');
    storeBusinessCapabilityService.getCapabilities.mockResolvedValue({
      businessMode: 'general',
      isCateringStore: false,
      isGeneralStore: true,
      canUseMarketingProductListing: true,
    });

    await expect(
      guard.canActivate(buildExecutionContext(buildUser())),
    ).resolves.toBe(true);
  });

  it('any 模式下门店未知/数据库失败仍返回 403', async () => {
    mockRequirement('any');
    storeBusinessCapabilityService.getCapabilities.mockResolvedValue({
      businessMode: 'general',
      isCateringStore: false,
      isGeneralStore: false,
      canUseMarketingProductListing: false,
    });

    await expect(
      guard.canActivate(buildExecutionContext(buildUser())),
    ).rejects.toThrow(ForbiddenException);
  });

  it('餐饮门店请求 general 定时计费计算接口返回 403', async () => {
    mockRequirement('general');
    storeBusinessCapabilityService.getCapabilities.mockResolvedValue({
      businessMode: 'catering',
      isCateringStore: true,
      isGeneralStore: false,
      canUseMarketingProductListing: true,
    });

    await expect(
      guard.canActivate(buildExecutionContext(buildUser())),
    ).rejects.toThrow(ForbiddenException);
  });

  it('非餐饮门店可通过 general 定时计费计算接口', async () => {
    mockRequirement('general');
    storeBusinessCapabilityService.getCapabilities.mockResolvedValue({
      businessMode: 'general',
      isCateringStore: false,
      isGeneralStore: true,
      canUseMarketingProductListing: true,
    });

    await expect(
      guard.canActivate(buildExecutionContext(buildUser())),
    ).resolves.toBe(true);
  });

  it('验证 MarketingProductsController 声明了 @RequireBusinessMode(any)', () => {
    const requirement = Reflect.getMetadata(
      BUSINESS_MODE_KEY,
      MarketingProductsController,
    );
    expect(requirement).toBe('any');
  });

  it('验证 MarketingProductCategoriesController 声明了 @RequireBusinessMode(any)', () => {
    const requirement = Reflect.getMetadata(
      BUSINESS_MODE_KEY,
      MarketingProductCategoriesController,
    );
    expect(requirement).toBe('any');
  });

  it('验证 calculateTimingPrice 方法单独声明了 @RequireBusinessMode(general)', () => {
    const requirement = Reflect.getMetadata(
      BUSINESS_MODE_KEY,
      MarketingProductsController.prototype.calculateTimingPrice,
    );
    expect(requirement).toBe('general');
  });

  it('验证营销中心其他 Controller 未声明 @RequireBusinessMode（不受业态限制）', () => {
    expect(
      Reflect.getMetadata(BUSINESS_MODE_KEY, MarketingOverviewController),
    ).toBeUndefined();
    expect(
      Reflect.getMetadata(BUSINESS_MODE_KEY, MarketingPromotionsController),
    ).toBeUndefined();
    expect(
      Reflect.getMetadata(BUSINESS_MODE_KEY, MarketingTransactionsController),
    ).toBeUndefined();
  });
});
