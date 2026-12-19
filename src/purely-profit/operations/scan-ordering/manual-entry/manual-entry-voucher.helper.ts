// 纯利宝餐饮团购券读券与报价纯逻辑：套餐展开、明细比对、金额权威计算、报价/券版本与可行性校验
import { createHash } from 'node:crypto';
import { BadRequestException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { Money } from '../../../../shared/money.utils';
import type { PackageMenuProductRecord } from '../../../marketing/marketing-package.validator';
import { validateFrozenPackageItemsAvailableAgainstMenu } from '../../../marketing/marketing-package-frozen.validator';
import {
  MANUAL_ENTRY_VOUCHER_ERROR_CODE,
  badVoucherRequest,
} from './manual-entry-voucher.errors';
import type {
  ManualEntryPreviewItem,
  ManualEntryVoucherPackageItemResponse,
  ManualEntryVoucherPackageSpecResponse,
} from './manual-entry.types';
import type { ManualEntryItemDto } from './dto/manual-entry.dto';

/** 纯利宝券码格式：必须是 12 位数字（与 purelyClub 生成规则一致） */
const MANUAL_ENTRY_VOUCHER_CODE_PATTERN = /^\d{12}$/;

/** 规范化券码：仅去除允许的分组空白，不截断超长值 */
export const normalizeManualEntryVoucherCode = (raw: string): string =>
  raw.replace(/\s+/g, '');

/** 校验券码是否为恰好 12 位数字 */
export const isValidManualEntryVoucherCode = (code: string): boolean =>
  MANUAL_ENTRY_VOUCHER_CODE_PATTERN.test(code);

/** 读券/报价字段白名单：按响应实际消费字段裁剪，避免回读积分/会员等无关字段 */
export const MANUAL_ENTRY_VOUCHER_ORDER_SELECT = {
  id: true,
  storeId: true,
  orderNo: true,
  voucherCode: true,
  platform: true,
  usage: true,
  status: true,
  verifyAt: true,
  refundNo: true,
  expiresAt: true,
  paidAmountFen: true,
  discountAmountFen: true,
  originalAmountFen: true,
  breakdownItems: true,
  quantity: true,
  personCount: true,
  guestName: true,
  guestPhone: true,
  remark: true,
  productName: true,
  packageVersionId: true,
  packageVersion: true,
  packageName: true,
  rightsDescription: true,
  validDaysSnapshot: true,
  usedSessionId: true,
  usedScanOrderId: true,
  updatedAt: true,
  packageItems: {
    orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }],
    select: {
      id: true,
      menuProductId: true,
      menuProductNameSnapshot: true,
      categoryNameSnapshot: true,
      imageUrlSnapshot: true,
      quantityPerPack: true,
      purchaseQuantity: true,
      totalQuantity: true,
      basePriceFen: true,
      specExtraAmountFen: true,
      unitOriginalPriceFen: true,
      lineOriginalAmountFen: true,
      sortOrder: true,
      specs: {
        orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }],
        select: {
          specOptionId: true,
          specGroupNameSnapshot: true,
          specOptionNameSnapshot: true,
          extraPriceFen: true,
          sortOrder: true,
        },
      },
    },
  },
} satisfies Prisma.ClubVoucherOrderSelect;

/** 读券/报价查询命中的券订单记录类型 */
export type ManualEntryVoucherOrderRecord = Prisma.ClubVoucherOrderGetPayload<{
  select: typeof MANUAL_ENTRY_VOUCHER_ORDER_SELECT;
}>;

/**
 * 用户端已自助核销但尚未录单绑定消费凭证的餐饮券：
 * status=used 且 verifyAt 非空（商家录单确认后才写入 usedScanOrderId/usedAt）。
 * 该状态仍允许商家读券与录单核销。
 */
export const isManualEntryVoucherUserVerified = (
  order: Pick<ManualEntryVoucherOrderRecord, 'status' | 'verifyAt'>,
): boolean => order.status === 'used' && order.verifyAt != null;

/** 展开后的套餐明细规格（单份口径） */
export interface ManualEntryVoucherExpandedSpec {
  specOptionId: number;
  specGroupName: string | null;
  specOptionName: string;
  extraPriceFen: number;
}

/** 展开后的套餐明细行（含单份数量、购买份数、总量与规格 ID） */
export interface ManualEntryVoucherExpandedItem {
  menuProductId: number;
  menuProductName: string;
  categoryName: string | null;
  imageUrl: string | null;
  quantityPerPack: number;
  purchaseQuantity: number;
  totalQuantity: number;
  basePriceFen: number;
  specExtraAmountFen: number;
  unitOriginalPriceFen: number;
  lineOriginalAmountFen: number;
  sortOrder: number;
  specOptionIds: number[];
  specs: ManualEntryVoucherExpandedSpec[];
}

