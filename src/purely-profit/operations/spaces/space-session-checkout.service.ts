import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { SpaceSessionStatus as PrismaSpaceSessionStatus } from '@prisma/client';
import type { AuthenticatedUser } from '../../auth/strategies/jwt.strategy';
import { CommerceAccessService } from '../../commerce/commerce-access.service';
import { SpaceSessionCheckoutLockService } from './space-session-checkout-lock.service';
import { SpaceSessionCheckoutLockPayload } from './space-sessions.types';
import { PrismaService } from '../../../prisma/prisma.service';
import type {
  CheckoutSpaceSessionDto,
  CheckoutSpaceSessionPreviewDto,
  CheckoutSpaceSessionPreviewResponseDto,
  CheckoutSpaceSessionResponseDto,
} from './dto/space-session.dto';
import {
  mapRenewRecordRows,
  mapSessionItemRows,
  toSpaceSessionResponse,
} from './space-sessions.mapper';
import {
  buildSpaceSessionSettlement,
  buildSettlementPrepaidMetadata,
  resolveCheckoutPreviewFeeMode,
  resolveRenewRecordsGrouponFallback,
} from './space-session-settlement.shared';
import {
  normalizeCheckoutPayload,
  normalizeCheckoutPreviewPayload,
} from './space-session-checkout-payload.shared';
import { SpaceSessionSettlementService } from './space-session-settlement.service';
import { SpacePrintDataService } from './space-print-data.service';
import type { SpacePrintOrder } from './space-print-receipt.shared';
import {
  SpacePrintSettingsService,
  type SpacePrintSettings,
} from './space-print-settings.service';
import { resolveGrouponVoucherFacts } from './space-care-record-snapshot.shared';
import { assertSpacePackageCheckoutPayload } from './space-session-package-settlement.shared';
import type { SpaceSessionRecord } from './space-sessions.types';
import type { SpaceStatusValue } from './spaces.constants';

const SPACE_SESSION_CHECKOUT_LOCK_TTL_SECONDS = 5 * 60;

@Injectable()
export class SpaceSessionCheckoutService {
  private readonly logger = new Logger(SpaceSessionCheckoutService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly commerceAccessService: CommerceAccessService,
    private readonly checkoutLockService: SpaceSessionCheckoutLockService,
    private readonly settlementService: SpaceSessionSettlementService,
    private readonly printDataService: SpacePrintDataService,
    private readonly printSettingsService: SpacePrintSettingsService,
  ) {}

  async previewSpaceSessionCheckout(
    user: AuthenticatedUser,
    sessionId: number,
    dto: CheckoutSpaceSessionPreviewDto,
  ): Promise<CheckoutSpaceSessionPreviewResponseDto> {
    const session = await this.findSettlementSessionById(sessionId);

    await this.commerceAccessService.ensureCanAccessStore(
      user,
      session.storeId,
      'operation-entry:create',
      '无权在该门店空间创建结账预览',
    );

    if (session.status !== PrismaSpaceSessionStatus.active) {
      throw new ConflictException('当前会话已结账，无法创建锁单');
    }

    const lockedAt = Date.now();
    const payload = normalizeCheckoutPreviewPayload(dto);
    assertSpacePackageCheckoutPayload({
      session,
      payload: {
        timeFeeMode: payload.timeFeeMode,
        countdownFeeMode: payload.countdownFeeMode,
      },
    });
    const renewRecords = mapRenewRecordRows(session.sessionRenewRecords);
    // 纯消费模式开台用券时，券面会额外生成一条正向消费行，
    // 展示名取团购商品名、利润按「券面 - 商品成本快照」计算
    const voucherFacts = await resolveGrouponVoucherFacts(
      this.prisma,
      session.storeId,
      session.prepaidVoucherCode,
    );
    const settlement = buildSpaceSessionSettlement({
      session,
      checkoutAt: lockedAt,
      payload,
      items: mapSessionItemRows(session.sessionItems),
      renewRecords,
      voucherProductName: voucherFacts?.productName ?? null,
      voucherCost: voucherFacts ?? undefined,
    });

    const { lockId, expiresAt } = await this.checkoutLockService.createLock({
      ttlSeconds: SPACE_SESSION_CHECKOUT_LOCK_TTL_SECONDS,
      payload: {
        sessionId: session.id,
        lockedAt,
        sessionUpdatedAt: session.updatedAt.getTime(),
        ...(payload.timeFeeMode ? { timeFeeMode: payload.timeFeeMode } : {}),
        ...(settlement.countdownFeeMode
          ? { countdownFeeMode: settlement.countdownFeeMode }
          : {}),
      },
    });

    return {
      lockId,
      lockedAt,
      expiresAt,
      preview: {
        durationMinutes: settlement.durationMinutes,
        durationLabel: settlement.durationLabel,
        timeCost: settlement.timeCost,
        itemsCost: settlement.itemsCost,
        renewDeduction: settlement.renewDeduction,
        prepaidDeduction: settlement.prepaidDeduction,
        selfOrderDeduction: settlement.selfOrderDeduction,
        voucherConsumption: settlement.voucherConsumption,
        packageConsumption: settlement.packageConsumption,
        totalAmount: settlement.totalAmount,
        ...resolveCheckoutPreviewFeeMode(session, payload, renewRecords),
      },
    };
  }

