// 客存 B 端写服务：发起存入（草稿 + 推送给客户确认）与作废（含原因审计），幂等与并发控制在此收口
import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import { AuditLogService } from '../../../shared/audit-log.service';
import { CustodyCodeService } from '../../../shared/custody/custody-code.service';
import type { AuthenticatedUser } from '../../auth/strategies/jwt.strategy';
import { CommerceAccessService } from '../../commerce/commerce-access.service';
import {
  CUSTODY_DISABLED_MESSAGE,
  CUSTODY_EXPIRE_AT_INVALID_MESSAGE,
  CUSTODY_ORDER_NOT_FOUND_MESSAGE,
  CUSTODY_RESEND_REQUIRE_DRAFT_MESSAGE,
} from './custody.constants';
import type { CustodyOperatorRole } from './custody.domain';
import {
  mapCustodyOrder,
  type CustodyOrderMappingSource,
} from './custody.mapper';
import {
  assertSameCustodyCreateRequest,
  createCustodyOrderWithRetry,
  findIdempotentOrder,
  normalizeCustodyIdempotencyKey,
} from './custody-order-record';
import { CustodyReadService } from './custody-read.service';
import { maskPhone } from '../../marketing/marketing.utils';
import { CustodyRealtimePublisher } from './custody-realtime.publisher';
import type {
  CreateCustodyOrderDto,
  VoidCustodyOrderDto,
} from './dto/custody-request.dto';
import type {
  CreateCustodyOrderResponseDto,
  CustodyOrderActionResponseDto,
  CustodyOrderResponseDto,
  VerifyCustodyMemberResponseDto,
} from './dto/custody-response.dto';
import type { CustodyCreateInput } from './custody.types';
import {
  buildCustodyCreateInput,
  ensureSourceSaleOrderValid,
  findCustodyMember,
  findCustodyOrder,
  voidCustodyOrderInTransaction,
} from './custody-write-order.shared';

@Injectable()
export class CustodyWriteService {
  private readonly logger = new Logger(CustodyWriteService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly commerceAccessService: CommerceAccessService,
    private readonly custodyReadService: CustodyReadService,
    private readonly custodyCodeService: CustodyCodeService,
    private readonly auditLogService: AuditLogService,
    private readonly realtimePublisher: CustodyRealtimePublisher,
  ) {}

  /** 发起存入：建立草稿存单并下发客户确认码（门店关闭确认时直接置为在存） */
  async createOrder(
    user: AuthenticatedUser,
    dto: CreateCustodyOrderDto,
  ): Promise<CreateCustodyOrderResponseDto> {
    const storeId = await this.resolveStoreId(user, 'custody:create');
    const now = new Date();
    const idempotencyKey = normalizeCustodyIdempotencyKey(dto.idempotencyKey);

    // 开关校验先于幂等回放：门店已关闭客存时，重复提交旧幂等键不应重放出一张新单
    const settings = await this.custodyReadService.getSettings(storeId);
    if (!settings.enabled) {
      throw new BadRequestException(CUSTODY_DISABLED_MESSAGE);
    }

    const [existing, member, staffId] = await Promise.all([
      findIdempotentOrder(this.prisma, storeId, idempotencyKey),
      findCustodyMember(this.prisma, storeId, dto.memberPhone),
      this.commerceAccessService.findOperatorStaffIdForStore(user, storeId),
    ]);
    const requireMemberConfirm = settings.requireMemberConfirm;
    const input: CustodyCreateInput = {
      ...buildCustodyCreateInput({
        storeId,
        user,
        dto,
        member,
        staffId,
        settings,
        now,
      }),
      idempotencyKey,
    };

    if (existing) {
      assertSameCustodyCreateRequest(existing, input);
      this.logger.warn(
        `[custody] 幂等命中回放原单（不重复推送）: storeId=${storeId}, orderId=${existing.id}`,
      );
      return this.replayExistingOrder(storeId, existing, now);
    }

    // 选填收款凭证：一旦传入就必须是本店真实且未退款的销售单
    await ensureSourceSaleOrderValid(this.prisma, storeId, input.sourceOrderId);
    if (input.expireAt && input.expireAt.getTime() <= now.getTime()) {
      throw new BadRequestException(CUSTODY_EXPIRE_AT_INVALID_MESSAGE);
    }

    // P2002 捕获与重试在事务外（全新事务逐次重试，杜绝 PG 中止事务内 25P02）
    const { order, replayed } = await createCustodyOrderWithRetry(
      this.prisma,
      input,
      requireMemberConfirm,
    );
    const effectiveRequireConfirm = order.status === 'draft';

    await this.runSafePostCommitSideEffect('存入缓存失效', () =>
      this.custodyCodeService.invalidateAfterWrite({
        storeId,
        memberId: input.member.memberId,
      }),
    );
    this.logWrite('存入', user.id, storeId, {
      orderId: order.id,
      orderNo: order.orderNo,
      memberId: member.id,
      totalQty: input.totalQty,
      unit: input.unit,
      stockMode: input.stockMode,
      requireMemberConfirm: effectiveRequireConfirm,
    });

    // 仅本次新建且仍需客户确认时才推送确认层；幂等回放绝不重复弹窗
    if (!replayed && requireMemberConfirm) {
      await this.runSafePostCommitSideEffect('存入确认推送', () =>
        this.realtimePublisher.publishStoreRequested(storeId, order),
      );
    }

    return {
      order: mapCustodyOrder(
        order,
        now,
        await this.resolveCreatorRole(user, storeId, order.createdByStaffId),
      ),
      requireMemberConfirm: effectiveRequireConfirm,
    };
  }

