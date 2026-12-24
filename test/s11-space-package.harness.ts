/**
 * S11 隔离数据库验收服务装配：除 Redis / 实时广播 / 访问控制外全部使用真实业务服务与真实 Prisma。
 *
 * - PrismaService 直连隔离库 S11_DATABASE_URL（构造时固定 UTC 会话时区与事务超时）；
 * - RedisService / RedisLockService 使用进程内桩，避免污染开发 Redis 缓存；
 * - 访问控制 / 预约状态 / 营销消费联动 / 缓存失效 / 实时广播 / 会员降级为最小桩；
 * - 结算销售单链路走真实 SalesRecordService（真实写 sale_orders / finance_cash_flow_records / 库存回填）。
 */
import type { ConfigService } from '@nestjs/config';
import { PrismaService } from '../src/prisma/prisma.service';
import type {
  CheckoutSpaceSessionDto,
  CheckoutSpaceSessionPreviewDto,
  OpenSpaceSessionDto,
} from '../src/purely-profit/operations/spaces/dto/space-session.dto';
import type { CommerceAccessService } from '../src/purely-profit/commerce/commerce-access.service';
import type { SpaceReservationsStateService } from '../src/purely-profit/operations/spaces/space-reservations-state.service';
import type { RedisLockService } from '../src/redis/redis-lock.service';
import type { RedisService } from '../src/redis/redis.service';
import type { CacheInvalidatorService } from '../src/redis/invalidator';
import type { RefreshableCacheService } from '../src/redis/refreshable-cache.service';
import type { ScanOrderingRealtimeService } from '../src/purely-club/scan-ordering/scan-ordering-realtime.service';
import type { MembershipDowngradeService } from '../src/purely-profit/member/platform-membership/membership-downgrade.service';
import type { MarketingConsumptionLinkService } from '../src/purely-profit/marketing/marketing-consumption-link.service';
import type { InventoryService } from '../src/purely-profit/goods/inventory/inventory.service';
import { CommissionCoreService } from '../src/purely-profit/operations/commission/commission-core.service';
import { ProductSpecPricingService } from '../src/purely-profit/goods/products/product-spec-pricing.service';
import { SpaceSessionVoucherReadService } from '../src/purely-profit/operations/spaces/space-session-voucher-read.service';
import { SpaceSessionOpenService } from '../src/purely-profit/operations/spaces/space-session-open.service';
import { SpaceSessionWriteService } from '../src/purely-profit/operations/spaces/space-session-write.service';
import { SpaceSessionPreviewService } from '../src/purely-profit/operations/spaces/space-session-preview.service';
import { SpaceSessionTransferService } from '../src/purely-profit/operations/spaces/space-session-transfer.service';
import { SpaceSessionRenewService } from '../src/purely-profit/operations/spaces/space-session-renew.service';
import { SpaceSessionCheckoutLockService } from '../src/purely-profit/operations/spaces/space-session-checkout-lock.service';
import { SpaceSessionCheckoutService } from '../src/purely-profit/operations/spaces/space-session-checkout.service';
import { SpaceSessionSettlementService } from '../src/purely-profit/operations/spaces/space-session-settlement.service';
import { SpaceSessionSaleOrderService } from '../src/purely-profit/operations/spaces/space-session-sale-order.service';
import { SpaceCareRecordWriterService } from '../src/purely-profit/operations/spaces/space-care-record-writer.service';
import { SpacePrintDataService } from '../src/purely-profit/operations/spaces/space-print-data.service';
import { SpacePrintSettingsService } from '../src/purely-profit/operations/spaces/space-print-settings.service';
import { SpaceDashboardSummaryService } from '../src/purely-profit/operations/spaces/space-dashboard-summary.service';
import { SalesRecordService } from '../src/purely-profit/operations/sales-record/sales-record.service';
import { SalesRecordWriteService } from '../src/purely-profit/operations/sales-record/sales-record-write.service';
import { SalesRecordItemPreparationService } from '../src/purely-profit/operations/sales-record/sales-record-item-preparation.service';
import { SalesRecordCreateFlowService } from '../src/purely-profit/operations/sales-record/sales-record-create-flow.service';
import { SalesRecordIdempotencyService } from '../src/purely-profit/operations/sales-record/sales-record-idempotency.service';
import type { S11StoreEnv } from './s11-space-package.fixtures';
import { resolveS11DatabaseUrl } from './s11-space-package.fixtures';

