import { SpaceBillingMode, SpaceSessionStatus } from '@prisma/client';
import type { AuthenticatedUser } from '../../auth/strategies/jwt.strategy';
import type { SalesRecordResponseDto } from '../sales-record/dto/sales-record.dto';
import type {
  SettleSpaceSessionParams,
  SettleSpaceSessionResult,
} from './space-session-settlement.types';
import type { SpaceSessionSettlementRecord } from './space-sessions.types';

export const createSpaceTestUser = (): AuthenticatedUser => ({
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
});

export const createSpaceCheckoutAt = (): number =>
  new Date(2026, 5, 4, 10, 30, 0).getTime();

export const createSalesOrderResponse = (): SalesRecordResponseDto =>
  ({ id: '12', orderNo: '#20260604-001' }) as SalesRecordResponseDto;

export const createSpaceSessionRecord = (): SpaceSessionSettlementRecord =>
  ({
    id: 9,
    storeId: 18,
    spaceId: 7,
    reservationId: 5,
    guestName: '张三',
    guestPhone: '13800138000',
    guestCount: 2,
    startTime: new Date(2026, 5, 4, 9, 0, 0),
    endTime: null,
    billingMode: SpaceBillingMode.items,
    hourlyRate: null,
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
    /// Step 8.1: items 已拆为独立表
    sessionItems: [
      {
        id: 1,
        sessionId: 9,
        productId: '201',
        productName: '可乐',
        categoryName: '饮品',
        salePrice: 2000, // DB 存储为分（20元）
        profit: 800, // DB 存储为分（8元）
        quantity: 1,
        sortOrder: 0,
        createdAt: new Date(2026, 5, 4, 9, 0, 0),
      },
    ],
    itemsCost: 2000, // DB 存储为分（20元）
    /// Step 8.1: renewRecords 已拆为独立表
    sessionRenewRecords: [],
    commissionAssignments: null,
    status: SpaceSessionStatus.active,
    saleOrderId: null,
    createdAt: new Date(2026, 5, 4, 9, 0, 0),
    updatedAt: new Date(2026, 5, 4, 9, 30, 0),
    space: {
      id: 7,
      name: 'A01',
      enableDirtyRoom: true,
      type: {
        name: '台球桌',
      },
    },
  }) as SpaceSessionSettlementRecord;

export const createSettleSpaceSessionParams = (): SettleSpaceSessionParams => ({
  session: createSpaceSessionRecord(),
  checkoutAt: createSpaceCheckoutAt(),
  paymentMethod: 'cash',
  note: '空间结账',
  settlement: {
    durationMinutes: 90,
    durationLabel: '1小时30分钟',
    timeCost: 0,
    itemsCost: 20, // 业务层单位为元
    renewDeduction: 0,
    prepaidDeduction: 0,
    selfOrderDeduction: 0,
    voucherConsumption: 0,
    packageConsumption: 0,
    cardDeduction: 0,
    totalAmount: 20,
    orderItems: [
      {
        productId: '201',
        productName: '可乐',
        categoryName: '饮品',
        salePrice: 20, // 业务层单位为元
        profit: 8,
        quantity: 1,
        lineTotal: 20, // salePrice × quantity
      },
    ],
    grossRevenue: 20,
    grossProfit: 8,
    consumptionRevenue: 20,
    totalRevenue: 20,
    totalProfit: 8,
    totalQuantity: 1,
  },
  renewRecords: [],
});

export const createUpdatedSpaceSession = () => {
  const checkoutAt = createSpaceCheckoutAt();
  const session = createSpaceSessionRecord();
  return {
    ...session,
    endTime: new Date(checkoutAt),
    timeCost: 0, // Int (cents)
    status: SpaceSessionStatus.settled,
    saleOrderId: 12,
  };
};

export const createSettleSpaceSessionResult = (): SettleSpaceSessionResult => ({
  session: createUpdatedSpaceSession(),
  cancelledReservationId: null,
  salesOrder: createSalesOrderResponse(),
  spaceStatus: 'idle',
});

export const expectedSalesRecordCreateOptions = {
  skipInventoryValidationAndDeduction: true,
  skipAccessCheck: true,
  preserveCallerPrices: true,
} as const;

export interface SettlementTxMockOverrides {
  latestSession?: Record<string, unknown>;
  latestSpace?: Record<string, unknown>;
  sessionItems?: unknown[];
  renewRecords?: unknown[];
  packageItems?: unknown[];
  commissionServices?: unknown[];
  backStatusFacts?: Record<string, unknown>;
}

