import {
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import type { AuthenticatedUser } from '../../auth/strategies/jwt.strategy';
import { CommerceAccessService } from '../../commerce/commerce-access.service';
import {
  PrismaService,
  TX_TIMEOUT_MEDIUM,
} from '../../../prisma/prisma.service';
import { ScanOrderingRealtimeService } from '../../../purely-club/scan-ordering/scan-ordering-realtime.service';
import { CacheInvalidatorService } from '../../../redis/invalidator';
import { RedisLockService } from '../../../redis/redis-lock.service';
import { resolveVoucherOperatorRole } from '../voucher-orders/voucher-order-operator.helper';
import type {
  OpenSpaceSessionDto,
  SpaceSessionResponseDto,
} from './dto/space-session.dto';
import { normalizeOpenSessionPayload } from './space-session-payload.shared';
import { ensureOpenSessionPayload } from './space-session-open-validation.shared';
import { SpaceReservationsStateService } from './space-reservations-state.service';
import type { OpenSessionSpaceContext } from './space-session-open-create.shared';
import { CommissionCoreService } from '../commission/commission-core.service';
import { MembershipDowngradeService } from '../../member/platform-membership/membership-downgrade.service';
import { executeOpenSessionTransaction } from './space-session-open-transaction.helper';
import {
  resolveSpacePackageOpenOrder,
  type SpacePackageOpenOperator,
} from './space-session-package-open.helper';
import {
  assertSpacePackageOpenRequest,
  type SpacePackageOpenSpaceContext,
} from './space-session-package-open-validation.helper';
import { buildSpacePackageOpenRequestHash } from './space-session-package.shared';
import { findOpenIdempotencyReplay } from './space-session-open-idempotency.helper';
import type { SpacePackageOrderRecord } from './space-session-package-order.shared';
import type { NormalizedOpenSessionPayload } from './space-sessions.types';
import { SpaceSessionLivePreviewPublisherService } from './space-session-live-preview-publisher.service';
import type { LivePreviewSessionInput } from './space-session-live-preview.shared';

/** 开台分布式锁超时（秒）：事务最长耗时预估 + 冗余 */
const OPEN_SESSION_LOCK_TTL_SECONDS = 15;
/** 开台分布式锁重试次数：高并发时短暂等待后重试 */
const OPEN_SESSION_LOCK_RETRY_TIMES = 3;
/** 开台分布式锁重试间隔（毫秒） */
const OPEN_SESSION_LOCK_RETRY_DELAY_MS = 60;

type OpenSpaceLookup = {
  id: number;
  name: string;
  storeId: number;
  capacity: number | null;
  autoCheckout: boolean | null;
  type: { id: number; name: string };
};

@Injectable()
export class SpaceSessionOpenService {
  private readonly logger = new Logger(SpaceSessionOpenService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly commerceAccessService: CommerceAccessService,
    private readonly reservationsStateService: SpaceReservationsStateService,
    private readonly redisLockService: RedisLockService,
    private readonly realtimeService: ScanOrderingRealtimeService,
    private readonly commissionCoreService: CommissionCoreService,
    private readonly downgradeService: MembershipDowngradeService,
    private readonly cacheInvalidatorService: CacheInvalidatorService,
    private readonly livePreviewPublisher: SpaceSessionLivePreviewPublisherService,
  ) {}

  async openSession(
    user: AuthenticatedUser,
    spaceId: number,
    dto: OpenSpaceSessionDto,
  ): Promise<SpaceSessionResponseDto> {
    // B1 fix: 软删除空间不可开台，与 listSpaces 的 deletedAt: null 口径一致
    const space = await this.prisma.space.findFirst({
      where: { id: spaceId, deletedAt: null },
      include: { type: { select: { id: true, name: true } } },
    });

    if (!space) {
      throw new NotFoundException('空间不存在');
    }

    await this.commerceAccessService.ensureCanAccessStore(
      user,
      space.storeId,
      'operation-entry:create',
      '无权在该门店空间开台',
    );

    const payload = normalizeOpenSessionPayload(dto);
    const requestHash = buildSpacePackageOpenRequestHash({
      spaceId,
      ...payload,
    });
    if (payload.idempotencyKey) {
      const replay = await this.findReplayOrThrow(
        space.storeId,
        payload.idempotencyKey,
        requestHash,
      );
      if (replay) return replay;
    }
    const packageOrder = await this.resolvePackageOrder(space.storeId, payload);
    if (packageOrder) {
      const packageSpace: SpacePackageOpenSpaceContext = {
        id: space.id,
        storeId: space.storeId,
        typeId: space.type.id,
        capacity: space.capacity,
      };
      assertSpacePackageOpenRequest({
        order: packageOrder,
        space: packageSpace,
        flags: {
          activeCardId: dto.activeCardId,
          prepaidAmount: dto.prepaidAmount,
          prepaidPaymentMethod: dto.prepaidPaymentMethod,
          prepaidVoucherFaceAmount: dto.prepaidVoucherFaceAmount,
          prepaidNote: dto.prepaidNote,
          countdownMinutes: dto.countdownMinutes,
          autoCheckout: dto.autoCheckout,
          hasCommissionAssignments:
            (dto.commissionAssignments?.length ?? 0) > 0,
          billingMode: payload.billingMode,
          hourlyRate: payload.hourlyRate,
          guestPhone: payload.guestPhone,
          guestCount: payload.guestCount,
          openQuoteVersion: payload.openQuoteVersion,
          idempotencyKey: payload.idempotencyKey,
          packageServiceAssignments: payload.packageServiceAssignments,
        },
      });
    } else {
      ensureOpenSessionPayload(payload, space.capacity ?? undefined);
    }

    // Space.status 已移除，改为运行态推导：查询是否存在 active session
    const existingActiveSession = await this.prisma.spaceSession.findFirst({
      where: { spaceId: space.id, status: 'active' },
      select: { id: true },
    });
    if (existingActiveSession) {
      throw new ConflictException('空间当前使用中，无法重复开台');
    }

    // 会员过期账号同时只能开 1 个台：放在「该空间本身可开台」之后，
    // 避免对同一空间重复开台时报成续费提示
    await this.downgradeService.assertSpaceCanOpen(space.storeId);
    if (payload.reservationId !== undefined) {
      await this.reservationsStateService.ensureReservationCanBeFulfilled(
        space.storeId,
        space.id,
        payload.reservationId,
      );
    }

    const lock = await this.redisLockService.acquireLock(
      `space:session:open:${space.id}`,
      {
        ttlSeconds: OPEN_SESSION_LOCK_TTL_SECONDS,
        retryTimes: OPEN_SESSION_LOCK_RETRY_TIMES,
        retryDelayMs: OPEN_SESSION_LOCK_RETRY_DELAY_MS,
      },
    );
    if (!lock) {
      // 抢锁失败时若原请求已成功提交，仍按同键回放原结果，避免误导重试
      if (payload.idempotencyKey) {
        const replay = await this.findReplayOrThrow(
          space.storeId,
          payload.idempotencyKey,
          requestHash,
        );
        if (replay) return replay;
      }
      throw new ConflictException('当前空间正在处理其他操作，请稍后重试');
    }

    try {
      // 等锁期间原请求可能已提交成功：在进入占用/券已用校验前识别同键回放
      if (payload.idempotencyKey) {
        const replay = await this.findReplayOrThrow(
          space.storeId,
          payload.idempotencyKey,
          requestHash,
        );
        if (replay) return replay;
      }
      return await this.openSessionUnderLock(
        user,
        space as OpenSpaceLookup,
        payload,
        packageOrder,
        requestHash,
      );
    } finally {
      // 与 settlement.service 口径一致：释放失败只告警，不掩盖业务结果/原始异常
      try {
        await this.redisLockService.releaseLock(lock);
      } catch (error) {
        this.logger.warn(
          `releaseLock failed spaceId=${space.id} reason=${
            error instanceof Error ? error.name : 'UnknownError'
          }`,
        );
      }
    }
  }

  private async findReplayOrThrow(
    storeId: number,
    idempotencyKey: string,
    requestHash: string,
  ): Promise<SpaceSessionResponseDto | null> {
    const snapshot = await findOpenIdempotencyReplay(this.prisma, {
      storeId,
      idempotencyKey,
      requestHash,
    });
    return snapshot ? (snapshot as unknown as SpaceSessionResponseDto) : null;
  }

  private async resolvePackageOrder(
    storeId: number,
    payload: NormalizedOpenSessionPayload,
  ): Promise<SpacePackageOrderRecord | null> {
    if (payload.voucherOrderId === undefined && !payload.prepaidVoucherCode) {
      return null;
    }
    return resolveSpacePackageOpenOrder(this.prisma, storeId, {
      voucherOrderId: payload.voucherOrderId,
      voucherCode: payload.prepaidVoucherCode,
    });
  }

  private async openSessionUnderLock(
    user: AuthenticatedUser,
    space: OpenSpaceLookup,
    payload: NormalizedOpenSessionPayload,
    packageOrder: SpacePackageOrderRecord | null,
    requestHash: string,
  ): Promise<SpaceSessionResponseDto> {
    // 在事务外解析开台操作员，避免在事务中额外查询
    const openOperatorStaffId =
      await this.commerceAccessService.findOperatorStaffIdForStore(
        user,
        space.storeId,
      );
    let openOperatorNameSnapshot: string | null = null;
    let operatorRole: SpacePackageOpenOperator['role'] = null;
    if (openOperatorStaffId != null) {
      const staff = await this.prisma.staff.findUnique({
        where: { id: openOperatorStaffId },
        select: {
          name: true,
          role: true,
          employeeProfile: {
            select: { subAccounts: { select: { role: true } } },
          },
        },
      });
      openOperatorNameSnapshot = staff?.name ?? null;
      if (packageOrder) {
        const store = await this.prisma.store.findUnique({
          where: { id: space.storeId },
          select: { ownerId: true },
        });
        operatorRole = resolveVoucherOperatorRole(
          user,
          store?.ownerId ?? null,
          staff ?? null,
        );
      }
    }
    const operator: SpacePackageOpenOperator = {
      staffId: openOperatorStaffId,
      name: openOperatorNameSnapshot,
      role: operatorRole,
    };
    const canViewCommission =
      await this.commerceAccessService.canAccessStoreWithPermission(
        user,
        space.storeId,
        'commission:view',
      );
    const spaceContext: OpenSessionSpaceContext & { typeId: number } = {
      id: space.id,
      name: space.name,
      storeId: space.storeId,
      capacity: space.capacity,
      autoCheckout: space.autoCheckout ?? null,
      type: space.type,
      typeId: space.type.id,
    };

    let outcome: Awaited<ReturnType<typeof executeOpenSessionTransaction>>;
    try {
      outcome = await this.prisma.$transaction(
        async (transaction) =>
          executeOpenSessionTransaction(transaction, {
            space: spaceContext,
            payload,
            packageOrder,
            operator,
            canViewCommission,
            requestHash,
            commissionCoreService: this.commissionCoreService,
          }),
        { timeout: TX_TIMEOUT_MEDIUM },
      );
    } catch (error) {
      // 同键并发（不同空间/不同 worker/同空间双击）：等锁或等行锁期间首请求可能已提交，
      // 后请求会在占用/券已用/唯一约束处失败。只要幂等记录已落库，就按同键同参回放原结果；
      // 同键异参由 findOpenIdempotencyReplay 抛出幂等冲突，不会被原错误掩盖。
      if (payload.idempotencyKey) {
        const replay = await this.findReplayOrThrow(
          space.storeId,
          payload.idempotencyKey,
          requestHash,
        );
        if (replay) return replay;
      }
      throw error;
    }

    if (outcome.bindResult.bound && outcome.bindResult.orderNo) {
      this.logger.log(
        `团购券开台核销成功，推送实时事件: orderNo=${outcome.bindResult.orderNo}, voucherCode=${outcome.bindResult.voucherCode}, sessionId=${outcome.sessionId}`,
      );
      this.realtimeService.publishVoucherOrderStatusChanged({
        storeId: space.storeId,
        orderNo: outcome.bindResult.orderNo,
        voucherCode: outcome.bindResult.voucherCode ?? '',
        status: 'used',
        usedAt: outcome.bindResult.usedAt ?? new Date().toISOString(),
        usedStoreName: '',
      });
    }

    await this.cacheInvalidatorService.invalidateSpacesReadCaches(
      space.storeId,
    );
    // 开台事务已提交：复用事务内会话记录推送实时预览（含套餐核销开台），避免二次查库
    await this.livePreviewPublisher.publishFromSessionRecord(
      outcome.sessionRecord as unknown as LivePreviewSessionInput,
      { force: true },
    );
    return outcome.responseDto;
  }
}
