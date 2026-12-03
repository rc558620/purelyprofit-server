// 未支付团购券订单的释放：置 expired + 回补库存 + 返还预占积分，同一事务只释放一次
//
// 两个入口共用同一份实现：
//  1. 过度扫描 / 微信关单（closeAndReleaseUnpaid）：先让微信侧不可再支付，再释放；
//  2. 余额结算失败：建单成功但扣款失败，钱没扣、券没出，必须**立刻**释放，
//     不能等 30 分钟的过期扫描（最后一件库存会被白占半小时）。
//
// 幂等：条件更新里带上「仍是 unpaid + 预留量/预占标记与快照一致」，
// 并发或重复调用时只有一个调用者能 count=1，库存与积分绝不会回补两次。
import { Logger } from '@nestjs/common';
import type { PrismaService } from '../../prisma/prisma.service';

const logger = new Logger('ClubVoucherUnpaidRelease');

/** 释放所需的最小订单快照 */
export interface UnpaidReservedOrderSnapshot {
  id: number;
  orderNo: string;
  storeId: number;
  customerId: number | null;
  productId: number;
  productName: string;
  /** 建单时预留（已从商品库存扣减）的数量 */
  stockReservedQuantity: number;
  /** 本次订单使用的积分个数 */
  pointsUsed: number;
  /** 非空表示积分已在建单时扣减，需要在这里返还 */
  pointsReservedAt: Date | null;
}

/**
 * 按快照释放预留（调用方负责先确认微信侧已不可支付）。
 *
 * @returns 是否真正释放；false 表示已被其它链路释放 / 订单已支付，调用方无需再处理
 */
export async function releaseVoucherOrderReservation(
  prisma: PrismaService,
  order: UnpaidReservedOrderSnapshot,
): Promise<boolean> {
  return prisma.$transaction(async (tx) => {
    // 条件更新同时消费「预留标记」：成功后其它调用者的 count 必然是 0
    const released = await tx.clubVoucherOrder.updateMany({
      where: {
        id: order.id,
        status: 'unpaid',
        stockReservedQuantity: order.stockReservedQuantity,
        pointsReservedAt: order.pointsReservedAt,
      },
      data: {
        status: 'expired',
        stockReservedQuantity: 0,
        pointsReservedAt: null,
      },
    });
    if (released.count !== 1) {
      return false;
    }

    if (order.stockReservedQuantity > 0) {
      const restored = await tx.marketingProduct.updateMany({
        where: { id: order.productId },
        data: { stock: { increment: order.stockReservedQuantity } },
      });
      if (restored.count !== 1) {
        // 商品已被物理删除：释放不能因此回滚（否则订单永远卡在 unpaid），
        // 但必须留痕，库存与商品记录已经对不上
        logger.error(
          `团购券释放预留时商品不存在，库存无法回补: orderNo=${order.orderNo}, productId=${order.productId}, qty=${order.stockReservedQuantity}`,
        );
      }
    }

    // 积分返还：与退款返还同口径（increment + earn 流水），
    // 条件更新已保证同一订单只会走到这里一次
    if (
      order.pointsReservedAt &&
      order.pointsUsed > 0 &&
      order.customerId !== null
    ) {
      await tx.marketingCustomer.update({
        where: { id: order.customerId },
        data: { points: { increment: order.pointsUsed } },
      });
      await tx.marketingPointsRecord.create({
        data: {
          storeId: order.storeId,
          customerId: order.customerId,
          amount: order.pointsUsed,
          type: 'earn' as const,
          description: `团购券未支付关闭返还积分（${order.productName}）`,
        },
      });
    }

    return true;
  });
}

/** 按订单号读取快照并释放；订单不存在/已不是 unpaid 时返回 false */
export async function releaseUnpaidVoucherByOrderNo(
  prisma: PrismaService,
  orderNo: string,
): Promise<boolean> {
  const order = await prisma.clubVoucherOrder.findFirst({
    where: { orderNo },
    select: {
      id: true,
      orderNo: true,
      storeId: true,
      customerId: true,
      productId: true,
      productName: true,
      status: true,
      stockReservedQuantity: true,
      pointsUsed: true,
      pointsReservedAt: true,
    },
  });

  if (!order || order.status !== 'unpaid') {
    return false;
  }
  // 既没有库存预留也没有积分预占：没有需要释放的东西
  if (order.stockReservedQuantity <= 0 && !order.pointsReservedAt) {
    return false;
  }

  return releaseVoucherOrderReservation(prisma, order);
}
