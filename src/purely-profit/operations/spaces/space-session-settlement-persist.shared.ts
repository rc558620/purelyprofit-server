// 空间会话结账事务后半程：销售单 → 资产核销落账 → 明细重写 → 提成与结算回写 → 预约/空间状态。
//
// 所有写操作都在结账主事务内完成：任何一步失败都整笔回滚，
// 不会出现「销售单开了、卡没扣」或「钱已收、流水没挂单」的半成品状态。
import type { Prisma } from '@prisma/client';
import type { AuthenticatedUser } from '../../auth/strategies/jwt.strategy';
import type { SpaceSettlementSaleOrderPreload } from '../sales-record/sales-record-item-preparation.service';
import type { MarketingConsumptionLinkService } from '../../marketing/marketing-consumption-link.service';
import type { CommissionCoreService } from '../commission/commission-core.service';
import type { SalesRecordResponseDto } from '../sales-record/dto/sales-record.dto';
import { createAutoCheckoutSystemUser } from './space-session-auto-checkout.shared';
import { applyCheckoutAssets } from './space-session-checkout-assets.shared';
import { backfillSpaceAddItemInventoryLogs } from './space-session-inventory-backfill.shared';
import {
  prepareSettlementInTransaction,
  type PreparedSettlementTransaction,
} from './space-session-settlement-prepare.shared';
import { finalizeSettlementTransaction } from './space-session-settlement-finalize.shared';
import { buildSettlementSaleOrderParams } from './space-session-settlement-order.shared';
import type {
  SettleSpaceSessionParams,
  SettleSpaceSessionResult,
} from './space-session-settlement.types';
import type { SpaceSessionSaleOrderService } from './space-session-sale-order.service';
import type { SpaceReservationsStateService } from './space-reservations-state.service';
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
  /** 主事务外并行预读的建单目录与操作员快照 */
  preloadedSaleOrder: SpaceSettlementSaleOrderPreload;
}

export interface SettlementOutcome {
  cancelledReservationId: number | null;
  spaceStatus: SpaceStatusValue;
}

/** 创建结账销售单，并完成多资产核销落账与追加点单库存流水回填 */
const createSettlementSaleOrder = async (
  transaction: Prisma.TransactionClient,
  context: PersistSettlementContext & {
    preloadedSaleOrder: SpaceSettlementSaleOrderPreload;
  },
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
    spaceSettlementPreload: context.preloadedSaleOrder,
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
  // idx_inventory_adjustment_logs_pending_space_session（partial，sale_order_id IS NULL）。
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
      customerId: prepared.checkoutAssets.customerId,
      guestName: latestSession.guestName,
      guestPhone: latestSession.guestPhone,
      balancePaidYuan:
        prepared.checkoutAssets.balanceDeductionMoney.toOutputYuan(),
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

/**
 * 结账主事务落账链路：锁行与快照校验/资产复核 → 销售单+资产落账 → 营销联动 → 明细/提成/会话回写 → 空间状态。
 * 锁顺序（FOR UPDATE）与跨表写顺序保持原样，未调整的纯配置查询已并入事务内单条合并 SQL。
 */
export const runSettlementTransaction = async (
  transaction: Prisma.TransactionClient,
  context: RunSettlementTransactionContext,
): Promise<SettleSpaceSessionResult> => {
  const prepared = await prepareSettlementInTransaction(
    transaction,
    context.params,
  );
  const persistContext: PersistSettlementContext & {
    preloadedSaleOrder: SpaceSettlementSaleOrderPreload;
  } = {
    user: context.user,
    params: context.params,
    prepared,
    services: context.services,
    preloadedSaleOrder: context.preloadedSaleOrder,
  };
  const createdOrder = await createSettlementSaleOrder(
    transaction,
    persistContext,
  );
  await linkSettlementMarketingConsumption(transaction, persistContext);
  const { session, outcome } = await finalizeSettlementTransaction({
    transaction,
    context: persistContext,
    createdOrder,
  });
  // 同事务把本房间已入账（已支付）的自助订单回写 settledAt 并 version+1（B/C 端据此统一显示「已结账」）
  await transaction.selfOrder.updateMany({
    where: {
      sessionId: context.params.session.id,
      paymentStatus: 'paid',
      settledAt: null,
      deletedAt: null,
    },
    data: {
      settledAt: new Date(context.params.checkoutAt),
      version: { increment: 1 },
    },
  });
  return {
    session,
    cancelledReservationId: outcome.cancelledReservationId,
    salesOrder: createdOrder,
    spaceStatus: outcome.spaceStatus,
  };
};
