// 客存 B 端核销服务：取件码校验（签发预留令牌）与确认取出（条件扣减 + 流水 + 库存日志同一事务）
import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { PrismaService } from '../../../prisma/prisma.service';
import { AuditLogService } from '../../../shared/audit-log.service';
import { CustodyCodeService } from '../../../shared/custody/custody-code.service';
import { CONFIRM_FAIL_LOCK_SECONDS } from '../../../shared/custody/custody-code.constants';
import type { AuthenticatedUser } from '../../auth/strategies/jwt.strategy';
import { CommerceAccessService } from '../../commerce/commerce-access.service';
import {
  CUSTODY_ORDER_NOT_FOUND_MESSAGE,
  CUSTODY_PICKUP_CODE_INVALID_MESSAGE,
  CUSTODY_PICKUP_QTY_INVALID_MESSAGE,
  CUSTODY_PICKUP_STATUS_INVALID_MESSAGE,
  CUSTODY_VERIFY_TOKEN_INVALID_MESSAGE,
} from './custody.constants';
import { isPickable, type CustodyStatusValue } from './custody.domain';
import {
  mapCustodyOrder,
  mapVerifyPreview,
  type CustodyOrderMappingSource,
} from './custody.mapper';
import { CustodyPickupVerifyService } from './custody-pickup-verify.service';
import { executeCustodyPickupInTransaction } from './custody-pickup-execute.shared';
import { CustodyReadService } from './custody-read.service';
import { CustodyRealtimePublisher } from './custody-realtime.publisher';
import type {
  ConfirmPickupDto,
  VerifyPickupCodeDto,
} from './dto/custody-request.dto';
import type {
  CustodyOrderActionResponseDto,
  VerifyPickupCodeResponseDto,
} from './dto/custody-response.dto';

@Injectable()
export class CustodyPickupService {
  private readonly logger = new Logger(CustodyPickupService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly commerceAccessService: CommerceAccessService,
    private readonly custodyCodeService: CustodyCodeService,
    private readonly custodyReadService: CustodyReadService,
    private readonly pickupVerifyService: CustodyPickupVerifyService,
    private readonly auditLogService: AuditLogService,
    private readonly realtimePublisher: CustodyRealtimePublisher,
  ) {}

  /** 校验取件码：签发一次性核销令牌并预览待核销存单（不扣减） */
  async verifyPickupCode(
    user: AuthenticatedUser,
    dto: VerifyPickupCodeDto,
  ): Promise<VerifyPickupCodeResponseDto> {
    const storeId = await this.resolveStoreId(user);
    const staffId =
      await this.commerceAccessService.findOperatorStaffIdForStore(
        user,
        storeId,
      );

    const lockId = this.resolveFailureLockId(user, staffId);
    if (await this.custodyCodeService.isConfirmFailLocked(storeId, lockId)) {
      throw new BadRequestException(
        `核销尝试次数过多，请 ${Math.round(CONFIRM_FAIL_LOCK_SECONDS / 60)} 分钟后重试`,
      );
    }

    const payload = await this.custodyCodeService.consumePickupCode(dto.code);
    if (!payload || payload.storeId !== storeId) {
      await this.registerFailure(storeId, lockId);
      throw new BadRequestException(CUSTODY_PICKUP_CODE_INVALID_MESSAGE);
    }

    const order = await this.prisma.custodyOrder.findFirst({
      where: { id: payload.custodyOrderId, storeId, deletedAt: null },
    });
    if (
      !order ||
      !isPickable(
        order.status as CustodyStatusValue,
        order.expireAt,
        new Date(),
      )
    ) {
      await this.registerFailure(storeId, lockId);
      throw new BadRequestException(CUSTODY_PICKUP_CODE_INVALID_MESSAGE);
    }

    // 签发令牌与清除失败计数互不依赖，合并为一次往返（核销是高频热路径）
    const verifyToken =
      await this.custodyCodeService.issueVerifyTokenAndClearFailure(
        storeId,
        lockId,
        dto.code,
        {
          custodyOrderId: order.id,
          storeId,
        },
      );

    // 高风险场景在确认前就把「是否需要后四位」告诉店员，
    // 避免店员填完数量点确认才被后端打回，白白烧掉一次性令牌
    const phoneVerifyReason =
      await this.pickupVerifyService.resolvePhoneVerifyReason(
        storeId,
        order.productId,
      );

    return {
      preview: mapVerifyPreview(order, verifyToken),
      phoneVerifyRequired: phoneVerifyReason !== null,
      phoneVerifyReason,
    };
  }