/** 按合并后 SQL 文本路由 $queryRaw mock：FOR UPDATE 会话 → FOR UPDATE 空间 → 合并明细包 → 空间状态事实 */
export const mockSettlementTxReads = (
  transactionClient: {
    $queryRaw: jest.Mock;
    spaceSession: { updateMany: jest.Mock };
  },
  session: SpaceSessionSettlementRecord,
  overrides: SettlementTxMockOverrides = {},
): void => {
  const latestSession = {
    status: 'active',
    updatedAt: session.updatedAt,
    reservationId: session.reservationId,
    guestName: session.guestName,
    guestPhone: session.guestPhone,
    startTime: session.startTime,
    countdownMinutes: session.countdownMinutes ?? null,
    spaceId: session.spaceId,
    customerId: null,
    activeCardId: null,
    voucherOrderId: session.voucherOrderId ?? null,
    packageSpacePolicy: session.packageSpacePolicy ?? null,
    packageIncludedMinutes: session.packageIncludedMinutes ?? null,
    packageHourlyRateFen: session.packageHourlyRateFen ?? null,
    packagePaidAmountFen: session.packagePaidAmountFen ?? null,
    packageCostFen: session.packageCostFen ?? null,
    packageNameSnapshot: session.packageNameSnapshot ?? null,
    ...overrides.latestSession,
  };
  const latestSpace = {
    id: session.spaceId,
    enableDirtyRoom: session.space.enableDirtyRoom,
    name: session.space.name,
    typeName: session.space.type.name,
    cleanedAt: null,
    ...overrides.latestSpace,
  };
  const sourceBundle = {
    txSessionItems: overrides.sessionItems ?? session.sessionItems ?? [],
    txRenewRecords: overrides.renewRecords ?? [],
    txPackageItems: overrides.packageItems ?? [],
    commissionServices: overrides.commissionServices ?? [],
  };
  const backStatusFacts = overrides.backStatusFacts ?? {
    hasActiveSession: false,
    hasPendingReservation: false,
    lastSettledEndTime: null,
  };
  transactionClient.$queryRaw.mockImplementation(
    (strings: unknown, ..._values: unknown[]) => {
      const sql = Array.isArray(strings)
        ? strings.join(' ')
        : typeof strings === 'string'
          ? strings
          : '';
      if (sql.includes('FROM space_sessions') && sql.includes('FOR UPDATE')) {
        return Promise.resolve([latestSession]);
      }
      if (sql.includes('FROM spaces') && sql.includes('FOR UPDATE')) {
        return Promise.resolve([latestSpace]);
      }
      if (sql.includes('"txSessionItems"')) {
        return Promise.resolve([sourceBundle]);
      }
      if (sql.includes('"hasActiveSession"')) {
        return Promise.resolve([backStatusFacts]);
      }
      return Promise.resolve([]);
    },
  );
  transactionClient.spaceSession.updateMany.mockResolvedValue({ count: 1 });
};

export const createSpaceTransactionClient = () => ({
  $queryRaw: jest.fn(),
  spaceSession: {
    findUnique: jest.fn(),
    update: jest.fn(),
    updateMany: jest.fn().mockResolvedValue({ count: 1 }),
  },
  /// Step 8.1: 新增 spaceSessionItem 和 spaceSessionRenewRecord
  spaceSessionItem: {
    findMany: jest.fn().mockResolvedValue([]),
    deleteMany: jest.fn(),
    createMany: jest.fn(),
  },
  selfOrder: {
    count: jest.fn().mockResolvedValue(0),
    findMany: jest.fn().mockResolvedValue([]),
    updateMany: jest.fn().mockResolvedValue({ count: 0 }),
  },
  spaceSessionRenewRecord: {
    findMany: jest.fn().mockResolvedValue([]),
    create: jest.fn(),
  },
  spaceSessionPackageItem: {
    findMany: jest.fn().mockResolvedValue([]),
  },
  space: {
    findUnique: jest.fn(),
    update: jest.fn(),
  },
  spaceReservation: {
    findMany: jest.fn(),
    findFirst: jest.fn(),
    update: jest.fn(),
    updateMany: jest.fn(),
  },
  /// 结账回填追加点单库存流水的销售单号（默认命中 0 行，避免污染其他用例）
  inventoryAdjustmentLog: {
    updateMany: jest.fn().mockResolvedValue({ count: 0 }),
  },
});