  async checkoutSpaceSession(
    user: AuthenticatedUser,
    sessionId: number,
    dto: CheckoutSpaceSessionDto,
    requestId?: string,
  ): Promise<CheckoutSpaceSessionResponseDto> {
    const session = await this.findSettlementSessionById(sessionId);

    await this.commerceAccessService.ensureCanAccessStore(
      user,
      session.storeId,
      'operation-entry:create',
      '无权在该门店空间结账',
    );

    if (session.status !== PrismaSpaceSessionStatus.active) {
      throw new ConflictException('当前会话已结账，无法重复操作');
    }

    const payload = normalizeCheckoutPayload(dto);
    assertSpacePackageCheckoutPayload({ session, payload });
    const lockPayload = await this.resolveCheckoutLockPayload(session, payload);
    // 设计意图：结账计费时间使用锁单时刻（lockedAt）而非真实结账时刻，
    // 这是为了避免用户预览结账后因操作耗时（最长锁 TTL=5min）
    // 导致自动增加台位费，与客人产生费用纠纷。
    // 锁单冻结的是“费率 + 时长快照”，确保预览金额与实际结账金额一致。
    const checkoutAt = lockPayload?.lockedAt ?? payload.lockedAt ?? Date.now();
    if (checkoutAt < session.startTime.getTime()) {
      throw new BadRequestException('锁单时间不能早于开台时间');
    }

    const timeFeeMode = lockPayload?.timeFeeMode ?? payload.timeFeeMode;
    const countdownFeeMode =
      lockPayload?.countdownFeeMode ?? payload.countdownFeeMode;
    const items = mapSessionItemRows(session.sessionItems);
    const renewRecords = mapRenewRecordRows(session.sessionRenewRecords);
    // Bug 1 fix: 从续费记录提取团购信息作为回退默认值
    // checkout payload 优先，续费记录回退
    const renewGrouponFallback =
      resolveRenewRecordsGrouponFallback(renewRecords);
    // 纯消费模式开台用券时，券面会额外生成一条正向消费行，
    // 展示名取团购商品名、利润按「券面 - 商品成本快照」计算
    const voucherFacts = await resolveGrouponVoucherFacts(
      this.prisma,
      session.storeId,
      session.prepaidVoucherCode,
    );
    const voucherProductName = voucherFacts?.productName ?? null;
    const settlement = buildSpaceSessionSettlement({
      session,
      checkoutAt,
      payload: { timeFeeMode, countdownFeeMode },
      items,
      renewRecords,
      voucherProductName,
      voucherCost: voucherFacts ?? undefined,
    });

    const updated = await this.settlementService.settleSession(user, {
      session,
      checkoutAt,
      paymentMethod: payload.paymentMethod,
      note: payload.note,
      settlement,
      renewRecords,
      voucherProductName,
      voucherCost: voucherFacts ?? undefined,
      // be-06：多资产抵扣明细与前端预期应付，交由结算层在事务内权威重算并比对
      ...(payload.settlements ? { settlements: payload.settlements } : {}),
      ...(payload.expectedPayable !== undefined
        ? { expectedPayable: payload.expectedPayable }
        : {}),
      // BUG-4 fix: 团购元数据回退链 = checkout payload → session.prepaid*（开台预付）→ 续费记录。
      // 三选一规则已收敛到 buildSettlementPrepaidMetadata（内含 voucherFaceAmount 的
      // skipPrepaidVoucherPersistence 不变量），与自动结账共用同一实现。
      ...buildSettlementPrepaidMetadata({
        checkoutPayload: {
          grouponCode: payload.grouponCode,
          grouponPlatform: payload.grouponPlatform,
          voucherCode: payload.voucherCode,
          voucherPlatform: payload.voucherPlatform,
          voucherFaceAmount: payload.voucherFaceAmount,
        },
        session,
        renewGrouponFallback,
      }),
      // B4 fix: customerPaymentMethod 仅来自 checkout payload，
      // 不再从续费记录回退，避免混合支付场景下篡改真实尾款支付方式
      ...(payload.customerPaymentMethod
        ? { customerPaymentMethod: payload.customerPaymentMethod }
        : {}),
      ...(payload.settlementChannel
        ? { settlementChannel: payload.settlementChannel }
        : {}),
      ...(payload.settlementStatus !== undefined
        ? { settlementStatus: payload.settlementStatus }
        : {}),
      ...(payload.platformReceivable !== undefined
        ? { platformReceivable: payload.platformReceivable }
        : {}),
      ...(payload.platformSettledAmount !== undefined
        ? { platformSettledAmount: payload.platformSettledAmount }
        : {}),
      ...(payload.platformFee !== undefined
        ? { platformFee: payload.platformFee }
        : {}),
      // ⑤ 修复：台位费口径审计字段
      ...(payload.timeFeeMode !== undefined
        ? { timeFeeMode: payload.timeFeeMode }
        : {}),
      // 透传请求 ID，供结账后置动作（护理档案建档）的失败日志关联
      ...(requestId ? { requestId } : {}),
    });

    // 结账主事务已提交：锁单清理失败只能告警，禁止把已落库的结账结果打成接口失败。
    // 残留锁单会在 TTL（5 分钟）后自然过期，不影响订单、会话与资金一致性。
    if (payload.lockId) {
      try {
        await this.checkoutLockService.deleteLock(payload.lockId);
      } catch (error: unknown) {
        this.logger.warn(
          `[space-checkout] 删除结账锁单失败 sessionId=${session.id} lockId=${payload.lockId} reason=${error instanceof Error ? error.name : 'UnknownError'}`,
        );
      }
    }

    // 结账主事务已提交。小票快照只有浏览器通道会消费（云/USB 走设备下发，关闭则不打印），
    // 因此先读门店当前通道，只有 browser 才读取整张订单快照，避免每次结账都多查一次明细。
    // 配置读取失败按「不打印」处理：前端会退回本地组装，不影响结账结果。
    let printSettings: SpacePrintSettings | null = null;
    try {
      printSettings = await this.printSettingsService.getByStoreId(
        session.storeId,
      );
    } catch (error: unknown) {
      this.logger.warn(
        `[space-checkout] 读取空间打印配置失败，本次不返回小票快照 sessionId=${session.id} reason=${error instanceof Error ? error.name : 'UnknownError'}`,
      );
    }
    const receiptSnapshot =
      printSettings?.spacePrintChannel === 'browser'
        ? await this.loadReceiptSnapshot(session.storeId, updated.salesOrder.id)
        : null;

    // BUG-8 修复：空间状态已由 settleSession 在事务内推导，保证与写入数据一致
    return {
      session: toSpaceSessionResponse(updated.session, {
        canViewCommission:
          await this.commerceAccessService.canAccessStoreWithPermission(
            user,
            session.storeId,
            'commission:view',
          ),
      }),
      spaceStatus: this.toSpaceStatusValue(updated.spaceStatus),
      ...(updated.cancelledReservationId !== null
        ? { cancelledReservationId: String(updated.cancelledReservationId) }
        : {}),
      salesOrder: updated.salesOrder,
      ...(receiptSnapshot ? { receiptSnapshot } : {}),
    };
  }

