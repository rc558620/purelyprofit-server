import {
  SpaceBillingMode as PrismaSpaceBillingMode,
  SpaceSessionStatus as PrismaSpaceSessionStatus,
  type Prisma,
} from '@prisma/client';

import type { CommissionAssignmentInput } from '../commission/commission.types';

import type {
  SpaceCheckoutSettlementKindValue,
  SpaceCheckoutSettlementTargetValue,
  SpaceCountdownFeeModeValue,
  SpaceCustomerPaymentMethodValue,
  SpaceSettlementChannelValue,
  SpaceSettlementStatusValue,
  SpaceTimeFeeModeValue,
} from './dto/space-session.dto';
import type {
  SpaceBillingModeValue,
  SpaceSessionStatusValue,
} from './spaces.constants';
import type { SalesPaymentMethodValue } from '../sales-record/sales-record.types';

/**
 * space_session_package_items 表行类型（含人员分配；只读履约行，不参与追加合并）
 */
export interface SpaceSessionPackageItemRow {
  id: number;
  sessionId: number;
  voucherOrderSpaceLineId: number;
  kind: string;
  productId: number | null;
  productNameSnapshot: string;
  unitSnapshot: string | null;
  specSignature?: string;
  specsSnapshot?: unknown;
  totalQuantity: number;
  unitPriceFen: number;
  unitCostFen: number | null;
  serviceMinutes: number | null;
  commissionServiceId: number | null;
  commissionServiceNameSnapshot: string | null;
  sortOrder: number;
  assignments?: Array<{
    technicianId: number;
    technicianNameSnapshot: string | null;
    times: number;
  }>;
}

/**
 * space_session_items 表行类型（Prisma include 返回）
 */
export interface SpaceSessionItemRow {
  id: number;
  sessionId: number;
  productId: string;
  productName: string;
  categoryName: string;
  salePrice: number;
  profit: number;
  quantity: number;
  sortOrder: number;
  /** 行来源类型：member_self_order（会员自助下单，已在线支付）/ null/undefined=员工手工追加 */
  sourceType?: string | null;
  /** 行来源支付渠道：balance / wechat（仅自助下单行有值，用于明细展示已在线支付方式） */
  sourceChannel?: string | null;
  /** 来源订单号（自助下单写入；重复回调据此幂等短路） */
  sourceOrderNo?: string | null;
  /** 来源订单行 ID，用于精确追溯 */
  sourceOrderItemId?: number | null;
  /** 规格签名（选项 ID 升序 sha256）；无规格时为 null，参与合并键 */
  specSignature?: string | null;
  /** 规格名快照（如 ["大杯","热"]）；无规格时为 null */
  specNames?: Prisma.JsonValue | null;
  createdAt: Date;
}

/**
 * space_session_renew_records 表行类型（Prisma include 返回）
 */
export interface SpaceSessionRenewRecordRow {
  id: number;
  sessionId: number;
  recordId: string;
  amount: number;
  addedMinutes: number;
  paymentMethod: SalesPaymentMethodValue;
  grouponCode: string | null;
  grouponPlatform: string | null;
  voucherFaceAmount?: number | null;
  note: string | null;
  renewedAt: bigint | number;
  createdAt: Date;
}

/**
 * 消费明细记录（业务视图）
 * 从 space_session_items 表查询后映射，不含 DB 元数据
 */
export interface SpaceSessionItemRecord {
  productId: string;
  productName: string;
  categoryName: string;
  salePrice: number;
  profit: number;
  quantity: number;
  /** 行合计金额 = salePrice × quantity（元） */
  lineTotal: number;
  /** 行来源类型：member_self_order（会员自助下单，已在线支付）/ null=员工手工追加 */
  sourceType?: string | null;
  /** 行来源支付渠道：balance / wechat（仅自助下单行有值，用于明细展示已在线支付方式） */
  sourceChannel?: string | null;
  /** 来源订单号；自助下单写入，用于结算抵扣判定与追溯 */
  sourceOrderNo?: string | null;
  /** 来源订单行 ID */
  sourceOrderItemId?: number | null;
  /** 规格签名（选项 ID 升序 sha256），无规格时为 null；参与合并键 */
  specSignature?: string | null;
  /** 规格名（如 ["大杯","热"]），无规格时为 null；结账重写时必须原样保留 */
  specNames?: string[] | null;
  /**
   * 行创建时间戳（毫秒）：明细 / 结账展示「下单时间」用。
   * 仅读取链路（mapSessionItemRows）填充；结算链路内联构造的行不带此字段。
   */
  createdAt?: number;
}

