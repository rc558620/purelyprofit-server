// 客存 C 端写服务：确认/拒绝存入、取件码签发与取消（发起方与确认方必须分离）
import {
  CLUB_CUSTODY_ERROR_CODE,
  clubCustodyError,
} from './club-custody.errors';
import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { AuditLogService } from '../../shared/audit-log.service';
import { CustodyCodeService } from '../../shared/custody/custody-code.service';
import { writeCustodyFreezeLog } from '../../shared/custody/custody-frozen-log';
import type { CustodyStatusValue } from '../../purely-profit/operations/custody/custody.domain';
import { isPickable } from '../../purely-profit/operations/custody/custody.domain';
import {
  CUSTODY_ORDER_NOT_FOUND_MESSAGE,
  CUSTODY_PICKUP_STATUS_INVALID_MESSAGE,
} from '../../purely-profit/operations/custody/custody.constants';
import { ensureCustodyFrozenStockAvailable } from '../../purely-profit/operations/custody/custody-stock.guard';
import { mapClubCustodyOrder } from './club-custody.mapper';
import { ClubCustodyReadService } from './club-custody-read.service';
import { CustodyRealtimeService } from './custody-realtime.service';
import type {
  ClubCustodyAckResponseDto,
  ClubCustodyOrderResponseDto,
  ClubCustodyPickupCodeDto,
} from './dto/club-custody.dto';
import type { ClubCurrentContext } from '../stores/club-stores.types';

@Injectable()
export class ClubCustodyWriteService {
  private readonly logger = new Logger(ClubCustodyWriteService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly clubCustodyReadService: ClubCustodyReadService,
    private readonly custodyCodeService: CustodyCodeService,
    private readonly auditLogService: AuditLogService,
    private readonly realtimeService: CustodyRealtimeService,
  ) {}

  /** 确认存入：条件流转 draft → stored（授权由 findOwnDraftOrder 归属校验保证） */
  async confirmStore(
    context: ClubCurrentContext,
    orderId: number,
  ): Promise<ClubCustodyOrderResponseDto> {
    const memberId = await this.requireMemberId(context);
    const order = await this.findOwnDraftOrder(
      orderId,
      context.store.id,
      memberId,
    );

    const now = new Date();
    // 到期边界：超过有效期不可确认成「确认即过期」的死单
    if (order.expireAt && order.expireAt.getTime() <= now.getTime()) {
      throw new ConflictException(
        clubCustodyError(
          CLUB_CUSTODY_ERROR_CODE.STATUS_PICKUP_NOT_ALLOWED,
          '存单已超过有效期，无法确认存入，请让商家作废后重新发起',
        ),
      );
    }

    // 冻结口径在确认这一刻才占用额度：同事务锁商品行复核可用库存，避免多草稿并发超额冻结
    const frozenScope =
      order.stockMode === 'frozen' && order.productId !== null
        ? {
            storeId: context.store.id,
            productId: order.productId,
            stockMode: order.stockMode,
            totalQty: order.remainingQty,
          }
        : null;
    // 历史「frozen 但无 productId」假冻结草稿无法占库存，确认时降级为 sold
    const downgradeFrozenWithoutProduct =
      order.stockMode === 'frozen' && order.productId === null;
    await this.prisma.$transaction(async (tx) => {
      const stockContext = frozenScope
        ? await ensureCustodyFrozenStockAvailable(tx, frozenScope)
        : null;
      // 条件更新：并发下只有第一次确认能成功
      const updated = await tx.custodyOrder.updateMany({
        where: {
          id: orderId,
          storeId: context.store.id,
          deletedAt: null,
          status: 'draft',
          OR: [{ expireAt: null }, { expireAt: { gt: now } }],
        },
        data: {
          status: 'stored',
          ...(downgradeFrozenWithoutProduct ? { stockMode: 'sold' } : {}),
        },
      });
      if (updated.count === 0) {
        throw new ConflictException(
          clubCustodyError(
            CLUB_CUSTODY_ERROR_CODE.STATUS_ORDER_CHANGED,
            '存单状态已变更，请返回列表重新查看',
          ),
        );
      }

      /*
       * 冻结台账：确认这一刻才真正占用可用库存（draft 不算占用），
       * 必须在此留痕，否则门店盘点时对不上「为什么这件商品突然不能卖了」。
       */
      if (frozenScope) {
        await writeCustodyFreezeLog(tx, {
          storeId: context.store.id,
          productId: frozenScope.productId,
          productName: order.productName,
          qty: order.remainingQty,
          operatorStaffId: order.createdByStaffId,
          orderNo: order.orderNo,
          // 复用冻结校验已读到的物理库存，台账不再重读同一行
          physicalStock: stockContext?.physicalStock ?? null,
          note: `客存存入占用 ${order.remainingQty}${order.unit}（存单 ${order.orderNo}，物理库存未变动）`,
        });
      }
    });

    await this.runSafeInvalidateAfterWrite(
      context.store.id,
      memberId,
      orderId,
      '确认',
    );
    this.logClubWrite('confirm', context, orderId, {
      orderNo: order.orderNo,
      before: { status: order.status },
      after: { status: 'stored' },
    });
    // B 端存入弹窗据此从「等待中」转「已确认」
    this.realtimeService.publishStoreConfirmed(context.store.id, {
      custodyOrderId: orderId,
      orderNo: order.orderNo,
      confirmedAt: now.toISOString(),
      memberId,
    });

    // 事务只改了 status（历史假冻结草稿会同时降级为 sold），其余字段沿用事务前读到的草稿
    return {
      order: mapClubCustodyOrder(
        {
          ...order,
          status: 'stored',
          ...(downgradeFrozenWithoutProduct
            ? { stockMode: 'sold' as const }
            : {}),
        },
        context.store.name,
        now,
      ),
    };
  }