/** 纯利宝团购券金额汇总（全部整数分） */
export interface ManualEntryVoucherAmounts {
  /** 商品合计（菜品原价合计） */
  itemsTotalFen: number;
  /** 套餐优惠 */
  discountAmountFen: number;
  /** 购券已付（整单实付，不乘份数） */
  paidAmountFen: number;
  /** 履约销售额 */
  fulfillmentSalesFen: number;
  /** 到店应收 */
  inStoreReceivableFen: number;
}

/** 从冻结快照展开套餐明细（按购买份数总量展示，保留单份数量字段） */
export const expandManualEntryVoucherItems = (
  order: ManualEntryVoucherOrderRecord,
): ManualEntryVoucherExpandedItem[] =>
  order.packageItems.map((item) => ({
    menuProductId: item.menuProductId,
    menuProductName: item.menuProductNameSnapshot,
    categoryName: item.categoryNameSnapshot,
    imageUrl: item.imageUrlSnapshot,
    quantityPerPack: item.quantityPerPack,
    purchaseQuantity: item.purchaseQuantity,
    totalQuantity: item.totalQuantity,
    basePriceFen: item.basePriceFen,
    specExtraAmountFen: item.specExtraAmountFen,
    unitOriginalPriceFen: item.unitOriginalPriceFen,
    lineOriginalAmountFen: item.lineOriginalAmountFen,
    sortOrder: item.sortOrder,
    specOptionIds: item.specs
      .map((spec) => spec.specOptionId)
      .sort((left, right) => left - right),
    specs: item.specs.map((spec) => ({
      specOptionId: spec.specOptionId,
      specGroupName: spec.specGroupNameSnapshot,
      specOptionName: spec.specOptionNameSnapshot,
      extraPriceFen: spec.extraPriceFen,
    })),
  }));

/** 构造明细比对键：同菜品 + 同规格组合 */
const buildItemCompareKey = (
  productId: number,
  specOptionIds: readonly number[],
): string =>
  `${productId}:${Array.from(new Set(specOptionIds))
    .sort((a, b) => a - b)
    .join(',')}`;

/** 归一化请求明细为「比对键 → 数量」映射（合并同菜同规格） */
const normalizeRequestItemQuantities = (
  items: ReadonlyArray<
    Pick<ManualEntryItemDto, 'productId' | 'specOptionIds' | 'quantity'>
  >,
): Map<string, number> => {
  const map = new Map<string, number>();
  for (const item of items) {
    const key = buildItemCompareKey(item.productId, item.specOptionIds ?? []);
    map.set(key, (map.get(key) ?? 0) + item.quantity);
  }
  return map;
};

/**
 * 精确比对客户端明细与券套餐快照（规范化合并后逐键逐量相等）。
 * 服务端只把 items 当核对输入，实际明细与金额一律按快照自行展开。
 */
export const assertManualEntryVoucherItemsMatch = (
  requestItems: ReadonlyArray<
    Pick<ManualEntryItemDto, 'productId' | 'specOptionIds' | 'quantity'>
  >,
  snapshotItems: readonly ManualEntryVoucherExpandedItem[],
): void => {
  const expected = new Map<string, number>();
  for (const item of snapshotItems) {
    expected.set(
      buildItemCompareKey(item.menuProductId, item.specOptionIds),
      item.totalQuantity,
    );
  }
  const actual = normalizeRequestItemQuantities(requestItems);
  let matched = expected.size === actual.size;
  if (matched) {
    for (const [key, quantity] of expected) {
      if (actual.get(key) !== quantity) {
        matched = false;
        break;
      }
    }
  }
  if (!matched) {
    throw badVoucherRequest(
      MANUAL_ENTRY_VOUCHER_ERROR_CODE.ITEMS_MISMATCH,
      '订单菜品与团购券套餐不一致，请重新读取团购券',
    );
  }
};

/**
 * 计算团购券报价金额（全部走 Money，整数分）：
 * 商品合计 = 套餐原价合计；套餐优惠 = max(0, 商品合计 - 购券已付)；
 * 履约销售额 = 购券已付；到店应收 = max(0, 商品合计 - 套餐优惠 - 购券已付)。
 */
export const calculateManualEntryVoucherAmounts = (
  order: Pick<ManualEntryVoucherOrderRecord, 'paidAmountFen'>,
  items: readonly ManualEntryVoucherExpandedItem[],
): ManualEntryVoucherAmounts => {
  const itemsTotal = Money.sum(
    items.map((item) => Money.fromDbCents(item.lineOriginalAmountFen)),
  );
  const paid = Money.fromDbCents(order.paidAmountFen);
  const discount = itemsTotal.subtractClampedToZero(paid);
  const inStoreReceivable = itemsTotal
    .subtractClampedToZero(discount)
    .subtractClampedToZero(paid);
  return {
    itemsTotalFen: itemsTotal.toDbCents(),
    discountAmountFen: discount.toDbCents(),
    paidAmountFen: paid.toDbCents(),
    fulfillmentSalesFen: paid.toDbCents(),
    inStoreReceivableFen: inStoreReceivable.toDbCents(),
  };
};