  /** 确认取出：原子扣减 + 落取出流水（冻结口径追加库存日志），同一事务内完成 */
  async confirmPickup(
    user: AuthenticatedUser,
    dto: ConfirmPickupDto,
  ): Promise<CustodyOrderActionResponseDto> {
    // P0 防冒领：核对确认必须显式勾选，且先于核销令牌消费，
    // 避免"漏勾选"把一次性令牌烧掉导致店员要重新输码
    this.pickupVerifyService.ensureIdentityChecked(dto.identityChecked);

    const storeId = await this.resolveStoreId(user);
    const now = new Date();

    /*
     * 幂等判定必须先于令牌消费：核销令牌是一次性的（GETDEL 原子读取并删除），
     * 先消费会让同一 idempotencyKey 的重试必然落到「核销信息已过期」，
     * 幂等分支永远进不去，店员弱网重试时会被要求重新输入取件码。
     */
    const duplicated = await this.findIdempotentPickup(
      storeId,
      dto.idempotencyKey,
    );
    if (duplicated) {
      const replayed = await this.findOrder(storeId, duplicated.custodyOrderId);
      // 幂等命中：原样回放存单，经手角色按原存档店员解析
      return {
        order: mapCustodyOrder(
          replayed,
          now,
          await this.custodyReadService.resolveOperatorRole(
            storeId,
            replayed.createdByStaffId,
          ),
        ),
      };
    }

    /*
     * 先只读令牌、把可纠正的输入校验全部做完，再消费令牌：
     * 后四位输错 / 数量越界都属于「没取出」，此时烧掉一次性令牌会让店员
     * 改对了也无法直接重试，只能回去让会员重新出码。
     */
    const tokenPayload = await this.custodyCodeService.peekVerifyToken(
      dto.verifyToken,
    );
    if (!tokenPayload || tokenPayload.storeId !== storeId) {
      throw new BadRequestException(CUSTODY_VERIFY_TOKEN_INVALID_MESSAGE);
    }

    const order = await this.findOrder(storeId, tokenPayload.custodyOrderId);
    if (!isPickable(order.status as CustodyStatusValue, order.expireAt, now)) {
      throw new ConflictException(CUSTODY_PICKUP_STATUS_INVALID_MESSAGE);
    }
    if (dto.qty <= 0 || dto.qty > order.remainingQty) {
      throw new BadRequestException(CUSTODY_PICKUP_QTY_INVALID_MESSAGE);
    }

    const phoneVerifyReason = await this.pickupVerifyService.verifyPhoneSuffix(
      storeId,
      order.productId,
      order.memberPhoneSnapshot,
      dto.phoneSuffix,
    );

    const staffId =
      await this.commerceAccessService.findOperatorStaffIdForStore(
        user,
        storeId,
      );

    // 校验通过后才原子消费令牌；并发下同一令牌只有一笔能消费成功
    const consumed = await this.custodyCodeService.consumeVerifyToken(
      dto.verifyToken,
    );
    if (
      !consumed ||
      consumed.storeId !== storeId ||
      consumed.custodyOrderId !== order.id
    ) {
      throw new BadRequestException(CUSTODY_VERIFY_TOKEN_INVALID_MESSAGE);
    }

    // 事务体见 custody-pickup-execute.shared：扣减 + 回读收口 + 流水 + 解冻台账
    const { remainingQty: actualRemaining, status: actualStatus } =
      await this.prisma.$transaction((tx) =>
        executeCustodyPickupInTransaction(tx, {
          order,
          storeId,
          qty: dto.qty,
          operatorStaffId: staffId,
          operatorName: user.name,
          relatedOrderId: dto.relatedOrderId ?? null,
          idempotencyKey: dto.idempotencyKey ?? null,
          now,
        }),
      );

    // 用事务内回读的真实余量生成响应 / 审计 / 推送，保证三者与数据库一致
    const latest: CustodyOrderMappingSource = {
      ...order,
      remainingQty: actualRemaining,
      status: actualStatus,
    };
    /*
     * 事务已提交，核销结果不可回滚：缓存失效 / 实时推送属于提交后的副作用，
     * 失败只能记录告警，不能把「已经取出成功」包装成接口失败，
     * 否则店员重试时令牌已消费、幂等键已变化，会被误判成没取出来。
     */
    try {
      // 取件码失效 + 门店级缓存 + 会员汇总合并为一次往返
      await this.custodyCodeService.invalidateAfterWrite({
        storeId,
        memberId: order.memberId,
        pickupCode: tokenPayload.pickupCode,
      });
    } catch (error) {
      this.logger.error(
        `[custody] 核销后缓存失效失败 storeId=${storeId} orderId=${order.id}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
    this.logger.log(
      `[custody] 取出 storeId=${storeId} orderId=${order.id} qty=${dto.qty} 剩余=${actualRemaining}`,
    );
    this.auditLogService.record({
      userId: user.id,
      action: 'custody.pickup',
      resourceType: 'custody_order',
      resourceId: String(order.id),
      metadata: {
        orderNo: order.orderNo,
        before: {
          remainingQty: actualRemaining + dto.qty,
          status: order.status,
        },
        after: { remainingQty: actualRemaining, status: actualStatus },
        qty: dto.qty,
        // 留痕「店员已核对身份」及触发原因，事后可追责
        identityChecked: dto.identityChecked === true,
        phoneVerifyReason,
      },
    });
    try {
      await this.publishPicked(
        storeId,
        order,
        dto.qty,
        actualRemaining,
        user,
        now,
      );
    } catch (error) {
      this.logger.error(
        `[custody] 核销后实时推送失败 storeId=${storeId} orderId=${order.id}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }

    return {
      order: mapCustodyOrder(
        latest,
        now,
        await this.custodyReadService.resolveOperatorRole(
          storeId,
          order.createdByStaffId,
        ),
      ),
    };
  }

  /** 会员侧实时知情：核销后立刻推送，避免他人冒领而会员毫不知情 */
  private async publishPicked(
    storeId: number,
    order: {
      id: number;
      orderNo: string;
      memberId: number | null;
      productName: string;
      unit: string;
    },
    qty: number,
    remainingQty: number,
    user: AuthenticatedUser,
    now: Date,
  ): Promise<void> {
    await this.realtimePublisher.publishPicked(
      storeId,
      order,
      qty,
      remainingQty,
      user.name ?? '',
      now,
    );
  }

  /**
   * 幂等命中查询：同门店 + 同一幂等键视为同一次核销。
   * 按门店而非存单查询，是因为幂等判定发生在消费核销令牌之前，此刻还拿不到存单。
   */
  private async findIdempotentPickup(
    storeId: number,
    idempotencyKey: string | undefined,
  ) {
    if (!idempotencyKey) {
      return null;
    }
    return this.prisma.custodyPickup.findFirst({
      where: { storeId, idempotencyKey, deletedAt: null },
      select: { custodyOrderId: true },
    });
  }

  private async findOrder(storeId: number, orderId: number) {
    const order = await this.prisma.custodyOrder.findFirst({
      where: { id: orderId, storeId, deletedAt: null },
    });
    if (!order) {
      throw new NotFoundException(CUSTODY_ORDER_NOT_FOUND_MESSAGE);
    }
    return order;
  }

  private async registerFailure(
    storeId: number,
    lockId: number,
  ): Promise<void> {
    await this.custodyCodeService.registerConfirmFailure(storeId, lockId);
  }

  /**
   * 失败锁定的计数维度：优先店员档案 ID，未关联店员档案的账号（主账号等）回退到 userId。
   *
   * 早期版本在 staffId 为 null 时既不计数也不加锁，这部分账号可以无限次尝试取件码，
   * 失败锁定形同虚设。
   */
  private resolveFailureLockId(
    user: AuthenticatedUser,
    staffId: number | null,
  ): number {
    return staffId ?? user.id;
  }

  private resolveStoreId(user: AuthenticatedUser): Promise<number> {
    return this.commerceAccessService.resolveSingleStoreId(
      user,
      undefined,
      'custody:pickup',
      '无权在该门店核销客存',
    );
  }
}
