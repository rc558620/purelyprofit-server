// 纯利宝餐饮团购券核销建单 HTTP 契约测试：DTO 校验、幂等头、建单事务与券绑定条件（mock Prisma）
import {
  ConflictException,
  INestApplication,
  type BadRequestException,
} from '@nestjs/common';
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
import {
  buildManualEntryVoucherQuoteVersion,
  calculateManualEntryVoucherAmounts,
  expandManualEntryVoucherItems,
} from '../src/purely-profit/operations/scan-ordering/manual-entry/manual-entry-voucher.helper';

const STORE_ID = 1;
const IDEMPOTENCY_KEY = 'key-12345678';

const buildQuoteVersion = (): string => {
  const order = buildManualEntryVoucherTestOrder();
  const items = expandManualEntryVoucherItems(order);
  const amounts = calculateManualEntryVoucherAmounts(order, items);
  return buildManualEntryVoucherQuoteVersion({
    storeId: STORE_ID,
    order,
    items,
    amounts,
  });
};

const QUOTE_VERSION = buildQuoteVersion();

describe('ManualEntry voucher redemption HTTP contract (e2e, mocked Prisma)', () => {
  let app: INestApplication<App>;
  let activeUser: AuthenticatedUser;

  const txMock = {
    clubVoucherOrder: {
      findFirst: jest.fn(),
      updateMany: jest.fn(),
    },
    scanOrderingMenuProduct: {
      findMany: jest.fn(),
    },
  };

  const prismaMock = {
    clubVoucherOrder: {
      findFirst: jest.fn(),
      updateMany: jest.fn(),
    },
    scanOrderingMenuProduct: {
      findMany: jest.fn(),
    },
    scanOrderingTable: {
      findUnique: jest.fn(),
    },
    staff: {
      findUnique: jest.fn(),
    },
    store: {
      findUnique: jest.fn(),
    },
    $transaction: jest.fn(),
  };

  const menuMock = { listMenu: jest.fn() };
  const pricingMock = {
    priceItems: jest.fn(),
    calculateAmounts: jest.fn(),
    toPreviewResponse: jest.fn(),
  };
  const stockMock = { reserveStock: jest.fn() };
  const realtimeMock = {
    publishOrderCreated: jest.fn(),
    publishVoucherOrderStatusChanged: jest.fn(),
  };
  const downgradeMock = {
    consumeManualEntryQuota: jest.fn(),
    releaseManualEntryQuota: jest.fn(),
  };
  const idempotencyMock = {
    ensureValidKey: jest.fn(),
    hashRequest: jest.fn(),
    find: jest.fn(),
    ensureSameRequest: jest.fn(),
    resolveExistingResponse: jest.fn(),
    claim: jest.fn(),
    markSucceeded: jest.fn(),
  };
  const validatorMock = { validate: jest.fn() };
  const writerMock = { create: jest.fn() };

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

  const buildUser = (
    membership: AuthenticatedMembership,
    userId = 1,
  ): AuthenticatedUser =>
    ({
      id: userId,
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

  const makeNoPermissionStaff = () =>
    buildUser(
      buildMembership({
        role: StaffRole.staff,
        permissions: [],
        subjectType: 'staff',
        businessMode: 'catering',
      }),
    );

  const buildOrderPayload = (
    overrides: Record<string, unknown> = {},
  ): Record<string, unknown> => ({
    items: [
      { productId: 12, specOptionIds: [11], quantity: 4 },
      { productId: 13, specOptionIds: [21], quantity: 4 },
    ],
    diningMode: 'dineIn',
    paymentMethod: 'platform',
    sourceChannel: 'chunlibao',
    grouponCode: '123456789012',
    quoteVersion: QUOTE_VERSION,
    tableId: 1,
    guestCount: 2,
    remark: '少辣',
    ...overrides,
  });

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
        { provide: ManualEntryMenuService, useValue: menuMock },
        { provide: ManualEntryPricingService, useValue: pricingMock },
        { provide: ManualEntryStockService, useValue: stockMock },
        { provide: ScanOrderingRealtimeService, useValue: realtimeMock },
        { provide: MembershipDowngradeService, useValue: downgradeMock },
        { provide: ManualEntryIdempotencyService, useValue: idempotencyMock },
        { provide: ManualEntryOrderValidator, useValue: validatorMock },
        { provide: ManualEntryScanOrderWriter, useValue: writerMock },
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
    prismaMock.scanOrderingTable.findUnique.mockResolvedValue({
      name: 'A01',
      area: { name: '1楼' },
      type: { name: '大厅' },
    });
    prismaMock.staff.findUnique.mockResolvedValue({
      name: '老板',
      role: 'owner',
      employeeProfile: null,
    });
    prismaMock.store.findUnique.mockResolvedValue({
      name: '测试餐厅',
      ownerId: 1,
    });
    prismaMock.clubVoucherOrder.updateMany.mockResolvedValue({ count: 1 });
    prismaMock.$transaction.mockImplementation(
      async (callback: (client: unknown) => unknown) => await callback(txMock),
    );
    txMock.clubVoucherOrder.findFirst.mockImplementation(
      prismaMock.clubVoucherOrder.findFirst,
    );
    txMock.clubVoucherOrder.updateMany.mockImplementation(
      prismaMock.clubVoucherOrder.updateMany,
    );
    txMock.scanOrderingMenuProduct.findMany.mockImplementation(
      prismaMock.scanOrderingMenuProduct.findMany,
    );

    menuMock.listMenu.mockResolvedValue({ categories: [] });
    stockMock.reserveStock.mockResolvedValue(undefined);
    realtimeMock.publishOrderCreated.mockReset();
    realtimeMock.publishVoucherOrderStatusChanged.mockReset();
    downgradeMock.consumeManualEntryQuota.mockResolvedValue(true);
    downgradeMock.releaseManualEntryQuota.mockResolvedValue(undefined);
    idempotencyMock.ensureValidKey.mockImplementation(
      (key: string | undefined): string => {
        if (!key || key.trim().length < 8) {
          throw new ConflictException(
            '请提供有效的 Idempotency-Key 以录入订单',
          );
        }
        return key;
      },
    );
    idempotencyMock.hashRequest.mockReturnValue('hash-1');
    idempotencyMock.find.mockResolvedValue(null);
    idempotencyMock.ensureSameRequest.mockImplementation(
      (record: { requestHash: string }, requestHash: string): void => {
        if (record.requestHash !== requestHash) {
          throw new ConflictException(
            '幂等键已被其他录入请求使用，请刷新后重试',
          );
        }
      },
    );
    idempotencyMock.resolveExistingResponse.mockReset();
    idempotencyMock.claim.mockResolvedValue(undefined);
    idempotencyMock.markSucceeded.mockResolvedValue(undefined);
    validatorMock.validate.mockResolvedValue(undefined);
    writerMock.create.mockResolvedValue({
      id: 77,
      version: 0,
      orderNo: '#M-20261215-001',
      payableAmount: 8800,
      createdAt: new Date('2026-12-15T12:00:00.000Z'),
      pickupNumber: 3,
      pickupNumberLabel: '003',
    });
  });

  afterAll(async () => {
    await app.close();
  });

  it('POST orders：核销建单返回 201，同一事务写单并条件绑定券（不伪造自核销字段）', async () => {
    const { body } = await request(app.getHttpServer())
      .post('/profit/scan-ordering/manual-entry/orders')
      .set('Idempotency-Key', IDEMPOTENCY_KEY)
      .send(buildOrderPayload())
      .expect(201);

    expect(body).toEqual({
      orderId: 77,
      orderNo: '#M-20261215-001',
      payableAmount: 88,
      createdAt: new Date('2026-12-15T12:00:00.000Z').getTime(),
    });
    expect(prismaMock.$transaction).toHaveBeenCalledTimes(1);
    expect(idempotencyMock.claim).toHaveBeenCalledWith(
      txMock,
      1,
      IDEMPOTENCY_KEY,
      'hash-1',
    );
    expect(validatorMock.validate).toHaveBeenCalledWith(
      STORE_ID,
      expect.objectContaining({ sourceChannel: 'chunlibao' }),
      txMock,
    );
    expect(stockMock.reserveStock).toHaveBeenCalledWith(
      txMock,
      STORE_ID,
      expect.any(Array),
    );
    expect(writerMock.create).toHaveBeenCalledWith(
      txMock,
      expect.objectContaining({
        storeId: STORE_ID,
        actorId: 1,
        amounts: {
          itemsTotalCents: 12800,
          discountCents: 4000,
          payableCents: 8800,
        },
        voucher: expect.objectContaining({
          voucherOrderId: 501,
          voucherOrderNo: 'VO202612150001',
          voucherCode: '123456789012',
          packageName: '双人套餐',
          voucherPaidAmountFen: 8800,
          fulfillmentSalesFen: 8800,
          inStoreReceivableFen: 0,
        }),
      }),
    );
    expect(prismaMock.clubVoucherOrder.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          id: 501,
          voucherCode: '123456789012',
          storeId: STORE_ID,
          platform: 'chunlibao',
          usage: 'scan_ordering',
          refundNo: null,
          usedSessionId: null,
          usedScanOrderId: null,
          packageVersionId: 9,
          packageVersion: 2,
          AND: [
            {
              OR: [
                { status: 'pending' },
                { status: 'used', verifyAt: { not: null } },
              ],
            },
            {
              OR: [
                { expiresAt: null },
                { expiresAt: { gt: expect.any(Date) as Date } },
              ],
            },
          ],
        }),
        data: {
          status: 'used',
          usedAt: expect.any(Date) as Date,
          usedStoreId: STORE_ID,
          usedScanOrderId: 77,
          usedByStaffId: 1,
          usedByStaffName: '老板',
          usedByStaffRole: 'owner',
        },
      }),
    );
    const updateArgs = prismaMock.clubVoucherOrder.updateMany.mock
      .calls[0][0] as { data: Record<string, unknown> };
    expect(updateArgs.data).not.toHaveProperty('verifyAt');
    expect(updateArgs.data).not.toHaveProperty('usedSessionId');
    expect(downgradeMock.releaseManualEntryQuota).not.toHaveBeenCalled();
    expect(realtimeMock.publishOrderCreated).toHaveBeenCalledWith(
      expect.objectContaining({
        storeId: STORE_ID,
        orderId: 77,
        status: 'pending_acceptance',
        paymentStatus: 'paid',
        fulfillmentStatus: 'preparing',
      }),
    );
    expect(realtimeMock.publishVoucherOrderStatusChanged).toHaveBeenCalledWith(
      expect.objectContaining({
        storeId: STORE_ID,
        orderNo: 'VO202612150001',
        voucherCode: '123456789012',
        status: 'used',
      }),
    );
  });

  it('POST orders：同键同请求命中幂等回放，优先于「券已使用」且不重新核销', async () => {
    prismaMock.clubVoucherOrder.findFirst.mockResolvedValue(
      buildManualEntryVoucherTestOrder({
        status: 'used',
        usedScanOrderId: 99,
        usedAt: new Date(),
      }),
    );
    idempotencyMock.find.mockResolvedValue({
      requestHash: 'hash-1',
      resourceId: 77,
      status: 'succeeded',
    });
    idempotencyMock.resolveExistingResponse.mockResolvedValue({
      orderId: 77,
      orderNo: '#M-20261215-001',
      payableAmount: 88,
      createdAt: 1000,
    });

    const { body } = await request(app.getHttpServer())
      .post('/profit/scan-ordering/manual-entry/orders')
      .set('Idempotency-Key', IDEMPOTENCY_KEY)
      .send(buildOrderPayload())
      .expect(201);

    expect(body.orderId).toBe(77);
    expect(prismaMock.clubVoucherOrder.findFirst).not.toHaveBeenCalled();
    expect(prismaMock.clubVoucherOrder.updateMany).not.toHaveBeenCalled();
    expect(prismaMock.$transaction).not.toHaveBeenCalled();
    expect(downgradeMock.consumeManualEntryQuota).not.toHaveBeenCalled();
    expect(
      realtimeMock.publishVoucherOrderStatusChanged,
    ).not.toHaveBeenCalled();
  });

  it('POST orders：同键变参返回 409', async () => {
    idempotencyMock.find.mockResolvedValue({
      requestHash: 'hash-other',
      resourceId: 77,
    });

    await request(app.getHttpServer())
      .post('/profit/scan-ordering/manual-entry/orders')
      .set('Idempotency-Key', IDEMPOTENCY_KEY)
      .send(buildOrderPayload())
      .expect(409);
    expect(prismaMock.$transaction).not.toHaveBeenCalled();
    expect(downgradeMock.consumeManualEntryQuota).not.toHaveBeenCalled();
  });

  it('POST orders：缺少 Idempotency-Key 返回 409 且不建单', async () => {
    await request(app.getHttpServer())
      .post('/profit/scan-ordering/manual-entry/orders')
      .send(buildOrderPayload())
      .expect(409);
    expect(prismaMock.$transaction).not.toHaveBeenCalled();
    expect(prismaMock.clubVoucherOrder.findFirst).not.toHaveBeenCalled();
  });

  it('POST orders：手填券面金额被 DTO 链路拒绝为 400 业务码且不预占额度', async () => {
    const { body } = await request(app.getHttpServer())
      .post('/profit/scan-ordering/manual-entry/orders')
      .set('Idempotency-Key', IDEMPOTENCY_KEY)
      .send(buildOrderPayload({ voucherAmount: 88 }))
      .expect(400);
    expect(body.code).toBe(
      MANUAL_ENTRY_VOUCHER_ERROR_CODE.FIELD_OVERRIDE_NOT_ALLOWED,
    );
    expect(downgradeMock.consumeManualEntryQuota).not.toHaveBeenCalled();
    expect(prismaMock.$transaction).not.toHaveBeenCalled();
  });

  it('POST orders：缺少报价版本返回 400 业务码并归还预占额度', async () => {
    const payload = buildOrderPayload();
    delete (payload as Record<string, unknown>).quoteVersion;
    const { body } = await request(app.getHttpServer())
      .post('/profit/scan-ordering/manual-entry/orders')
      .set('Idempotency-Key', IDEMPOTENCY_KEY)
      .send(payload)
      .expect(400);
    expect(body.code).toBe(
      MANUAL_ENTRY_VOUCHER_ERROR_CODE.QUOTE_VERSION_REQUIRED,
    );
    expect(downgradeMock.releaseManualEntryQuota).toHaveBeenCalledWith(
      STORE_ID,
    );
    expect(realtimeMock.publishOrderCreated).not.toHaveBeenCalled();
  });

  it('POST orders：明细与套餐快照不一致返回 400 业务码，不落单', async () => {
    const { body } = await request(app.getHttpServer())
      .post('/profit/scan-ordering/manual-entry/orders')
      .set('Idempotency-Key', IDEMPOTENCY_KEY)
      .send(
        buildOrderPayload({
          items: [
            { productId: 12, specOptionIds: [11], quantity: 3 },
            { productId: 13, specOptionIds: [21], quantity: 4 },
          ],
        }),
      )
      .expect(400);
    expect(body.code).toBe(MANUAL_ENTRY_VOUCHER_ERROR_CODE.ITEMS_MISMATCH);
    expect(writerMock.create).not.toHaveBeenCalled();
    expect(prismaMock.clubVoucherOrder.updateMany).not.toHaveBeenCalled();
    expect(downgradeMock.releaseManualEntryQuota).toHaveBeenCalledWith(
      STORE_ID,
    );
  });

  it('POST orders：并发抢占失败（券已使用）返回 400 业务码并归还额度', async () => {
    prismaMock.clubVoucherOrder.updateMany.mockResolvedValue({ count: 0 });
    txMock.clubVoucherOrder.findFirst
      .mockResolvedValueOnce(buildManualEntryVoucherTestOrder())
      .mockResolvedValueOnce({
        storeId: STORE_ID,
        platform: 'chunlibao',
        usage: 'scan_ordering',
        status: 'used',
        refundNo: null,
        expiresAt: new Date(Date.now() + 60_000),
        usedSessionId: null,
        usedScanOrderId: 99,
        packageVersionId: 9,
        packageVersion: 2,
      });
    const { body } = await request(app.getHttpServer())
      .post('/profit/scan-ordering/manual-entry/orders')
      .set('Idempotency-Key', IDEMPOTENCY_KEY)
      .send(buildOrderPayload())
      .expect(400);
    expect(body.code).toBe(MANUAL_ENTRY_VOUCHER_ERROR_CODE.USED);
    expect(downgradeMock.releaseManualEntryQuota).toHaveBeenCalledWith(
      STORE_ID,
    );
    expect(realtimeMock.publishOrderCreated).not.toHaveBeenCalled();
  });

  it('POST orders：缺少 scan-ordering:order-process 权限返回 403', async () => {
    activeUser = makeNoPermissionStaff();
    await request(app.getHttpServer())
      .post('/profit/scan-ordering/manual-entry/orders')
      .set('Idempotency-Key', IDEMPOTENCY_KEY)
      .send(buildOrderPayload())
      .expect(403);
    expect(prismaMock.$transaction).not.toHaveBeenCalled();
  });

  it('POST orders：非餐饮门店被业态守卫拒绝 403', async () => {
    activeUser = makeOwner('general');
    await request(app.getHttpServer())
      .post('/profit/scan-ordering/manual-entry/orders')
      .set('Idempotency-Key', IDEMPOTENCY_KEY)
      .send(buildOrderPayload())
      .expect(403);
    expect(prismaMock.$transaction).not.toHaveBeenCalled();
  });

  it('POST orders：未知字段被 whitelist 拒绝 400', async () => {
    const errorPayload = (
      (await request(app.getHttpServer())
        .post('/profit/scan-ordering/manual-entry/orders')
        .set('Idempotency-Key', IDEMPOTENCY_KEY)
        .send(buildOrderPayload({ extra: 'not-allowed' }))
        .expect(400)) as { body: BadRequestException }
    ).body;
    expect(errorPayload).toBeDefined();
    expect(prismaMock.$transaction).not.toHaveBeenCalled();
  });

  it('POST orders：同门店子账号收银员核销记录其经办人快照', async () => {
    activeUser = buildUser(
      buildMembership({
        staffId: 6,
        role: StaffRole.staff,
        permissions: ['scan-ordering:view', 'scan-ordering:order-process'],
        subjectType: 'sub_account',
        subAccountId: 12,
        subAccountRole: StoreSubAccountRole.manager,
        subAccountStatus: StoreSubAccountStatus.active,
        subAccountAssigned: true,
        businessMode: 'catering',
      }),
      6,
    );
    prismaMock.staff.findUnique.mockResolvedValue({
      name: '店长小李',
      role: 'staff',
      employeeProfile: { subAccounts: { role: 'manager' } },
    });

    await request(app.getHttpServer())
      .post('/profit/scan-ordering/manual-entry/orders')
      .set('Idempotency-Key', IDEMPOTENCY_KEY)
      .send(buildOrderPayload())
      .expect(201);

    expect(prismaMock.clubVoucherOrder.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          usedByStaffId: 6,
          usedByStaffName: '店长小李',
          usedByStaffRole: 'manager',
        }) as Record<string, unknown>,
      }),
    );
  });
});