/** 隔离库 PrismaClient：显式覆盖连接串与超时，避免读取 .env 里的开发库 */
export function createS11Prisma(): PrismaService {
  const url = resolveS11DatabaseUrl();
  const config = new Map<string, unknown>([
    ['database.url', url],
    ['database.poolMax', 16],
    ['database.poolMin', 1],
    ['database.poolIdleTimeoutMs', 30_000],
    ['database.poolConnectionTimeoutMs', 10_000],
    ['database.statementTimeoutMs', 20_000],
    ['database.lockTimeoutMs', 20_000],
    ['database.pgMaxConnections', 100],
    ['cluster.workers', 1],
    ['app.slowQueryLogEnabled', false],
    ['app.sqlMetricsEnabled', false],
    ['app.slowQueryThresholdMs', 80],
    ['app.sqlMetricsSampleRate', 1],
  ]);
  const configService = {
    get: (key: string) => config.get(key),
  } as unknown as ConfigService;
  return new PrismaService(configService);
}

/** 进程内假 Redis（兼容 RedisService 用到的 set/get/del/getJson/setJson/getClient） */
class S11FakeRedisService {
  private readonly store = new Map<string, string>();

  getClient(): {
    set: (
      key: string,
      value: string,
      ...args: Array<string | number>
    ) => Promise<string | null>;
    eval: (
      script: string,
      numKeys: number,
      key: string,
      token: string,
    ) => Promise<number>;
  } {
    return {
      set: (key, value, ...args) => {
        const hasNx = args.some((arg) => String(arg).toUpperCase() === 'NX');
        if (hasNx && this.store.has(key)) {
          return Promise.resolve(null);
        }
        this.store.set(key, value);
        return Promise.resolve('OK');
      },
      eval: (_script, _numKeys, key, token) => {
        if (this.store.get(key) === token) {
          this.store.delete(key);
          return Promise.resolve(1);
        }
        return Promise.resolve(0);
      },
    };
  }

  get(key: string): Promise<string | null> {
    return Promise.resolve(this.store.get(key) ?? null);
  }

  set(key: string, value: string, _ttlSeconds?: number): Promise<void> {
    this.store.set(key, value);
    return Promise.resolve();
  }

  del(key: string): Promise<void> {
    this.store.delete(key);
    return Promise.resolve();
  }

  getJson<T>(key: string): Promise<T | null> {
    const raw = this.store.get(key);
    if (!raw) return Promise.resolve(null);
    return Promise.resolve(JSON.parse(raw) as T);
  }

  setJson(key: string, value: unknown, _ttlSeconds?: number): Promise<void> {
    this.store.set(key, JSON.stringify(value));
    return Promise.resolve();
  }
}

export interface S11Harness {
  prisma: PrismaService;
  env: S11StoreEnv;
  services: {
    voucherRead: SpaceSessionVoucherReadService;
    open: SpaceSessionOpenService;
    write: SpaceSessionWriteService;
    preview: SpaceSessionPreviewService;
    checkout: SpaceSessionCheckoutService;
    settlement: SpaceSessionSettlementService;
    transfer: SpaceSessionTransferService;
    renew: SpaceSessionRenewService;
    dashboardSummary: SpaceDashboardSummaryService;
    printData: SpacePrintDataService;
    salesRecord: SalesRecordService;
    specPricing: ProductSpecPricingService;
  };
  calls: {
    voucherStatusChanged: Array<Record<string, unknown>>;
    sessionSettled: Array<Record<string, unknown>>;
    cacheInvalidated: Array<string>;
    consumptionLinks: Array<Record<string, unknown>>;
  };
  /** 权限开关：无 commission:view 时读券/会话/结账响应应裁剪提成关联 */
  setCanViewCommission(value: boolean): void;
  /** 下一次（或接下来 N 次）开台分布式锁拒绝获取，用于幂等回放分支 */
  failNextLockAcquire(times?: number): void;
}

