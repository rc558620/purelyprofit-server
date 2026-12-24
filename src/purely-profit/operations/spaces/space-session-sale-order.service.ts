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
import type { SpaceSessionItemRecord } from './space-sessions.types';

export interface CreateSessionSaleOrderParams {
  transaction: Prisma.TransactionClient;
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
  /**
   * be-06：会员卡抵扣台位费金额（分）。
   * 落 sale_orders.card_deduct_amount 列——该金额是营业额组成部分（权益核销），
   * 报表按列拆分「现金 / 卡抵扣 / 储值余额」三种收款构成。
   */
  cardDeductAmount?: number;
  /**
   * be-06：储值余额抵扣金额（分），落 sale_orders.balance_paid_amount 列。
   */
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
    const dto: CreateSalesRecordDto = {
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
      // ─── 团购 / 券 / 平台结算元数据透传 ─────────────────────────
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

    const salesRecord = await this.salesRecordService.create(user, dto, {
      // 追加点单时 session.items 已经扣过库存，结账只生成销售单，不再重复校验/扣减。
      skipInventoryValidationAndDeduction: true,
      // 结账权限已在 checkout service 层以 operation-entry:create 完成验证，无需再检查 sales:create。
      skipAccessCheck: true,
      // 操作员归属：始终记为实际操作账号（见 resolveOperatorStaffId），不再支持「归属待交班员工」。
      // 会话中的商品价格可能与当前目录价格不一致（如开台后调价），应使用会话记录的价格。
      preserveCallerPrices: true,
      transactionClient: params.transaction,
      // 抵扣项在 items 中以正数存储（代表已收到的预付款/续费），
      // 直接聚合会把抵扣金额当成收入重复计入，因此必须用结算层的权威值覆盖。
      // 结算层传入的是「营业额口径（消费毛额）」：普通会话 = 消费 - 抵扣；
      // 纯消费模式开台团购券时 = 消费 - 抵扣 + 券面（券面是门店真实营收，
      // 不能被负向抵扣行抹掉，否则营业额 / 看板 / 护理档案会显示为 0）。
      totalRevenueOverride: params.totalRevenue,
      totalProfitOverride: params.totalProfit,
      ...(params.cashFlowAmountOverride !== undefined
        ? { cashFlowAmountOverride: params.cashFlowAmountOverride }
        : {}),
      // 多资产核销收款构成随建单同事务直接落列，避免建单响应与落库存在窗口差
      ...(params.cardDeductAmount !== undefined
        ? { cardDeductAmountCents: params.cardDeductAmount }
        : {}),
      ...(params.balancePaidAmount !== undefined
        ? { balancePaidAmountCents: params.balancePaidAmount }
        : {}),
    });

    return salesRecord;
  }
}
