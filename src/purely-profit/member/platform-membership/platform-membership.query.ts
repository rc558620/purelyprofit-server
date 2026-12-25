import { ConflictException, ForbiddenException } from '@nestjs/common';
import { mapConcurrent } from '../../../shared/concurrency.utils';
import type { PrismaService } from '../../../prisma/prisma.service';
import type { PlatformMembershipPlanId } from './dto/platform-membership-query.dto';
import {
  DEFAULT_MEMBERSHIP_PLAN_SETTINGS,
  PLATFORM_MEMBERSHIP_PLAN_ORDER,
} from './platform-membership.constants';
import { toPlanConfig } from './membership-plan-resolver';
import { applyMembershipPlanDurations } from './membership-expiry.utils';
import type {
  MembershipPlanConfig,
  MembershipPlanSettingIdValue,
  MembershipPlanSettingRecord,
  PrismaExecutor,
  StoreMembershipProfileRecord,
  StoreMembershipOrderRecord,
  StoreMembershipPromoRecord,
  StorePartnerApplicationRecord,
} from './platform-membership.types';

/**
 * 套餐目录进程内缓存。
 *
 * `loadPlanCatalog` 读取的 `membership_plan_settings` 行数固定（≤5 行）且极少变更，
 * 但在会员详情 / 续费价格 / 记录构建等多个路径被高频调用。
 * 加 30s TTL 进程内缓存后，热路径下不再每次都走 DB 往返。
 * 写路径（管理端更新套餐价格）后最多延迟 30s 生效，可接受。
 */
const PLAN_CATALOG_CACHE_TTL_MS = 30_000;
let planCatalogCache: {
  value: MembershipPlanConfig[];
  expiresAt: number;
} | null = null;

/**
 * 读取数据库当前时间（ms）；读取失败返回 null，由调用方自行回落。
 *
 * 为什么需要它：档案与订单的 `createdAt` 走 Prisma `@default(now())`，取的是
 * **DB 时钟**；而到期判定默认是 `Date.now()`，取的是**应用时钟**。凡是需要
 * 「用 `createdAt` 推导到期时间、再判断当前是否过期」的读路径，两侧必须用同一个
 * 时钟，否则就是跨时钟源比较（DB 慢于应用时会把到期时间算早、提前判过期）。
 *
 * ⚠️ 这是只读查询，不涉及写入，`NOW()` 无需 `AT TIME ZONE 'UTC'`——
 * 写入口径由 `scripts/check-sql-timezone.mjs` 单独把关。
 */
export async function loadDbNowMs(
  prismaExecutor: PrismaExecutor,
): Promise<number | null> {
  try {
    const rows = await prismaExecutor.$queryRaw<{ now: Date }[]>`
      SELECT NOW() AS "now"
    `;

    const dbNowMs = rows[0]?.now?.getTime();
    return typeof dbNowMs === 'number' && Number.isFinite(dbNowMs)
      ? dbNowMs
      : null;
  } catch {
    return null;
  }
}

export async function ensureMembershipProfile(
  prismaExecutor: PrismaExecutor,
  storeId: number,
): Promise<StoreMembershipProfileRecord> {
  return prismaExecutor.storeMembershipProfile.upsert({
    where: { storeId },
    create: {
      storeId,
      totalPoints: 0,
      availablePoints: 0,
    },
    update: {},
    select: {
      id: true,
      storeId: true,
      currentPlanId: true,
      previousPlanId: true,
      startsAt: true,
      expiresAt: true,
      totalPoints: true,
      availablePoints: true,
    },
  });
}

// 合伙人读查询已抽离到 platform-membership-partner.query.ts，此处 re-export 保持向后兼容
export {
  findCurrentStorePartner,
  findStorePartnerByApplicant,
} from './platform-membership-partner.query';

