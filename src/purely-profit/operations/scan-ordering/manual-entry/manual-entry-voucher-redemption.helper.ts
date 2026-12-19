// 纯利宝餐饮团购券核销纯逻辑与事务内绑定：建单参数守卫、套餐快照映射、条件更新与失败归因
import type { Prisma } from '@prisma/client';
import type { NotFoundException } from '@nestjs/common';
import type {
  ManualEntryAmounts,
  ManualEntryPricedItem,
} from './manual-entry-pricing.service';
import {
  MANUAL_ENTRY_VOUCHER_ERROR_CODE,
  badVoucherRequest,
  voucherNotFound,
} from './manual-entry-voucher.errors';
import type {
  ManualEntryVoucherAmounts,
  ManualEntryVoucherExpandedItem,
  ManualEntryVoucherOrderRecord,
} from './manual-entry-voucher.helper';
import { isManualEntryVoucherUserVerified } from './manual-entry-voucher.helper';
import {
  extractVoucherDiscountItemsFromBreakdown,
  type VoucherDiscountItemMeta,
} from '../scan-ordering-order.mapper';
import type { VoucherOrderOperatorSnapshot } from '../../voucher-orders/voucher-order-operator.helper';
import type { CreateManualEntryOrderDto } from './dto/manual-entry.dto';

/** 纯利宝团购券核销关联快照（写入 ScanOrders.manualEntryMetadata，供后续履约/打印读取） */
export interface ManualEntryVoucherRedemptionMetadata {
  voucherOrderId: number;
  voucherOrderNo: string;
  voucherCode: string;
  voucherPlatform: 'chunlibao';
  voucherVersion: string;
  packageVersionId: number;
  packageVersion: number;
  packageName: string;
  purchaseQuantity: number;
  packageOriginalAmountFen: number;
  packageDiscountAmountFen: number;
  voucherPaidAmountFen: number;
  fulfillmentSalesFen: number;
  inStoreReceivableFen: number;
  /** 购券时固化的优惠拆解行（会员等级折扣/活动折扣/满减/积分），用于小票优惠清单 */
  voucherDiscountItems?: VoucherDiscountItemMeta[];
}

/** 核销绑定结果：时间与券码供事务提交后的实时广播使用 */
export interface ManualEntryVoucherRedemptionOutcome {
  usedAt: Date;
  voucherCode: string;
}

type VoucherRedemptionTxClient = Pick<
  Prisma.TransactionClient,
  'clubVoucherOrder'
>;

type VoucherRedemptionLatestRow = Pick<
  ManualEntryVoucherOrderRecord,
  | 'storeId'
  | 'platform'
  | 'usage'
  | 'status'
  | 'verifyAt'
  | 'refundNo'
  | 'expiresAt'
  | 'usedSessionId'
  | 'usedScanOrderId'
  | 'packageVersionId'
  | 'packageVersion'
>;

/** 建单前纯入参守卫：渠道组合固定且禁止手填金额/平台单号覆盖事实（不查库） */
export const assertManualEntryVoucherCreateFields = (
  dto: CreateManualEntryOrderDto,
): void => {
  if (dto.diningMode !== 'dineIn' || dto.paymentMethod !== 'platform') {
    throw badVoucherRequest(
      MANUAL_ENTRY_VOUCHER_ERROR_CODE.CHANNEL_INVALID,
      '纯利宝团购券仅支持堂食/团购到店并使用平台结算',
    );
  }
  if (dto.voucherAmount !== undefined) {
    throw badVoucherRequest(
      MANUAL_ENTRY_VOUCHER_ERROR_CODE.FIELD_OVERRIDE_NOT_ALLOWED,
      '纯利宝团购券金额由系统自动核算，不能手动填写券面金额',
    );
  }
  if (dto.externalOrderNo !== undefined && dto.externalOrderNo.trim() !== '') {
    throw badVoucherRequest(
      MANUAL_ENTRY_VOUCHER_ERROR_CODE.FIELD_OVERRIDE_NOT_ALLOWED,
      '纯利宝团购券不接受手动填写平台单号',
    );
  }
};

/** 校验报价版本：必须回传最新预览报价版本，券/套餐/金额变化即失效 */
export const assertManualEntryVoucherQuoteVersion = (
  quoteVersion: string | undefined,
  expectedQuoteVersion: string,
): void => {
  const provided = quoteVersion?.trim() ?? '';
  if (provided === '') {
    throw badVoucherRequest(
      MANUAL_ENTRY_VOUCHER_ERROR_CODE.QUOTE_VERSION_REQUIRED,
      '请先读取团购券并确认最新报价后再提交',
    );
  }
  if (provided !== expectedQuoteVersion) {
    throw badVoucherRequest(
      MANUAL_ENTRY_VOUCHER_ERROR_CODE.QUOTE_VERSION_INVALID,
      '团购券报价已变化，请重新读取团购券并确认金额后再提交',
    );
  }
};