/** 装配绑定到 env 的真实服务 + 最小桩 */
export function createS11Harness(
  prisma: PrismaService,
  env: S11StoreEnv,
): S11Harness {
  let canViewCommission = true;
  let failLockCount = 0;
  const calls: S11Harness['calls'] = {
    voucherStatusChanged: [],
    sessionSettled: [],
    cacheInvalidated: [],
    consumptionLinks: [],
  };

  const commerceAccess = {
    ensureCanAccessStore: () => Promise.resolve(undefined),
    canAccessStoreWithPermission: (
      _user: unknown,
      _storeId: number,
      permission: string,
    ) =>
      Promise.resolve(
        permission === 'commission:view' ? canViewCommission : true,
      ),
    findOperatorStaffIdForStore: () => Promise.resolve(env.ownerStaffId),
    resolveSingleStoreId: () => Promise.resolve(env.storeId),
  } as unknown as CommerceAccessService;

  const reservationsState = {
    ensureReservationCanBeFulfilled: () => Promise.resolve(undefined),
    cancelMatchedReservationAfterCheckout: () => Promise.resolve(null),
    resolveReservationBackStatus: () => Promise.resolve('idle'),
  } as unknown as SpaceReservationsStateService;

  const redisLock = {
    acquireLock: (key: string) => {
      if (failLockCount > 0) {
        failLockCount -= 1;
        return Promise.resolve(null);
      }
      return Promise.resolve({ key, value: `s11-${Date.now()}` });
    },
    releaseLock: () => Promise.resolve(undefined),
  } as unknown as RedisLockService;

  const fakeRedis = new S11FakeRedisService();
  const redisService = fakeRedis as unknown as RedisService;

  const cacheInvalidator = {
    invalidateSpacesReadCaches: (storeId: number) => {
      calls.cacheInvalidated.push(`spaces:${storeId}`);
      return Promise.resolve();
    },
    invalidateSalesDerived: (storeId: number) => {
      calls.cacheInvalidated.push(`sales:${storeId}`);
      return Promise.resolve();
    },
  } as unknown as CacheInvalidatorService;

  const refreshableCache = {
    getOrLoadRefreshableJson: <T>(options: {
      loadValue: () => Promise<T>;
    }): Promise<T> => options.loadValue(),
  } as unknown as RefreshableCacheService;

  const realtime = {
    publishVoucherOrderStatusChanged: (payload: Record<string, unknown>) => {
      calls.voucherStatusChanged.push(payload);
    },
    publishSpaceSessionSettled: (payload: Record<string, unknown>) => {
      calls.sessionSettled.push(payload);
    },
  } as unknown as ScanOrderingRealtimeService;

  const downgrade = {
    assertSpaceCanOpen: () => Promise.resolve(undefined),
    assertAdditionalEnabled: () => Promise.resolve(undefined),
  } as unknown as MembershipDowngradeService;

  const consumptionLink = {
    linkSpaceSettlementConsumption: (
      _tx: unknown,
      payload: Record<string, unknown>,
    ) => {
      calls.consumptionLinks.push(payload);
      return Promise.resolve();
    },
    invalidateMarketingDerived: () => Promise.resolve(undefined),
  } as unknown as MarketingConsumptionLinkService;

  const inventoryStub = {
    recordSaleDeduction: () => Promise.resolve(undefined),
  } as unknown as InventoryService;

  const commissionCore = new CommissionCoreService(prisma);
  const careRecordWriter = new SpaceCareRecordWriterService(prisma);
  const printDataService = new SpacePrintDataService(prisma);
  const printSettingsService = new SpacePrintSettingsService(
    prisma,
    commerceAccess,
  );
  const specPricing = new ProductSpecPricingService(prisma);

  const itemPrep = new SalesRecordItemPreparationService(prisma);
  const createFlow = new SalesRecordCreateFlowService(prisma, inventoryStub);
  const idempotency = new SalesRecordIdempotencyService(prisma);
  const salesWrite = new SalesRecordWriteService(
    prisma,
    cacheInvalidator,
    commerceAccess,
    inventoryStub,
    itemPrep,
    createFlow,
    downgrade,
    idempotency,
  );
  const salesRecord = new SalesRecordService(
    {} as never,
    salesWrite,
    {} as never,
    commerceAccess,
  );
  const saleOrderService = new SpaceSessionSaleOrderService(salesRecord);

  const settlement = new SpaceSessionSettlementService(
    prisma,
    saleOrderService,
    cacheInvalidator,
    redisService,
    reservationsState,
    consumptionLink,
    commissionCore,
    careRecordWriter,
    realtime,
  );
  const checkoutLock = new SpaceSessionCheckoutLockService(redisService);
  const checkout = new SpaceSessionCheckoutService(
    prisma,
    commerceAccess,
    checkoutLock,
    settlement,
    printDataService,
    printSettingsService,
  );
  const voucherRead = new SpaceSessionVoucherReadService(
    prisma,
    commerceAccess,
  );
  const livePreviewPublisher = {
    publishForSession: (): Promise<void> => Promise.resolve(),
    publishFromSessionRecord: (): Promise<void> => Promise.resolve(),
  } as never;
  const open = new SpaceSessionOpenService(
    prisma,
    commerceAccess,
    reservationsState,
    redisLock,
    realtime,
    commissionCore,
    downgrade,
    cacheInvalidator,
    livePreviewPublisher,
  );
  const write = new SpaceSessionWriteService(
    prisma,
    specPricing,
    cacheInvalidator,
    livePreviewPublisher,
  );
  const preview = new SpaceSessionPreviewService(
    prisma,
    commerceAccess,
    refreshableCache,
  );
  const transfer = new SpaceSessionTransferService(
    prisma,
    commerceAccess,
    reservationsState,
    cacheInvalidator,
    livePreviewPublisher,
  );
  const renew = new SpaceSessionRenewService(
    prisma,
    commerceAccess,
    redisLock,
    cacheInvalidator,
    livePreviewPublisher,
  );
  const dashboardSummary = new SpaceDashboardSummaryService(prisma);

  return {
    prisma,
    env,
    services: {
      voucherRead,
      open,
      write,
      preview,
      checkout,
      settlement,
      transfer,
      renew,
      dashboardSummary,
      printData: printDataService,
      salesRecord,
      specPricing,
    },
    calls,
    setCanViewCommission: (value: boolean) => {
      canViewCommission = value;
    },
    failNextLockAcquire: (times = 1) => {
      failLockCount = times;
    },
  };
}

