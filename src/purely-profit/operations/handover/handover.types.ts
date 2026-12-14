import { EmployeeShiftType, Prisma } from '@prisma/client';
import type { AuthenticatedUser } from '../../auth/strategies/jwt.strategy';
import type { HandoverShiftInfoDto } from './dto/handover-page.dto';
import type { SaleStockSnapshotIndex } from './handover-stock-snapshot';
import type {
  OrderItemRow,
  PaymentOrderItemSource,
  SaleOrderRefundRow,
  SettledSpaceSessionRow,
} from './handover-order-row.types';

export type MembershipContext = NonNullable<
  AuthenticatedUser['currentMembership']
>;

export type DisplayOperatorInfo = {
  name: string | null;
  avatar?: string;
  staffId: number | null;
};

export type OwnedShiftSelection = {
  isCashier: boolean;
  cashierEmployeeId: number | null;
  ownedExactShiftRecord: ShiftRecordRow | null;
};

export type ShiftRecordRow = {
  id?: number;
  employeeId?: number | null;
  employeeName: string;
  shiftType: EmployeeShiftType | null;
  shiftName?: string | null;
  date: Date;
  startTime: string;
  endTime: string;
  createdAt?: Date;
};

export type HandoverOperationAccess = {
  canOperate: boolean;
  blockedReason: string | null;
};

export const HANDOVER_RECORD_INCLUDE =
  Prisma.validator<Prisma.StoreHandoverRecordInclude>()({
    fromEmployee: { select: { id: true, name: true } },
    toEmployee: { select: { id: true, name: true } },
    additionalValues: {
      select: {
        id: true,
        itemId: true,
        itemNameSnapshot: true,
        value: true,
        createdAt: true,
        updatedAt: true,
        item: {
          select: {
            id: true,
            name: true,
          },
        },
      },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    },
  });

export type HandoverRecordSnapshotFields = {
  employeeShiftIdSnapshot?: number | null;
  fromEmployeeNameSnapshot?: string | null;
  shiftTypeSnapshot?: EmployeeShiftType | null;
  shiftNameSnapshot?: string | null;
  shiftStartTimeSnapshot?: string | null;
  shiftEndTimeSnapshot?: string | null;
};

export type HandoverRecordRow = Prisma.StoreHandoverRecordGetPayload<{
  include: typeof HANDOVER_RECORD_INCLUDE;
}> &
  HandoverRecordSnapshotFields;

/**
 * 交班历史「摘要」列表专用轻量 include：只带员工名，不带附加项。
 *
 * 摘要 DTO（HandoverRecordSummaryDto）只输出标量字段 + fromEmployee.name，
 * 不展示附加项；沿用 HANDOVER_RECORD_INCLUDE 会为每页记录白拉
 * additionalValues（每条约 3~8 行）并多出 additionalValues / item 两次查询。
 * 需要附加项的列表/详情仍用 HANDOVER_RECORD_INCLUDE。
 */
export const HANDOVER_RECORD_SHIFT_INCLUDE =
  Prisma.validator<Prisma.StoreHandoverRecordInclude>()({
    fromEmployee: { select: { id: true, name: true } },
    toEmployee: { select: { id: true, name: true } },
  });

/**
 * 轻量查询结果：基础标量 + 快照字段 + 员工名。
 * 所有「只读 record 基础字段」的服务都应接收该类型，
 * 以便摘要链路复用同一套解析逻辑而不必为附加项买单。
 */
export type HandoverRecordShiftRow = Prisma.StoreHandoverRecordGetPayload<{
  include: typeof HANDOVER_RECORD_SHIFT_INCLUDE;
}> &
  HandoverRecordSnapshotFields;

export type AdditionalItemRow = {
  id: number;
  name: string;
  val?: string;
  createdAt: Date;
  updatedAt: Date;
};

export type ShiftDateRange = {
  startAt: Date;
  endAt: Date;
};

export type RecordShiftSnapshot = {
  employeeId?: number | null;
  employeeName?: string | null;
  shiftType: EmployeeShiftType | null;
  shiftName?: string | null;
  date?: Date;
  startTime: string;
  endTime: string;
};

export type RecordViewContext = {
  referenceDate: Date;
  shiftRecord: RecordShiftSnapshot | null;
  shiftRange: ShiftDateRange;
  operatorName: string;
  operatorAvatar: string | null;
};

/**
 * 班次视图上下文：只含「班次归属 + 时间范围」，不含操作员档案。
 *
 * 详情页营收聚合只依赖 shiftRange，据此可与操作员档案查询并行发起，
 * 不必等 employee → linkedStaff → user 三层头像查询跑完。
 */
export type RecordShiftContext = {
  referenceDate: Date;
  shiftRecord: RecordShiftSnapshot | null;
  /**
   * 统计区间（起点可能已收窄到上一班实际交班时刻）
   */
  shiftRange: ShiftDateRange;
  /**
   * 班次原始开始时间（展示锚点）。
   * shiftRange.startAt 会被上一班交班时刻收窄，不能用作班次日期锚点，
   * 否则前端展示的班次开始时间会随上一班交班时间漂移。
   */
  shiftStartAt: Date;
};

export type ReceiverCandidate = {
  employeeId: number;
  employeeName: string;
  subAccountId: number | null;
  shiftDate?: Date;
  shiftStartTime?: string;
  shiftEndTime?: string;
};

export type ResolvedPageShiftSelection = {
  ownedSelection: OwnedShiftSelection;
  shiftRecord: ShiftRecordRow | null;
  operationShiftRecord: ShiftRecordRow | null;
};

export type HandoverPageMetrics = {
  orderCount: number;
  /** 班次内全量订单明细（slim select），仅用于支付方式金额汇总 */
  paymentOrderItems: PaymentOrderItemSource[];
  /** 班次内最近 999 条订单明细（全量 select），用于明细展示与库存快照 */
  orderItems: OrderItemRow[];
  /** 销售时点库存快照（saleOrderId+productId → afterStock）：库存列展示用 */
  saleStockIndex: SaleStockSnapshotIndex;
  /** 扫码点餐退款行（SaleOrderRefund）：在交班明细中展示为负数退款行 */
  saleOrderRefundItems: SaleOrderRefundRow[];
  additionalRevenueAmount: number;
  spaceRevenueAmount: number;
  refundAmount: number;
  pettyCashAmount: number;
  settledSpaceSessions: SettledSpaceSessionRow[];
  /** 门店主账号 user.id（store.ownerId），用于操作员职位判定 */
  storeOwnerUserId: number | null;
};

export const EMPTY_METRICS: HandoverPageMetrics = {
  orderCount: 0,
  paymentOrderItems: [],
  orderItems: [],
  saleStockIndex: new Map(),
  saleOrderRefundItems: [],
  additionalRevenueAmount: 0,
  spaceRevenueAmount: 0,
  refundAmount: 0,
  pettyCashAmount: 0,
  settledSpaceSessions: [],
  storeOwnerUserId: null,
};

export type ResolvedHandoverPageShiftContext = {
  membership: MembershipContext;
  shiftRecord: ShiftRecordRow | null;
  shiftInfo: HandoverShiftInfoDto;
  operationAccess: HandoverOperationAccess;
  displayOperatorStaffId: number | null;
  receiverCandidate: ReceiverCandidate | null;
  handoverCompletedAndNoUpcomingShift: boolean;
};
