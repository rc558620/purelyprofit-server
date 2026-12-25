import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { PlatformMembershipPlanId } from './dto/platform-membership-query.dto';
import type {
  PlatformMembershipCenterResponseDto,
  PlatformMembershipOrdersResponseDto,
  PlatformMembershipPlanResponseDto,
  PlatformMembershipPlanRulesResponseDto,
  PlatformMembershipProfileResponseDto,
  PlatformMembershipPromoCenterResponseDto,
} from './dto/platform-membership-response.dto';
import { buildPlanRules } from './platform-membership.constants';
import { normalizeMembershipProfileFromPaidOrders } from './membership-plan-resolver';
import {
  calcRemainingDays,
  ensureMembershipPlanDurationsFresh,
} from './membership-expiry.utils';
import { buildProfileResponse } from './membership-profile.mapper';
import { mapOrder } from './platform-membership-ledger.domain';
import { buildCurrentPartnerApplication } from './platform-membership-partner.domain';
import {
  buildCenterStats,
  buildPartnerLevel,
  buildPromotionDetailCompatResponse,
  buildPromoStatsByPeriod,
  filterPromoRecordsForCompat,
  mapPromoRecord,
  resolvePromoDetailCompatFilters,
} from './platform-membership-promo.domain';
import {
  ensureMembershipProfile,
  findCurrentStorePartner,
  findPaidStoreMembershipOrders,
  findStoreMembershipPromoRecords,
  findStorePartnerApplications,
  loadDbNowMs,
  loadPlanCatalog,
  requirePlan,
} from './platform-membership.query';
import { PrismaService } from '../../../prisma/prisma.service';
import {
  buildPaginationMeta,
  resolvePagination,
} from '../../commerce/commerce.utils';
import type {
  MembershipPlanConfig,
  PromotionDetailCompatResponse,
} from './platform-membership.types';

