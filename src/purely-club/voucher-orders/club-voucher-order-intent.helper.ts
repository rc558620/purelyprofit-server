// 团购券下单幂等意图：已建订单复用 / 意图占用与终止 / 建单事务内消费意图
import { ConflictException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService, TX_TIMEOUT_MEDIUM } from '../../prisma/prisma.service';
import {
  CLUB_VOUCHER_ERROR_CODE,
  clubVoucherError,
} from './club-voucher-orders.errors';
import { CLUB_VOUCHER_INTENT_TERMINATED_MESSAGE } from './club-voucher-orders.constants';
import type { ClubVoucherOrderResponseDto } from './dto/club-voucher-order.dto';

/** 团购券下单意图状态：处理中 / 已建单 / 已终止 */
export const INTENT_STATUS_ACTIVE = 'active';
export const INTENT_STATUS_COMPLETED = 'completed';
export const INTENT_STATUS_TERMINATED = 'terminated';

/** 终止旧意图结果：是否查到原单 / 是否已终止 */
export interface VoucherOrderIntentTermination {
  found: boolean;
  terminated: boolean;
  orderNo?: string;
  status?: string;
}

interface VoucherOrderSummary {
  orderNo: string;
  status: string;
}

/** 旧购买意图已终止的业务异常 */
export function buildVoucherOrderIntentTerminatedError(): ConflictException {
  return new ConflictException(
    clubVoucherError(
      CLUB_VOUCHER_ERROR_CODE.RULE_INTENT_TERMINATED,
      CLUB_VOUCHER_INTENT_TERMINATED_MESSAGE,
    ),
  );
}

/** 同键订单正在处理中的冲突异常 */
export function buildVoucherOrderProcessingError(): ConflictException {
  return new ConflictException(
    clubVoucherError(
      CLUB_VOUCHER_ERROR_CODE.STATUS_ORDER_PROCESSING,
      '订单正在处理，请稍后在订单列表查看',
    ),
  );
}

/**
 * 按幂等键找已创建的订单并组装复用响应。
 *
 * 复用响应刻意不带支付参数：微信同一 out_trade_no 不能重复下单，
 * 前端拿到 reused=true 时应当引导用户去订单列表继续支付或查看，
 * 而不是再次调起收银台。
 */
export async function findReusableVoucherOrder(
  prisma: PrismaService,
  userId: number,
  idempotencyKey: string,
): Promise<ClubVoucherOrderResponseDto | null> {
  const order = await prisma.clubVoucherOrder.findFirst({
    where: { userId, idempotencyKey },
    select: {
      orderNo: true,
      status: true,
      paidAmountFen: true,
      voucherCode: true,
    },
  });

  if (!order) {
    return null;
  }

  return {
    id: order.orderNo,
    orderNo: order.orderNo,
    voucherCode: order.voucherCode ?? undefined,
    status: order.status,
    amountFen: order.paidAmountFen,
    reused: true,
  };
}

/**
 * 保证幂等意图记录存在且处于 active：用于下单请求开始阶段。
 *
 * - 记录不存在：创建 active 记录；
 * - 已 terminated：拒绝（旧意图已被终止）；
 * - 已 completed：复查订单并复用（并发同键请求已落单），查不到按处理中拒绝。
 */
export async function prepareVoucherOrderIntent(
  prisma: PrismaService,
  userId: number,
  idempotency: string,
): Promise<ClubVoucherOrderResponseDto | null> {
  const intent = await prisma.clubVoucherOrderIntent.upsert({
    where: {
      userId_idempotencyKey: { userId, idempotencyKey: idempotency },
    },
    create: {
      userId,
      idempotencyKey: idempotency,
      status: INTENT_STATUS_ACTIVE,
    },
    update: {},
    select: { status: true },
  });
  if (intent.status === INTENT_STATUS_TERMINATED) {
    throw buildVoucherOrderIntentTerminatedError();
  }
  if (intent.status !== INTENT_STATUS_COMPLETED) {
    return null;
  }
  const existing = await findReusableVoucherOrder(prisma, userId, idempotency);
  if (existing) {
    return existing;
  }
  throw buildVoucherOrderProcessingError();
}

async function findOrderSummary(
  client: Prisma.TransactionClient,
  userId: number,
  idempotencyKey: string,
): Promise<VoucherOrderSummary | null> {
  return client.clubVoucherOrder.findFirst({
    where: { userId, idempotencyKey },
    select: { orderNo: true, status: true },
  });
}

