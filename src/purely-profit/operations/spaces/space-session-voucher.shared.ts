// 空间会话-纯利宝团购券共享逻辑：券码读取校验与开台核销绑定（读取接口与开台事务共用）
import { BadRequestException, NotFoundException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';

/** 纯利宝团购券错误文案 */
export const VOUCHER_ALREADY_USED_MESSAGE = '该团购券已使用';
export const VOUCHER_NOT_FOUND_MESSAGE = '团购券不存在';
export const VOUCHER_REFUNDED_MESSAGE = '该团购券已退款，无法使用';
export const VOUCHER_REFUNDING_MESSAGE = '该团购券退款处理中，无法使用';
export const VOUCHER_EXPIRED_MESSAGE = '该团购券已过期';
export const VOUCHER_STORE_MISMATCH_MESSAGE =
  '该团购券不属于当前门店，无法使用';
export const VOUCHER_CATERING_SCAN_ONLY_MESSAGE =
  '该团购券为餐饮套餐券，请在扫码点餐录入页核销';

/** 读券返回的套餐明细行结构（与响应 DTO 字段一致，避免跨文件类型解析漂移） */
export interface ReadVoucherPackageLine {
  lineId: number;
  kind: 'goods' | 'service';
  productId?: string;
  productName: string;
  unit?: string;
  categoryName?: string;
  imageUrl?: string;
  quantityPerPack: number;
  purchaseQuantity: number;
  totalQuantity: number;
  unitOriginalPriceFen: number;
  lineOriginalAmountFen: number;
  serviceMinutes?: number;
  commissionServiceId?: number;
  commissionServiceName?: string;
  sortOrder: number;
}

/** 读券返回的适用空间类型 */
export interface ReadVoucherApplicableSpaceType {
  spaceTypeId: string;
  name: string;
}

/** 读券返回的空间套餐冻结快照 */
export interface ReadVoucherPackage {
  versionId: number;
  version: number;
  packageName: string;
  personCount: number | null;
  validDays: number | null;
  spacePolicy: 'no_fee' | 'waived' | 'included_minutes' | 'separately_timed';
  spacePolicyLabel: string;
  feeDescription: string;
  includedMinutes?: number;
  hourlyRateFen?: number;
  referenceSpacePriceFen: number;
  usageNotes?: string;
  applicableSpaceTypes: ReadVoucherApplicableSpaceType[];
  originalAmountFen: number;
  lines: ReadVoucherPackageLine[];
}

/** 读券返回的适用性/可履约问题项 */
export interface ReadVoucherIssue {
  kind: string;
  message: string;
  productId?: string;
  requiredQuantity?: number;
  availableStock?: number;
}

/** 读券返回的目标空间适用性 */
export interface ReadVoucherApplicability {
  spaceId: number;
  applicable: boolean;
  issues: ReadVoucherIssue[];
}

/** 读券返回的实物商品只读可履约检查 */
export interface ReadVoucherFeasibility {
  feasible: boolean;
  issues: ReadVoucherIssue[];
}

/** 读券返回的开台计费预配置 */
export interface ReadVoucherBillingConfig {
  billingMode: string;
  hourlyRateFen: number | null;
  countdownMinutes: number | null;
  countdownPriceFen: number | null;
  autoCheckout: boolean;
}

/** 商家读取券码返回的团购券信息 */
export interface ReadVoucherResult {
  /** 团购平台（当前固定纯利宝） */
  platform: string;
  /** 团购券码 */
  voucherCode: string;
  /** 顾客姓名（purelyClub 昵称快照） */
  guestName: string | null;
  /** 客人电话（账号绑定手机号快照） */
  guestPhone: string | null;
  /** 到店人数 */
  personCount: number | null;
  /** 顾客类型（当前统一 member） */
  guestType: string;
  /** 券面金额（分） */
  faceAmountFen: number;
  /** purelyClub 在途余额（分）：该顾客在购买门店的储值余额 */
  balanceFen: number;
  /** 购买商品名称 */
  productName: string;
  /** 购买数量 */
  quantity: number;
  /** 订单状态 */
  status: string;
  /**
   * 开台计费预配置（来自券对应的团购券商品；
   * 商品不存在 / 非团购券商品时为空，前端保持默认计费方式）。
   */
  billing?: ReadVoucherBillingConfig;
  /** 套餐类型：none=普通券 / space_fixed=非餐饮空间套餐 / catering_fixed=餐饮固定套餐 */
  packageKind: 'none' | 'space_fixed' | 'catering_fixed';
  /** 空间套餐券单 ID（开台确认回传 voucherOrderId） */
  voucherOrderId?: number;
  /** 券单业务订单号 */
  orderNo?: string;
  /** 空间套餐冻结快照（仅 space_fixed 返回） */
  spacePackage?: ReadVoucherPackage | null;
  /** 空间套餐开台凭证（绑定券单版本 + 目标空间） */
  openQuoteVersion?: string | null;
  /** 目标空间适用性（仅空间套餐且传 spaceId 时返回） */
  applicability?: ReadVoucherApplicability | null;
  /** 实物商品只读可履约检查（仅空间套餐返回） */
  feasibility?: ReadVoucherFeasibility | null;
  /** 套餐计费是否已锁定（套餐为 true） */
  billingLocked?: boolean;
  /** 历史普通券缺少计费快照（商品已转套餐）：需人工确认计费方式后才能开台 */
  billingMissing?: boolean;
}

/**
 * 历史普通券缺少计费快照且商品已转为空间套餐时，禁止按默认计费方式静默开台：
 * 必须由收银员核对计费模式/费率并显式确认后才能提交。
 */
export async function assertOrdinaryVoucherBillingConfirmed(
  db: Pick<Prisma.TransactionClient, 'clubVoucherOrder'>,
  params: {
    storeId: number;
    voucherCode?: string;
    billingConfigConfirmed?: boolean;
  },
): Promise<void> {
  if (!params.voucherCode) return;
  if (typeof db.clubVoucherOrder?.findFirst !== 'function') return;
  const order = await db.clubVoucherOrder.findFirst({
    where: { voucherCode: params.voucherCode, storeId: params.storeId },
    select: {
      usage: true,
      status: true,
      expiresAt: true,
      refundNo: true,
      usedSessionId: true,
      usedScanOrderId: true,
      packageVersionId: true,
      packageVersion: true,
      billingModeSnapshot: true,
      product: { select: { usage: true, packageVersion: true } },
    },
  });
  if (!order || order.usage === 'scan_ordering') return;
  const isOrdinarySpaceVoucher =
    (order.packageVersionId ?? 0) <= 0 && (order.packageVersion ?? 0) <= 0;
  if (!isOrdinarySpaceVoucher || order.billingModeSnapshot !== null) return;
  const now = new Date();
  if (
    order.status === 'expired' ||
    order.status === 'refunded' ||
    order.refundNo !== null ||
    order.usedSessionId !== null ||
    order.usedScanOrderId !== null ||
    (order.expiresAt !== null && order.expiresAt <= now)
  ) {
    return;
  }
  const productConverted =
    order.product?.usage === 'space' && (order.product.packageVersion ?? 0) > 0;
  if (productConverted && params.billingConfigConfirmed !== true) {
    throw new BadRequestException(
      '该旧团购券缺少历史计费配置，请人工确认开台计费方式后再开台',
    );
  }
}

/**
 * 查询并校验团购券可读性（读取接口与开台核销共用）：
 * - 不存在 / 跨门店 / 已退款 / 已过期 → 抛对应错误
 * - used 且已绑定开台会话（used-已开台）→ 抛"该团购券已使用"
 * - pending / used-未开台 → 可读取、可开台
 */
export async function assertVoucherReadable(
  tx: VoucherOrderStore,
  voucherCode: string,
  storeId: number,
): Promise<{
  id: number;
  customerId: number | null;
  voucherCode: string | null;
  platform: string;
  productId: number;
  productName: string;
  personCount: number | null;
  guestName: string | null;
  guestPhone: string | null;
  guestType: string;
  paidAmountFen: number;
  status: string;
  usedSessionId: number | null;
  quantity: number;
  usage?: string;
  usedScanOrderId?: number | null;
  storeId: number;
  orderNo: string;
  packageVersionId: number | null;
  packageVersion: number | null;
  packageName: string | null;
  billingModeSnapshot: string | null;
  hourlyRateSnapshot: number | null;
  countdownMinutesSnapshot: number | null;
  countdownPriceSnapshot: number | null;
  autoCheckoutSnapshot: boolean | null;
  spacePolicy: string | null;
  spaceIncludedMinutes: number | null;
  spaceHourlyRateFen: number | null;
  spaceReferencePriceFen: number | null;
  spacePackageCostFen: number | null;
  spaceUsageNotes: string | null;
  expiresAt: Date | null;
  refundNo: string | null;
  usedAt: Date | null;
}> {
  const order = await tx.clubVoucherOrder.findFirst({
    where: { voucherCode, storeId },
  });
  if (!order) {
    throw new NotFoundException(VOUCHER_NOT_FOUND_MESSAGE);
  }
  if (order.usage === 'scan_ordering') {
    throw new BadRequestException(VOUCHER_CATERING_SCAN_ONLY_MESSAGE);
  }
  if (order.status === 'refunded') {
    throw new BadRequestException(VOUCHER_REFUNDED_MESSAGE);
  }
  if (order.status === 'expired') {
    throw new BadRequestException(VOUCHER_EXPIRED_MESSAGE);
  }
  // 有效期兜底：过期翻转依赖列表/定时任务，没被翻转的单也必须在读取与开台时拦住
  if (order.expiresAt !== null && order.expiresAt <= new Date()) {
    throw new BadRequestException(VOUCHER_EXPIRED_MESSAGE);
  }
  // 退款占位期间禁止读取与开台：该单可能已在微信侧出款
  if (order.refundNo !== null) {
    throw new BadRequestException(VOUCHER_REFUNDING_MESSAGE);
  }
  if (
    order.status === 'used' &&
    (order.usedSessionId !== null || order.usedScanOrderId != null)
  ) {
    throw new BadRequestException(VOUCHER_ALREADY_USED_MESSAGE);
  }
  if (order.status !== 'pending' && order.status !== 'used') {
    throw new BadRequestException(VOUCHER_NOT_FOUND_MESSAGE);
  }
  return order;
}

/**
 * 开台事务内绑定纯利宝团购券（自动核销）返回值。
 * - bound: true 时携带 orderNo/voucherCode 供调用方广播实时事件
 * - bound: false 表示跳过核销（第三方券或非纯利宝平台券码）
 */
export interface BindVoucherResult {
  bound: boolean;
  orderNo?: string;
  voucherCode?: string;
  /** 数据库写入的核销时间 ISO（套餐事务内核销时返回，供实时事件复用同一时刻） */
  usedAt?: string;
}

/**
 * 开台事务内绑定纯利宝团购券（自动核销）：
 * - 券码在 club_voucher_orders 无记录（手工第三方券）→ 跳过，不影响原开台流程
 * - pending / used-未开台 → 置 used 并绑定会话（防并发用条件更新兜底）
 * - used-已开台 / 已退款 / 已过期 → 抛对应错误，阻断开台
 * @returns 是否发生了核销绑定及订单信息
 */
export async function bindVoucherOnOpen(
  tx: VoucherOrderStore,
  params: {
    voucherCode: string;
    voucherPlatform: string;
    storeId: number;
    sessionId: number;
  },
): Promise<BindVoucherResult> {
  // 仅纯利宝平台券码参与核销绑定；其他平台券保持原记录流程
  if (params.voucherPlatform !== 'chunlibao') {
    return { bound: false };
  }
  const order = await tx.clubVoucherOrder.findFirst({
    where: { voucherCode: params.voucherCode, storeId: params.storeId },
  });
  if (!order) {
    // 手工输入的纯利宝平台第三方券（非 purelyClub 团购券订单），跳过核销
    return { bound: false };
  }
  if (order.usage === 'scan_ordering') {
    throw new BadRequestException(VOUCHER_CATERING_SCAN_ONLY_MESSAGE);
  }
  if (
    order.status === 'used' &&
    (order.usedSessionId !== null || order.usedScanOrderId != null)
  ) {
    throw new BadRequestException(VOUCHER_ALREADY_USED_MESSAGE);
  }
  if (order.status === 'refunded') {
    throw new BadRequestException(VOUCHER_REFUNDED_MESSAGE);
  }
  if (order.status === 'expired') {
    throw new BadRequestException(VOUCHER_EXPIRED_MESSAGE);
  }
  if (order.expiresAt !== null && order.expiresAt <= new Date()) {
    throw new BadRequestException(VOUCHER_EXPIRED_MESSAGE);
  }
  if (order.refundNo !== null) {
    throw new BadRequestException(VOUCHER_REFUNDING_MESSAGE);
  }
  if (order.status !== 'pending' && order.status !== 'used') {
    throw new BadRequestException(VOUCHER_NOT_FOUND_MESSAGE);
  }

  const bound = await tx.clubVoucherOrder.updateMany({
    where: {
      id: order.id,
      status: { in: ['pending', 'used'] },
      usage: 'space',
      usedSessionId: null,
      usedScanOrderId: null,
      // 退款占位（refund_no 非空）期间禁止绑定：退款可能已在渠道出款
      refundNo: null,
      // 有效期条件必须进原子更新：不能只靠上面的读校验（读与写之间券可能正好过期）
      OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }],
    },
    data: {
      status: 'used',
      usedAt: new Date(),
      usedStoreId: params.storeId,
      usedSessionId: params.sessionId,
    },
  });
  if (bound.count !== 1) {
    // 并发抢占：按最新行给出准确原因，而不是一律报「已使用」
    throw await buildBindFailure(tx, order.id);
  }
  return {
    bound: true,
    orderNo: order.orderNo,
    voucherCode: order.voucherCode ?? undefined,
  };
}

