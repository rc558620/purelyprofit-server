import { Injectable } from '@nestjs/common';
import {
  SpaceBillingMode as PrismaSpaceBillingMode,
  SpaceReservationStatus as PrismaSpaceReservationStatus,
  SpaceSessionStatus as PrismaSpaceSessionStatus,
} from '@prisma/client';
import { Money, toTimestampMs } from '../../commerce/commerce.utils';
import { PrismaService } from '../../../prisma/prisma.service';
import { aggregateOrderStats } from '../sales-record/sales-record.query';
import type { SalesPaymentMethodValue } from '../sales-record/sales-record.types';
import type {
  SpaceDashboardActiveSessionSummaryDto,
  SpaceDashboardReservationSummaryDto,
} from './dto/space.dto';
import { getTodayRange } from './space-reservations.shared';
import {
  isSpacePackagePolicyValue,
  type SpacePackagePolicyValue,
} from '../../marketing/marketing-space-package.constants';
import { calcSpacePackageFeeFen } from './space-session-package-settlement.shared';

export interface DashboardSpaceSummaryBundle {
  activeSessionSummaryBySpaceId: Map<
    number,
    SpaceDashboardActiveSessionSummaryDto
  >;
  activeReservationSummaryBySpaceId: Map<
    number,
    SpaceDashboardReservationSummaryDto
  >;
  futureReservationSummaryBySpaceId: Map<
    number,
    SpaceDashboardReservationSummaryDto
  >;
}

@Injectable()
export class SpaceDashboardSummaryService {
  constructor(private readonly prisma: PrismaService) {}

  async buildDashboardSpaceSummaryBundle(
    storeId: number,
  ): Promise<DashboardSpaceSummaryBundle> {
    const now = Date.now();
    const todayRange = getTodayRange();
    const [activeSessions, pendingReservations] = await Promise.all([
      this.prisma.spaceSession.findMany({
        where: {
          storeId,
          status: PrismaSpaceSessionStatus.active,
          // P3 fix: 排除已软删除空间的会话，与看板 findSpacesByStore 的 deletedAt: null 口径一致
          space: { deletedAt: null },
        },
        select: {
          id: true,
          spaceId: true,
          guestName: true,
          guestPhone: true,
          guestCount: true,
          billingMode: true,
          startTime: true,
          hourlyRate: true,
          countdownMinutes: true,
          itemsCost: true,
          _count: {
            select: { sessionRenewRecords: true },
          },
          autoCheckout: true,
          prepaidPaymentMethod: true,
          prepaidGrouponCode: true,
          prepaidNote: true,
          prepaidAmount: true,
          // 空间套餐：卡片展示套餐标识/规则/已含剩余超时时间与现场待收
          voucherOrderId: true,
          packageSpacePolicy: true,
          packageIncludedMinutes: true,
          packageHourlyRateFen: true,
          packagePaidAmountFen: true,
          packageNameSnapshot: true,
          sessionItems: {
            select: {
              sourceType: true,
              salePrice: true,
              quantity: true,
            },
          },
        },
        orderBy: [{ startTime: 'desc' }, { id: 'desc' }],
      }),
      this.prisma.spaceReservation.findMany({
        where: {
          storeId,
          status: PrismaSpaceReservationStatus.pending,
          // P3 fix: 排除已软删除空间的预约，与看板 findSpacesByStore 的 deletedAt: null 口径一致
          space: { deletedAt: null },
        },
        select: {
          id: true,
          spaceId: true,
          guestName: true,
          phone: true,
          guestCount: true,
          reservedAt: true,
          reservedEndAt: true,
        },
        orderBy: [{ reservedAt: 'asc' }, { id: 'asc' }],
      }),
    ]);

    const activeSessionSummaryBySpaceId = new Map<
      number,
      SpaceDashboardActiveSessionSummaryDto
    >();
    for (const session of activeSessions) {
      if (activeSessionSummaryBySpaceId.has(session.spaceId)) {
        continue;
      }

      activeSessionSummaryBySpaceId.set(
        session.spaceId,
        this.toSpaceDashboardActiveSessionSummary(session, now),
      );
    }

    const reservationsBySpaceId = new Map<number, typeof pendingReservations>();
    for (const reservation of pendingReservations) {
      const group = reservationsBySpaceId.get(reservation.spaceId);
      if (group) {
        group.push(reservation);
      } else {
        reservationsBySpaceId.set(reservation.spaceId, [reservation]);
      }
    }

    const activeReservationSummaryBySpaceId = new Map<
      number,
      SpaceDashboardReservationSummaryDto
    >();
    const futureReservationSummaryBySpaceId = new Map<
      number,
      SpaceDashboardReservationSummaryDto
    >();

    for (const [spaceId, reservations] of reservationsBySpaceId) {
      const upcomingTodayReservation = reservations.find(
        (reservation) =>
          reservation.reservedAt.getTime() > now &&
          reservation.reservedAt >= todayRange.start &&
          reservation.reservedAt <= todayRange.end,
      );
      const overdueReservation = reservations.find(
        (reservation) => reservation.reservedAt.getTime() <= now,
      );
      const activeReservation = upcomingTodayReservation ?? overdueReservation;
      if (activeReservation) {
        activeReservationSummaryBySpaceId.set(
          spaceId,
          this.toSpaceDashboardReservationSummary(
            activeReservation,
            activeReservation.reservedAt.getTime() <= now,
          ),
        );
      }

      const futureReservation = reservations.find(
        (reservation) => reservation.reservedAt > todayRange.end,
      );
      if (futureReservation) {
        futureReservationSummaryBySpaceId.set(
          spaceId,
          this.toSpaceDashboardReservationSummary(futureReservation),
        );
      }
    }

    return {
      activeSessionSummaryBySpaceId,
      activeReservationSummaryBySpaceId,
      futureReservationSummaryBySpaceId,
    };
  }

