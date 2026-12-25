import { buildMembershipCapabilities } from '../../purely-profit/member/platform-membership/platform-membership-access.shared';
import {
  createPulseMembershipServiceTestingContext,
  type PulseMembershipServiceTestingContext,
} from './membership.service.test-setup';

describe('PulseMembershipService ledger', () => {
  let context: PulseMembershipServiceTestingContext;

  beforeEach(async () => {
    jest.clearAllMocks();
    context = await createPulseMembershipServiceTestingContext();
  });

  it('listPointsLogs 在开发者未选门店时返回聚合积分流水', async () => {
    context.pulseStoreContextService.resolveTargetStore.mockResolvedValue({
      store: null,
      source: null,
    });
    context.prismaService.storeMembershipProfile.aggregate.mockResolvedValue({
      _sum: { totalPoints: 160, availablePoints: 90 },
    });
    context.prismaService.storeMembershipProfile.findMany.mockResolvedValue([
      {
        id: 18,
        currentPlanId: 'lifetime',
        startsAt: new Date('2026-01-01T00:00:00.000Z'),
        expiresAt: null,
      },
    ]);
    context.prismaService.storeMembershipPointsLog.groupBy.mockResolvedValue([
      { changeType: 'increase', _sum: { changeAmount: 100 } },
      { changeType: 'decrease', _sum: { changeAmount: 30 } },
    ]);
    context.prismaService.storeMembershipPointsLog.findMany.mockResolvedValue([
      {
        id: 21,
        source: 'purchase_bonus',
        changeType: 'increase',
        changeAmount: 100,
        description: '购买会员赠送积分',
        expireAt: new Date('2027-01-01T00:00:00.000Z'),
        createdAt: new Date('2026-05-21T10:00:00.000Z'),
      },
      {
        id: 22,
        source: 'expire',
        changeType: 'decrease',
        changeAmount: 30,
        description: '积分过期扣减',
        expireAt: null,
        createdAt: new Date('2026-05-20T10:00:00.000Z'),
      },
    ]);

    const result = await context.service.listPointsLogs(context.user);

    expect(
      context.pulseStoreContextService.resolveTargetStore,
    ).toHaveBeenCalledWith(context.user);
    expect(
      context.prismaService.storeMembershipProfile.aggregate,
    ).toHaveBeenCalledWith({
      where: {
        store: {
          owner: {
            email: {
              notIn: ['dev@example.com'],
            },
          },
        },
      },
      _sum: { totalPoints: true, availablePoints: true },
    });
    expect(
      context.prismaService.storeMembershipProfile.findMany,
    ).toHaveBeenCalledWith({
      where: {
        store: {
          owner: {
            email: {
              notIn: ['dev@example.com'],
            },
          },
        },
      },
      select: {
        id: true,
        currentPlanId: true,
        startsAt: true,
        expiresAt: true,
      },
    });
    expect(
      context.prismaService.storeMembershipPointsLog.findMany,
    ).toHaveBeenCalledWith({
      where: {
        store: {
          owner: {
            email: {
              notIn: ['dev@example.com'],
            },
          },
        },
      },
      select: {
        id: true,
        source: true,
        changeType: true,
        changeAmount: true,
        description: true,
        expireAt: true,
        createdAt: true,
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: 51,
    });
    expect(result).toEqual({
      memberInfo: {
        isActive: true,
        isExpired: false,
        planId: null,
        expiredAt: null,
        inviteCode: 'PULSE',
        totalPoints: 160,
        availablePoints: 90,
        capabilities: buildMembershipCapabilities('free'),
      },
      overview: {
        availablePoints: 90,
        totalEarned: 100,
        totalSpent: 30,
        deductibleAmount: 0,
        canUsePoints: false,
      },
      items: [
        {
          id: 'pts-21',
          amount: 100,
          type: 'earn',
          source: 'purchase_bonus',
          description: '购买会员赠送积分',
          createdAt: new Date('2026-05-21T10:00:00.000Z').getTime(),
          expireAt: new Date('2027-01-01T00:00:00.000Z').getTime(),
        },
        {
          id: 'pts-22',
          amount: -30,
          type: 'expire',
          source: 'expire',
          description: '积分过期扣减',
          createdAt: new Date('2026-05-20T10:00:00.000Z').getTime(),
          expireAt: undefined,
        },
      ],
      hasMore: false,
      nextCursor: null,
    });
  });

  it('listBeanLogs 在开发者未选门店时返回聚合纯利豆流水', async () => {
    context.pulseStoreContextService.resolveTargetStore.mockResolvedValue({
      store: null,
      source: null,
    });
    context.prismaService.storePartner.aggregate.mockResolvedValue({
      _sum: {
        beanBalance: 20,
        totalEarnedBeans: 50,
        totalWithdrawnBeans: 8,
      },
    });
    context.prismaService.storePartnerBeanLog.findMany.mockResolvedValue([
      {
        id: 11,
        source: 'promo_reward',
        changeAmount: 10,
        description: '推广奖励',
        relatedPromoRecordId: 101,
        relatedPlanType: 'quarterly',
        relatedUser: '138****0001',
        createdAt: new Date('2026-05-21T10:00:00.000Z'),
      },
      {
        id: 12,
        source: 'withdrawal',
        changeAmount: -4,
        description: '提现扣减',
        relatedPromoRecordId: null,
        relatedPlanType: null,
        relatedUser: null,
        createdAt: new Date('2026-05-20T10:00:00.000Z'),
      },
    ]);

    context.prismaService.partnerWithdrawal.aggregate.mockResolvedValue({
      _sum: { beanAmount: 7 },
    });

    const result = await context.service.listBeanLogs(context.user);

    expect(
      context.pulseStoreContextService.resolveTargetStore,
    ).toHaveBeenCalledWith(context.user);
    expect(context.prismaService.storePartner.aggregate).toHaveBeenCalledWith({
      where: {
        deletedAt: null,
        status: 'approved',
        store: {
          owner: {
            email: {
              notIn: ['dev@example.com'],
            },
          },
        },
      },
      _sum: {
        beanBalance: true,
        totalEarnedBeans: true,
        totalWithdrawnBeans: true,
      },
    });
    expect(
      context.prismaService.storePartnerBeanLog.findMany,
    ).toHaveBeenCalledWith({
      where: {
        store: {
          owner: {
            email: {
              notIn: ['dev@example.com'],
            },
          },
        },
      },
      select: {
        id: true,
        source: true,
        changeAmount: true,
        description: true,
        relatedPromoRecordId: true,
        relatedPlanType: true,
        relatedUser: true,
        createdAt: true,
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: 51,
    });
    expect(
      context.prismaService.partnerWithdrawal.aggregate,
    ).toHaveBeenCalledWith({
      where: {
        status: { in: ['pending', 'approved'] },
        store: {
          owner: {
            email: {
              notIn: ['dev@example.com'],
            },
          },
        },
      },
      _sum: { beanAmount: true },
    });
    expect(result).toEqual({
      approvedPartner: null,
      approvedPartners: [],
      // 跨商家聚合：两个合伙人求和，待结算取处理中提现聚合值
      overview: {
        beanBalance: 20,
        totalEarnedBeans: 50,
        totalWithdrawnBeans: 8,
        pendingBeans: 7,
      },
      items: [
        {
          id: '11',
          amount: 10,
          type: 'earn',
          source: 'promo_reward',
          description: '推广奖励',
          relatedPromoId: '101',
          relatedPlanType: 'quarterly',
          relatedUser: '138****0001',
          createdAt: new Date('2026-05-21T10:00:00.000Z').getTime(),
        },
        {
          id: '12',
          amount: -4,
          type: 'withdraw',
          source: 'withdrawal',
          description: '提现扣减',
          relatedPromoId: undefined,
          relatedPlanType: undefined,
          relatedUser: undefined,
          createdAt: new Date('2026-05-20T10:00:00.000Z').getTime(),
        },
      ],
      hasMore: false,
      nextCursor: null,
    });
  });
});
