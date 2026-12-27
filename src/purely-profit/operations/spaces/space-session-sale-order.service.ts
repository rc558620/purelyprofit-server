import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type { AuthenticatedUser } from '../../auth/strategies/jwt.strategy';
import { isSpaceSessionDeductionProductId } from './space-session-settlement-system-item.shared';
import type {
  CreateSalesRecordDto,
  SalesRecordResponseDto,
} from '../sales-record/dto/sales-record.dto';
import { SalesRecordService } from '../sales-record/sales-record.service';
import type { SalesPaymentMethodValue } from '../sales-record/sales-record.types';
import type {
  CreateSalesRecordOptions,
  SpaceSettlementSaleOrderPreload,
} from '../sales-record/sales-record-item-preparation.service';
import type { SpaceSessionItemRecord } from './space-sessions.types';

export interface CreateSessionSaleOrderParams {
  transaction: Prisma.TransactionClient;
  /** 主事务外预读的商品目录与操作员快照（仅空间结算传入） */
  spaceSettlementPreload?: SpaceSettlementSaleOrderPreload;
  storeId: number;
  checkoutAt: number;
  paymentMethod: SalesPaymentMethodValue;
  note?: string;
  items: SpaceSessionItemRecord[];
  totalRevenue: number;
  totalProfit: number;
  totalQuantity: number;
  /** 现场支付渠道现金流水金额（元）：按权威收款构成覆盖默认毛额口径 */
  cashFlowAmountOverride?: number;
  /** 会员卡抵扣台位费金额（分），落 sale_orders.card_deduct_amount 列（营业额组成部分） */
  cardDeductAmount?: number;
  /** 储值余额抵扣金额（分），落 sale_orders.balance_paid_amount 列 */
  balancePaidAmount?: number;
  // ─── 团购 / 券 / 平台结算元数据 ─────────────────────────────
  customerPaymentMethod?: string;
  grouponCode?: string;
  grouponPlatform?: string;
  settlementChannel?: string;
  voucherCode?: string;
  voucherPlatform?: string;
  voucherFaceAmount?: number;
  settlementStatus?: string;
  platformReceivable?: number;
  platformSettledAmount?: number;
  platformFee?: number;
}

@Injectable()
export class SpaceSessionSaleOrderService {
  constructor(private readonly salesRecordService: SalesRecordService) {}

  async create(
    user: AuthenticatedUser,
    params: CreateSessionSaleOrderParams,
  ): Promise<SalesRecordResponseDto> {
    return this.salesRecordService.create(
      user,
      buildSessionSaleRecordDto(params),
      buildSessionSaleRecordOptions(params),
    );
  }
}

function buildSessionSaleRecordDto(
  params: CreateSessionSaleOrderParams,
): CreateSalesRecordDto {
  return {
    storeId: params.storeId,
    // BUG-7 fix: 统一使用 productId 判定抵扣项，与 settlement.shared 口径一致
    items: params.items.map((item) => ({
      productId: item.productId,
      productName: item.productName,
      categoryName: item.categoryName,
      salePrice: isSpaceSessionDeductionProductId(item.productId)
        ? Math.abs(item.salePrice)
        : item.salePrice,
      profit: isSpaceSessionDeductionProductId(item.productId)
        ? Math.abs(item.profit)
        : item.profit,
      quantity: item.quantity,
    })),
    paymentMethod: params.paymentMethod,
    calcMode: 'business',
    ...(params.note ? { note: params.note } : {}),
    date: params.checkoutAt,
    ...buildGrouponDtoFields(params),
  };
}

/** 团购 / 券 / 平台结算元数据透传（字段名与 undefined 省略规则与原实现一致） */
function buildGrouponDtoFields(
  params: CreateSessionSaleOrderParams,
): Partial<CreateSalesRecordDto> {
  return {
    ...(params.customerPaymentMethod !== undefined
      ? { customerPaymentMethod: params.customerPaymentMethod }
      : {}),
    ...(params.grouponCode !== undefined
      ? { grouponCode: params.grouponCode }
      : {}),
    ...(params.grouponPlatform !== undefined
      ? { grouponPlatform: params.grouponPlatform }
      : {}),
    ...(params.settlementChannel !== undefined
      ? { settlementChannel: params.settlementChannel }
      : {}),
    ...(params.voucherCode !== undefined
      ? { voucherCode: params.voucherCode }
      : {}),
    ...(params.voucherPlatform !== undefined
      ? { voucherPlatform: params.voucherPlatform }
      : {}),
    ...(params.voucherFaceAmount !== undefined
      ? { voucherFaceAmount: params.voucherFaceAmount }
      : {}),
    ...(params.settlementStatus !== undefined
      ? { settlementStatus: params.settlementStatus }
      : {}),
    ...(params.platformReceivable !== undefined
      ? { platformReceivable: params.platformReceivable }
      : {}),
    ...(params.platformSettledAmount !== undefined
      ? { platformSettledAmount: params.platformSettledAmount }
      : {}),
    ...(params.platformFee !== undefined
      ? { platformFee: params.platformFee }
      : {}),
  };
}

function buildSessionSaleRecordOptions(
  params: CreateSessionSaleOrderParams,
): CreateSalesRecordOptions {
  return {
    // 追加点单时 session.items 已经扣过库存，结账只生成销售单，不再重复校验/扣减。
    skipInventoryValidationAndDeduction: true,
    // 结账权限已在 checkout service 层验证，无需再检查 sales:create。
    skipAccessCheck: true,
    // 使用会话记录的成交价格/利润，不被当前目录价格覆盖。
    preserveCallerPrices: true,
    transactionClient: params.transaction,
    ...(params.spaceSettlementPreload
      ? { spaceSettlementPreload: params.spaceSettlementPreload }
      : {}),
    // 抵扣项在 items 中以正数存储，营业额/利润必须使用结算层权威口径覆盖。
    totalRevenueOverride: params.totalRevenue,
    totalProfitOverride: params.totalProfit,
    ...(params.cashFlowAmountOverride !== undefined
      ? { cashFlowAmountOverride: params.cashFlowAmountOverride }
      : {}),
    ...(params.cardDeductAmount !== undefined
      ? { cardDeductAmountCents: params.cardDeductAmount }
      : {}),
    ...(params.balancePaidAmount !== undefined
      ? { balancePaidAmountCents: params.balancePaidAmount }
      : {}),
  };
}