  async buildTodaySettledSessionStats(storeId: number): Promise<{
    todaySettled: number;
    todayRevenue: number;
  }> {
    const todayRange = getTodayRange();
    // BUG-fix: 营业额与销售记录页同口径——从 sale_order_items 聚合实际消费
    // （台位费 + 商品费），排除「预付款/续费抵扣」负项行并扣除退款。
    // 之前直接 SUM(saleOrder.totalRevenue) 会把预付款抵扣算作负收入，
    // 导致「预付 > 消费」的结账单（如倒计时/团购预付）拉低甚至翻转今日营业额。
    //
    // 性能：笔数与营业额共用同一次聚合。aggregateOrderStats 的 per_order
    // 已经按 store_id + date 收敛出「今日订单集合」并返回 COUNT(*)，与原先
    // 单独执行 saleOrder.count 的 where 口径完全一致；再从同一批订单独立
    // COUNT 一次属于纯冗余扫描（看板 15s TTL / 5s 轮询下会反复执行）。
    const salesStats = await aggregateOrderStats(this.prisma, storeId, {
      start: todayRange.start.getTime(),
      end: todayRange.end.getTime(),
    });

    return {
      todaySettled: salesStats.orderCount,
      todayRevenue: salesStats.totalRevenue,
    };
  }

  private toSpaceDashboardActiveSessionSummary(
    session: {
      id: number;
      spaceId: number;
      guestName: string | null;
      guestPhone: string | null;
      guestCount: number | null;
      billingMode: PrismaSpaceBillingMode;
      startTime: Date;
      hourlyRate: number | null;
      countdownMinutes: number | null;
      itemsCost: number;
      _count: { sessionRenewRecords: number };
      autoCheckout: boolean | null;
      prepaidPaymentMethod: SalesPaymentMethodValue | null;
      prepaidGrouponCode: string | null;
      prepaidNote: string | null;
      prepaidAmount: number | null;
      voucherOrderId?: number | null;
      packageSpacePolicy?: string | null;
      packageIncludedMinutes?: number | null;
      packageHourlyRateFen?: number | null;
      packagePaidAmountFen?: number | null;
      packageNameSnapshot?: string | null;
      sessionItems?: Array<{
        sourceType?: string | null;
        salePrice: number;
        quantity: number;
      }>;
    },
    now: number,
  ): SpaceDashboardActiveSessionSummaryDto {
    const packageSummary = this.buildPackageSummary(session, now);
    return {
      sessionId: String(session.id),
      ...(session.guestName ? { guestName: session.guestName } : {}),
      ...(session.guestPhone ? { guestPhone: session.guestPhone } : {}),
      ...(session.guestCount !== null
        ? { guestCount: session.guestCount }
        : {}),
      billingMode: session.billingMode,
      startTime: toTimestampMs(session.startTime),
      ...(session.hourlyRate !== null
        ? { hourlyRate: Money.fromDbCents(session.hourlyRate).toOutputYuan() }
        : {}),
      ...(session.countdownMinutes !== null
        ? { countdownMinutes: session.countdownMinutes }
        : {}),
      itemsCost: Money.fromDbCents(session.itemsCost).toOutputYuan(),
      renewCount: session._count.sessionRenewRecords,
      ...(session.autoCheckout !== null
        ? { autoCheckout: session.autoCheckout }
        : {}),
      ...(session.prepaidPaymentMethod
        ? { prepaidPaymentMethod: session.prepaidPaymentMethod }
        : {}),
      ...(session.prepaidGrouponCode
        ? { prepaidGrouponCode: session.prepaidGrouponCode }
        : {}),
      ...(session.prepaidNote ? { prepaidNote: session.prepaidNote } : {}),
      ...(session.prepaidAmount !== null
        ? {
            prepaidAmount: Money.fromDbCents(
              session.prepaidAmount,
            ).toOutputYuan(),
          }
        : {}),
      ...packageSummary,
    };
  }

