// 建单落库：单事务内单次写入 + 事务外 P2002 唯一冲突裁决（单号换号重试 / 幂等键回查回放）。
//
// 关键约束：PostgreSQL 事务一旦因唯一约束失败即进入 aborted 状态，绝不能在中止的事务内
// 继续 SELECT 幂等单或重试 INSERT（否则必抛 25P02 包装成 500）。因此每次尝试都开启全新 $transaction，
// P2002 捕获、回查已有单据与重试全部放在 $transaction 外部执行。
import { ConflictException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type { CustodyOrder } from '@prisma/client';
import { writeCustodyFreezeLog } from '../../../shared/custody/custody-frozen-log';
import type { PrismaService } from '../../../prisma/prisma.service';
import { buildOrderNo } from './custody.domain';
import { ensureCustodyFrozenStockAvailable } from './custody-stock.guard';
import type { CustodyCreateInput } from './custody.types';

/** 单号重复时的最大重试次数（每次在全新事务里重新生成随机尾号） */
const ORDER_NO_MAX_RETRY = 5;

/** 落库所需的最小客户端：事务客户端与非事务客户端均满足 */
export type CustodyOrderRecordClient = Pick<
  Prisma.TransactionClient,
  'custodyOrder'
>;

export interface CustodyOrderCreateOutcome {
  order: CustodyOrder;
  /** 是否命中已有幂等单回放（回放时不应重复推送确认弹窗） */
  replayed: boolean;
}

/** 归一化幂等键：空串与纯空格统一视为 null，避免落入 PG `IS NOT NULL` 部分唯一索引引发误冲突 */
export function normalizeCustodyIdempotencyKey(
  raw?: string | null,
): string | null {
  const normalized = (raw ?? '').trim();
  return normalized.length > 0 ? normalized : null;
}

/** 判断是否为指定字段 / 约束上的 P2002 唯一约束冲突 */
export function isUniqueViolationOn(
  error: unknown,
  tokens: readonly string[],
): boolean {
  if (
    !(error instanceof Prisma.PrismaClientKnownRequestError) ||
    error.code !== 'P2002'
  ) {
    return false;
  }
  const target = JSON.stringify(error.meta?.target ?? '');
  return tokens.some((token) => target.includes(token));
}

/** 单次插入存单（不做内部 catch 重试，失败抛给外层事务回滚） */
export function createCustodyOrderRecord(
  client: CustodyOrderRecordClient,
  input: CustodyCreateInput,
  requireMemberConfirm: boolean,
): Promise<CustodyOrder> {
  return client.custodyOrder.create({
    data: {
      storeId: input.storeId,
      orderNo: buildOrderNo(input.storedAt),
      memberId: input.member.memberId,
      memberNameSnapshot: input.member.memberName,
      memberPhoneSnapshot: input.member.memberPhone,
      productId: input.productId,
      productName: input.productName,
      specName: input.specName,
      unit: input.unit,
      totalQty: input.totalQty,
      remainingQty: input.totalQty,
      stockMode: input.stockMode,
      location: input.location,
      storedAt: input.storedAt,
      expireAt: input.expireAt,
      status: requireMemberConfirm ? 'draft' : 'stored',
      sourceOrderId: input.sourceOrderId,
      createdByStaffId: input.createdByStaffId,
      createdByNameSnapshot: input.createdByName,
      note: input.note,
      image: input.image,
      idempotencyKey: input.idempotencyKey,
    },
  });
}

/** 新建一笔存单：冻结库存校验、存单插入与占用台账在同一新事务内完成 */
function createOneInNewTransaction(
  prisma: PrismaService,
  input: CustodyCreateInput,
  requireMemberConfirm: boolean,
): Promise<CustodyOrder> {
  return prisma.$transaction(async (tx) => {
    const stockContext = await ensureCustodyFrozenStockAvailable(tx, input);
    const created = await createCustodyOrderRecord(
      tx,
      input,
      requireMemberConfirm,
    );
    if (
      input.stockMode === 'frozen' &&
      input.productId !== null &&
      created.status === 'stored'
    ) {
      await writeCustodyFreezeLog(tx, {
        storeId: input.storeId,
        productId: input.productId,
        productName: input.productName,
        qty: input.totalQty,
        operatorStaffId: input.createdByStaffId,
        orderNo: created.orderNo,
        physicalStock: stockContext?.physicalStock ?? null,
        now: input.storedAt,
        note: `客存存入占用 ${input.totalQty}${input.unit}（存单 ${created.orderNo}，物理库存未变动）`,
      });
    }
    return created;
  });
}

/**
 * 校验幂等命中单与本次请求关键参数是否一致：
 * 防止前端超时重试时改了手机号 / 商品 / 数量，后端却回放旧单而前端按新参数提示成功。
 */
export function assertSameCustodyCreateRequest(
  existing: CustodyOrder,
  input: CustodyCreateInput,
): void {
  const same =
    existing.memberId === input.member.memberId &&
    existing.productId === input.productId &&
    existing.productName === input.productName &&
    existing.totalQty === input.totalQty &&
    existing.stockMode === input.stockMode &&
    existing.unit === input.unit;
  if (!same) {
    throw new ConflictException(
      '同一请求已提交过存单单据，但本次修改了关键内容，请刷新列表确认后重新发起',
    );
  }
}

/**
 * 带幂等与单号冲突兜底的建单入口（所有 P2002 处理均在已回滚的事务之外执行）。
 */
export async function createCustodyOrderWithRetry(
  prisma: PrismaService,
  input: CustodyCreateInput,
  requireMemberConfirm: boolean,
): Promise<CustodyOrderCreateOutcome> {
  for (let attempt = 0; attempt < ORDER_NO_MAX_RETRY; attempt += 1) {
    try {
      const order = await createOneInNewTransaction(
        prisma,
        input,
        requireMemberConfirm,
      );
      return { order, replayed: false };
    } catch (error) {
      if (
        isUniqueViolationOn(error, [
          'idempotency_key',
          'uq_custody_orders_store_idempotency_key',
        ]) &&
        input.idempotencyKey !== null
      ) {
        // 并发双写已被唯一索引裁决：此刻事务已回滚，可在非事务连接安全回查已有单据
        const existing = await findIdempotentOrder(
          prisma,
          input.storeId,
          input.idempotencyKey,
        );
        if (!existing) {
          throw new ConflictException('请求正在并发处理中，请刷新列表确认');
        }
        assertSameCustodyCreateRequest(existing, input);
        return { order: existing, replayed: true };
      }
      const isOrderNoConflict = isUniqueViolationOn(error, [
        'order_no',
        'uq_custody_orders_store_order_no',
      ]);
      // 非单号类唯一冲突直接抛出，绝不盲目重试非预期错误
      if (!isOrderNoConflict) {
        throw error;
      }
    }
  }
  throw new ConflictException('存单号生成冲突，请稍后重试');
}

/** 幂等命中查询：同门店 + 同一非空幂等键视为同一次提交 */
export function findIdempotentOrder(
  prisma: CustodyOrderRecordClient,
  storeId: number,
  idempotencyKey: string | null | undefined,
): Promise<CustodyOrder | null> {
  if (!idempotencyKey) {
    return Promise.resolve(null);
  }
  return prisma.custodyOrder.findFirst({
    where: { storeId, idempotencyKey, deletedAt: null },
  });
}
