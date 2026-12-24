// 空间会话结账事务后半程：销售单 → 资产核销落账 → 明细重写 → 提成与结算回写 → 预约/空间状态。
//
// 所有写操作都在结账主事务内完成：任何一步失败都整笔回滚，
// 不会出现「销售单开了、卡没扣」或「钱已收、流水没挂单」的半成品状态。
import type { Prisma } from '@prisma/client';
import type { AuthenticatedUser } from '../../auth/strategies/jwt.strategy';
import type { MarketingConsumptionLinkService } from '../../marketing/marketing-consumption-link.service';
import type { CommissionAssignmentRecord } from '../commission/commission.types';
import type { CommissionCoreService } from '../commission/commission-core.service';
import type { SalesRecordResponseDto } from '../sales-record/dto/sales-record.dto';
import { createAutoCheckoutSystemUser } from './space-session-auto-checkout.shared';
import { applyCheckoutAssets } from './space-session-checkout-assets.shared';
import { buildCheckoutSettlementData } from './space-session-checkout-data.shared';
import { backfillSpaceAddItemInventoryLogs } from './space-session-inventory-backfill.shared';
import { SPACE_SESSION_PACKAGE_ITEMS_INCLUDE } from './space-session-package-include.shared';
import {
  prepareSettlementInTransaction,
  type PreparedSettlementTransaction,
  type SettlementLatestSession,
} from './space-session-settlement-prepare.shared';
import { recomputeAndSettleCommissions } from './space-session-settlement-commission.shared';
import {
  buildSettlementSaleOrderParams,
  buildSettlementSessionItemRows,
} from './space-session-settlement-order.shared';
import type {
  SettleSpaceSessionParams,
  SettleSpaceSessionResult,
} from './space-session-settlement.types';
import type { SpaceSessionSaleOrderService } from './space-session-sale-order.service';
import type { SpaceReservationsStateService } from './space-reservations-state.service';
import type { SpaceReservationSessionSnapshot } from './space-reservations.types';
import type {
  SpaceSessionRecord,
  SpaceSessionSettlement,
} from './space-sessions.types';
import type { SpaceStatusValue } from './spaces.constants';

/** 结账落账阶段需要的业务服务（由主 service 注入实例透传） */
export interface SettlementPersistenceServices {
  saleOrderService: SpaceSessionSaleOrderService;
  reservationsStateService: SpaceReservationsStateService;
  marketingConsumptionLinkService: MarketingConsumptionLinkService;
  commissionCoreService: CommissionCoreService;
}

export interface PersistSettlementContext {
  user: AuthenticatedUser;
  params: SettleSpaceSessionParams;
  prepared: PreparedSettlementTransaction;
  services: SettlementPersistenceServices;
}

export interface RunSettlementTransactionContext {
  user: AuthenticatedUser;
  params: SettleSpaceSessionParams;
  services: SettlementPersistenceServices;
}

interface SettlementOutcome {
  cancelledReservationId: number | null;
  spaceStatus: SpaceStatusValue;
}

interface ResolveSettlementOutcomeInput {
  latestSession: SettlementLatestSession;
  spaceId: number;
  enableDirtyRoom: boolean;
  reservationsStateService: SpaceReservationsStateService;
}

interface CheckoutSettlementDataInput {
  params: SettleSpaceSessionParams;
  settlement: SpaceSessionSettlement;
  saleOrderId: number;
  commissionAssignments?: CommissionAssignmentRecord[];
}