  /** 提交后副作用隔离：缓存失效 / 实时推送失败只记错误日志，不把已落库的写操作包装成失败 */
  private async runSafePostCommitSideEffect(
    label: string,
    action: () => Promise<unknown> | void,
  ): Promise<void> {
    try {
      await action();
    } catch (error) {
      this.logger.error(
        `[custody] ${label}失败: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  /**
   * 回写响应时的经手角色：经手人是当前登录者时直接从登录态推导，不查库。
   *
   * 发起存入的经手人恒为当前登录者；但幂等重放命中的存单可能是别的店员建的，
   * 那条路径回退到按员工档案解析，避免把别人的角色显示成自己的。
   */
  private async resolveCreatorRole(
    user: AuthenticatedUser,
    storeId: number,
    createdByStaffId: number | null,
  ): Promise<CustodyOperatorRole> {
    if (createdByStaffId === null) {
      return 'staff';
    }
    if (createdByStaffId === user.currentMembership?.staffId) {
      return this.custodyReadService.resolveSelfRole(user, storeId);
    }
    return this.custodyReadService.resolveOperatorRole(
      storeId,
      createdByStaffId,
    );
  }

  /** 按存档店员解析经手角色并映射响应（幂等重放 / 作废 / 重推共用） */
  private async mapWithOperatorRole(
    storeId: number,
    record: CustodyOrderMappingSource,
    createdByStaffId: number | null,
    now: Date,
  ): Promise<CustodyOrderResponseDto> {
    return mapCustodyOrder(
      record,
      now,
      await this.custodyReadService.resolveOperatorRole(
        storeId,
        createdByStaffId,
      ),
    );
  }

  /** 作废：仅草稿 / 在存（含惰性过期）可作废，必须填写原因 */
  async voidOrder(
    user: AuthenticatedUser,
    orderId: number,
    dto: VoidCustodyOrderDto,
  ): Promise<CustodyOrderActionResponseDto> {
    const storeId = await this.resolveStoreId(user, 'custody:void');
    const now = new Date();
    const order = await findCustodyOrder(this.prisma, storeId, orderId);

    if (order.status === 'void') {
      // 幂等重放：已作废单据直接回档，经手角色仍按原存档店员解析
      return {
        order: await this.mapWithOperatorRole(
          storeId,
          order,
          order.createdByStaffId,
          now,
        ),
      };
    }
    if (order.status === 'finished') {
      throw new ConflictException('已取完的存单不支持作废');
    }

    const staffId =
      await this.commerceAccessService.findOperatorStaffIdForStore(
        user,
        storeId,
      );
    /*
     * 条件更新与解冻台账必须在同一事务：并发下只有真正把状态改成 void 的那一次
     * 才释放冻结额度，各自判断会出现「状态没改成但台账已释放」。
     */
    const voidResult = await this.prisma.$transaction((tx) =>
      voidCustodyOrderInTransaction({
        tx,
        orderId,
        storeId,
        staffId,
        reason: dto.reason,
        now,
      }),
    );
    // 事务内回读的行才是作废时的真实状态与余量（并发取出可能已改小）
    const voided = voidResult.order;

    // 作废后同步吊销未消费的取件码与 verifyToken，并做提交后副作用隔离
    await this.runSafePostCommitSideEffect('作废后取件凭证清理', () =>
      this.custodyCodeService.cancelPickupCodeForOrder(voided.id),
    );
    await this.runSafePostCommitSideEffect('作废缓存失效', () =>
      this.custodyCodeService.invalidateAfterWrite({
        storeId,
        memberId: voided.memberId,
      }),
    );
    this.logWrite('作废', user.id, storeId, {
      orderId,
      orderNo: voided.orderNo,
      before: {
        status: voidResult.previousStatus,
        remainingQty: voided.remainingQty,
      },
      after: { status: 'void', reason: dto.reason },
    });
    await this.runSafePostCommitSideEffect('作废实时推送', () => {
      this.realtimePublisher.publishVoided(storeId, voided, dto.reason, now);
    });

    return {
      order: await this.mapWithOperatorRole(
        storeId,
        voided,
        voided.createdByStaffId,
        now,
      ),
    };
  }

  /**
   * 重新推送：会员错过上一轮推送（没带手机 / 小程序在后台）时，店员可就地再推一次。
   *
   * 仅 draft 存单可重推；存单本身不产生任何变化，只是把确认请求再送一次到会员端。
   */
  async resendStoreRequest(
    user: AuthenticatedUser,
    orderId: number,
  ): Promise<CreateCustodyOrderResponseDto> {
    const storeId = await this.resolveStoreId(user, 'custody:create');
    const now = new Date();
    const order = await findCustodyOrder(this.prisma, storeId, orderId);

    if (order.status !== 'draft') {
      throw new ConflictException(CUSTODY_RESEND_REQUIRE_DRAFT_MESSAGE);
    }
    if (order.expireAt && order.expireAt.getTime() <= now.getTime()) {
      throw new ConflictException(
        '存单已超过有效期，客户无法确认，请作废后重新发起，无需重推',
      );
    }
    if (order.memberId === null) {
      throw new NotFoundException(CUSTODY_ORDER_NOT_FOUND_MESSAGE);
    }

    this.logWrite('重新推送', user.id, storeId, {
      orderId,
      orderNo: order.orderNo,
      memberId: order.memberId,
    });
    await this.realtimePublisher.publishStoreRequested(storeId, order);

    return {
      order: await this.mapWithOperatorRole(
        storeId,
        order,
        order.createdByStaffId,
        now,
      ),
      requireMemberConfirm: true,
    };
  }

  /** 幂等命中：重放已存在的存单，避免重复建单 */
  private async replayExistingOrder(
    storeId: number,
    order: Prisma.CustodyOrderGetPayload<Record<string, never>>,
    now: Date,
  ): Promise<CreateCustodyOrderResponseDto> {
    return {
      order: await this.mapWithOperatorRole(
        storeId,
        order,
        order.createdByStaffId,
        now,
      ),
      requireMemberConfirm: order.status === 'draft',
    };
  }

  /** 按手机号校验会员：店员在存入弹窗点「验证会员」时回显昵称与脱敏手机号 */
  async verifyMember(
    user: AuthenticatedUser,
    phone: string,
  ): Promise<VerifyCustodyMemberResponseDto> {
    const storeId = await this.resolveStoreId(user, 'custody:create');
    const member = await findCustodyMember(this.prisma, storeId, phone);
    return {
      memberId: member.id,
      memberName: member.name || (member.phone ?? ''),
      phoneMasked: maskPhone(member.phone ?? ''),
    };
  }

  private async resolveStoreId(
    user: AuthenticatedUser,
    permission: 'custody:create' | 'custody:void',
  ): Promise<number> {
    return this.commerceAccessService.resolveSingleStoreId(
      user,
      undefined,
      permission,
      '无权在当前门店操作客存',
    );
  }

  /** 写操作统一留痕（结构化日志 + 审计库），脱敏信息不入日志 */
  private logWrite(
    action: string,
    userId: number,
    storeId: number,
    metadata: Record<string, unknown>,
  ): void {
    this.logger.log(`[custody] ${action} storeId=${storeId} userId=${userId}`);
    this.auditLogService.record({
      userId,
      action: `custody.${action}`,
      resourceType: 'custody_order',
      metadata,
    });
  }
}