/** 券版本：标识券记录、套餐模板版本，供前端回显与建单核对 */
export const buildManualEntryVoucherVersion = (
  order: Pick<
    ManualEntryVoucherOrderRecord,
    'id' | 'packageVersionId' | 'packageVersion'
  >,
): string =>
  `v1:${order.id}:${order.packageVersionId ?? 0}:${order.packageVersion ?? 0}`;

/** 报价版本输入 */
export interface ManualEntryVoucherQuoteVersionInput {
  storeId: number;
  order: Pick<
    ManualEntryVoucherOrderRecord,
    'id' | 'orderNo' | 'voucherCode' | 'packageVersionId' | 'quantity'
  >;
  items: readonly ManualEntryVoucherExpandedItem[];
  amounts: ManualEntryVoucherAmounts;
}

/** 报价版本：确定性哈希，绑定门店、券、规范化套餐明细与金额 */
export const buildManualEntryVoucherQuoteVersion = ({
  storeId,
  order,
  items,
  amounts,
}: ManualEntryVoucherQuoteVersionInput): string => {
  const canonical = {
    storeId,
    voucherId: order.id,
    orderNo: order.orderNo,
    voucherCode: order.voucherCode ?? '',
    packageVersionId: order.packageVersionId ?? 0,
    purchaseQuantity: order.quantity,
    items: items.map((item) => ({
      productId: item.menuProductId,
      specOptionIds: item.specOptionIds,
      quantity: item.totalQuantity,
      unitOriginalPriceFen: item.unitOriginalPriceFen,
      lineOriginalAmountFen: item.lineOriginalAmountFen,
    })),
    amounts,
  };
  const digest = createHash('sha256')
    .update(JSON.stringify(canonical))
    .digest('hex');
  return `v1:${digest}`;
};

/** 套餐明细映射为接口响应（保持单份数量与展开总量分列） */
export const toManualEntryVoucherPackageItemResponses = (
  items: readonly ManualEntryVoucherExpandedItem[],
): ManualEntryVoucherPackageItemResponse[] =>
  items.map((item) => ({
    menuProductId: item.menuProductId,
    menuProductName: item.menuProductName,
    categoryName: item.categoryName,
    imageUrl: item.imageUrl,
    quantityPerPack: item.quantityPerPack,
    purchaseQuantity: item.purchaseQuantity,
    totalQuantity: item.totalQuantity,
    unitOriginalPriceFen: item.unitOriginalPriceFen,
    lineOriginalAmountFen: item.lineOriginalAmountFen,
    sortOrder: item.sortOrder,
    specs: item.specs.map<ManualEntryVoucherPackageSpecResponse>((spec) => ({
      specOptionId: spec.specOptionId,
      specGroupName: spec.specGroupName,
      specOptionName: spec.specOptionName,
      extraPriceFen: spec.extraPriceFen,
    })),
  }));

/** 套餐展开明细映射为既有预览行格式（元口径，与旧接口兼容） */
export const toManualEntryVoucherPreviewItems = (
  items: readonly ManualEntryVoucherExpandedItem[],
): ManualEntryPreviewItem[] =>
  items.map((item) => ({
    productId: item.menuProductId,
    productName: item.menuProductName,
    specNames: item.specs.map((spec) => spec.specOptionName),
    unitPrice: Money.fromDbCents(item.unitOriginalPriceFen).toOutputYuan(),
    quantity: item.totalQuantity,
    lineTotal: Money.fromDbCents(item.lineOriginalAmountFen).toOutputYuan(),
  }));

/**
 * 校验冻结套餐快照当前仍可履约：菜品/分类未停用未删除、规格仍归属并满足必选/单选/多选规则。
 * 只读查询，不改变快照与菜单；不可履约时抛出带业务码的可操作提示。
 */
export const assertFrozenVoucherPackageFeasible = async (
  prisma: Pick<Prisma.TransactionClient, 'scanOrderingMenuProduct'>,
  storeId: number,
  items: readonly ManualEntryVoucherExpandedItem[],
): Promise<void> => {
  const productIds = Array.from(
    new Set(items.map((item) => item.menuProductId)),
  );
  const menuProducts = await prisma.scanOrderingMenuProduct.findMany({
    where: { id: { in: productIds }, storeId, deletedAt: null },
    include: {
      category: {
        select: {
          id: true,
          storeId: true,
          name: true,
          isActive: true,
          deletedAt: true,
        },
      },
      specGroups: { include: { options: true } },
    },
  });
  try {
    validateFrozenPackageItemsAvailableAgainstMenu(
      storeId,
      menuProducts as unknown as PackageMenuProductRecord[],
      items.map((item) => ({
        menuProductId: item.menuProductId,
        specOptionIds: item.specOptionIds,
        quantity: item.quantityPerPack,
        sortOrder: item.sortOrder,
      })),
    );
  } catch (error) {
    if (error instanceof BadRequestException) {
      throw badVoucherRequest(
        MANUAL_ENTRY_VOUCHER_ERROR_CODE.PACKAGE_FEASIBILITY,
        `套餐不可履约：${error.message}`,
      );
    }
    throw error;
  }
};
