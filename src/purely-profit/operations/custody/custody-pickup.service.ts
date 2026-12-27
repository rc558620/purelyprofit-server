// 客存 B 端核销服务：取件码校验（签发预留令牌）与确认取出（幂等、令牌回滚补偿、物理/冻结库存同事务）
import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import type { CustodyOrder } from '@prisma/client';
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
import { mapCustodyOrder, mapVerifyPreview } from './custody.mapper';
import {
  isUniqueViolationOn,
  normalizeCustodyIdempotencyKey,
} from './custody-order-record';
import { CustodyPickupVerifyService } from './custody-pickup-verify.service';
import { runCustodyPickupPostCommitSideEffects } from './custody-pickup-side-effects';
import {
  executeCustodyPickupInTransaction,
  type CustodyPickupExecutionResult,
} from './custody-pickup-execute.shared';
import { CustodyReadService } from './custody-read.service';
import { CustodyRealtimePublisher } from './custody-realtime.publisher';
import type {
  ConfirmPickupDto,
  VerifyPickupCodeDto,
} from './dto/custody-request.dto';
import type {
  CustodyOrderActionResponseDto,
  CustodyOrderResponseDto,
  VerifyPickupCodeResponseDto,
} from './dto/custody-response.dto';

/** 确认取出原子执行上下文 */
interface ExecutePickupContext {
  verifyToken: string;
  storeId: number;
  order: CustodyOrder;
  qty: number;
  staffId: number | null;
  operatorName: string | null;
  relatedOrderId: number | null;
  idempotencyKey: string | null;
  now: Date;
}

