import { Injectable, Logger } from '@nestjs/common';
import {
  PrismaService,
  TX_TIMEOUT_SHORT,
} from '../../../prisma/prisma.service';
import { getShanghaiMonthStartMs } from '../../../shared/shanghai-time.utils';
import { CacheInvalidatorService } from '../../../redis/invalidator';
import { RedisLockService } from '../../../redis/redis-lock.service';
import { PROMO_BEAN_REWARDS_BY_LEVEL } from './platform-membership.constants';
import type { PartnerLevelValue } from './platform-membership.types';
import { buildPhoneLoginEmail, maskPhone } from '../../auth/auth.utils';
import type { PlatformMembershipPlanId } from './dto/platform-membership-query.dto';
import { resolvePartnerLevel } from './platform-membership-promo-stats.domain';
import { PlatformMembershipPromoBeanReconciliationService } from './platform-membership-promo-bean-reconciliation.service';
import { findCurrentStorePartnerId } from './platform-membership-partner.query';
import {
  claimPromoDealInTx,
  isUniqueConstraintConflict,
} from './platform-membership-promo-claim.shared';

/** 等级判定与发豆互斥锁的 TTL（秒）：只覆盖一次短事务，过期自动释放防死锁 */
const AWARD_LOCK_TTL_SECONDS = 10;
/** 拿锁失败时的重试次数与间隔 */
const AWARD_LOCK_RETRY_TIMES = 2;
const AWARD_LOCK_RETRY_DELAY_MS = 30;

interface UnchargedPromoRecord {
  id: number;
  inviteePhone: string;
  storeId: number;
  partnerId: number | null;
  registeredAt: Date;
}

interface RewardContext {
  orderId: number;
  paidAt: Date;
  planId: PlatformMembershipPlanId;
  amount: number;
  partnerId: number | null;
  rewardBeans: number;
  hasExistingBeanLog: boolean;
}

type BackfillOutcome = 'done' | 'skipped' | 'failed';

/**
 * 启动期推广补偿服务。
 *
 * 与充值实时链路 PlatformMembershipPromoService 保持同一套归属与等级口径：
 * - 同一手机号只认最早建立的推广关系，避免「一单多发」；
 * - 只有推广关系建立之后的真实微信充值才触发补发；
 * - 等级判定与发豆在同一把 partnerId 锁内完成，避免并发等级漂移。
 */
@Injectable()
export class PlatformMembershipPromoBackfillService {
  private readonly logger = new Logger(
    PlatformMembershipPromoBackfillService.name,
  );

  constructor(
    private readonly prisma: PrismaService,
    private readonly cacheInvalidatorService: CacheInvalidatorService,
    private readonly beanReconciliationService: PlatformMembershipPromoBeanReconciliationService,
    private readonly redisLockService: RedisLockService,
  ) {}

  /** 对账 → 归属收敛 → 补发 → 缓存失效 */
  async run(): Promise<void> {
    await this.beanReconciliationService.runStartupReconciliation();

    const records = await this.loadPrimaryUnchargedRecords();
    if (records.length === 0) return;
    this.logger.log(`发现 ${records.length} 条待补发推广记录，开始检查修复...`);

    const affectedStoreIds = new Set<number>();
    let fixedCount = 0;

    for (const record of records) {
      const outcome = await this.backfillOne(record);
      if (outcome !== 'done') continue;
      affectedStoreIds.add(record.storeId);
      fixedCount += 1;
    }

    for (const storeId of affectedStoreIds) {
      await this.cacheInvalidatorService.invalidateMembershipDerived(storeId);
    }

    if (fixedCount > 0) {
      this.logger.log(`历史推广记录修复完成: 共修复 ${fixedCount} 条`);
    }
  }

  /**
   * 按被推广手机号收敛到唯一一条待补发记录。
   *
   * 同一手机号可能跨门店存在多条推广记录（历史数据 / 多推广人录入）。
   * 归属权以最早建立推广关系的记录为准，与实时链路 take: 1 的口径一致；
   * 全量遍历会让一次充值给多个推广人都发豆。
   */
  private async loadPrimaryUnchargedRecords(): Promise<UnchargedPromoRecord[]> {
    const uncharged = await this.prisma.storeMembershipPromoRecord.findMany({
      where: { hasCharged: false },
      select: {
        id: true,
        inviteePhone: true,
        storeId: true,
        partnerId: true,
        registeredAt: true,
      },
      orderBy: [{ registeredAt: 'asc' }, { id: 'asc' }],
    });

    const primaryByPhone = new Map<string, UnchargedPromoRecord>();
    for (const record of uncharged) {
      if (!primaryByPhone.has(record.inviteePhone)) {
        primaryByPhone.set(record.inviteePhone, record);
      }
    }
    return [...primaryByPhone.values()];
  }

