import type { Prisma } from '@prisma/client';
import { Money } from '../../../shared/money.utils';
import type { CreateSalesRecordDto } from './dto/sales-record.dto';
import type {
  CreateSalesRecordOptions,
  PreparedSalesItem,
} from './sales-record-item-preparation.service';

/** 建单写库入参：由 Service 组装后交给 sales-record-create-flow.args 落地 Prisma 结构 */
export interface BuildSaleOrderCreateDataParams {
  storeId: number;
  operatorStaffId: number | null;
  operatorNameSnapshot?: string | null;
  orderNo: string;
  dto: CreateSalesRecordDto;
  preparedItems: PreparedSalesItem[];
  totalRevenue: number;
  totalProfit: number;
  totalQuantity: number;
  note: string | null;
  orderDate: Date;
  options?: CreateSalesRecordOptions;
}

type SaleOrderLinkCreateData = Pick<
  Prisma.SaleOrderUncheckedCreateInput,
  'scanOrderId' | 'voucherOrderId' | 'voucherOrderNo'
>;

type ManualEntryCreateData = Pick<
  Prisma.SaleOrderUncheckedCreateInput,
  | 'manualEntry'
  | 'diningMode'
  | 'sourceChannel'
  | 'externalOrderNo'
  | 'guestCount'
  | 'customerPhone'
  | 'diningTableId'
>;

type GrouponSettlementCreateData = Pick<
  Prisma.SaleOrderUncheckedCreateInput,
  | 'customerPaymentMethod'
  | 'grouponCode'
  | 'grouponPlatform'
  | 'settlementChannel'
  | 'voucherCode'
  | 'voucherPlatform'
  | 'voucherFaceAmount'
  | 'grouponSettlementStatus'
  | 'grouponPlatformReceivable'
  | 'grouponPlatformSettledAmount'
  | 'grouponPlatformFee'
>;

/** 扫码订单 / 团购券核销单的唯一来源关联（仅调用方显式传入时落列） */
function buildSaleOrderLinkData(
  options: CreateSalesRecordOptions | undefined,
): SaleOrderLinkCreateData {
  return {
    ...(options?.scanOrderId !== undefined
      ? { scanOrderId: options.scanOrderId }
      : {}),
    ...(options?.voucherOrderId !== undefined
      ? { voucherOrderId: options.voucherOrderId }
      : {}),
    ...(options?.voucherOrderNo !== undefined
      ? { voucherOrderNo: options.voucherOrderNo }
      : {}),
  };
}

/** ─── 手工补录（录入订单）元数据 ───────────────────────────── */
function buildManualEntryData(
  manualEntry: CreateSalesRecordOptions['manualEntry'],
): ManualEntryCreateData {
  if (!manualEntry) return {};
  return {
    manualEntry: true,
    diningMode: manualEntry.diningMode,
    ...(manualEntry.sourceChannel !== undefined
      ? { sourceChannel: manualEntry.sourceChannel }
      : {}),
    ...(manualEntry.externalOrderNo != null
      ? { externalOrderNo: manualEntry.externalOrderNo }
      : {}),
    ...(manualEntry.guestCount != null
      ? { guestCount: manualEntry.guestCount }
      : {}),
    ...(manualEntry.customerPhone != null
      ? { customerPhone: manualEntry.customerPhone }
      : {}),
    ...(manualEntry.diningTableId != null
      ? { diningTableId: manualEntry.diningTableId }
      : {}),
  };
}

/** ─── 团购 / 券 / 平台结算元数据 ───────────────────────────── */
function buildGrouponSettlementData(
  dto: CreateSalesRecordDto,
): GrouponSettlementCreateData {
  return {
    ...(dto.customerPaymentMethod !== undefined
      ? { customerPaymentMethod: dto.customerPaymentMethod }
      : {}),
    ...(dto.grouponCode !== undefined ? { grouponCode: dto.grouponCode } : {}),
    ...(dto.grouponPlatform !== undefined
      ? { grouponPlatform: dto.grouponPlatform }
      : {}),
    ...(dto.settlementChannel !== undefined
      ? { settlementChannel: dto.settlementChannel }
      : {}),
    ...(dto.voucherCode !== undefined ? { voucherCode: dto.voucherCode } : {}),
    ...(dto.voucherPlatform !== undefined
      ? { voucherPlatform: dto.voucherPlatform }
      : {}),
    ...(dto.voucherFaceAmount !== undefined
      ? {
          voucherFaceAmount: Money.fromInputYuan(
            dto.voucherFaceAmount,
          ).toDbCents(),
        }
      : {}),
    ...(dto.settlementStatus !== undefined
      ? { grouponSettlementStatus: dto.settlementStatus }
      : {}),
    ...(dto.platformReceivable !== undefined
      ? {
          grouponPlatformReceivable: Money.fromInputYuan(
            dto.platformReceivable,
          ).toDbCents(),
        }
      : {}),
    ...(dto.platformSettledAmount !== undefined
      ? {
          grouponPlatformSettledAmount: Money.fromInputYuan(
            dto.platformSettledAmount,
          ).toDbCents(),
        }
      : {}),
    ...(dto.platformFee !== undefined
      ? {
          grouponPlatformFee: Money.fromInputYuan(dto.platformFee).toDbCents(),
        }
      : {}),
  };
}