/** 结账侧团购/券/平台字段 + 提成快照 → 会话落库更新数据 */
const toCheckoutSettlementData = (
  input: CheckoutSettlementDataInput,
): Record<string, unknown> =>
  buildCheckoutSettlementData({
    checkoutAt: input.params.checkoutAt,
    freshSettlement: input.settlement,
    saleOrderId: input.saleOrderId,
    grouponCode: input.params.grouponCode,
    grouponPlatform: input.params.grouponPlatform,
    customerPaymentMethod: input.params.customerPaymentMethod,
    settlementChannel: input.params.settlementChannel,
    voucherCode: input.params.voucherCode,
    voucherPlatform: input.params.voucherPlatform,
    voucherFaceAmount: input.params.voucherFaceAmount,
    skipPrepaidVoucherPersistence: input.params.skipPrepaidVoucherPersistence,
    settlementStatus: input.params.settlementStatus,
    platformReceivable: input.params.platformReceivable,
    platformSettledAmount: input.params.platformSettledAmount,
    platformFee: input.params.platformFee,
    timeFeeMode: input.params.timeFeeMode,
    commissionAssignments: input.commissionAssignments,
  });

/** 创建结账销售单，并完成多资产核销落账与追加点单库存流水回填 */
const createSettlementSaleOrder = async (
  transaction: Prisma.TransactionClient,
  context: PersistSettlementContext,
): Promise<SalesRecordResponseDto> => {
  const { user, params, prepared, services } = context;
  // autoCheckout 会话统一使用系统用户创建销售单：
  // 确保 SaleOrder.operatorStaffId 为 null，交班页显示"空间自动结账"，
  // 无论结账由前端倒计时触发还是后端调度器触发。
  const effectiveUser = params.session.autoCheckout
    ? createAutoCheckoutSystemUser()
    : user;
  const createdOrder = await services.saleOrderService.create(effectiveUser, {
    transaction,
    ...buildSettlementSaleOrderParams(
      params,
      prepared.freshSettlement,
      prepared.checkoutAssets,
    ),
  });
  // be-06：资产核销落账（卡确认扣次 → 余额条件扣减 → 团购券核销绑定），
  // 全部与销售单同一事务：任何一步失败都整笔回滚，不会出现「单开了卡没扣」。
  await applyCheckoutAssets(transaction, {
    resolution: prepared.checkoutAssets,
    storeId: params.session.storeId,
    sessionId: params.session.id,
    saleOrderNo: createdOrder.orderNo,
    spaceNameSnapshot: params.session.space.name,
    operatorStaffId: params.session.autoCheckout
      ? null
      : (user.currentMembership?.staffId ?? null),
  });
  // 追加点单扣库存发生在加单时（早于销售单创建），流水当时无单号可挂；
  // 结账按 relatedSpaceSessionId 等值回填结账单号 —— 命中
  // idx_inventory_adjustment_logs_pending_space_session（partial，sale_order_id IS NULL），
  // 扫描范围与该会话的流水条数相关，不再随全店库存流水增长线性恶化。
  await backfillSpaceAddItemInventoryLogs(transaction, {
    storeId: params.session.storeId,
    sessionId: params.session.id,
    saleOrderId: Number(createdOrder.id),
  });
  return createdOrder;
};

/** F9: 空间结算联动营销中心——按手机号创建/关联会员并写入消费流水（无手机号或金额 <= 0 时内部跳过） */
const linkSettlementMarketingConsumption = async (
  transaction: Prisma.TransactionClient,
  context: PersistSettlementContext,
): Promise<void> => {
  const { params, prepared, services } = context;
  const { latestSession, freshSettlement } = prepared;
  await services.marketingConsumptionLinkService.linkSpaceSettlementConsumption(
    transaction,
    {
      storeId: params.session.storeId,
      guestName: latestSession.guestName,
      guestPhone: latestSession.guestPhone,
      // be-06：会员消费额不能被卡抵扣抹掉（卡是权益核销不是折价）
      totalRevenueYuan: freshSettlement.consumptionRevenue,
      paymentMethod: params.paymentMethod,
      checkoutAt: params.checkoutAt,
      itemsSummary: freshSettlement.orderItems
        .map((item) => item.productName)
        .join('、'),
    },
  );
};

/** Step 8.1: 删除旧 items，重新写入结算时的 items（renewRecords 已在续费时写入独立表） */
const rewriteSettlementSessionItems = async (
  transaction: Prisma.TransactionClient,
  sessionId: number,
  settlement: SpaceSessionSettlement,
): Promise<void> => {
  await transaction.spaceSessionItem.deleteMany({
    where: { sessionId },
  });
  await transaction.spaceSessionItem.createMany({
    data: buildSettlementSessionItemRows(sessionId, settlement),
  });
};