  private async backfillOne(
    record: UnchargedPromoRecord,
  ): Promise<BackfillOutcome> {
    this.logger.log(
      `[backfill] 处理记录 #${record.id}: inviteePhone=${maskPhone(record.inviteePhone)}, storeId=${record.storeId}`,
    );

    const context = await this.resolveRewardContext(record);
    if (!context) return 'skipped';

    const partnerId = context.partnerId;
    if (partnerId === null) {
      return this.applyReward(record, context);
    }

    const lock = await this.redisLockService.acquireLock(
      `promo:award:${partnerId}`,
      {
        ttlSeconds: AWARD_LOCK_TTL_SECONDS,
        retryTimes: AWARD_LOCK_RETRY_TIMES,
        retryDelayMs: AWARD_LOCK_RETRY_DELAY_MS,
      },
    );
    if (!lock) {
      this.logger.warn(
        `[backfill] 记录 #${record.id} 未拿到发豆锁，等待下轮补偿`,
      );
      return 'failed';
    }

    try {
      return await this.applyReward(record, context);
    } finally {
      await this.redisLockService.releaseLock(lock);
    }
  }

  private async resolveRewardContext(
    record: UnchargedPromoRecord,
  ): Promise<RewardContext | null> {
    const paidOrder = await this.findQualifiedPaidOrder(record);
    if (!paidOrder) return null;

    const partnerId = await this.resolvePartnerId(record);
    const planId = paidOrder.planId as PlatformMembershipPlanId;
    const rewardBeans =
      partnerId === null ? 0 : await this.resolveRewardBeans(partnerId, planId);
    const hasExistingBeanLog =
      partnerId !== null &&
      rewardBeans > 0 &&
      (await this.prisma.storePartnerBeanLog.findFirst({
        where: {
          relatedPromoRecordId: record.id,
          source: 'promo_reward',
        },
        select: { id: true },
      })) !== null;

    return {
      orderId: paidOrder.orderId,
      paidAt: paidOrder.paidAt,
      planId,
      amount: paidOrder.amount,
      partnerId,
      rewardBeans,
      hasExistingBeanLog,
    };
  }

  /** 只认推广关系建立之后、被推广人自己门店的真实微信充值订单（剔除测试支付单） */
  private async findQualifiedPaidOrder(record: UnchargedPromoRecord): Promise<{
    orderId: number;
    amount: number;
    planId: string;
    paidAt: Date;
  } | null> {
    const inviteeEmail = buildPhoneLoginEmail(
      'purely_profit',
      record.inviteePhone,
    );
    const inviteeUser = await this.prisma.user.findUnique({
      where: { email: inviteeEmail },
      select: { id: true },
    });
    if (!inviteeUser) {
      this.logger.log(`[backfill] 记录 #${record.id}: 未找到注册用户，跳过`);
      return null;
    }

    // 明确排序，避免 owner 名下多门店时 findFirst 返回不确定行
    const inviteeStore = await this.prisma.store.findFirst({
      where: { ownerId: inviteeUser.id },
      select: { id: true },
      orderBy: { id: 'asc' },
    });
    if (!inviteeStore) {
      this.logger.log(
        `[backfill] 记录 #${record.id}: 用户 ${inviteeUser.id} 无门店，跳过`,
      );
      return null;
    }

    // admin / gift 后台订单不是被推广人自己付费，不能触发返豆；
    // createdAt 下界防止推广关系建立前的历史订单被误判为「本次成交」。
    const paidOrder = await this.prisma.storeMembershipOrder.findFirst({
      where: {
        storeId: inviteeStore.id,
        status: 'paid',
        paymentChannel: 'wechat',
        createdAt: { gte: record.registeredAt },
      },
      select: {
        id: true,
        amount: true,
        planId: true,
        paymentOrderId: true,
        paidAt: true,
        createdAt: true,
      },
      orderBy: { createdAt: 'asc' },
    });
    if (!paidOrder) {
      this.logger.log(
        `[backfill] 记录 #${record.id}: 推广关系建立后无真实付费订单，跳过`,
      );
      return null;
    }

    if (paidOrder.paymentOrderId) {
      const paymentOrder = await this.prisma.platformPaymentOrder.findUnique({
        where: { orderNo: paidOrder.paymentOrderId },
        select: { payMode: true },
      });
      if (paymentOrder?.payMode === 'test') {
        this.logger.log(
          `[backfill] 记录 #${record.id}: 首笔订单为测试支付单，跳过推广补发`,
        );
        return null;
      }
    }

    return {
      orderId: paidOrder.id,
      amount: paidOrder.amount,
      planId: paidOrder.planId,
      paidAt: paidOrder.paidAt ?? paidOrder.createdAt ?? new Date(),
    };
  }