function buildSaleOrderItemsCreate(
  storeId: number,
  preparedItems: PreparedSalesItem[],
): Prisma.SaleOrderItemUncheckedCreateWithoutOrderInput[] {
  return preparedItems.map((item) => ({
    storeId,
    productId: item.productId,
    productName: item.productName,
    categoryName: item.categoryName,
    salePrice: item.salePrice.toDbCents(),
    profit: item.profit.toDbCents(),
    quantity: item.quantity,
    image: item.image ?? null,
  }));
}

/** 组装销售单落库 data（不包含查询 select） */
export function buildSaleOrderCreateData(
  params: BuildSaleOrderCreateDataParams,
): Prisma.SaleOrderUncheckedCreateInput {
  return {
    storeId: params.storeId,
    operatorStaffId: params.operatorStaffId,
    operatorNameSnapshot: params.operatorNameSnapshot ?? null,
    orderNo: params.orderNo,
    totalRevenue: Money.fromInputYuan(params.totalRevenue).toDbCents(),
    totalProfit: Money.fromInputYuan(params.totalProfit).toDbCents(),
    totalQuantity: params.totalQuantity,
    cardDeductAmount: Math.max(0, params.options?.cardDeductAmountCents ?? 0),
    balancePaidAmount: Math.max(0, params.options?.balancePaidAmountCents ?? 0),
    paymentMethod: params.dto.paymentMethod,
    calcMode: params.dto.calcMode,
    note: params.note,
    date: params.orderDate,
    ...buildSaleOrderLinkData(params.options),
    ...buildManualEntryData(params.options?.manualEntry),
    ...buildGrouponSettlementData(params.dto),
    items: {
      create: buildSaleOrderItemsCreate(params.storeId, params.preparedItems),
    },
  };
}

/**
 * 建单成功后的回查字段：与列表接口保持同一 select 形状，
 * 供响应映射生成收款事件 / 操作员角色 / 团购元数据。
 */
export const SALE_ORDER_CREATE_SELECT = {
  id: true,
  storeId: true,
  orderNo: true,
  note: true,
  paymentMethod: true,
  calcMode: true,
  operatorNameSnapshot: true,
  date: true,
  createdAt: true,
  scanOrderId: true,
  // 多资产核销收款构成：收款事件按列拆分卡/余额抵扣
  cardDeductAmount: true,
  balancePaidAmount: true,
  // ─── 手工补录（录入订单）元数据 ─────────────────────────────
  manualEntry: true,
  diningMode: true,
  sourceChannel: true,
  guestCount: true,
  externalOrderNo: true,
  customerPhone: true,
  // ─── 团购 / 券 / 平台结算元数据 ───────────────────────────
  customerPaymentMethod: true,
  grouponCode: true,
  grouponPlatform: true,
  settlementChannel: true,
  voucherCode: true,
  voucherPlatform: true,
  voucherFaceAmount: true,
  grouponSettlementStatus: true,
  grouponPlatformReceivable: true,
  grouponPlatformSettledAmount: true,
  grouponPlatformFee: true,
  items: {
    select: {
      id: true,
      productId: true,
      productName: true,
      categoryName: true,
      salePrice: true,
      profit: true,
      quantity: true,
    },
    orderBy: [{ id: 'asc' }],
  },
  spaceSession: {
    select: {
      status: true,
      storeId: true,
      hourlyRate: true,
      prepaidAmount: true,
      prepaidPaymentMethod: true,
      prepaidCustomerPaymentMethod: true,
      // 开台信息：与列表接口同一 select 形状（新建单通常尚无会话，取 null）
      startTime: true,
      autoCheckout: true,
      // 空间套餐冻结字段：与列表收款事件口径一致
      voucherOrderId: true,
      packageSpacePolicy: true,
      packagePaidAmountFen: true,
      packageNameSnapshot: true,
      openOperatorNameSnapshot: true,
      openOperatorStaff: {
        select: {
          role: true,
          employeeProfile: {
            select: {
              subAccounts: {
                select: { role: true },
              },
            },
          },
        },
      },
      space: {
        select: {
          name: true,
        },
      },
      sessionRenewRecords: {
        select: {
          amount: true,
          paymentMethod: true,
          voucherFaceAmount: true,
        },
        orderBy: [{ id: 'asc' }],
      },
    },
  },
  operatorStaff: {
    select: {
      role: true,
      employeeProfile: {
        select: {
          subAccounts: {
            select: { role: true },
          },
        },
      },
    },
  },
} satisfies Prisma.SaleOrderSelect;

/**
 * 空间结算专用紧凑回查：只查标量列 + items（保留真实 item id / createdAt），
 * 不回查 spaceSession / operatorStaff 等关系（旧路径此时 spaceSession 本就为 null）。
 */
const compactSaleOrderSelectCopy: Prisma.SaleOrderSelect = {
  ...SALE_ORDER_CREATE_SELECT,
};
delete compactSaleOrderSelectCopy.spaceSession;
delete compactSaleOrderSelectCopy.operatorStaff;

export const SALE_ORDER_CREATE_COMPACT_SELECT = compactSaleOrderSelectCopy;