  /**
   * 结账后加载权威小票快照，供浏览器通道打印与销售记录补打共用。
   *
   * 不需要操作员具备销售记录访问权（不经过 sales 权限），也不会因为快照读取失败
   * 把已成功的结账打成失败：失败只降级为不返回快照，前端退回原有本地预览打印。
   */
  private async loadReceiptSnapshot(
    storeId: number,
    saleOrderId: string,
  ): Promise<SpacePrintOrder | null> {
    const id = Number(saleOrderId);
    if (!Number.isInteger(id) || id <= 0) return null;
    try {
      return await this.printDataService.loadOrder(storeId, id);
    } catch (error: unknown) {
      this.logger.warn(
        `[space-checkout] 生成结账小票快照失败 storeId=${storeId} saleOrderId=${saleOrderId} reason=${error instanceof Error ? error.name : 'UnknownError'}`,
      );
      return null;
    }
  }

  private async findSettlementSessionById(sessionId: number): Promise<
    SpaceSessionRecord & {
      space: {
        id: number;
        name: string;
        enableDirtyRoom: boolean;
        type: {
          name: string;
        };
      };
    }
  > {
    // B1 fix: 结账查询与开台/换房/预约保持一致的 deletedAt: null 口径
    const session = await this.prisma.spaceSession.findFirst({
      where: {
        id: sessionId,
        space: { deletedAt: null },
      },
      include: {
        space: {
          select: {
            id: true,
            name: true,
            enableDirtyRoom: true,
            type: {
              select: {
                name: true,
              },
            },
          },
        },
        sessionItems: {
          orderBy: { sortOrder: 'asc' },
        },
        sessionRenewRecords: {
          orderBy: { id: 'asc' },
        },
      },
    });

    if (!session) {
      throw new NotFoundException('空间会话不存在');
    }

    return session;
  }

  private async resolveCheckoutLockPayload(
    session: SpaceSessionRecord,
    payload: ReturnType<typeof normalizeCheckoutPayload>,
  ): Promise<SpaceSessionCheckoutLockPayload | null> {
    if (!payload.lockId) {
      return null;
    }

    return this.checkoutLockService.requireValidLock({
      sessionId: session.id,
      lockId: payload.lockId,
      sessionUpdatedAt: session.updatedAt.getTime(),
      timeFeeMode: payload.timeFeeMode,
      countdownFeeMode: payload.countdownFeeMode,
    });
  }

  private toSpaceStatusValue(status: string): SpaceStatusValue {
    return status as SpaceStatusValue;
  }
}