/** 重算服务人员提成并回写会话最终结算快照 */
const updateSettledSession = async (
  transaction: Prisma.TransactionClient,
  context: PersistSettlementContext,
  createdOrder: SalesRecordResponseDto,
): Promise<SpaceSessionRecord> => {
  const { params, prepared, services } = context;
  const commissionAssignments = await recomputeAndSettleCommissions(
    services.commissionCoreService,
    transaction,
    params,
    {
      packageItems: prepared.packageItems,
      isPackageSession: prepared.isPackageSession,
    },
  );
  const nextSession = await transaction.spaceSession.update({
    where: { id: params.session.id },
    data: toCheckoutSettlementData({
      params,
      settlement: prepared.freshSettlement,
      saleOrderId: Number(createdOrder.id),
      commissionAssignments,
    }),
    include: {
      space: {
        select: {
          id: true,
          name: true,
          type: {
            select: {
              name: true,
            },
          },
        },
      },
      sessionItems: {
        orderBy: { sortOrder: 'asc' },
      },
      sessionRenewRecords: {
        orderBy: { id: 'asc' },
      },
      packageItems: SPACE_SESSION_PACKAGE_ITEMS_INCLUDE,
    },
  });
  return nextSession as unknown as SpaceSessionRecord;
};

/** 取消匹配预约并在事务内推导结账后空间状态（保证与写入数据一致，BUG-8） */
const resolveSettlementOutcome = async (
  transaction: Prisma.TransactionClient,
  input: ResolveSettlementOutcomeInput,
): Promise<SettlementOutcome> => {
  const { reservationsStateService, latestSession } = input;
  const cancelledReservationId =
    await reservationsStateService.cancelMatchedReservationAfterCheckout(
      transaction,
      {
        reservationId: latestSession.reservationId,
        guestName: latestSession.guestName,
        guestPhone: latestSession.guestPhone,
        startTime: latestSession.startTime,
        spaceId: latestSession.spaceId,
      } satisfies SpaceReservationSessionSnapshot,
    );
  const spaceStatus =
    await reservationsStateService.resolveReservationBackStatus(
      transaction,
      input.spaceId,
      input.enableDirtyRoom,
    );
  return { cancelledReservationId, spaceStatus };
};

/** 结账事务后半程：落账销售单、核销资产、重写明细、回写会话并推导空间状态 */
export const persistSettlementTransaction = async (
  transaction: Prisma.TransactionClient,
  context: PersistSettlementContext,
): Promise<SettleSpaceSessionResult> => {
  const { params, prepared } = context;
  const createdOrder = await createSettlementSaleOrder(transaction, context);
  await linkSettlementMarketingConsumption(transaction, context);
  await rewriteSettlementSessionItems(
    transaction,
    params.session.id,
    prepared.freshSettlement,
  );
  const nextSession = await updateSettledSession(
    transaction,
    context,
    createdOrder,
  );
  const outcome = await resolveSettlementOutcome(transaction, {
    latestSession: prepared.latestSession,
    spaceId: params.session.spaceId,
    enableDirtyRoom: prepared.latestSpace.enableDirtyRoom,
    reservationsStateService: context.services.reservationsStateService,
  });
  return {
    session: nextSession,
    cancelledReservationId: outcome.cancelledReservationId,
    salesOrder: createdOrder,
    spaceStatus: outcome.spaceStatus,
  };
};

/** 在结账主事务内执行完整落账链路（前半程校验重建 + 后半程写入） */
export const runSettlementTransaction = async (
  transaction: Prisma.TransactionClient,
  context: RunSettlementTransactionContext,
): Promise<SettleSpaceSessionResult> => {
  const prepared = await prepareSettlementInTransaction(
    transaction,
    context.params,
  );
  return persistSettlementTransaction(transaction, {
    user: context.user,
    params: context.params,
    prepared,
    services: context.services,
  });
};