/** 冻结套餐展开明细 → 建单明细快照（规格按 ID 升序对齐名称与加价，保留排序与图片） */
export const toManualEntryVoucherPricedItems = (
  items: readonly ManualEntryVoucherExpandedItem[],
): ManualEntryPricedItem[] =>
  items.map((item) => {
    const specs = [...item.specs].sort(
      (left, right) => left.specOptionId - right.specOptionId,
    );
    const specNames = specs.map((spec) => spec.specOptionName);
    return {
      menuProductId: item.menuProductId,
      productName: item.menuProductName,
      categoryId: null,
      categoryName: item.categoryName,
      inventoryProductId: null,
      specOptionIds: specs.map((spec) => spec.specOptionId),
      specNames,
      specExtraPricesCents: specs.map((spec) => spec.extraPriceFen),
      displayName: specNames.length
        ? `${item.menuProductName}（${specNames.join('/')}）`
        : item.menuProductName,
      basePriceCents: item.basePriceFen,
      unitPriceCents: item.unitOriginalPriceFen,
      quantity: item.totalQuantity,
      lineTotalCents: item.lineOriginalAmountFen,
      sortOrder: item.sortOrder,
      imageUrl: item.imageUrl,
    };
  });

/**
 * 券报价 → 扫码订单金额（分）：
 * 商品合计取套餐原价，订单优惠取套餐优惠，应付/已付取扣减优惠后的到店结算额（套餐售价不高于原价）。
 */
export const toManualEntryVoucherOrderAmounts = (
  amounts: ManualEntryVoucherAmounts,
): ManualEntryAmounts => ({
  itemsTotalCents: amounts.itemsTotalFen,
  discountCents: amounts.discountAmountFen,
  payableCents: Math.max(0, amounts.itemsTotalFen - amounts.discountAmountFen),
});

/** 构造核销元数据快照：券订单号/套餐版本/各分项金额，供履约、销售与打印追溯 */
export const buildManualEntryVoucherRedemptionMetadata = (
  order: ManualEntryVoucherOrderRecord,
  amounts: ManualEntryVoucherAmounts,
  voucherVersion: string,
): ManualEntryVoucherRedemptionMetadata => ({
  voucherOrderId: order.id,
  voucherOrderNo: order.orderNo,
  voucherCode: order.voucherCode ?? '',
  voucherPlatform: 'chunlibao',
  voucherVersion,
  packageVersionId: order.packageVersionId ?? 0,
  packageVersion: order.packageVersion ?? 0,
  packageName: order.packageName ?? '',
  purchaseQuantity: order.quantity,
  packageOriginalAmountFen: amounts.itemsTotalFen,
  packageDiscountAmountFen: amounts.discountAmountFen,
  voucherPaidAmountFen: amounts.paidAmountFen,
  fulfillmentSalesFen: amounts.fulfillmentSalesFen,
  inStoreReceivableFen: amounts.inStoreReceivableFen,
  voucherDiscountItems: extractVoucherDiscountItemsFromBreakdown(
    order.breakdownItems,
  ),
});

/** 核销绑定入参 */
export interface ManualEntryVoucherRedeemInput {
  order: ManualEntryVoucherOrderRecord;
  storeId: number;
  scanOrderId: number;
  operator: VoucherOrderOperatorSnapshot;
}

