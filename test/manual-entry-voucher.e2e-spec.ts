// 纯利宝餐饮团购券读券/报价 HTTP 契约测试：真实 DTO 校验、守卫与响应结构（不连真实数据库）
import { INestApplication } from '@nestjs/common';
import { Test, type TestingModuleBuilder } from '@nestjs/testing';
import {
  StaffRole,
  StoreSubAccountRole,
  StoreSubAccountStatus,
} from '@prisma/client';
import request from 'supertest';
import type { App } from 'supertest/types';
import { PrismaService } from '../src/prisma/prisma.service';
import {
  AccessControlService,
  type AuthenticatedMembership,
} from '../src/purely-profit/access-control/access-control.service';
import { PermissionsGuard } from '../src/purely-profit/access-control/guards/permissions.guard';
import { JwtAuthGuard } from '../src/purely-profit/auth/guards/jwt-auth.guard';
import type { AuthenticatedUser } from '../src/purely-profit/auth/strategies/jwt.strategy';
import { CommerceAccessService } from '../src/purely-profit/commerce/commerce-access.service';
import { BusinessModeGuard } from '../src/purely-profit/stores/business-mode.guard';
import { StoreBusinessCapabilityService } from '../src/purely-profit/stores/store-business-capability.service';
import { ManualEntryController } from '../src/purely-profit/operations/scan-ordering/manual-entry/manual-entry.controller';
import { ManualEntryOrderService } from '../src/purely-profit/operations/scan-ordering/manual-entry/manual-entry-order.service';
import { ManualEntryVoucherService } from '../src/purely-profit/operations/scan-ordering/manual-entry/manual-entry-voucher.service';
import { ManualEntryVoucherRedemptionService } from '../src/purely-profit/operations/scan-ordering/manual-entry/manual-entry-voucher-redemption.service';
import { ManualEntryMenuService } from '../src/purely-profit/operations/scan-ordering/manual-entry/manual-entry-menu.service';
import { ManualEntryPricingService } from '../src/purely-profit/operations/scan-ordering/manual-entry/manual-entry-pricing.service';
import { ManualEntryStockService } from '../src/purely-profit/operations/scan-ordering/manual-entry/manual-entry-stock.service';
import { ManualEntryIdempotencyService } from '../src/purely-profit/operations/scan-ordering/manual-entry/manual-entry-idempotency.service';
import { ManualEntryOrderValidator } from '../src/purely-profit/operations/scan-ordering/manual-entry/manual-entry-order-validator.service';
import { ManualEntryScanOrderWriter } from '../src/purely-profit/operations/scan-ordering/manual-entry/manual-entry-scan-order-writer.service';
import { ScanOrderingRealtimeService } from '../src/purely-club/scan-ordering/scan-ordering-realtime.service';
import { MembershipDowngradeService } from '../src/purely-profit/member/platform-membership/membership-downgrade.service';
import { TelemetryValidationPipe } from '../src/shared/telemetry-validation.pipe';
import { MANUAL_ENTRY_VOUCHER_ERROR_CODE } from '../src/purely-profit/operations/scan-ordering/manual-entry/manual-entry-voucher.errors';
import {
  buildManualEntryVoucherMenuProducts,
  buildManualEntryVoucherTestOrder,
} from '../src/purely-profit/operations/scan-ordering/manual-entry/manual-entry-voucher.test-helpers';

