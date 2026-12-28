// 购卡落账提交后补绑顾客档案：只修正无主档案归属，失败不影响已提交的落账结果
import { Logger } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';

export interface ClubCardSettleBindContext {
  orderNo: string;
  storeId: number;
  customerId: number;
  clubUserId: number | null;
}

/**
 * 把下单时按手机号降级落到的无主顾客档案（clubUserId = null）补绑到本人名下。
 *
 * 在事务外执行：它属于读侧归因修正，撞唯一约束或并发被他人补绑时不能回滚已发卡的落账。
 */
export async function bindPurchasedCustomerToClubUser(
  prisma: PrismaService,
  logger: Logger,
  order: ClubCardSettleBindContext,
): Promise<void> {
  try {
    if (order.clubUserId === null) {
      return;
    }

    const customer = await prisma.marketingCustomer.findUnique({
      where: { id: order.customerId },
      select: { id: true, clubUserId: true, deletedAt: true },
    });
    if (
      !customer ||
      customer.clubUserId !== null ||
      customer.deletedAt !== null
    ) {
      return;
    }

    const bound = await prisma.marketingCustomer.findFirst({
      where: {
        storeId: order.storeId,
        clubUserId: order.clubUserId,
        deletedAt: null,
      },
      select: { id: true },
    });
    if (bound) {
      return;
    }

    const updated = await prisma.marketingCustomer.updateMany({
      where: { id: customer.id, clubUserId: null },
      data: { clubUserId: order.clubUserId },
    });
    if (updated.count === 0) {
      return;
    }

    logger.log(
      `购卡补绑顾客档案: orderNo=${order.orderNo}, customerId=${customer.id}, clubUserId=${order.clubUserId}`,
    );
  } catch (error) {
    logger.warn(
      `购卡补绑顾客档案失败: orderNo=${order.orderNo}, reason=${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
}