  /**
   * 拒绝存入：软删草稿，商家端列表不再出现。
   *
   * 拒绝是会员的自保动作、不产生任何权益，凭「存单归属于本人 + 仍是草稿」
   * 即可授权，归属校验由 findOwnDraftOrder 的 memberId 条件保证。
   */
  async rejectStore(
    context: ClubCurrentContext,
    orderId: number,
  ): Promise<ClubCustodyAckResponseDto> {
    const memberId = await this.requireMemberId(context);
    const order = await this.findOwnDraftOrder(
      orderId,
      context.store.id,
      memberId,
    );

    const rejectedAt = new Date();
    const softDeleted = await this.prisma.custodyOrder.updateMany({
      where: {
        id: orderId,
        storeId: context.store.id,
        deletedAt: null,
        status: 'draft',
      },
      data: { deletedAt: rejectedAt },
    });
    if (softDeleted.count === 0) {
      throw new ConflictException(
        clubCustodyError(
          CLUB_CUSTODY_ERROR_CODE.STATUS_ORDER_CHANGED,
          '存单状态已变更，请返回列表重新查看',
        ),
      );
    }

    // 拒绝会软删草稿：会员侧「待确认」徽标必须同步减少；事务已提交，缓存失败不能反向判拒绝失败
    await this.runSafeInvalidateAfterWrite(
      context.store.id,
      memberId,
      orderId,
      '拒绝',
    );
    this.logClubWrite('reject', context, orderId, { orderNo: order.orderNo });
    this.realtimeService.publishStoreRejected(context.store.id, {
      custodyOrderId: orderId,
      orderNo: order.orderNo,
      rejectedAt: rejectedAt.toISOString(),
      memberId,
    });

    return { success: true };
  }