function buildExistingOrderResult(
  order: VoucherOrderSummary,
): VoucherOrderIntentTermination {
  return {
    found: true,
    terminated: false,
    orderNo: order.orderNo,
    status: order.status,
  };
}

/** 无记录时直接写入 terminated；已有记录时由条件更新尝试抢占 */
async function markIntentTerminated(
  tx: Prisma.TransactionClient,
  userId: number,
  idempotencyKey: string,
): Promise<void> {
  await tx.clubVoucherOrderIntent.createMany({
    data: [
      {
        userId,
        idempotencyKey,
        status: INTENT_STATUS_TERMINATED,
      },
    ],
    skipDuplicates: true,
  });
  await tx.clubVoucherOrderIntent.updateMany({
    where: {
      userId,
      idempotencyKey,
      status: INTENT_STATUS_ACTIVE,
    },
    data: { status: INTENT_STATUS_TERMINATED },
  });
}

/**
 * 终止旧购买意图：在同一事务内锁定该幂等意图记录并置为 terminated。
 *
 * 与建单事务更新同一条意图记录互斥：
 * - 建单事务先持有记录锁：终止事务等待其提交，随后看到订单存在返回原单；
 * - 终止事务先置 terminated：建单事务在预占库存前就失败回滚，不会占住库存；
 * - 无订单且无进行中建单：返回 terminated=true，迟到的旧请求不能再建单/扣款。
 */
async function terminateVoucherOrderIntentInTx(
  tx: Prisma.TransactionClient,
  userId: number,
  idempotencyKey: string,
): Promise<VoucherOrderIntentTermination> {
  const existing = await findOrderSummary(tx, userId, idempotencyKey);
  if (existing) {
    return buildExistingOrderResult(existing);
  }

  await markIntentTerminated(tx, userId, idempotencyKey);

  // 等待持锁的建单事务提交/回滚后复查：已落单则返回原单，不误报 terminated
  const order = await findOrderSummary(tx, userId, idempotencyKey);
  if (order) {
    return buildExistingOrderResult(order);
  }

  const intent = await tx.clubVoucherOrderIntent.findUnique({
    where: {
      userId_idempotencyKey: { userId, idempotencyKey },
    },
    select: { status: true },
  });
  if (intent?.status === INTENT_STATUS_TERMINATED) {
    return { found: false, terminated: true };
  }
  return { found: false, terminated: false };
}

/** 终止旧购买意图事务入口 */
export function terminateVoucherOrderIntent(
  prisma: PrismaService,
  userId: number,
  idempotencyKey: string,
): Promise<VoucherOrderIntentTermination> {
  return prisma.$transaction(
    (tx) => terminateVoucherOrderIntentInTx(tx, userId, idempotencyKey),
    { timeout: TX_TIMEOUT_MEDIUM },
  );
}

/**
 * 建单事务内消费幂等意图：必须早于任何库存/积分预占执行。
 *
 * 若旧意图已终止，直接抛错让整单回滚，不预占库存；
 * 若建单事务先拿到记录锁，终止事务会等本事务提交后再读订单。
 */
export async function claimVoucherOrderIntentInTx(
  tx: Prisma.TransactionClient,
  userId: number,
  idempotencyKey: string,
  orderNo: string,
): Promise<void> {
  const claimed = await tx.clubVoucherOrderIntent.updateMany({
    where: {
      userId,
      idempotencyKey,
      status: INTENT_STATUS_ACTIVE,
    },
    data: {
      status: INTENT_STATUS_COMPLETED,
      orderNo,
    },
  });
  if (claimed.count === 1) {
    return;
  }

  const intent = await tx.clubVoucherOrderIntent.findUnique({
    where: {
      userId_idempotencyKey: { userId, idempotencyKey },
    },
    select: { status: true },
  });
  if (intent?.status === INTENT_STATUS_TERMINATED) {
    throw buildVoucherOrderIntentTerminatedError();
  }
  throw buildVoucherOrderProcessingError();
}

/** 是否命中唯一约束（P2002）：并发重复提交的唯一兜底信号 */
export function isVoucherOrderUniqueConstraintError(error: unknown): boolean {
  return (
    error instanceof Prisma.PrismaClientKnownRequestError &&
    error.code === 'P2002'
  );
}