/** 绑定失败时回读最新行，给出与事实一致的原因（并发抢占后才会走到） */
async function buildBindFailure(
  tx: VoucherOrderStore,
  orderId: number,
): Promise<BadRequestException> {
  const latest = await tx.clubVoucherOrder.findFirst({
    where: { id: orderId },
  });
  if (latest?.status === 'refunded') {
    return new BadRequestException(VOUCHER_REFUNDED_MESSAGE);
  }
  if (latest?.refundNo !== null && latest?.refundNo !== undefined) {
    return new BadRequestException(VOUCHER_REFUNDING_MESSAGE);
  }
  if (latest?.expiresAt && latest.expiresAt <= new Date()) {
    return new BadRequestException(VOUCHER_EXPIRED_MESSAGE);
  }
  return new BadRequestException(VOUCHER_ALREADY_USED_MESSAGE);
}

/** 与 PrismaService/事务客户端兼容的最小读写面（结构类型，两方均满足） */
interface VoucherOrderStore {
  clubVoucherOrder: {
    findFirst(
      args: Prisma.ClubVoucherOrderFindFirstArgs,
    ): Promise<Prisma.ClubVoucherOrderGetPayload<Record<string, never>> | null>;
    updateMany(
      args: Prisma.ClubVoucherOrderUpdateManyArgs,
    ): Promise<{ count: number }>;
  };
}