  /** 生成取件码：覆盖上一枚未核销的码，60 秒有效 */
  async createPickupCode(
    context: ClubCurrentContext,
    orderId: number,
  ): Promise<ClubCustodyPickupCodeDto> {
    const memberId = await this.requireMemberId(context);
    const order = await this.prisma.custodyOrder.findFirst({
      where: {
        id: orderId,
        storeId: context.store.id,
        memberId,
        deletedAt: null,
      },
    });
    if (
      !order ||
      !isPickable(
        order.status as CustodyStatusValue,
        order.expireAt,
        new Date(),
      )
    ) {
      throw new BadRequestException(
        clubCustodyError(
          CLUB_CUSTODY_ERROR_CODE.STATUS_PICKUP_NOT_ALLOWED,
          CUSTODY_PICKUP_STATUS_INVALID_MESSAGE,
        ),
      );
    }
    if (order.remainingQty <= 0) {
      throw new BadRequestException(
        clubCustodyError(
          CLUB_CUSTODY_ERROR_CODE.RULE_PICKUP_QTY_EXHAUSTED,
          '存单已取完，无法生成取件码',
        ),
      );
    }

    // 换码走单条 Lua 脚本（1 次 RTT）：解绑旧码 / 作废旧码 / 抢占新码 / 绑定存单
    // 在服务端一次性完成，会员连点两次也不会出现「旧码仍可核销」的中间态。
    const issued = await this.custodyCodeService.issuePickupCodeReplacing(
      orderId,
      { custodyOrderId: orderId, storeId: context.store.id },
    );
    this.logClubWrite('pickup-code', context, orderId, {
      orderNo: order.orderNo,
      remainingQty: order.remainingQty,
    });
    // B 端核销预览据此感知"客户已出示取件码"，可提前备货
    this.realtimeService.publishPickupCodeCreated(context.store.id, {
      custodyOrderId: orderId,
      orderNo: order.orderNo,
      expiresAt: issued.expiresAt,
    });

    return {
      code: issued.code,
      expiresAt: Date.parse(issued.expiresAt),
      qty: order.remainingQty,
    };
  }

  /** 取消取件码：客户主动作废尚未核销的码（幂等） */
  async cancelPickupCode(
    context: ClubCurrentContext,
    orderId: number,
  ): Promise<ClubCustodyAckResponseDto> {
    const memberId = await this.requireMemberId(context);
    const order = await this.prisma.custodyOrder.findFirst({
      where: {
        id: orderId,
        storeId: context.store.id,
        memberId,
        deletedAt: null,
      },
      select: { id: true },
    });
    if (!order) {
      throw new NotFoundException(
        clubCustodyError(
          CLUB_CUSTODY_ERROR_CODE.RESOURCE_ORDER_NOT_FOUND,
          CUSTODY_ORDER_NOT_FOUND_MESSAGE,
        ),
      );
    }

    // 原子作废码 + 解绑 + 吊销本单未消费 verifyToken，避免取消后 300s 内仍可凭旧令牌核销
    await this.custodyCodeService.cancelPickupCodeForOrder(orderId);
    this.logClubWrite('pickup-cancel', context, orderId, {});

    return { success: true };
  }

  private async runSafeInvalidateAfterWrite(
    storeId: number,
    memberId: number,
    orderId: number,
    actionLabel: string,
  ): Promise<void> {
    try {
      await this.custodyCodeService.invalidateAfterWrite({
        storeId,
        memberId,
      });
    } catch (error) {
      this.logger.error(
        `[club-custody] ${actionLabel}后缓存失效失败 storeId=${storeId} orderId=${orderId}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  /** 会员身份缺失时的统一处理 */
  private async requireMemberId(context: ClubCurrentContext): Promise<number> {
    const memberId = await this.clubCustodyReadService.findMemberId(context);
    if (memberId === null) {
      throw new NotFoundException(
        clubCustodyError(
          CLUB_CUSTODY_ERROR_CODE.RESOURCE_ORDER_NOT_FOUND,
          CUSTODY_ORDER_NOT_FOUND_MESSAGE,
        ),
      );
    }
    return memberId;
  }

  /** 定位属于本人的草稿存单：确认与拒绝都靠它做归属校验 */
  private async findOwnDraftOrder(
    orderId: number,
    storeId: number,
    memberId: number,
  ) {
    const order = await this.prisma.custodyOrder.findFirst({
      where: {
        id: orderId,
        storeId,
        memberId,
        deletedAt: null,
        status: 'draft',
      },
    });
    if (!order) {
      throw new NotFoundException(
        clubCustodyError(
          CLUB_CUSTODY_ERROR_CODE.RESOURCE_ORDER_NOT_FOUND,
          CUSTODY_ORDER_NOT_FOUND_MESSAGE,
        ),
      );
    }
    return order;
  }

  private logClubWrite(
    action: string,
    context: ClubCurrentContext,
    orderId: number,
    metadata: Record<string, unknown>,
  ): void {
    this.logger.log(
      `[club-custody] ${action} storeId=${context.store.id} orderId=${orderId}`,
    );
    this.auditLogService.record({
      userId: context.user.id,
      action: `club.custody.${action}`,
      resourceType: 'custody_order',
      resourceId: String(orderId),
      metadata,
    });
  }
}