/** 核销绑定失败时按最新券行给出与事实一致的业务异常 */
export const buildManualEntryVoucherRedeemFailure = (
  latest: VoucherRedemptionLatestRow | null,
  expected: Pick<
    ManualEntryVoucherOrderRecord,
    'storeId' | 'packageVersionId' | 'packageVersion'
  >,
  storeId: number,
  now: Date,
): NotFoundException | ReturnType<typeof badVoucherRequest> => {
  if (!latest) return voucherNotFound('团购券不存在，请核对券码');
  if (latest.storeId !== storeId) {
    return badVoucherRequest(
      MANUAL_ENTRY_VOUCHER_ERROR_CODE.STORE_MISMATCH,
      '该团购券不属于当前门店，无法使用',
    );
  }
  if (latest.platform !== 'chunlibao') {
    return badVoucherRequest(
      MANUAL_ENTRY_VOUCHER_ERROR_CODE.PLATFORM_UNSUPPORTED,
      '该团购券平台不受支持',
    );
  }
  if (latest.usage !== 'scan_ordering') {
    return badVoucherRequest(
      MANUAL_ENTRY_VOUCHER_ERROR_CODE.USAGE_MISMATCH,
      '该团购券不是餐饮点餐套餐券，请到对应场景使用',
    );
  }
  if (latest.status === 'unpaid') {
    return badVoucherRequest(
      MANUAL_ENTRY_VOUCHER_ERROR_CODE.UNPAID,
      '该团购券尚未支付成功，无法使用',
    );
  }
  if (latest.status === 'refunded') {
    return badVoucherRequest(
      MANUAL_ENTRY_VOUCHER_ERROR_CODE.REFUNDED,
      '该团购券已退款，无法使用',
    );
  }
  if (latest.refundNo !== null) {
    return badVoucherRequest(
      MANUAL_ENTRY_VOUCHER_ERROR_CODE.REFUNDING,
      '该团购券退款处理中，暂时无法使用',
    );
  }
  if (
    latest.usedScanOrderId !== null ||
    latest.usedSessionId !== null ||
    (latest.status === 'used' && !isManualEntryVoucherUserVerified(latest))
  ) {
    return badVoucherRequest(
      MANUAL_ENTRY_VOUCHER_ERROR_CODE.USED,
      '该团购券已使用，无法重复核销',
    );
  }
  if (
    latest.status === 'expired' ||
    (latest.expiresAt !== null && latest.expiresAt.getTime() <= now.getTime())
  ) {
    return badVoucherRequest(
      MANUAL_ENTRY_VOUCHER_ERROR_CODE.EXPIRED,
      '该团购券已过期，无法使用',
    );
  }
  if (
    latest.packageVersionId !== expected.packageVersionId ||
    latest.packageVersion !== expected.packageVersion
  ) {
    return badVoucherRequest(
      MANUAL_ENTRY_VOUCHER_ERROR_CODE.QUOTE_VERSION_INVALID,
      '团购券套餐版本已变化，请重新读取团购券并确认报价',
    );
  }
  return badVoucherRequest(
    MANUAL_ENTRY_VOUCHER_ERROR_CODE.STATUS_UNAVAILABLE,
    '该团购券当前状态不可使用',
  );
};

/**
 * 事务内核销绑定：条件更新同一张券（同店、纯利宝、餐饮用途、pending、未退款占位、
 * 未绑定空间/扫码单、未过期、套餐版本匹配），以影响行数判定并发抢占；
 * 成功写 used/usedAt/usedStoreId/点餐单关联/经办人，不写 verifyAt、usedSessionId。
 */
export const redeemManualEntryVoucherInTransaction = async (
  tx: VoucherRedemptionTxClient,
  input: ManualEntryVoucherRedeemInput,
  now: Date = new Date(),
): Promise<ManualEntryVoucherRedemptionOutcome> => {
  const { order, storeId, scanOrderId, operator } = input;
  if (
    order.voucherCode === null ||
    order.packageVersionId === null ||
    order.packageVersion === null
  ) {
    throw badVoucherRequest(
      MANUAL_ENTRY_VOUCHER_ERROR_CODE.PACKAGE_MISSING,
      '该团购券套餐信息不完整，无法核销，请联系门店管理员',
    );
  }
  const updated = await tx.clubVoucherOrder.updateMany({
    where: {
      id: order.id,
      voucherCode: order.voucherCode,
      storeId,
      platform: 'chunlibao',
      usage: 'scan_ordering',
      refundNo: null,
      usedSessionId: null,
      usedScanOrderId: null,
      packageVersionId: order.packageVersionId,
      packageVersion: order.packageVersion,
      // 待使用，或用户端已自核销（verifyAt 非空、尚未绑定消费凭证）的券均可录单核销
      AND: [
        {
          OR: [
            { status: 'pending' },
            { status: 'used', verifyAt: { not: null } },
          ],
        },
        { OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] },
      ],
    },
    data: {
      status: 'used',
      usedAt: now,
      usedStoreId: storeId,
      usedScanOrderId: scanOrderId,
      usedByStaffId: operator.staffId,
      usedByStaffName: operator.name,
      usedByStaffRole: operator.role,
    },
  });
  if (updated.count !== 1) {
    const latest = await tx.clubVoucherOrder.findFirst({
      where: { id: order.id },
      select: {
        storeId: true,
        platform: true,
        usage: true,
        status: true,
        verifyAt: true,
        refundNo: true,
        expiresAt: true,
        usedSessionId: true,
        usedScanOrderId: true,
        packageVersionId: true,
        packageVersion: true,
      },
    });
    throw buildManualEntryVoucherRedeemFailure(
      latest as VoucherRedemptionLatestRow | null,
      order,
      storeId,
      now,
    );
  }
  return { usedAt: now, voucherCode: order.voucherCode };
};