/**
 * 续费记录（业务视图）
 * 从 space_session_renew_records 表查询后映射
 * recordId 是业务 ID（rn_{uuid}），id 字段不暴露给前端
 */
export interface SpaceSessionRenewRecord {
  id: string; // 业务 ID (recordId)
  amount: number;
  addedMinutes: number;
  paymentMethod: SalesPaymentMethodValue;
  grouponCode?: string;
  grouponPlatform?: string;
  voucherFaceAmount?: number;
  note?: string;
  renewedAt: number;
}

/**
 * 团购券商品成本快照（下单时固化到 club_voucher_orders，单位：分）。
 *
 * 结账预览、结算与券面行利润口径共用：有快照时券面行利润 = 券面 - 成本；
 * 无快照（历史券单）保持「利润 = 券面」原口径，避免历史报表回溯跳动。
 */
export interface GrouponVoucherCostSnapshot {
  /** 券商品单价（分）；空 = 历史数据，按 1 件计 */
  unitPriceFen: number | null;
  /** 券商品单件成本价（分）；空 = 未设置成本价 */
  unitCostFen: number | null;
}

export interface SpaceSessionRecord {
  id: number;
  storeId: number;
  spaceId: number;
  space: {
    id: number;
    name: string;
    type: {
      name: string;
    };
  };
  reservationId: number | null;
  guestName: string | null;
  guestPhone: string | null;
  guestCount: number | null;
  startTime: Date;
  endTime: Date | null;
  billingMode: PrismaSpaceBillingMode;
  hourlyRate: number | null;
  timeCost: number | null;
  countdownMinutes: number | null;
  autoCheckout: boolean | null;
  prepaidPaymentMethod: SalesPaymentMethodValue | null;
  prepaidCustomerPaymentMethod: string | null;
  prepaidSettlementChannel: string | null;
  prepaidGrouponCode: string | null;
  prepaidGrouponPlatform: string | null;
  prepaidVoucherCode: string | null;
  prepaidVoucherPlatform: string | null;
  prepaidNote: string | null;
  prepaidAmount: number | null;
  prepaidVoucherFaceAmount: number | null;
  settlementStatus: string | null;
  platformReceivable: number | null;
  platformSettledAmount: number | null;
  platformFee: number | null;
  timeFeeMode: string | null;
  /// Step 8.1: items 已拆到 space_session_items 表，通过 include 查询
  sessionItems: SpaceSessionItemRow[];
  itemsCost: number;
  /// 服务人员提成分配快照 JSON（[{ technicianId, technicianName, serviceIds, serviceNames, commission(分) }]）
  commissionAssignments: Prisma.JsonValue | null;
  /// Step 8.1: renewRecords 已拆到 space_session_renew_records 表，通过 include 查询
  sessionRenewRecords: SpaceSessionRenewRecordRow[];
  /// 本次开台绑定的空间套餐券单 ID（普通券/无券为空）
  voucherOrderId?: number | null;
  /// 空间套餐锁定规则：no_fee | waived | included_minutes | separately_timed
  packageSpacePolicy?: string | null;
  packageIncludedMinutes?: number | null;
  packageHourlyRateFen?: number | null;
  packagePaidAmountFen?: number | null;
  packageCostFen?: number | null;
  packageNameSnapshot?: string | null;
  /// 空间套餐履约行（只读）
  packageItems?: SpaceSessionPackageItemRow[] | null;
  status: PrismaSpaceSessionStatus;
  saleOrderId: number | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface SpaceSessionListQuery {
  page?: number;
  pageSize?: number;
  status?: SpaceSessionStatusValue;
  includeActive?: boolean;
  /** 向后兼容：联合搜索（有独立字段时忽略） */
  keyword?: string;
  /** 独立姓名搜索（contains 模糊匹配） */
  guestName?: string;
  /** 独立手机号搜索（startsWith 前缀匹配） */
  guestPhone?: string;
  /** 独立空间名称搜索（contains 模糊匹配，仅门店维度） */
  spaceName?: string;
  rangeStartDate?: number;
  rangeEndDate?: number;
}

export interface SpaceSessionCheckoutLockPayload {
  sessionId: number;
  lockedAt: number;
  expiresAt: number;
  sessionUpdatedAt: number;
  timeFeeMode?: SpaceTimeFeeModeValue;
  countdownFeeMode?: SpaceCountdownFeeModeValue;
}

export interface CheckoutPreviewFeeMode {
  timeFeeMode?: SpaceTimeFeeModeValue;
  countdownFeeMode?: SpaceCountdownFeeModeValue;
}

export interface NormalizedCheckoutPayload {
  paymentMethod: SalesPaymentMethodValue;
  note?: string;
  grouponCode?: string;
  grouponPlatform?: string;
  customerPaymentMethod?: SpaceCustomerPaymentMethodValue;
  settlementChannel?: SpaceSettlementChannelValue;
  voucherCode?: string;
  voucherPlatform?: string;
  voucherFaceAmount?: number;
  settlementStatus?: SpaceSettlementStatusValue;
  platformReceivable?: number;
  platformSettledAmount?: number;
  platformFee?: number;
  timeFeeMode?: SpaceTimeFeeModeValue;
  countdownFeeMode?: SpaceCountdownFeeModeValue;
  /** 多资产抵扣明细（已归一化：类型与作用对象一一匹配、同类不重复） */
  settlements?: CheckoutSettlementInput[];
  /** 抵扣后的前端预期应付（元，可为负表示应退）；仅用于与后端权威应收比对 */
  expectedPayable?: number;
  lockId: string;
  lockedAt: number;
}

/**
 * 结账多资产核销明细（归一化后的入参）。
 *
 * 金额统一用「元」承接前端入参，进入结算层后立刻转 Money（分）参与运算，
 * 保证与后端权威结算金额同口径比对。
 */
export interface CheckoutSettlementInput {
  kind: SpaceCheckoutSettlementKindValue;
  target: SpaceCheckoutSettlementTargetValue;
  /** 资产标识：会员卡=持卡实例 ID，团购券=券码，余额=会员 customerId */
  assetId?: string;
  /** 资产名称快照（仅展示/审计用） */
  assetLabel?: string;
  /** 抵扣金额（元，正数） */
  amount: number;
}

export interface NormalizedOpenSessionPayload {
  guestName?: string;
  guestPhone?: string;
  guestCount?: number;
  /** 开台识别的营销顾客 ID（会员卡核销归属主体） */
  customerId?: number;
  /** 本次开台核销的持卡实例 ID（次数卡开台即预扣次数） */
  activeCardId?: number;
  billingMode: SpaceBillingModeValue;
  hourlyRate?: number;
  countdownMinutes?: number;
  autoCheckout?: boolean;
  reservationId?: number;
  prepaidPaymentMethod?: SalesPaymentMethodValue;
  prepaidCustomerPaymentMethod?: SpaceCustomerPaymentMethodValue;
  prepaidSettlementChannel?: SpaceSettlementChannelValue;
  prepaidGrouponCode?: string;
  prepaidGrouponPlatform?: string;
  prepaidVoucherCode?: string;
  prepaidVoucherPlatform?: string;
  prepaidNote?: string;
  prepaidAmount?: number;
  prepaidVoucherFaceAmount?: number;
  /** 服务人员提成分配（开台时录入，仅非餐饮门店；金额为元，缺省由后端解析） */
  commissionAssignments?: CommissionAssignmentInput[];
  /** 空间套餐券单 ID（读券返回；普通券/手工券为空） */
  voucherOrderId?: number;
  /** 空间套餐开台凭证（读券按券单版本 + 目标空间签发） */
  openQuoteVersion?: string;
  /** 开台请求幂等键（同键同参回放原结果，同键异参拒绝） */
  idempotencyKey?: string;
  /** 空间套餐服务人员分配（按冻结行 + 技师 + 次数） */
  packageServiceAssignments?: Array<{
    lineId: number;
    technicianId: number;
    times: number;
  }>;
  /** 历史普通券缺计费快照时，收银员已人工确认开台计费方式 */
  billingConfigConfirmed?: boolean;
}

export interface NormalizedRenewPayload {
  amount: number;
  paymentMethod: SalesPaymentMethodValue;
  grouponCode?: string;
  grouponPlatform?: string;
  voucherFaceAmount?: number;
  note?: string;
}

export interface SpaceSessionSettlement {
  durationMinutes: number;
  durationLabel: string;
  timeFeeMode?: SpaceTimeFeeModeValue;
  countdownFeeMode?: SpaceCountdownFeeModeValue;
  timeCost: number;
  itemsCost: number;
  renewDeduction: number;
  prepaidDeduction: number;
  /** 自助下单已在线支付商品的抵扣合计（元）；结算时从应付中冲减 */
  selfOrderDeduction: number;
  /**
   * 开台团购券的券面金额（元），仅纯消费（items）模式且开台用了券时 > 0。
   *
   * 券面既记一条正向消费行（计入营业额/护理档案），也记一条等额负向已付行
   * （冲抵应付），两者相消 → totalAmount 恒等于本次现场消费金额。
   * 本字段供账单展示「券面消费」行与护理档案核对使用，非 items 模式恒为 0。
   */
  voucherConsumption: number;
  /**
   * 空间套餐真实已付金额（元，含 0 元），仅套餐会话 > 0；
   * 与等额已付行相消，只计入营业额/利润口径，不抵加购与空间费。
   */
  packageConsumption: number;
  /**
   * 会员卡抵扣台位费金额（元，正数），无卡抵扣时恒为 0。
   *
   * 语义是「权益核销」而非「折价」：明细里有一条等额负向行把应付压到现场实收，
   * 汇总时再按本字段加回营业额/利润（卡部分仍是门店营收，只是非现金收入）。
   * 与 SaleOrder.cardDeductAmount（分）同源，供账单与统计按列拆分。
   */
  cardDeduction: number;
  totalAmount: number;
  orderItems: SpaceSessionItemRecord[];
  /** 结算净额（元）：消费 - 抵扣，即客人本次现场应付，可能为负 */
  totalRevenue: number;
  /** 结算净利（元） */
  totalProfit: number;
  /**
   * 营业额口径（元）= 列表口径 = totalRevenue + voucherConsumption + cardDeduction。
   *
   * 券面是门店真实营收（券面 = 顾客买券实付 = 门店券结算收入），若按净额落库，
   * 券面会被负向抵扣行抹掉 → 看板 / 统计卡 / 护理档案显示为 0。
   * 会员卡抵扣同理：台位费已经发生，不能因为用卡核销就从营收里消失。
   * 非券非卡单与 totalRevenue 同值。
   */
  grossRevenue: number;
  /** 利润口径（元）= totalProfit + voucherConsumption + cardDeduction，同上 */
  grossProfit: number;
  /**
   * 会员消费流水口径（元）= totalRevenue + cardDeduction。
   *
   * 卡抵扣是权益核销而不是折价，不能从会员消费额里抹掉；
   * 券面口径保持历史行为（不加回 voucherConsumption），避免存量口径跳变。
   */
  consumptionRevenue: number;
  totalQuantity: number;
}

export type SpaceSessionSettlementRecord = SpaceSessionRecord & {
  space: {
    id: number;
    name: string;
    enableDirtyRoom: boolean;
    type: { name: string };
  };
};