  /**
   * 与实时发豆同一口径：已绑定且仍生效（已通过、未软删）时沿用，
   * 否则取当前生效合伙人（与推广中心展示一致）。
   */
  private async resolvePartnerId(
    record: UnchargedPromoRecord,
  ): Promise<number | null> {
    if (record.partnerId !== null) {
      const boundPartner = await this.prisma.storePartner.findFirst({
        where: {
          id: record.partnerId,
          storeId: record.storeId,
          status: 'approved',
          deletedAt: null,
        },
        select: { id: true },
      });
      if (boundPartner) return boundPartner.id;
    }
    return findCurrentStorePartnerId(this.prisma, record.storeId);
  }

  /** 等级按「含本单」的月成交数计算，与展示侧 buildPartnerLevel 对齐 */
  private async resolveRewardBeans(
    partnerId: number,
    planId: PlatformMembershipPlanId,
  ): Promise<number> {
    const monthStart = new Date(getShanghaiMonthStartMs(Date.now()));
    const monthChargedCount =
      await this.prisma.storeMembershipPromoRecord.count({
        where: {
          partnerId,
          hasCharged: true,
          chargedAt: { gte: monthStart },
        },
      });
    const level: PartnerLevelValue = resolvePartnerLevel(monthChargedCount + 1);
    return PROMO_BEAN_REWARDS_BY_LEVEL[level]?.[planId] ?? 0;
  }

  /**
   * 置位 + 发豆 + 写日志必须在同一事务：
   * 若置位在事务外而发豆失败，下轮 findMany(hasCharged=false) 再也查不到它，奖励永久丢失。
   */
  private async applyReward(
    record: UnchargedPromoRecord,
    context: RewardContext,
  ): Promise<BackfillOutcome> {
    const partnerId = context.partnerId;
    try {
      return await this.prisma.$transaction(
        async (tx) => {
          const claimed = await claimPromoDealInTx(tx, record, {
            orderId: context.orderId,
            amount: context.amount,
            paidAt: context.paidAt,
            planId: context.planId,
            partnerId,
            rewardBeans: partnerId !== null ? context.rewardBeans : 0,
          });
          if (!claimed) return 'skipped' as const;

          if (
            partnerId !== null &&
            context.rewardBeans > 0 &&
            !context.hasExistingBeanLog
          ) {
            await tx.storePartner.update({
              where: { id: partnerId },
              data: {
                beanBalance: { increment: context.rewardBeans },
                totalEarnedBeans: { increment: context.rewardBeans },
              },
            });

            await tx.storePartnerBeanLog.create({
              data: {
                storeId: record.storeId,
                partnerId,
                source: 'promo_reward',
                changeAmount: context.rewardBeans,
                description: `推广奖励(补发) · ${context.planId}套餐`,
                relatedPromoRecordId: record.id,
                relatedPlanType: context.planId,
                relatedUser: maskPhone(record.inviteePhone),
              },
            });
          }
          return 'done' as const;
        },
        { timeout: TX_TIMEOUT_SHORT },
      );
    } catch (err: unknown) {
      if (isUniqueConstraintConflict(err)) {
        this.logger.debug(
          `[backfill] 订单 #${context.orderId} 已被其他推广记录认领，跳过: promoId=${record.id}`,
        );
        return 'skipped';
      }
      // 事务已整体回滚（未置位），下轮启动会再次进入补偿重试
      this.logger.error(
        `[backfill] 记录 #${record.id}: 补发事务失败，等待下轮补偿: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
      return 'failed';
    }
  }
}
