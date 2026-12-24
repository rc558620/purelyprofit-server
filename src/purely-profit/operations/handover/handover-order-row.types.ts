import {
  SalesPaymentMethod,
  StaffRole,
  StoreSubAccountRole,
} from '@prisma/client';
import type { MoneyDbCentsInput } from '../../../shared/money.utils';

/** 已结账会话行（客人应付 / 退款展示项 / 空间营收）：金额为 MoneyDbCentsInput（Decimal 或 number） */
export type SettledSpaceSessionRow = {
  id: number;
  timeCost: MoneyDbCentsInput | null;
  itemsCost: MoneyDbCentsInput;
  /** 空间套餐券单真实已付（分）：计入本班营业额，不计入本班现金实收 */
  packagePaidAmountFen?: MoneyDbCentsInput | null;
  voucherOrderId?: number | null;
  packageNameSnapshot?: string | null;
  prepaidAmount: MoneyDbCentsInput | null;
  prepaidGrouponCode: string | null;
  prepaidCustomerPaymentMethod: string | null;
  prepaidGrouponPlatform: string | null;
  endTime: Date | null;
  space: { name: string };
  saleOrder: {
    paymentMethod: SalesPaymentMethod;
    /** 团购券码：结账选团购券时展示 */
    grouponCode?: string | null;
    /** 团购平台：结账选团购券时展示（如 taobao/meituan） */
    grouponPlatform?: string | null;
    date: Date;
    operatorNameSnapshot: string | null;
    operatorStaff: {
      name: string;
      role: StaffRole;
      userId: number | null;
      employeeProfile: { subAccounts: { role: string } | null } | null;
    } | null;
  } | null;
  // ─── ⚠️ DO NOT REMOVE sessionRenewRecords ──────────────────────────────
  // 历史背景：BUG-1/5/7 修复前，续费会回写 session.prepaidAmount，
  // 导致"开台预付"和"续费"两个资金池混在一起，产生重复抵扣。
  // 修复后 space-session-renew.service.ts 彻底移除了 prepaid* 回写，
  // 因此 session.prepaidAmount **仅包含开台预付款，不含续费金额**。
  // 退款 / 客人应付计算必须从 sessionRenewRecords 独立累加续费金额，
  // 否则续费付款会被忽略，导致：
  //   1. 续费溢出金额无法退还客户（资金损失）
  //   2. 客人应付多算（多收客户钱）
  // 简化方向：不要试图"用 prepaidAmount 代替"或"去掉 sessionRenewRecords"，
  // 这会恢复 BUG-1/5/7 之前的错误行为。
  sessionRenewRecords: {
    amount: MoneyDbCentsInput;
    paymentMethod: string;
  }[];
};

/**
 * 交班明细商品行：销售订单商品（含扫码点餐 / 空间会话）的展示结构。
 */
export type OrderItemRow = {
  id: number;
  productName: string;
  /** 分类名（可选：旧夹具缺省；用于识别空间套餐消费父行） */
  categoryName?: string | null;
  salePrice: number;
  quantity: number;
  /**
   * id：商品 ID，销售时点库存快照（SaleStockSnapshotIndex）的关联键。
   * 可选仅为兼容测试夹具；SALE_ORDER_ITEM_SELECT 已返回。
   */
  product: { id?: number; stock: number; unit: string } | null;
  order: {
    id: number;
    date: Date;
    paymentMethod: SalesPaymentMethod;
    /** 多资产核销收款构成（分）：会员卡抵台位费金额 */
    cardDeductAmount?: number | null;
    /** 多资产核销收款构成（分）：储值余额支付金额 */
    balancePaidAmount?: number | null;
    /** 手工补录单（录入单子）标识：交班明细按整单合并展示（与退款行组成 2 行） */
    manualEntry: boolean;
    /** 手工补录单就餐方式（dineIn=堂食/takeaway=自取/platform=外卖），用于商品名前缀区分 */
    diningMode: string | null;
    /** 手工补录单来源渠道（meituan/eleme/meituanVoucher/douyin/dianping/other），平台结算时用于展示具体来源 */
    sourceChannel: string | null;
    /** 团购券码：录入单子平台结算时填写，交班明细团购券码列展示 */
    grouponCode: string | null;
    operatorNameSnapshot: string | null;
    /** 扫码点餐订单（purelyClub 下单）：携带桌台号与折扣信息用于展示 */
    scanOrder: {
      /** 商品折扣金额（分） */
      productDiscountAmount: number;
      /** 订单折扣金额（分） */
      orderDiscountAmount: number;
      table: {
        tableCode: string;
      } | null;
      /** 扫码订单商品规格快照：与 saleOrderItems 按展开顺序一一对应 */
      items: Array<{
        productNameSnapshot: string;
        quantity: number;
        specs: Array<{ specOptionNameSnapshot: string }>;
      }>;
    } | null;
    operatorStaff: {
      name: string;
      role: StaffRole;
      userId: number | null;
      employeeProfile: {
        subAccounts: { role: StoreSubAccountRole } | null;
      } | null;
    } | null;
    spaceSession: {
      startTime: Date;
      /** 空间会话商品行规格（非扫码订单的规格来源）：与 saleOrderItems 行级一一对应 */
      sessionItems: Array<{
        productName: string;
        specNames: unknown;
      }>;
      prepaidPaymentMethod: SalesPaymentMethod | null;
      prepaidCustomerPaymentMethod: string | null;
      prepaidGrouponPlatform: string | null;
      prepaidGrouponCode: string | null;
      /** 开台预付款金额（分）：消费行支付方式归属的资金池来源之一 */
      prepaidAmount: number | null;
      /// Step 8.1: renewRecords 已拆为独立表
      sessionRenewRecords: Array<{
        paymentMethod: string;
        amount: number;
        renewedAt: bigint;
        grouponPlatform: string | null;
        grouponCode: string | null;
      }>;
      space: {
        name: string;
      } | null;
      openOperatorNameSnapshot: string | null;
      openOperatorStaff: {
        name: string;
        role: StaffRole;
        userId: number | null;
        employeeProfile: {
          subAccounts: { role: StoreSubAccountRole } | null;
        } | null;
      } | null;
    } | null;
  };
};