@Injectable()
export class PlatformMembershipReadService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly configService: ConfigService,
  ) {}

  async listPlans(): Promise<PlatformMembershipPlanResponseDto[]> {
    const plans = await loadPlanCatalog(this.prisma);
    return plans.map((plan) => ({ ...plan }));
  }

  async getPlanConfig(
    planId: PlatformMembershipPlanId,
  ): Promise<MembershipPlanConfig> {
    return requirePlan(this.prisma, planId);
  }

  listPlanRules(): PlatformMembershipPlanRulesResponseDto {
    const includeNewCustomerQuota =
      this.configService.get<boolean>('newCustomerQuota.enabled') === true;
    return {
      rows: buildPlanRules(includeNewCustomerQuota).map((row) => ({ ...row })),
    };
  }

  async getCenterByStoreId(
    storeId: number,
  ): Promise<PlatformMembershipCenterResponseDto> {
    await ensureMembershipPlanDurationsFresh(this.prisma);
    const [
      profile,
      partner,
      paidOrders,
      promoRecords,
      applications,
      plans,
      inviteCodeRecord,
      dbNowMs,
    ] = await Promise.all([
      ensureMembershipProfile(this.prisma, storeId),
      findCurrentStorePartner(this.prisma, storeId),
      findPaidStoreMembershipOrders(this.prisma, storeId),
      findStoreMembershipPromoRecords(this.prisma, storeId),
      findStorePartnerApplications(this.prisma, storeId),
      loadPlanCatalog(this.prisma),
      this.prisma.storeInviteCode.findFirst({
        where: { storeId, isActive: true },
        select: { code: true },
        orderBy: { createdAt: 'desc' },
      }),
      loadDbNowMs(this.prisma),
    ]);
    const effectiveProfile = normalizeMembershipProfileFromPaidOrders({
      profile,
      paidOrders,
      plans,
      nowMs: dbNowMs ?? Date.now(),
    });
    const profileResponse = buildProfileResponse(
      effectiveProfile,
      partner,
      inviteCodeRecord?.code ?? null,
    );

    return {
      memberInfo: profileResponse.memberInfo,
      remainingDays: calcRemainingDays(effectiveProfile, dbNowMs ?? Date.now()),
      stats: buildCenterStats(
        promoRecords,
        profileResponse.approvedPartners.length,
      ),
      paidOrderCount: paidOrders.length,
      myPartnerApplication: buildCurrentPartnerApplication(
        applications,
        partner,
      ),
      approvedPartner: profileResponse.approvedPartner,
      approvedPartners: profileResponse.approvedPartners,
    };
  }

  async getProfileByStoreId(
    storeId: number,
  ): Promise<PlatformMembershipProfileResponseDto> {
    await ensureMembershipPlanDurationsFresh(this.prisma);
    const [profile, partner, paidOrders, plans, inviteCodeRecord, dbNowMs] =
      await Promise.all([
        ensureMembershipProfile(this.prisma, storeId),
        findCurrentStorePartner(this.prisma, storeId),
        findPaidStoreMembershipOrders(this.prisma, storeId),
        loadPlanCatalog(this.prisma),
        this.prisma.storeInviteCode.findFirst({
          where: { storeId, isActive: true },
          select: { code: true },
          orderBy: { createdAt: 'desc' },
        }),
        loadDbNowMs(this.prisma),
      ]);
    const effectiveProfile = normalizeMembershipProfileFromPaidOrders({
      profile,
      paidOrders,
      plans,
      nowMs: dbNowMs ?? Date.now(),
    });

    return buildProfileResponse(
      effectiveProfile,
      partner,
      inviteCodeRecord?.code ?? null,
    );
  }

  async listOrdersByStoreId(
    storeId: number,
    page?: number,
    pageSize?: number,
  ): Promise<PlatformMembershipOrdersResponseDto> {
    await ensureMembershipProfile(this.prisma, storeId);

    const defaultPageSize =
      this.configService.get<number>('app.defaultPageSize') ?? 20;
    const maxPageSize =
      this.configService.get<number>('app.maxPageSize') ?? 100;
    const {
      page: resolvedPage,
      skip,
      take,
    } = resolvePagination(page, pageSize, defaultPageSize, maxPageSize);

    const orderSelect = {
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
    } as const;

    // 商家端只呈现商家自己的支付行为：Pulse 管理端「设置会员等级」写的后台订单
    // （admin=计入收入 / gift=赠送）不属于商家充值，一律排除。
    // gift 金额落 0，混进列表会让商家看到一笔「¥0 已支付」的订单，
    // 混进汇总则虚增充值次数而金额不增。
    const storePaidWhere = { storeId, paymentChannel: 'wechat' } as const;

    const [total, orders, paidOrderCount, paidTotal] = await Promise.all([
      // 列表分页与总条数基于全量订单（保留完整订单历史，含各状态）
      this.prisma.storeMembershipOrder.count({ where: storePaidWhere }),
      this.prisma.storeMembershipOrder.findMany({
        where: storePaidWhere,
        select: orderSelect,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        skip,
        take,
      }),
      // 汇总口径仅统计已支付订单，避免把 pending/failed/refunded 计入「累计消费金额/充值次数」
      this.prisma.storeMembershipOrder.count({
        where: { ...storePaidWhere, status: 'paid' },
      }),
      // 用数据库层聚合替代应用层全量扫描求和（性能优化）
      this.prisma.storeMembershipOrder.aggregate({
        where: { ...storePaidWhere, status: 'paid' },
        _sum: { amount: true },
      }),
      loadDbNowMs(this.prisma),
    ]);

    // aggregate 在无匹配行时 _sum.amount 为 null，兜底为 0
    const totalAmount = paidTotal._sum.amount ?? 0;

    return {
      overview: { orderCount: paidOrderCount, totalAmount },
      items: orders.map((order) => mapOrder(order)),
      meta: buildPaginationMeta(total, resolvedPage, take),
    };
  }

  async getPromoCenterByStoreId(
    storeId: number,
  ): Promise<PlatformMembershipPromoCenterResponseDto> {
    await ensureMembershipPlanDurationsFresh(this.prisma);
    const [
      profile,
      partner,
      promoRecords,
      paidOrders,
      plans,
      inviteCodeRecord,
      dbNowMs,
    ] = await Promise.all([
      ensureMembershipProfile(this.prisma, storeId),
      findCurrentStorePartner(this.prisma, storeId),
      findStoreMembershipPromoRecords(this.prisma, storeId),
      findPaidStoreMembershipOrders(this.prisma, storeId),
      loadPlanCatalog(this.prisma),
      this.prisma.storeInviteCode.findFirst({
        where: { storeId, isActive: true },
        select: { code: true },
        orderBy: { createdAt: 'desc' },
      }),
      loadDbNowMs(this.prisma),
    ]);
    const effectiveProfile = normalizeMembershipProfileFromPaidOrders({
      profile,
      paidOrders,
      plans,
      nowMs: dbNowMs ?? Date.now(),
    });
    const statsByPeriod = buildPromoStatsByPeriod(promoRecords);
    const profileResponse = buildProfileResponse(
      effectiveProfile,
      partner,
      inviteCodeRecord?.code ?? null,
    );

    // 合伙人等级只统计归属该合伙人的推广记录（见 B1）
    const partnerPromoRecords =
      partner !== null
        ? promoRecords.filter((r) => r.partnerId === partner.id)
        : promoRecords;

    return {
      memberInfo: profileResponse.memberInfo,
      approvedPartner: profileResponse.approvedPartner,
      approvedPartners: profileResponse.approvedPartners,
      level: buildPartnerLevel(partner, partnerPromoRecords),
      stats: statsByPeriod.all,
      statsByPeriod,
      items: promoRecords.map((record) => mapPromoRecord(record)),
    };
  }

  async getPromotionDetailCompat(
    storeId: number,
    rawQuery: Record<string, unknown>,
  ): Promise<PromotionDetailCompatResponse> {
    await ensureMembershipPlanDurationsFresh(this.prisma);
    const [
      profile,
      partner,
      promoRecords,
      paidOrders,
      plans,
      inviteCodeRecord,
      dbNowMs,
    ] = await Promise.all([
      ensureMembershipProfile(this.prisma, storeId),
      findCurrentStorePartner(this.prisma, storeId),
      findStoreMembershipPromoRecords(this.prisma, storeId),
      findPaidStoreMembershipOrders(this.prisma, storeId),
      loadPlanCatalog(this.prisma),
      this.prisma.storeInviteCode.findFirst({
        where: { storeId, isActive: true },
        select: { code: true },
        orderBy: { createdAt: 'desc' },
      }),
      loadDbNowMs(this.prisma),
    ]);
    const effectiveProfile = normalizeMembershipProfileFromPaidOrders({
      profile,
      paidOrders,
      plans,
      nowMs: dbNowMs ?? Date.now(),
    });
    const filters = resolvePromoDetailCompatFilters(rawQuery);
    const filteredRecords = filterPromoRecordsForCompat(promoRecords, filters);

    return buildPromotionDetailCompatResponse({
      profile: effectiveProfile,
      partner,
      promoRecords,
      filteredRecords,
      filters,
      inviteCode: inviteCodeRecord?.code ?? null,
    });
  }
}