/** 小工具：等待若干毫秒（并发屏障/轮询用） */
export const delayMs = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

/** 读券后按锁定计费提交开台（携带读券返回的 voucherOrderId/openQuoteVersion/idempotencyKey） */
export const readVoucherAndOpen = async (
  h: S11Harness,
  order: { id: number; voucherCode: string | null },
  spaceId: number,
  extra: Partial<OpenSpaceSessionDto> = {},
) => {
  const read = await h.services.voucherRead.readVoucher(
    h.env.user,
    order.voucherCode ?? '',
    spaceId,
  );
  if (read.packageKind !== 'space_fixed' || !read.openQuoteVersion) {
    throw new Error('读券未返回空间套餐锁定信息');
  }
  const opened = await h.services.open.openSession(h.env.user, spaceId, {
    billingMode: read.billing!.billingMode as
      | 'items'
      | 'mixed'
      | 'timed'
      | 'countdown',
    ...(read.billing!.hourlyRateFen != null
      ? { hourlyRate: read.billing!.hourlyRateFen / 100 }
      : {}),
    voucherOrderId: order.id,
    openQuoteVersion: read.openQuoteVersion,
    idempotencyKey: `s11-open-${order.id}`,
    guestName: '张三',
    guestPhone: '13800138000',
    guestCount: 2,
    ...extra,
  });
  return { read, opened, sessionId: Number(opened.id) };
};

/** 结账预览 → 提交结账（默认 expectedPayable 取预览 totalAmount） */
export const previewAndCheckoutSession = async (
  h: S11Harness,
  sessionId: number,
  options: {
    preview?: CheckoutSpaceSessionPreviewDto;
    paymentMethod?: CheckoutSpaceSessionDto['paymentMethod'];
    settlements?: CheckoutSpaceSessionDto['settlements'];
    expectedPayable?: number;
  } = {},
) => {
  const preview = await h.services.checkout.previewSpaceSessionCheckout(
    h.env.user,
    sessionId,
    options.preview ?? {},
  );
  const checkout = await h.services.checkout.checkoutSpaceSession(
    h.env.user,
    sessionId,
    {
      paymentMethod: options.paymentMethod ?? 'cash',
      lockId: preview.lockId,
      lockedAt: preview.lockedAt,
      expectedPayable: options.expectedPayable ?? preview.preview.totalAmount,
      ...(options.settlements ? { settlements: options.settlements } : {}),
    },
  );
  return { preview, checkout };
};