export async function findStoreMembershipPromoRecords(
  prismaExecutor: PrismaExecutor,
  storeId: number,
): Promise<StoreMembershipPromoRecord[]> {
  return prismaExecutor.storeMembershipPromoRecord.findMany({
    where: { storeId },
    select: {
      id: true,
      inviteeName: true,
      inviteePhone: true,
      registeredAt: true,
      hasCharged: true,
      chargedAmount: true,
      chargedAt: true,
      chargedPlan: true,
      rewardBeans: true,
      settled: true,
      partnerId: true,
    },
    orderBy: [{ registeredAt: 'desc' }, { id: 'desc' }],
  });
}

export async function findPaidStoreMembershipOrders(
  prismaExecutor: PrismaExecutor,
  storeId: number,
): Promise<StoreMembershipOrderRecord[]> {
  return prismaExecutor.storeMembershipOrder.findMany({
    where: {
      storeId,
      status: 'paid',
      // 只认商家端真实微信充值。
      //
      // Pulse 管理端「设置会员等级」会写后台订单（admin / gift）：那不是商家自己的
      // 支付行为，不能出现在商家端订单列表 / 充值次数 / 累计消费里——尤其 gift 金额
      // 落 0，混进来既虚增笔数、又向商家展示一笔解释不通的 ¥0 订单。
      //
      // 从付费订单重建档案（normalizeMembershipProfileFromPaidOrders）同理：
      // 只能用商家真实购买记录重建，否则后台一次赠送就会把会员「买回来」。
      paymentChannel: 'wechat',
    },
    select: {
      id: true,
      planId: true,
      planName: true,
      amount: true,
      pointsUsed: true,
      beansUsed: true,
      status: true,
      paymentChannel: true,
      paymentOrderId: true,
      createdAt: true,
    },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
  });
}

export async function findStorePartnerApplications(
  prismaExecutor: PrismaExecutor,
  storeId: number,
): Promise<StorePartnerApplicationRecord[]> {
  return prismaExecutor.storePartnerApplication.findMany({
    where: { storeId },
    select: {
      id: true,
      storeId: true,
      status: true,
      name: true,
      phone: true,
      idCard: true,
      region: true,
      intention: true,
      applyReason: true,
      paymentAccountType: true,
      paymentAccountNo: true,
      paymentAccountName: true,
      reviewedAt: true,
      joinedAt: true,
      createdAt: true,
      followUpNotes: {
        select: {
          id: true,
          content: true,
          createdAt: true,
        },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      },
    },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
  });
}

export async function getScopedStorePartnerApplicationOrThrow(
  prismaExecutor: PrismaExecutor,
  storeId: number,
  applicationId: number,
): Promise<StorePartnerApplicationRecord> {
  const application = await prismaExecutor.storePartnerApplication.findUnique({
    where: { id: applicationId },
    select: {
      id: true,
      storeId: true,
      status: true,
      name: true,
      phone: true,
      idCard: true,
      region: true,
      intention: true,
      applyReason: true,
      paymentAccountType: true,
      paymentAccountNo: true,
      paymentAccountName: true,
      reviewedAt: true,
      joinedAt: true,
      createdAt: true,
      followUpNotes: {
        select: {
          id: true,
          content: true,
          createdAt: true,
        },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      },
    },
  });

  if (!application || application.storeId !== storeId) {
    throw new ForbiddenException('无权操作该合伙人申请');
  }

  return application;
}

/** 清空套餐目录进程内缓存（管理端改配置后调用，避免 30s 内读到旧时长/旧价） */
export function invalidatePlanCatalogCache(): void {
  planCatalogCache = null;
}

export async function loadPlanCatalog(
  prismaExecutor: PrismaExecutor,
): Promise<MembershipPlanConfig[]> {
  const now = Date.now();
  if (planCatalogCache && planCatalogCache.expiresAt > now) {
    return planCatalogCache.value;
  }

  const settings = await loadMembershipPlanSettings(prismaExecutor);
  const value = PLATFORM_MEMBERSHIP_PLAN_ORDER.map((planId) =>
    toPlanConfig(settings[planId]),
  );

  planCatalogCache = { value, expiresAt: now + PLAN_CATALOG_CACHE_TTL_MS };
  return value;
}

