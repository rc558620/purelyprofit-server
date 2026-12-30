import {
  BadRequestException,
  ConflictException,
  HttpException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { SESSION_ITEM_SOURCE_TYPE } from './club-self-ordering.utils';
import { applyInventoryDeductionsInTransaction } from '../../purely-profit/goods/inventory/inventory-stock.write';

/**
 * 严格扣库存的确定性业务失败（库存不足 / 商品不存在或已软删）。
 * 继承 BadRequestException：余额支付等未捕获此异常的调用方仍整体回滚并抛 400 业务错，
 * 微信已扣款回调路径则按类型识别后转「待人工退款」，不误捕死锁与连接异常。
 */
export class SelfOrderStockSettleError extends BadRequestException {
  constructor(message: string) {
    super(message);
    this.name = 'SelfOrderStockSettleError';
  }
}

/**
 * 只匹配库存写路径明确抛出的两类业务异常：
 * 1. buildInventoryStockChangePlan 的 BadRequestException「商品【xx】库存不足/可用库存不足」；
 * 2. 商品不存在（NotFoundException「商品不存在」或普通 Error「商品【xx】不存在或无权访问」）。
 * Prisma 死锁 P2034、连接中断、5xx 等瞬时异常一律返回 false，由调用方继续抛出触发重试。
 */
const isDeterministicStockSettleFailure = (error: unknown): boolean => {
  if (error instanceof Prisma.PrismaClientKnownRequestError) {
    return false;
  }
  if (error instanceof HttpException) {
    if (error.getStatus() >= 500) return false;
    if (error instanceof NotFoundException) {
      return error.message === '商品不存在';
    }
    return (
      error instanceof BadRequestException &&
      error.message.startsWith('商品【') &&
      error.message.includes('库存不足')
    );
  }
  return (
    error instanceof Error &&
    /^商品【[^】]+】不存在或无权访问$/.test(error.message)
  );
};

/** 待写入空间账单的订单行快照 */
export interface PaidOrderItemSnapshot {
  /** 订单行 ID，用于空间账单反查来源 */
  id: number;
  productId: string;
  productName: string;
  categoryName: string | null;
  /** 销售单价（分） */
  salePrice: number;
  /** 成本单价（分） */
  costPrice: number;
  quantity: number;
  /** 规格签名（选项 ID 升序 sha256）；无规格时为 null */
  specSignature?: string | null;
  /** 规格名快照（如 ["大杯","热"]）；无规格时为空数组 */
  specNames?: string[];
}

type LockedSessionRow = {
  id: number;
  storeId: number;
  status: string;
};

/**
 * 自助下单 → 空间账单桥接（仅在支付成功落账事务内调用）。
 * 商品写入后统一标记 sourceType = member_self_order，随房结账时由等额抵扣行冲减，
 * 避免顾客线上已付的钱在房间结账时再收一次。
 */
@Injectable()
export class ClubSelfOrderingSessionBridgeService {
  private readonly logger = new Logger(
    ClubSelfOrderingSessionBridgeService.name,
  );

  /**
   * 事务内锁定空间会话行并校验 active（FOR UPDATE，与房间结账锁顺序一致）。
   * 返回会话所属门店 ID；不存在抛 404，已结账抛 409。
   */
  async lockActiveSessionForSelfOrder(
    tx: Prisma.TransactionClient,
    sessionId: number,
  ): Promise<{ storeId: number }> {
    const locked = await tx.$queryRaw<LockedSessionRow[]>`
      SELECT id, store_id AS "storeId", status
      FROM space_sessions
      WHERE id = ${sessionId}
      FOR UPDATE
    `;
    const session = locked[0];
    if (!session) {
      throw new NotFoundException('空间会话不存在，无法将自助订单入账');
    }
    if (session.status !== 'active') {
      throw new ConflictException('空间会话已结账，无法将自助订单入账');
    }
    return { storeId: session.storeId };
  }

  /**
   * 将已支付订单商品写入空间会话账单并严格扣减库存（必须在调用方事务内执行）。
   * 内部会先调 lockActiveSessionForSelfOrder 持有会话行锁；同事务重复调用行锁可重入。
   */
  async appendPaidItemsToSession(
    tx: Prisma.TransactionClient,
    params: {
      sessionId: number;
      orderNo: string;
      /** 支付渠道：balance=储值余额 / wechat=微信支付 */
      sourceChannel: 'balance' | 'wechat';
      items: PaidOrderItemSnapshot[];
    },
  ): Promise<void> {
    const { sessionId, orderNo, sourceChannel, items } = params;
    if (items.length === 0) return;

    const session = await this.lockActiveSessionForSelfOrder(tx, sessionId);

    const existing = await tx.spaceSessionItem.findFirst({
      where: { sessionId, sourceOrderNo: orderNo },
      select: { id: true },
    });
    if (existing) {
      this.logger.warn(
        `自助下单 ${orderNo} 已录入会话 ${sessionId}，跳过重复写入`,
      );
      return;
    }

    const maxSort = await tx.spaceSessionItem.aggregate({
      where: { sessionId },
      _max: { sortOrder: true },
    });
    let sortOrder = (maxSort._max.sortOrder ?? -1) + 1;

    await tx.spaceSessionItem.createMany({
      data: items.map((item) => ({
        sessionId,
        productId: item.productId,
        productName: item.productName,
        categoryName: item.categoryName ?? '',
        salePrice: item.salePrice,
        profit: item.salePrice - item.costPrice,
        quantity: item.quantity,
        sortOrder: sortOrder++,
        sourceType: SESSION_ITEM_SOURCE_TYPE,
        sourceChannel,
        sourceOrderNo: orderNo,
        sourceOrderItemId: item.id,
        specSignature: item.specSignature ?? null,
        ...(item.specNames && item.specNames.length > 0
          ? { specNames: item.specNames }
          : {}),
      })),
    });

    const addedCost = items.reduce(
      (sum, item) => sum + item.salePrice * item.quantity,
      0,
    );
    await tx.spaceSession.update({
      where: { id: sessionId },
      data: { itemsCost: { increment: addedCost } },
    });

    await this.deductInventoryStrictly(tx, session.storeId, items);
  }

  /**
   * 严格扣减真实数字商品库存并写库存流水。
   * 刻意不传 relatedSpaceSessionId：自助单顾客已线上付款，若挂房间会话回填键，
   * 结账回填 saleOrderId 后删除房间销售单会把自助单库存回滚加回（货款却未退）。
   * 确定性库存/商品不可用失败包装为 SelfOrderStockSettleError，瞬时异常原样上抛。
   */
  private async deductInventoryStrictly(
    tx: Prisma.TransactionClient,
    storeId: number,
    items: readonly PaidOrderItemSnapshot[],
  ): Promise<void> {
    const inventoryItems = items
      .map((item) => ({
        productId: Number.parseInt(String(item.productId ?? '').trim(), 10),
        quantity: Math.max(0, Math.floor(item.quantity)),
        productName: item.productName,
      }))
      .filter(
        (item) =>
          Number.isInteger(item.productId) &&
          item.productId > 0 &&
          item.quantity > 0,
      );
    if (inventoryItems.length === 0) return;

    try {
      await applyInventoryDeductionsInTransaction({
        transaction: tx,
        storeId,
        items: inventoryItems,
        operatorStaffId: null,
        adjustType: 'sale',
        note: '会员自助下单',
      });
    } catch (error: unknown) {
      if (isDeterministicStockSettleFailure(error) && error instanceof Error) {
        throw new SelfOrderStockSettleError(error.message);
      }
      throw error;
    }
  }
}
