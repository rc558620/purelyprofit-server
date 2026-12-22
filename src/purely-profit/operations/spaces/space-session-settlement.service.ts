import {
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { SpaceSessionStatus as PrismaSpaceSessionStatus } from '@prisma/client';
import type { AuthenticatedUser } from '../../auth/strategies/jwt.strategy';
import { buildCheckoutSettlementData } from './space-session-checkout-data.shared';
import {
  applyCheckoutAssets,
  resolveCheckoutAssets,
} from './space-session-checkout-assets.shared';
import { buildSpaceSessionSettlement } from './space-session-settlement.shared';
import {
  buildSettlementSaleOrderParams,
  buildSettlementSessionItemRows,
} from './space-session-settlement-order.shared';
import { PrismaService, TX_TIMEOUT_LONG } from '../../../prisma/prisma.service';
import { CacheInvalidatorService } from '../../../redis/invalidator';
import { RedisService } from '../../../redis/redis.service';
import {
  acquireSettlementLock,
  releaseSettlementLock,
} from './space-session-settlement-lock.shared';
import type { SpaceReservationSessionSnapshot } from './space-reservations.types';
import { SpaceReservationsStateService } from './space-reservations-state.service';
import {
  mapRenewRecordRows,
  mapSessionItemRows,
} from './space-sessions.mapper';
import { createAutoCheckoutSystemUser } from './space-session-auto-checkout.service';
import { SpaceSessionSaleOrderService } from './space-session-sale-order.service';
import { SpaceCareRecordWriterService } from './space-care-record-writer.service';
import {
  buildCareRecordSnapshot,
  resolveVoucherProductName,
} from './space-care-record-snapshot.shared';
import { recomputeAndSettleCommissions } from './space-session-settlement-commission.shared';
import { backfillSpaceAddItemInventoryLogs } from './space-session-inventory-backfill.shared';
import { assertAutoCheckoutDue } from './space-session-auto-checkout.shared';
import {
  assertSpacePackageCheckoutPayload,
  isSpacePackageSession,
} from './space-session-package-settlement.shared';
import {
  SPACE_SESSION_PACKAGE_ERROR_CODE,
  spaceSessionPackageConflict,
} from './space-session-package.errors';
import { SPACE_SESSION_PACKAGE_ITEMS_INCLUDE } from './space-session-package-include.shared';
import { MarketingConsumptionLinkService } from '../../marketing/marketing-consumption-link.service';
import { CommissionCoreService } from '../commission/commission-core.service';
import { ScanOrderingRealtimeService } from '../../../purely-club/scan-ordering/scan-ordering-realtime.service';
import type {
  SettleSpaceSessionParams,
  SettleSpaceSessionResult,
} from './space-session-settlement.types';
import type {
  SpaceSessionRecord,
  SpaceSessionSettlementRecord,
} from './space-sessions.types';
import type { SpaceStatusValue } from './spaces.constants';

@Injectable()
export class SpaceSessionSettlementService {
  private readonly logger = new Logger(SpaceSessionSettlementService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly saleOrderService: SpaceSessionSaleOrderService,
    private readonly cacheInvalidatorService: CacheInvalidatorService,
    private readonly redisService: RedisService,
    private readonly reservationsStateService: SpaceReservationsStateService,
    private readonly marketingConsumptionLinkService: MarketingConsumptionLinkService,
    private readonly commissionCoreService: CommissionCoreService,
    private readonly careRecordWriterService: SpaceCareRecordWriterService,
    private readonly realtimeService: ScanOrderingRealtimeService,
  ) {}

  async settleSession(
    user: AuthenticatedUser,
    params: SettleSpaceSessionParams,
  ): Promise<SettleSpaceSessionResult> {
    const lock = await acquireSettlementLock(
      this.redisService,
      params.session.id,
    );
    if (!lock) {
      throw new ConflictException('当前会话正在结账中，请稍后重试');
    }

    try {
      const updated = await this.prisma.$transaction(
        async (transaction) => {
          await transaction.$queryRaw`
          SELECT id
          FROM space_sessions
          WHERE id = ${params.session.id}
          FOR UPDATE
        `;
          await transaction.$queryRaw`
          SELECT id
          FROM spaces
          WHERE id = ${params.session.spaceId}
          FOR UPDATE
        `;

          const latestSession = await transaction.spaceSession.findUnique({
            where: { id: params.session.id },
            select: {
              status: true,
              updatedAt: true,
              reservationId: true,
              guestName: true,
              guestPhone: true,
              startTime: true,
              // 前端「到期即时触发」的服务端守卫需要它判定是否真的到期
              countdownMinutes: true,
              spaceId: true,
              // be-06：多资产核销必须在事务内读最新会员/绑卡关系，避免用事务外快照扣错账户
              customerId: true,
              activeCardId: true,
              // 空间套餐冻结字段：以事务内最新行重建结算，防止外部快照漂移
              voucherOrderId: true,
              packageSpacePolicy: true,
              packageIncludedMinutes: true,
              packageHourlyRateFen: true,
              packagePaidAmountFen: true,
              packageCostFen: true,
              packageNameSnapshot: true,
            },
          });

          if (!latestSession) {
            throw new NotFoundException('空间会话不存在');
          }

          if (latestSession.status !== PrismaSpaceSessionStatus.active) {
            throw new ConflictException('当前会话已结账，无法重复操作');
          }

          if (
            latestSession.updatedAt.getTime() !==
            params.session.updatedAt.getTime()
          ) {
            throw new ConflictException('当前会话已变更，请刷新后重试');
          }

          const sessionForSettlement: SpaceSessionSettlementRecord =
            mergeLatestPackageFields(params.session, latestSession);
          const packageSession = isSpacePackageSession(sessionForSettlement);
          if (packageSession) {
            if (params.source === 'auto') {
              throw spaceSessionPackageConflict(
                SPACE_SESSION_PACKAGE_ERROR_CODE.RULE_CONFLICT_PAYMENT,
                '空间套餐会话不支持自动结账，请由收银员手动确认结账',
              );
            }
            assertSpacePackageCheckoutPayload({
              session: sessionForSettlement,
              payload: {
                paymentMethod: params.paymentMethod,
                customerPaymentMethod: params.customerPaymentMethod,
                grouponCode: params.grouponCode,
                grouponPlatform: params.grouponPlatform,
                voucherCode: params.voucherCode,
                voucherPlatform: params.voucherPlatform,
                voucherFaceAmount: params.voucherFaceAmount,
                platformReceivable: params.platformReceivable,
                platformSettledAmount: params.platformSettledAmount,
                platformFee: params.platformFee,
                settlementChannel: params.settlementChannel,
                settlementStatus: params.settlementStatus,
                settlements: params.settlements,
                activeCardId: latestSession.activeCardId,
              },
            });
          }

          // 前端「到期即时触发」的服务端守卫：只有真到期才允许 source=auto 落库。
          // 手动结账（source 缺省）不受此限制：收银可以随时提前结账。
          if (params.source === 'auto') {
            assertAutoCheckoutDue({
              startTime: latestSession.startTime,
              countdownMinutes: latestSession.countdownMinutes,
              now: Date.now(),
            });
          }

          const latestSpace = await transaction.space.findUnique({
            where: { id: params.session.spaceId },
            select: {
              id: true,
              enableDirtyRoom: true,
            },
          });

          if (!latestSpace) {
            throw new NotFoundException('空间不存在');
          }

          // BUG-1 fix: 事务内重读 sessionItems / renewRecords，以事务内最新数据重建 settlement，
          // 避免事务外预加载快照与实际数据不一致导致并发追加的商品被静默删除。
          const txSessionItems = await transaction.spaceSessionItem.findMany({
            where: { sessionId: params.session.id },
            orderBy: { sortOrder: 'asc' },
          });
          const txRenewRecords =
            await transaction.spaceSessionRenewRecord.findMany({
              where: { sessionId: params.session.id },
              orderBy: { id: 'asc' },
            });
          if (packageSession && txRenewRecords.length > 0) {
            throw spaceSessionPackageConflict(
              SPACE_SESSION_PACKAGE_ERROR_CODE.RULE_CONFLICT_PAYMENT,
              '空间套餐会话不支持续费抵扣，请按套餐约定费率结算',
            );
          }
          // 套餐履约行只读：事务内读取用于服务提成与护理档案，不参与明细重建
          const txPackageItems = packageSession
            ? await transaction.spaceSessionPackageItem.findMany({
                where: { sessionId: params.session.id },
                orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }],
                include: {
                  assignments: {
                    select: {
                      technicianId: true,
                      technicianNameSnapshot: true,
                      times: true,
                    },
                    orderBy: [{ technicianId: 'asc' }],
                  },
                },
              })
            : [];
          const settlementInput = {
            session: sessionForSettlement,
            checkoutAt: params.checkoutAt,
            payload: {
              timeFeeMode: params.settlement.timeFeeMode,
              countdownFeeMode: params.settlement.countdownFeeMode,
            },
            items: mapSessionItemRows(txSessionItems),
            renewRecords: mapRenewRecordRows(txRenewRecords),
            voucherProductName: params.voucherProductName,
            voucherCost: params.voucherCost,
          };
          // 第一遍：不含卡抵扣行，得到「抵扣前应收」——它是卡/券/余额各自额度上限的基准
          const baseSettlement = buildSpaceSessionSettlement(settlementInput);
          // be-06：多资产核销额度在事务内按权威结算重算（不采信前端金额），
          // 并与前端 expectedPayable 比对；任何不一致都会在此抛错并回滚整笔结账。
          const checkoutAssets = await resolveCheckoutAssets(transaction, {
            baseSettlement,
            settlements: params.settlements ?? [],
            expectedPayable: params.expectedPayable,
            session: {
              id: params.session.id,
              storeId: params.session.storeId,
              customerId: latestSession.customerId,
              activeCardId: latestSession.activeCardId,
              startTime: params.session.startTime,
            },
          });
          // 第二遍：把会员卡抵扣行计入明细（负向行，汇总时按卡口径加回营业额）
          const freshSettlement = checkoutAssets.cardDeductionMoney.isPositive()
            ? buildSpaceSessionSettlement({
                ...settlementInput,
                cardDeductionMoney: checkoutAssets.cardDeductionMoney,
              })
            : baseSettlement;

          // BUG-fix: autoCheckout 会话统一使用系统用户创建销售单，
          // 确保 SaleOrder.operatorStaffId 为 null，交班页显示"空间自动结账"，
          // 无论结账由前端倒计时触发还是后端调度器触发。
          const effectiveUser = params.session.autoCheckout
            ? createAutoCheckoutSystemUser()
            : user;

          const createdOrder = await this.saleOrderService.create(
            effectiveUser,
            {
              transaction,
              ...buildSettlementSaleOrderParams(
                params,
                freshSettlement,
                checkoutAssets,
              ),
            },
          );

          // be-06：资产核销落账（卡确认扣次 → 余额条件扣减 → 团购券核销绑定），
          // 全部与销售单同一事务：任何一步失败都整笔回滚，不会出现「单开了卡没扣」。
          await applyCheckoutAssets(transaction, {
            resolution: checkoutAssets,
            storeId: params.session.storeId,
            sessionId: params.session.id,
            saleOrderNo: createdOrder.orderNo,
            spaceNameSnapshot: params.session.space.name,
            operatorStaffId: params.session.autoCheckout
              ? null
              : (user.currentMembership?.staffId ?? null),
          });

          // 追加点单扣库存发生在加单时（早于销售单创建），流水当时无单号可挂；
          // 结账按 relatedSpaceSessionId 等值回填结账单号 —— 命中
          // idx_inventory_adjustment_logs_pending_space_session（partial，sale_order_id IS NULL），
          // 扫描范围与该会话的流水条数相关，不再随全店库存流水增长线性恶化。
          // 历史流水（该列为 NULL）由迁移一次性从旧备注解析回填，因此这里不需要
          // note 兜底分支，也不会出现「钱已收、流水没挂单」的漏回填。
          await backfillSpaceAddItemInventoryLogs(transaction, {
            storeId: params.session.storeId,
            sessionId: params.session.id,
            saleOrderId: Number(createdOrder.id),
          });

          // F9: 空间结算联动营销中心——按手机号创建/关联会员并写入消费流水
          // （无手机号或结算金额 <= 0 时内部跳过）
          await this.marketingConsumptionLinkService.linkSpaceSettlementConsumption(
            transaction,
            {
              storeId: params.session.storeId,
              guestName: latestSession.guestName,
              guestPhone: latestSession.guestPhone,
              // be-06：会员消费额不能被卡抵扣抹掉（卡是权益核销不是折价）
              totalRevenueYuan: freshSettlement.consumptionRevenue,
              paymentMethod: params.paymentMethod,
              checkoutAt: params.checkoutAt,
              itemsSummary: freshSettlement.orderItems
                .map((item) => item.productName)
                .join('、'),
            },
          );

          // Step 8.1: 删除旧 items，重新写入结算时的 items
          await transaction.spaceSessionItem.deleteMany({
            where: { sessionId: params.session.id },
          });
          await transaction.spaceSessionItem.createMany({
            data: buildSettlementSessionItemRows(
              params.session.id,
              freshSettlement,
            ),
          });

          // Step 8.1: renewRecords 已经在 renew 时写入了独立表
          // 结算时不需要重新写入 renewRecords

          // ①②④ 修复：结账侧团购/券/平台字段落库
          // 服务人员提成：结账时按配置重算每行金额（后端权威），生成提成记录并回写会话最终快照
          const commissionAssignments = await recomputeAndSettleCommissions(
            this.commissionCoreService,
            transaction,
            params,
            { packageItems: txPackageItems, isPackageSession: packageSession },
          );
          const checkoutSettlementData = buildCheckoutSettlementData({
            checkoutAt: params.checkoutAt,
            freshSettlement,
            saleOrderId: Number(createdOrder.id),
            grouponCode: params.grouponCode,
            grouponPlatform: params.grouponPlatform,
            customerPaymentMethod: params.customerPaymentMethod,
            settlementChannel: params.settlementChannel,
            voucherCode: params.voucherCode,
            voucherPlatform: params.voucherPlatform,
            voucherFaceAmount: params.voucherFaceAmount,
            skipPrepaidVoucherPersistence: params.skipPrepaidVoucherPersistence,
            settlementStatus: params.settlementStatus,
            platformReceivable: params.platformReceivable,
            platformSettledAmount: params.platformSettledAmount,
            platformFee: params.platformFee,
            timeFeeMode: params.timeFeeMode,
            commissionAssignments,
          });

          const nextSession = await transaction.spaceSession.update({
            where: { id: params.session.id },
            data: checkoutSettlementData,
            include: {
              space: {
                select: {
                  id: true,
                  name: true,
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
              packageItems: SPACE_SESSION_PACKAGE_ITEMS_INCLUDE,
            },
          });

          const cancelledReservationId =
            await this.reservationsStateService.cancelMatchedReservationAfterCheckout(
              transaction,
              {
                reservationId: latestSession.reservationId,
                guestName: latestSession.guestName,
                guestPhone: latestSession.guestPhone,
                startTime: latestSession.startTime,
                spaceId: latestSession.spaceId,
              } satisfies SpaceReservationSessionSnapshot,
            );

          // BUG-8 修复：在事务内推导空间状态，保证与写入数据一致
          const spaceStatus =
            await this.reservationsStateService.resolveReservationBackStatus(
              transaction,
              params.session.spaceId,
              latestSpace.enableDirtyRoom,
            );

          return {
            session: nextSession as unknown as SpaceSessionRecord,
            cancelledReservationId,
            salesOrder: createdOrder,
            spaceStatus: spaceStatus as SpaceStatusValue,
          };
        },
        { timeout: TX_TIMEOUT_LONG },
      );

      // 三条失效链路互不依赖，并行执行省去两次串行往返
      // （与 marketing-consumption-link 内部的并行口径保持一致）。
      // 结账主事务已提交：缓存失效失败只降级为告警，禁止把成功结账打成 500。
      // 最坏结果是看板/销售额短时陈旧，由缓存 TTL 与下一次写操作兜底。
      try {
        await Promise.all([
          this.cacheInvalidatorService.invalidateSalesDerived(
            params.session.storeId,
          ),
          // 空间看板/列表缓存失效：结账会同时改变空间运行态与今日营业额
          this.cacheInvalidatorService.invalidateSpacesReadCaches(
            params.session.storeId,
          ),
          // F9: 空间结算可能新增/更新了营销会员，失效营销中心衍生缓存
          this.marketingConsumptionLinkService.invalidateMarketingDerived(
            params.session.storeId,
          ),
        ]);
      } catch (error: unknown) {
        this.logger.warn(
          `[space-settlement] 结账后缓存失效失败 sessionId=${params.session.id} storeId=${params.session.storeId} reason=${error instanceof Error ? error.name : 'UnknownError'}`,
        );
      }

      // 结账完成实时广播：商家端空间管理页据此立即回源刷新房态。
      // 自动结账由后台定时任务触发，没有 HTTP 响应可以承载结果，
      // 缺了这条广播页面只能等下一次轮询或手动刷新才能看到已结账。
      // 广播内部已吞掉 Redis 异常，失败只影响实时性，不影响已提交的结账结果。
      this.realtimeService.publishSpaceSessionSettled({
        storeId: params.session.storeId,
        sessionId: params.session.id,
        spaceId: params.session.spaceId,
        spaceName: updated.session.space?.name ?? '',
        totalAmount: params.settlement.totalAmount,
        source: params.source ?? 'manual',
        settledAt: new Date(params.checkoutAt).toISOString(),
      });

      // 会员护理档案建档：刻意放在结账主事务**提交之后**、独立短事务内。
      // PostgreSQL 中事务内任一语句失败会中止整个事务，此后 catch 也救不回来
      // （后续语句与 COMMIT 必然失败）——「事务内 try/catch 保证建档失败不
      // 回滚结账」在 PG 上做不到。独立事务 + sessionId 幂等 + 失败 error 日志
      // 告警，是同时满足可观测与结账不被拖垮的唯一可行结构；
      // 代价是存在「结账成功但建档失败」的窗口，需按 sessionId 幂等重放补偿。
      // purelyClub 团购券开台的会话：反查券对应商品名作为护理项目展示名，
      // 避免「台位费 X分钟」计费行污染护理档案。
      // 反查是纯展示增强，失败时退化为 null（建档侧会走「场地结账」兜底），
      // 绝不允许把已提交的结账结果打成接口失败。
      let voucherProductName: string | null = null;
      try {
        voucherProductName = await resolveVoucherProductName(
          this.prisma,
          params.session.storeId,
          updated.session.prepaidVoucherCode,
        );
      } catch (error: unknown) {
        this.logger.warn(
          `[space-settlement] 反查团购券商品名失败 sessionId=${params.session.id} storeId=${params.session.storeId} reason=${error instanceof Error ? error.name : 'UnknownError'}`,
        );
      }
      await this.careRecordWriterService.writeAfterSettlement({
        storeId: params.session.storeId,
        sessionId: params.session.id,
        guestPhone: params.session.guestPhone,
        visitAt: params.checkoutAt,
        requestId: params.requestId,
        staffId: user.currentMembership?.staffId ?? null,
        ...buildCareRecordSnapshot(updated, voucherProductName),
      });

      return updated;
    } finally {
      try {
        await releaseSettlementLock(this.redisService, lock);
      } catch (error) {
        this.logger.warn(
          `releaseSettlementLock failed sessionId=${params.session.id} reason=${error instanceof Error ? error.name : 'UnknownError'}`,
        );
      }
    }
  }
}

/** 事务内读到的最新套餐冻结字段覆盖外部快照（未返回的旧 mock 字段保持原值） */
const mergeLatestPackageFields = (
  session: SpaceSessionSettlementRecord,
  latest: {
    voucherOrderId?: number | null;
    packageSpacePolicy?: string | null;
    packageIncludedMinutes?: number | null;
    packageHourlyRateFen?: number | null;
    packagePaidAmountFen?: number | null;
    packageCostFen?: number | null;
    packageNameSnapshot?: string | null;
  },
): SpaceSessionSettlementRecord => ({
  ...session,
  ...(latest.voucherOrderId !== undefined
    ? { voucherOrderId: latest.voucherOrderId }
    : {}),
  ...(latest.packageSpacePolicy !== undefined
    ? { packageSpacePolicy: latest.packageSpacePolicy }
    : {}),
  ...(latest.packageIncludedMinutes !== undefined
    ? { packageIncludedMinutes: latest.packageIncludedMinutes }
    : {}),
  ...(latest.packageHourlyRateFen !== undefined
    ? { packageHourlyRateFen: latest.packageHourlyRateFen }
    : {}),
  ...(latest.packagePaidAmountFen !== undefined
    ? { packagePaidAmountFen: latest.packagePaidAmountFen }
    : {}),
  ...(latest.packageCostFen !== undefined
    ? { packageCostFen: latest.packageCostFen }
    : {}),
  ...(latest.packageNameSnapshot !== undefined
    ? { packageNameSnapshot: latest.packageNameSnapshot }
    : {}),
});