export async function loadMembershipPlanSettings(
  prismaExecutor: PrismaExecutor,
): Promise<Record<MembershipPlanSettingIdValue, MembershipPlanSettingRecord>> {
  const rows = await prismaExecutor.membershipPlanSetting.findMany({
    select: {
      planId: true,
      planName: true,
      price: true,
      originalPrice: true,
      durationMonths: true,
      validDays: true,
      updatedAt: true,
    },
    orderBy: {
      id: 'asc',
    },
  });

  const byPlanId = Object.create(null) as Record<
    MembershipPlanSettingIdValue,
    MembershipPlanSettingRecord
  >;

  for (const row of rows) {
    byPlanId[row.planId as MembershipPlanSettingIdValue] = {
      planId: row.planId as MembershipPlanSettingIdValue,
      planName: row.planName,
      price: row.price,
      originalPrice: row.originalPrice,
      durationMonths: row.durationMonths,
      validDays: row.validDays,
      updatedAt: row.updatedAt,
    };
  }

  const missingPlanIds = (
    Object.keys(
      DEFAULT_MEMBERSHIP_PLAN_SETTINGS,
    ) as MembershipPlanSettingIdValue[]
  ).filter((planId) => byPlanId[planId] === undefined);

  if (missingPlanIds.length === 0) {
    // 同步到期推导使用的内存时长镜像，避免同步函数继续使用代码默认天数
    applyMembershipPlanDurations(Object.values(byPlanId));
    return byPlanId;
  }

  const now = new Date();
  // 并行 upsert 所有缺失的套餐设置，替代逐条串行执行（通常仅首次调用时触发）
  // 使用并发控制避免打满数据库连接池（缺失项通常 ≤ 4 项）
  const createdEntries = await mapConcurrent(missingPlanIds, async (planId) => {
    const defaultSetting = DEFAULT_MEMBERSHIP_PLAN_SETTINGS[planId];
    const created = await prismaExecutor.membershipPlanSetting.upsert({
      where: { planId },
      create: {
        planId: defaultSetting.planId,
        planName: defaultSetting.planName,
        price: defaultSetting.price,
        originalPrice: defaultSetting.originalPrice,
        durationMonths: defaultSetting.durationMonths,
        validDays: defaultSetting.validDays,
      },
      update: {},
      select: {
        planId: true,
        planName: true,
        price: true,
        originalPrice: true,
        durationMonths: true,
        validDays: true,
        updatedAt: true,
      },
    });
    return created;
  });

  for (const created of createdEntries) {
    const planId = created.planId as MembershipPlanSettingIdValue;
    byPlanId[planId] = {
      planId,
      planName: created.planName,
      price: created.price,
      originalPrice: created.originalPrice,
      durationMonths: created.durationMonths,
      validDays: created.validDays,
      updatedAt: created.updatedAt ?? now,
    };
  }

  applyMembershipPlanDurations(Object.values(byPlanId));
  return byPlanId;
}

export async function requirePlan(
  prismaExecutor: PrismaExecutor,
  planId: PlatformMembershipPlanId,
): Promise<MembershipPlanConfig> {
  const plans = await loadPlanCatalog(prismaExecutor);
  const matchedPlan = plans.find((plan) => plan.id === planId);
  if (!matchedPlan) {
    throw new ConflictException('套餐不存在');
  }

  return matchedPlan;
}

export async function ensurePlatformMembershipStoreOwner(
  prisma: PrismaService,
  userId: number,
  storeId: number,
): Promise<void> {
  const store = await prisma.store.findFirst({
    where: { id: storeId, ownerId: userId },
    select: { id: true },
  });

  if (!store) {
    throw new ForbiddenException('仅老板可操作会员中心老板能力');
  }
}