/**
 * 支付方式汇总（mapPaymentItems / buildSpaceConsumptionPaymentIndex /
 * resolveOrderItemPaymentMethod）所需的最小字段集。
 *
 * 交班页有两条 SaleOrderItem 查询，结构上都满足本类型，因此支付口径共用一套逻辑：
 * - loadPaymentOrderItems：班次内全量（无 take），仅用于支付汇总，
 *   用 PAYMENT_ORDER_ITEM_SELECT（slim，无深层嵌套展示字段）
 * - loadRecentOrderItems：take 999，用于明细展示 + 库存快照，
 *   用 SALE_ORDER_ITEM_SELECT（全量字段）
 *
 * scanOrder 仅需判断是否为扫码点餐订单（非 null 即归入团购桶），
 * 两条查询的 select 形状不同，故用 unknown 兼容。
 */
export type PaymentOrderItemSource = {
  id: number;
  productName: string;
  /** 分类名（可选：旧夹具缺省；用于识别空间套餐消费父行） */
  categoryName?: string | null;
  salePrice: number;
  quantity: number;
  order: {
    id: number;
    paymentMethod: SalesPaymentMethod;
    /** 多资产核销收款构成（分）：会员卡抵台位费金额 */
    cardDeductAmount?: number | null;
    /** 多资产核销收款构成（分）：储值余额支付金额 */
    balancePaidAmount?: number | null;
    grouponCode: string | null;
    scanOrder: unknown;
    spaceSession: {
      prepaidPaymentMethod: SalesPaymentMethod | null;
      prepaidCustomerPaymentMethod: string | null;
      prepaidGrouponPlatform: string | null;
      prepaidGrouponCode: string | null;
      prepaidAmount: number | null;
      sessionRenewRecords: Array<{
        paymentMethod: string;
        amount: number;
        renewedAt: bigint;
        grouponPlatform: string | null;
        grouponCode: string | null;
      }>;
    } | null;
  };
};

export type RefundOrderRow = {
  id: number;
  date: Date;
  paymentMethod: SalesPaymentMethod;
  totalRevenue: number;
  operatorNameSnapshot: string | null;
  operatorStaff: {
    name: string;
    role: StaffRole;
    userId: number | null;
    employeeProfile: {
      subAccounts: { role: StoreSubAccountRole } | null;
    } | null;
  } | null;
  spaceSession: {
    space: {
      name: string;
    };
  } | null;
};

/** 扫码点餐退款行（SaleOrderRefund）：拒绝订单退款后在交班明细中展示为负数退款行 */
export type SaleOrderRefundRow = {
  id: number;
  /** 退款金额（分）：loader 给 Prisma Decimal，夹具可能给 number */
  amount: MoneyDbCentsInput;
  paymentMethod: SalesPaymentMethod;
  refundedAt: Date;
  saleOrder: {
    id: number;
    date: Date;
    /** 手工补录单（录入单子）标识：退款行商品名展示「堂食/外卖 · xxx」 */
    manualEntry: boolean;
    /** 手工补录单就餐方式：退款行商品名前缀区分堂食/外卖 */
    diningMode: string | null;
    /** 手工补录单来源渠道：退款行支付标签展示具体来源（如退回美团团购） */
    sourceChannel: string | null;
    operatorNameSnapshot: string | null;
    operatorStaff: {
      name: string;
      role: StaffRole;
      userId: number | null;
      employeeProfile: {
        subAccounts: { role: StoreSubAccountRole } | null;
      } | null;
    } | null;
    scanOrder: {
      table: {
        tableCode: string;
      } | null;
    } | null;
    /** 订单商品项：退款行展示原商品名（取第一条） */
    items: Array<{
      productName: string;
      /** 商品当前库存：退款行展示退款后恢复的库存（与下单行保持一致） */
      product: { stock: number; unit: string } | null;
    }>;
  };
};