describe('ManualEntry voucher read/preview HTTP contract (e2e, mocked Prisma)', () => {
  let app: INestApplication<App>;
  let activeUser: AuthenticatedUser;

  const prismaMock = {
    clubVoucherOrder: {
      findFirst: jest.fn(),
      update: jest.fn(),
      updateMany: jest.fn(),
      create: jest.fn(),
      delete: jest.fn(),
      deleteMany: jest.fn(),
    },
    scanOrderingMenuProduct: {
      findMany: jest.fn(),
      update: jest.fn(),
      updateMany: jest.fn(),
      create: jest.fn(),
      delete: jest.fn(),
    },
    store: {
      findUnique: jest.fn(),
      update: jest.fn(),
      updateMany: jest.fn(),
    },
    $transaction: jest.fn(),
  };

  const buildMembership = (
    overrides: Partial<AuthenticatedMembership>,
  ): AuthenticatedMembership => ({
    staffId: 1,
    storeId: 1,
    role: StaffRole.owner,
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
    businessMode: 'catering',
    memberCareEnabled: false,
    ...overrides,
  });

  const buildUser = (membership: AuthenticatedMembership): AuthenticatedUser =>
    ({
      id: 1,
      email: 'owner@example.com',
      phone: '13800138000',
      name: '老板',
      createdAt: new Date(),
      updatedAt: new Date(),
      lastActiveAt: null,
      currentMembership: membership,
    }) as AuthenticatedUser;

  const makeOwner = (businessMode: 'catering' | 'general' = 'catering') =>
    buildUser(buildMembership({ businessMode }));

  const makeCateringManager = () =>
    buildUser(
      buildMembership({
        role: StaffRole.staff,
        permissions: ['scan-ordering:view', 'scan-ordering:order-process'],
        subjectType: 'sub_account',
        subAccountId: 6,
        subAccountRole: StoreSubAccountRole.manager,
        subAccountStatus: StoreSubAccountStatus.active,
        subAccountAssigned: true,
        businessMode: 'catering',
      }),
    );

  const makeNoPermissionStaff = () =>
    buildUser(
      buildMembership({
        role: StaffRole.staff,
        permissions: [],
        subjectType: 'staff',
        businessMode: 'catering',
      }),
    );

  const readPayload = { grouponCode: '123456 789012' };

  const previewPayload = {
    items: [
      { productId: 12, specOptionIds: [11], quantity: 4 },
      { productId: 13, specOptionIds: [21], quantity: 4 },
    ],
    paymentMethod: 'platform',
    diningMode: 'dineIn',
    sourceChannel: 'chunlibao',
    grouponCode: '123456789012',
  };

  beforeAll(async () => {
    const moduleBuilder = Test.createTestingModule({
      controllers: [ManualEntryController],
      providers: [
        ManualEntryOrderService,
        ManualEntryVoucherService,
        ManualEntryVoucherRedemptionService,
        AccessControlService,
        CommerceAccessService,
        StoreBusinessCapabilityService,
        PermissionsGuard,
        BusinessModeGuard,
        { provide: PrismaService, useValue: prismaMock },
        { provide: ManualEntryMenuService, useValue: { listMenu: jest.fn() } },
        {
          provide: ManualEntryPricingService,
          useValue: {
            priceItems: jest.fn(),
            calculateAmounts: jest.fn(),
            toPreviewResponse: jest.fn(),
          },
        },
        { provide: ManualEntryStockService, useValue: {} },
        { provide: ScanOrderingRealtimeService, useValue: {} },
        {
          provide: MembershipDowngradeService,
          useValue: {
            consumeManualEntryQuota: jest.fn(),
            releaseManualEntryQuota: jest.fn(),
          },
        },
        {
          provide: ManualEntryIdempotencyService,
          useValue: {
            ensureValidKey: jest.fn(),
            hashRequest: jest.fn(),
            find: jest.fn(),
            ensureSameRequest: jest.fn(),
            resolveExistingResponse: jest.fn(),
          },
        },
        { provide: ManualEntryOrderValidator, useValue: {} },
        { provide: ManualEntryScanOrderWriter, useValue: {} },
      ],
    }) as TestingModuleBuilder;
    moduleBuilder.overrideGuard(JwtAuthGuard).useValue({
      canActivate: (context: {
        switchToHttp: () => { getRequest: () => { user?: AuthenticatedUser } };
      }): boolean => {
        context.switchToHttp().getRequest().user = activeUser;
        return true;
      },
    });
    const moduleFixture = await moduleBuilder.compile();
    app = moduleFixture.createNestApplication();
    app.useGlobalPipes(new TelemetryValidationPipe());
    await app.init();
  });

  beforeEach(() => {
    jest.clearAllMocks();
    activeUser = makeOwner();
    prismaMock.clubVoucherOrder.findFirst.mockResolvedValue(
      buildManualEntryVoucherTestOrder(),
    );
    prismaMock.scanOrderingMenuProduct.findMany.mockResolvedValue(
      buildManualEntryVoucherMenuProducts(),
    );
    prismaMock.store.findUnique.mockResolvedValue({ name: '测试餐厅' });
  });

  afterAll(async () => {
    await app.close();
  });

  const assertNoWrites = (): void => {
    expect(prismaMock.clubVoucherOrder.update).not.toHaveBeenCalled();
    expect(prismaMock.clubVoucherOrder.updateMany).not.toHaveBeenCalled();
    expect(prismaMock.clubVoucherOrder.create).not.toHaveBeenCalled();
    expect(prismaMock.clubVoucherOrder.delete).not.toHaveBeenCalled();
    expect(
      prismaMock.scanOrderingMenuProduct.updateMany,
    ).not.toHaveBeenCalled();
    expect(prismaMock.store.update).not.toHaveBeenCalled();
    expect(prismaMock.$transaction).not.toHaveBeenCalled();
  };

  it('POST vouchers/read：合法券码返回回填字段与套餐展开，且请求前后无写入', async () => {
    const { body } = await request(app.getHttpServer())
      .post('/profit/scan-ordering/manual-entry/vouchers/read')
      .send(readPayload)
      .expect(201);

    expect(body).toMatchObject({
      usage: 'scan_ordering',
      platform: 'chunlibao',
      voucherCode: '123456789012',
      orderNo: 'VO202612150001',
      status: 'pending',
      voucherVersion: 'v1:501:9:2',
      guestPhone: '13800138000',
      guestPhoneMasked: '138****8000',
      phoneAccess: 'full',
      personCount: 2,
      remark: '少辣',
      storeName: '测试餐厅',
      packageVersionId: 9,
      packageVersion: 2,
      packageName: '双人套餐',
      purchaseQuantity: 2,
      packageOriginalAmountFen: 12800,
      packageDiscountAmountFen: 4000,
      paidAmountFen: 8800,
      inStoreReceivableFen: 0,
    });
    expect(body.packageItems).toHaveLength(2);
    expect(body.packageItems[0]).toMatchObject({
      menuProductName: '招牌牛肉面',
      quantityPerPack: 2,
      purchaseQuantity: 2,
      totalQuantity: 4,
    });
    assertNoWrites();
  });

  it('POST vouchers/read：无 members:view 的餐饮店长子账号只拿到脱敏手机号', async () => {
    activeUser = makeCateringManager();
    const { body } = await request(app.getHttpServer())
      .post('/profit/scan-ordering/manual-entry/vouchers/read')
      .send({ grouponCode: '123456789012' })
      .expect(201);

    expect(body.guestPhone).toBeNull();
    expect(body.guestPhoneMasked).toBe('138****8000');
    expect(body.phoneAccess).toBe('masked');
  });

  it('POST vouchers/read：11 位券码被 DTO 拦截为 400', async () => {
    const { body } = await request(app.getHttpServer())
      .post('/profit/scan-ordering/manual-entry/vouchers/read')
      .send({ grouponCode: '12345678901' })
      .expect(400);
    expect(JSON.stringify(body.message)).toContain('12 位数字');
    expect(prismaMock.clubVoucherOrder.findFirst).not.toHaveBeenCalled();
  });

  it('POST vouchers/read：未知字段被 whitelist 拦截为 400', async () => {
    await request(app.getHttpServer())
      .post('/profit/scan-ordering/manual-entry/vouchers/read')
      .send({ ...readPayload, extra: 'not-allowed' })
      .expect(400);
  });

  it('POST vouchers/read：缺少 scan-ordering:order-process 权限返回 403', async () => {
    activeUser = makeNoPermissionStaff();
    await request(app.getHttpServer())
      .post('/profit/scan-ordering/manual-entry/vouchers/read')
      .send(readPayload)
      .expect(403);
    expect(prismaMock.clubVoucherOrder.findFirst).not.toHaveBeenCalled();
  });

  it('POST vouchers/read：非餐饮门店被业态守卫拒绝 403', async () => {
    activeUser = makeOwner('general');
    await request(app.getHttpServer())
      .post('/profit/scan-ordering/manual-entry/vouchers/read')
      .send(readPayload)
      .expect(403);
    expect(prismaMock.clubVoucherOrder.findFirst).not.toHaveBeenCalled();
  });

  it('POST preview（纯利宝）：返回套餐展开明细、权威报价与报价版本', async () => {
    const { body } = await request(app.getHttpServer())
      .post('/profit/scan-ordering/manual-entry/preview')
      .send(previewPayload)
      .expect(201);

    expect(body).toMatchObject({
      itemsTotal: 128,
      discountAmount: 40,
      payableAmount: 0,
      voucherQuote: {
        usage: 'scan_ordering',
        voucherCode: '123456789012',
        orderNo: 'VO202612150001',
        packageName: '双人套餐',
        purchaseQuantity: 2,
        voucherVersion: 'v1:501:9:2',
        itemsTotalFen: 12800,
        discountAmountFen: 4000,
        paidAmountFen: 8800,
        fulfillmentSalesFen: 8800,
        inStoreReceivableFen: 0,
      },
    });
    expect(body.voucherQuote.quoteVersion).toMatch(/^v1:[0-9a-f]{64}$/);
    expect(body.items).toHaveLength(2);
    expect(body.items[0]).toMatchObject({
      productId: 12,
      productName: '招牌牛肉面',
      quantity: 4,
      unitPrice: 22,
      lineTotal: 88,
    });
    assertNoWrites();
  });

  it('POST preview（纯利宝）：手填券面金额返回 400 业务码且不降级', async () => {
    const { body } = await request(app.getHttpServer())
      .post('/profit/scan-ordering/manual-entry/preview')
      .send({ ...previewPayload, voucherAmount: 100 })
      .expect(400);
    expect(body.code).toBe(
      MANUAL_ENTRY_VOUCHER_ERROR_CODE.FIELD_OVERRIDE_NOT_ALLOWED,
    );
    assertNoWrites();
  });

  it('POST preview（纯利宝）：明细与套餐快照不一致返回 400 业务码', async () => {
    const { body } = await request(app.getHttpServer())
      .post('/profit/scan-ordering/manual-entry/preview')
      .send({
        ...previewPayload,
        items: [
          { productId: 12, specOptionIds: [11], quantity: 3 },
          { productId: 13, specOptionIds: [21], quantity: 4 },
        ],
      })
      .expect(400);
    expect(body.code).toBe(MANUAL_ENTRY_VOUCHER_ERROR_CODE.ITEMS_MISMATCH);
  });

  it('POST preview：缺失 scan-ordering:order-process 权限返回 403', async () => {
    activeUser = makeNoPermissionStaff();
    await request(app.getHttpServer())
      .post('/profit/scan-ordering/manual-entry/preview')
      .send(previewPayload)
      .expect(403);
    expect(prismaMock.clubVoucherOrder.findFirst).not.toHaveBeenCalled();
  });
});