  /**
   * 空间套餐看板摘要：标识、规则、已含/剩余/超时分钟、已付与现场待收。
   * 时间口径与结账一致（不足 1 分钟按 1 分钟；恰好到点超时为 0）；
   * 现场待收 = 未支付的套餐外加购 + 当前空间费（套餐已付不抵现场应收）。
   */
  private buildPackageSummary(
    session: {
      itemsCost: number;
      startTime: Date;
      voucherOrderId?: number | null;
      packageSpacePolicy?: string | null;
      packageIncludedMinutes?: number | null;
      packageHourlyRateFen?: number | null;
      packagePaidAmountFen?: number | null;
      packageNameSnapshot?: string | null;
      sessionItems?: Array<{
        sourceType?: string | null;
        salePrice: number;
        quantity: number;
      }>;
    },
    now: number,
  ): Partial<SpaceDashboardActiveSessionSummaryDto> {
    const isPackage =
      session.voucherOrderId != null || session.packageSpacePolicy != null;
    if (!isPackage) {
      return {};
    }
    const policy: SpacePackagePolicyValue | null =
      session.packageSpacePolicy &&
      isSpacePackagePolicyValue(session.packageSpacePolicy)
        ? session.packageSpacePolicy
        : null;
    const elapsedMinutes = Math.max(
      0,
      Math.ceil((now - session.startTime.getTime()) / 60_000),
    );
    const includedMinutes =
      policy === 'included_minutes'
        ? (session.packageIncludedMinutes ?? null)
        : null;
    const fee = policy
      ? calcSpacePackageFeeFen({
          policy,
          includedMinutes: session.packageIncludedMinutes ?? null,
          hourlyRateFen: session.packageHourlyRateFen ?? null,
          startTimeMs: session.startTime.getTime(),
          checkoutAtMs: now,
        })
      : { chargedMinutes: 0, feeFen: 0 };
    const overtimeMinutes =
      policy === 'included_minutes'
        ? includedMinutes !== null
          ? Math.max(0, elapsedMinutes - includedMinutes)
          : 0
        : policy === 'separately_timed'
          ? elapsedMinutes
          : 0;
    const selfOrderDeductionCents = (session.sessionItems ?? [])
      .filter((item) => item.sourceType === 'member_self_order')
      .reduce((sum, item) => sum + item.salePrice * item.quantity, 0);
    const extraItemsCents = Math.max(
      0,
      session.itemsCost - selfOrderDeductionCents,
    );
    const paidCents = Math.max(0, session.packagePaidAmountFen ?? 0);

    return {
      packageKind: 'space_fixed',
      ...(session.packageNameSnapshot
        ? { packageName: session.packageNameSnapshot }
        : {}),
      ...(policy ? { packageSpacePolicy: policy } : {}),
      ...(includedMinutes !== null
        ? { packageIncludedMinutes: includedMinutes }
        : {}),
      ...(session.packageHourlyRateFen != null
        ? {
            packageHourlyRate: Money.fromDbCents(
              session.packageHourlyRateFen,
            ).toOutputYuan(),
          }
        : {}),
      packagePaidAmount: Money.fromDbCents(paidCents).toOutputYuan(),
      packageElapsedMinutes: elapsedMinutes,
      ...(policy === 'included_minutes' && includedMinutes !== null
        ? {
            packageRemainingMinutes: Math.max(
              0,
              includedMinutes - elapsedMinutes,
            ),
          }
        : {}),
      packageOvertimeMinutes: overtimeMinutes,
      spaceFee: Money.fromDbCents(fee.feeFen).toOutputYuan(),
      onSitePayable: Money.fromDbCents(
        extraItemsCents + fee.feeFen,
      ).toOutputYuan(),
    };
  }

  private toSpaceDashboardReservationSummary(
    reservation: {
      id: number;
      guestName: string;
      phone: string | null;
      guestCount: number | null;
      reservedAt: Date;
      reservedEndAt: Date | null;
    },
    isOverdue?: boolean,
  ): SpaceDashboardReservationSummaryDto {
    return {
      reservationId: String(reservation.id),
      guestName: reservation.guestName,
      ...(reservation.phone ? { phone: reservation.phone } : {}),
      ...(reservation.guestCount !== null
        ? { guestCount: reservation.guestCount }
        : {}),
      reservedAt: toTimestampMs(reservation.reservedAt),
      ...(reservation.reservedEndAt
        ? { reservedEndAt: toTimestampMs(reservation.reservedEndAt) }
        : {}),
      ...(isOverdue !== undefined ? { isOverdue } : {}),
    };
  }
}
