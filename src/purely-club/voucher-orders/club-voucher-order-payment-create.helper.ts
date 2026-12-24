// 建单事务：幂等意图消费 + 订单落库 + 库存/积分/新客额度原子预占
import { BadRequestException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { PrismaService, TX_TIMEOUT_MEDIUM } from '../../prisma/prisma.service';
import type { ClubCurrentContext } from '../stores/club-stores.types';
import {
  CLUB_VOUCHER_ERROR_CODE,
  clubVoucherError,
} from './club-voucher-orders.errors';
import {
  CLUB_VOUCHER_PRODUCT_NOT_FOUND_MESSAGE,
  CLUB_VOUCHER_QUOTE_CHANGED_MESSAGE,
  CLUB_VOUCHER_STOCK_NOT_ENOUGH_MESSAGE,
} from './club-voucher-orders.constants';
import type { VoucherOrderDraftPreparation } from './club-voucher-order-draft.service';
import { claimVoucherOrderIntentInTx } from './club-voucher-order-intent.helper';
import {
  buildVoucherOrderCreateInput,
  buildVoucherProductBillingGuardWhere,
  hasVoucherProductBillingChanged,
} from './club-voucher-order-payment.helper';
import type { VoucherOrderCollectionIdentity } from './club-voucher-order-payment.types';
import { deductPointsForSettlement } from '../orders/club-order-settlement-points.utils';

/** 建单事务入参（收敛依赖，避免参数膨胀） */
export interface CreateVoucherOrderRecordParams {
  prisma: PrismaService;
  currentContext: ClubCurrentContext;
  draft: VoucherOrderDraftPreparation;
  idempotency: string | null;
  collectionIdentity: VoucherOrderCollectionIdentity | null;
  /** 新客额度扣减：与订单落库同事务 */
  consumeQuota: (tx: Prisma.TransactionClient) => Promise<void>;
}

/**
 * 订单落库与额度扣减必须在同一事务：扣不到额度（并发下被别人抢走最后一个）就回滚，
 * 保证「服务的新客数」严格等于「扣掉的额度」。老客在扣减处直接放行。
 * 余额结算刻意留在事务外——它自带事务且要发实时通知。
 *
 * 库存同理：建单即在同一事务内原子预留（条件扣减），扣不到就整单回滚。
 * 这样「最后一张券」只可能有一笔订单建成，不会再出现两笔都付款成功、
 * 后一笔在支付回调里因缺货永远拿不到券。
 */
export function createVoucherOrderRecord(
  params: CreateVoucherOrderRecordParams,
): Promise<{ id: number }> {
  return params.prisma.$transaction(
    (tx) => createOrderWithinTransaction(tx, params),
    { timeout: TX_TIMEOUT_MEDIUM },
  );
}

async function createOrderWithinTransaction(
  tx: Prisma.TransactionClient,
  params: CreateVoucherOrderRecordParams,
): Promise<{ id: number }> {
  const { currentContext, draft, idempotency } = params;

  // 先锁定/消费幂等意图记录：与 terminateOrderIntent 的事务互斥。
  // 必须在任何库存/积分预占之前执行——若旧意图已终止，直接抛错让整单回滚。
  if (idempotency) {
    await claimVoucherOrderIntentInTx(
      tx,
      currentContext.user.id,
      idempotency,
      draft.orderNo,
    );
  }

  const order = await tx.clubVoucherOrder.create({
    data: buildDraftOrderCreateData(params),
    select: { id: true },
  });

  await reserveVoucherStock(tx, draft);

  // 积分抵扣与库存同口径：建单即原子预占。
  // 改造前积分到落账才扣，两笔未支付订单可以各自用同一份积分算价，
  // 第二笔付钱后落账因积分不足回滚 —— 钱收了却拿不到券。
  await reserveVoucherPoints(tx, draft, order.id);

  await params.consumeQuota(tx);

  return order;
}

/** 组装草稿订单落库 data（含幂等键与库存预留量） */
function buildDraftOrderCreateData(
  params: CreateVoucherOrderRecordParams,
): Prisma.ClubVoucherOrderUncheckedCreateInput {
  const { currentContext, draft, idempotency, collectionIdentity } = params;
  const product = draft.context.product;
  return {
    ...buildVoucherOrderCreateInput({
      orderNo: draft.orderNo,
      storeId: draft.context.store.id,
      userId: currentContext.user.id,
      customerId: draft.context.customer.id,
      product,
      guestName: draft.guestName,
      guestPhone: draft.guestPhone,
      quantity: draft.quantity,
      personCount: draft.personCount,
      remark: draft.remark,
      pricing: draft.pricing,
      breakdownItems: draft.breakdownItems,
      paymentMethod: draft.paymentMethod,
      collectionIdentity,
      packageSnapshot: product.packageSnapshot ?? null,
      spacePackageSnapshot: product.spacePackageSnapshot ?? null,
      pricingBasisSnapshot: draft.pricingBasisSnapshot ?? null,
    }),
    // 幂等键随单落库，(user_id, idempotency_key) 唯一键是并发兜底
    idempotencyKey: idempotency,
    // 未支付前该数量视为「已预留」，落账消费、超时回补
    stockReservedQuantity: draft.quantity,
  };
}

/**
 * 原子预留库存：`stock >= 数量`、商品仍上架且套餐版本/售价/计费配置与报价一致
 * 全部写进同一条条件 UPDATE，并发下只有一单能抢到最后一件；
 * 条件不满足时按实际原因抛业务异常让整个事务回滚。
 */
async function reserveVoucherStock(
  tx: Prisma.TransactionClient,
  draft: VoucherOrderDraftPreparation,
): Promise<void> {
  const product = draft.context.product;
  const reserved = await tx.marketingProduct.updateMany({
    where: {
      id: product.id,
      storeId: draft.context.store.id,
      isActive: true,
      price: product.price,
      packageVersion: product.packageVersion,
      ...buildVoucherProductBillingGuardWhere(product),
      stock: { gte: draft.quantity },
    },
    data: { stock: { decrement: draft.quantity } },
  });
  if (reserved.count === 1) {
    return;
  }

  await throwVoucherStockReserveFailure(tx, draft);
}

/** 预占失败后按最新商品行定位真实原因并抛业务异常 */
async function throwVoucherStockReserveFailure(
  tx: Prisma.TransactionClient,
  draft: VoucherOrderDraftPreparation,
): Promise<never> {
  const product = draft.context.product;
  const current = await tx.marketingProduct.findUnique({
    where: { id: product.id },
    select: {
      isActive: true,
      packageVersion: true,
      price: true,
      stock: true,
      billingMode: true,
      hourlyRate: true,
      countdownMinutes: true,
      countdownPrice: true,
      autoCheckout: true,
    },
  });
  if (!current || !current.isActive) {
    throw new BadRequestException(
      clubVoucherError(
        CLUB_VOUCHER_ERROR_CODE.RESOURCE_PRODUCT_NOT_FOUND,
        CLUB_VOUCHER_PRODUCT_NOT_FOUND_MESSAGE,
      ),
    );
  }
  if (
    current.packageVersion !== product.packageVersion ||
    current.price !== product.price ||
    hasVoucherProductBillingChanged(current, product)
  ) {
    throw new BadRequestException(
      clubVoucherError(
        CLUB_VOUCHER_ERROR_CODE.RULE_QUOTE_CHANGED,
        CLUB_VOUCHER_QUOTE_CHANGED_MESSAGE,
      ),
    );
  }
  throw new BadRequestException(
    clubVoucherError(
      CLUB_VOUCHER_ERROR_CODE.RULE_STOCK_NOT_ENOUGH,
      CLUB_VOUCHER_STOCK_NOT_ENOUGH_MESSAGE,
    ),
  );
}

/**
 * 原子预占积分：条件扣减 + 流水 + 预占标记，与建单同事务。
 *
 * 扣不到（并发下被别人先花掉）就整单回滚 —— 订单、库存预留、新客额度一并撤销，
 * 用户在**建单阶段**就看到「积分不足」，不会出现「付了钱落账失败」。
 * 落账侧据此标记跳过二次扣减（见 ClubVoucherOrderSettlementService）。
 */
async function reserveVoucherPoints(
  tx: Prisma.TransactionClient,
  draft: VoucherOrderDraftPreparation,
  orderId: number,
): Promise<void> {
  const pointsUsed = draft.pricing.pointsUsed;
  if (pointsUsed <= 0) {
    return;
  }

  await deductPointsForSettlement(
    tx,
    {
      storeId: draft.context.store.id,
      description: draft.context.product.name,
      paidAmountFen: draft.pricing.paidAmountFen,
    },
    draft.context.customer.id,
    pointsUsed,
  );

  await tx.clubVoucherOrder.update({
    where: { id: orderId },
    data: { pointsReservedAt: new Date() },
  });
}