/** 幂等回放数量必须与首次核销一致，防止改 qty 重试被误报成成功 */
function assertSamePickupQty(existingQty: number, qty: number): void {
  if (existingQty !== qty) {
    throw new ConflictException(
      '同一幂等键已按不同取出数量核销，请刷新存单确认实际余量',
    );
  }
}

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
    const { storeId, lockId } = await this.resolveStoreAndConfirmLock(user);

    // 先只读预检再原子消费：跨店误输绝不把别家门店的有效码 GETDEL 烧掉
    const previewPayload = await this.custodyCodeService.peekPickupCode(
      dto.code,
    );
    if (!previewPayload || previewPayload.storeId !== storeId) {
      await this.registerFailure(storeId, lockId);
      throw new BadRequestException(CUSTODY_PICKUP_CODE_INVALID_MESSAGE);
    }
    const payload = await this.custodyCodeService.consumePickupCode(dto.code);
    if (!payload || payload.storeId !== storeId) {
      // 并发已被另一店员抢先消费：不是暴力猜测，不计失败次数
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
      // 存单已过期 / 已作废是业务状态问题，不应把店员误锁进防爆破名单
      throw new BadRequestException(CUSTODY_PICKUP_CODE_INVALID_MESSAGE);
    }

    const verifyToken =
      await this.custodyCodeService.issueVerifyTokenAndClearFailure(
        storeId,
        lockId,
        dto.code,
        { custodyOrderId: order.id, storeId },
      );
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

  /** 确认取出：原子扣减 + 落取出流水 + 物理库存同步扣减（失败回滚时补偿恢复令牌） */
  async confirmPickup(
    user: AuthenticatedUser,
    dto: ConfirmPickupDto,
  ): Promise<CustodyOrderActionResponseDto> {
    this.pickupVerifyService.ensureIdentityChecked(dto.identityChecked);

    const { storeId, staffId, lockId } =
      await this.resolveStoreAndConfirmLock(user);
    const idempotencyKey = normalizeCustodyIdempotencyKey(dto.idempotencyKey);
    const now = new Date();

    // peek 是只读操作：先拿到令牌对应的存单 ID，幂等预查才能对齐 DB 唯一索引 (custody_order_id, idempotency_key)
    const tokenPayload = await this.custodyCodeService.peekVerifyToken(
      dto.verifyToken,
    );
    if (!tokenPayload || tokenPayload.storeId !== storeId) {
      throw new BadRequestException(CUSTODY_VERIFY_TOKEN_INVALID_MESSAGE);
    }
    const order = await this.findOrder(storeId, tokenPayload.custodyOrderId);

    if (idempotencyKey !== null) {
      const duplicated = await this.findIdempotentPickup(
        order.id,
        idempotencyKey,
      );
      if (duplicated) {
        assertSamePickupQty(duplicated.qty, dto.qty);
        return { order: await this.mapOrderWithRole(storeId, order, now) };
      }
    }

    if (!isPickable(order.status as CustodyStatusValue, order.expireAt, now)) {
      throw new ConflictException(CUSTODY_PICKUP_STATUS_INVALID_MESSAGE);
    }
    if (dto.qty <= 0 || dto.qty > order.remainingQty) {
      throw new BadRequestException(CUSTODY_PICKUP_QTY_INVALID_MESSAGE);
    }

    const phoneVerifyReason = await this.verifyPhoneSuffixWithFailureLock(
      storeId,
      lockId,
      order,
      dto.phoneSuffix,
    );
    const execution = await this.consumeAndExecutePickup({
      verifyToken: dto.verifyToken,
      storeId,
      order,
      qty: dto.qty,
      staffId,
      operatorName: user.name,
      relatedOrderId: dto.relatedOrderId ?? null,
      idempotencyKey,
      now,
    });
    if (execution === null) {
      // 并发另一请求持不同 verifyToken 但同 idempotencyKey 已落库，按幂等回放
      const duplicated = idempotencyKey
        ? await this.findIdempotentPickup(order.id, idempotencyKey)
        : null;
      if (!duplicated || idempotencyKey === null) {
        throw new ConflictException('并发核销冲突，请刷新存单确认余量');
      }
      assertSamePickupQty(duplicated.qty, dto.qty);
      return { order: await this.mapOrderWithRole(storeId, order, now) };
    }

    const actualRemaining = execution.remainingQty;
    const actualStatus = execution.status;
    const latest: CustodyOrder = {
      ...order,
      remainingQty: actualRemaining,
      status: actualStatus,
    };
    await runCustodyPickupPostCommitSideEffects(
      {
        custodyCodeService: this.custodyCodeService,
        auditLogService: this.auditLogService,
        realtimePublisher: this.realtimePublisher,
        logger: this.logger,
      },
      {
        storeId,
        order,
        pickupCode: tokenPayload.pickupCode,
        qty: dto.qty,
        actualRemaining,
        actualStatus,
        user,
        identityChecked: dto.identityChecked === true,
        phoneVerifyReason,
        now,
      },
    );

    return { order: await this.mapOrderWithRole(storeId, latest, now) };
  }

  /**
   * 消费一次性令牌并在 DB 事务内扣减：若事务回滚（并发余量不足 / DB 异常），
   * 补偿恢复已 GETDEL 的令牌（取消墓碑在 Redis 侧拦截已取消的令牌），店员可直接重试。
   */
  private async consumeAndExecutePickup(
    ctx: ExecutePickupContext,
  ): Promise<CustodyPickupExecutionResult | null> {
    const consumed = await this.custodyCodeService.consumeVerifyToken(
      ctx.verifyToken,
    );
    if (
      !consumed ||
      consumed.storeId !== ctx.storeId ||
      consumed.custodyOrderId !== ctx.order.id
    ) {
      throw new BadRequestException(CUSTODY_VERIFY_TOKEN_INVALID_MESSAGE);
    }

    try {
      return await this.prisma.$transaction((tx) =>
        executeCustodyPickupInTransaction(tx, {
          order: ctx.order,
          storeId: ctx.storeId,
          qty: ctx.qty,
          operatorStaffId: ctx.staffId,
          operatorName: ctx.operatorName,
          relatedOrderId: ctx.relatedOrderId,
          idempotencyKey: ctx.idempotencyKey,
          now: ctx.now,
        }),
      );
    } catch (error) {
      if (
        ctx.idempotencyKey !== null &&
        isUniqueViolationOn(error, ['idempotency_key'])
      ) {
        return null;
      }
      try {
        await this.custodyCodeService.restoreVerifyToken(
          ctx.verifyToken,
          consumed,
        );
      } catch (restoreError) {
        this.logger.error(
          `[custody] 核销回滚后恢复令牌失败 storeId=${ctx.storeId} orderId=${ctx.order.id}: ${
            restoreError instanceof Error
              ? restoreError.message
              : String(restoreError)
          }`,
        );
      }
      throw error;
    }
  }

  private async verifyPhoneSuffixWithFailureLock(
    storeId: number,
    lockId: number,
    order: Pick<CustodyOrder, 'productId' | 'memberPhoneSnapshot'>,
    phoneSuffix: string | undefined,
  ): Promise<string | null> {
    try {
      return await this.pickupVerifyService.verifyPhoneSuffix(
        storeId,
        order.productId,
        order.memberPhoneSnapshot,
        phoneSuffix,
      );
    } catch (error) {
      if (error instanceof BadRequestException) {
        await this.registerFailure(storeId, lockId);
      }
      throw error;
    }
  }

  private async resolveStoreAndConfirmLock(user: AuthenticatedUser): Promise<{
    storeId: number;
    staffId: number | null;
    lockId: number;
  }> {
    const storeId = await this.resolveStoreId(user);
    const staffId =
      await this.commerceAccessService.findOperatorStaffIdForStore(
        user,
        storeId,
      );
    const lockId = staffId ?? user.id;
    if (await this.custodyCodeService.isConfirmFailLocked(storeId, lockId)) {
      throw new BadRequestException(
        `核销尝试次数过多，请 ${Math.round(CONFIRM_FAIL_LOCK_SECONDS / 60)} 分钟后重试`,
      );
    }
    return { storeId, staffId, lockId };
  }

  /** 幂等命中查询：与 DB 唯一索引 uq_custody_pickups_order_idempotency 同为 (存单, 幂等键) 粒度 */
  private async findIdempotentPickup(
    custodyOrderId: number,
    idempotencyKey: string,
  ): Promise<{ qty: number } | null> {
    return this.prisma.custodyPickup.findFirst({
      where: { custodyOrderId, idempotencyKey, deletedAt: null },
      select: { qty: true },
    });
  }

  private async mapOrderWithRole(
    storeId: number,
    record: CustodyOrder,
    now: Date,
  ): Promise<CustodyOrderResponseDto> {
    return mapCustodyOrder(
      record,
      now,
      await this.custodyReadService.resolveOperatorRole(
        storeId,
        record.createdByStaffId,
      ),
    );
  }

  private async findOrder(
    storeId: number,
    orderId: number,
  ): Promise<CustodyOrder> {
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

  private resolveStoreId(user: AuthenticatedUser): Promise<number> {
    return this.commerceAccessService.resolveSingleStoreId(
      user,
      undefined,
      'custody:pickup',
      '无权在该门店核销客存',
    );
  }
}
