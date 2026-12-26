import { BadRequestException, NotFoundException } from '@nestjs/common';
import type { AuthenticatedUser } from '../../purely-profit/auth/strategies/jwt.strategy';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { PulseMembershipAdminMemberMutationController } from './membership-admin-member-mutation.controller';
import { PulseMembershipAdminSubAccountController } from './membership-admin-sub-account.controller';
import { PulseAdminMemberMembershipDto } from './dto/pulse-membership-admin-members.membership.request.dto';
import { PulseAdminMemberSubAccountQuotaDto } from './dto/pulse-membership-admin-members.sub-account.request.dto';
import {
  createPulseMembershipServiceTestingContext,
  type PulseMembershipServiceTestingContext,
} from './membership.service.test-setup';

describe('PulseAdminMemberSubAccountQuotaDto', () => {
  it('兼容旧请求的 memberId 与 subAccountQuota', async () => {
    const dto = plainToInstance(PulseAdminMemberSubAccountQuotaDto, {
      memberId: '48',
      subAccountQuota: 10,
    });

    await expect(
      validate(dto, {
        whitelist: true,
        forbidNonWhitelisted: true,
      }),
    ).resolves.toEqual([]);
    expect(dto.memberId).toBe('48');
    expect(dto.subAccountQuota).toBe(10);
  });

  it('优先使用显式 quota 字段', async () => {
    const dto = plainToInstance(PulseAdminMemberSubAccountQuotaDto, {
      memberId: '48',
      quota: 6,
      subAccountQuota: 10,
    });

    await expect(
      validate(dto, {
        whitelist: true,
        forbidNonWhitelisted: true,
      }),
    ).resolves.toEqual([]);
    expect(dto.quota).toBe(6);
  });

  it('同时传 quota 与 subAccountQuota 时仍校验两个字段的范围', async () => {
    const dto = plainToInstance(PulseAdminMemberSubAccountQuotaDto, {
      memberId: '48',
      quota: 6,
      subAccountQuota: 99,
    });

    await expect(
      validate(dto, {
        whitelist: true,
        forbidNonWhitelisted: true,
      }),
    ).resolves.not.toEqual([]);
  });
});

describe('PulseMembershipAdminMemberMutationController membership', () => {
  const user: AuthenticatedUser = {
    id: 101,
    email: 'dev@example.com',
    phone: '13800138000',
    name: '开发者',
    createdAt: new Date('2026-05-12T00:00:00.000Z'),
    updatedAt: new Date('2026-05-13T00:00:00.000Z'),
    lastActiveAt: null,
    pulseMode: 'normal',
    isPulseDeveloper: true,
    currentMembership: null,
  };

  it('设置会员等级时透传 actionSource 与审计上下文', async () => {
    const pulseMembershipService = {
      setAdminMemberMembership: jest.fn().mockResolvedValue({ id: '48' }),
    };
    const controller = new PulseMembershipAdminMemberMutationController(
      pulseMembershipService as never,
    );

    await controller.setAdminMemberMembership(
      user,
      '48',
      plainToInstance(PulseAdminMemberMembershipDto, {
        memberId: '48',
        level: 'free',
        confirmDowngradeToFree: true,
        actionSource: 'member-detail-membership-modal',
      }),
      {
        requestId: 'req-001',
        userAgent: 'jest-agent',
        ip: '127.0.0.1',
      },
    );

    expect(
      pulseMembershipService.setAdminMemberMembership,
    ).toHaveBeenCalledWith(
      user,
      48,
      expect.objectContaining({
        level: 'free',
        confirmDowngradeToFree: true,
        actionSource: 'member-detail-membership-modal',
        auditContext: {
          requestId: 'req-001',
          userAgent: 'jest-agent',
          ip: '127.0.0.1',
        },
      }),
    );
  });
});

describe('PulseMembershipAdminSubAccountController sub-account quota', () => {
  const user: AuthenticatedUser = {
    id: 101,
    email: 'dev@example.com',
    phone: '13800138000',
    name: '开发者',
    createdAt: new Date('2026-05-12T00:00:00.000Z'),
    updatedAt: new Date('2026-05-13T00:00:00.000Z'),
    lastActiveAt: null,
    pulseMode: 'normal',
    isPulseDeveloper: true,
    currentMembership: null,
  };

  it('将旧请求字段 subAccountQuota 归一化后透传给 service', async () => {
    const pulseMembershipService = {
      updateAdminMemberSubAccountQuota: jest
        .fn()
        .mockResolvedValue({ id: '48' }),
    };
    const controller = new PulseMembershipAdminSubAccountController(
      pulseMembershipService as never,
    );

    await controller.updateAdminMemberSubAccountQuota(
      user,
      '48',
      plainToInstance(PulseAdminMemberSubAccountQuotaDto, {
        memberId: '48',
        subAccountQuota: 10,
      }),
    );

    expect(
      pulseMembershipService.updateAdminMemberSubAccountQuota,
    ).toHaveBeenCalledWith(user, 48, {
      quota: 10,
      reason: undefined,
      roleSummary: undefined,
    });
  });
});

describe('PulseMembershipService admin', () => {
  let context: PulseMembershipServiceTestingContext;

  beforeEach(async () => {
    jest.clearAllMocks();
    context = await createPulseMembershipServiceTestingContext();
  });

  it('listAdminPointsLogs 将 cursor 下推到查询层并返回 nextCursor', async () => {
    context.prismaService.storeMembershipProfile.findMany.mockResolvedValue([
      { storeId: 18 },
    ]);
    context.prismaService.storeMembershipPointsLog.findMany.mockResolvedValue([
      {
        id: 21,
        storeId: 18,
        source: 'purchase_bonus',
        changeType: 'increase',
        changeAmount: 100,
        description: '购买会员赠送积分',
        expireAt: new Date('2027-01-01T00:00:00.000Z'),
        createdAt: new Date('2026-05-21T10:00:00.000Z'),
        store: {
          name: '纯利宝南山店',
          contactPhone: '13619654020',
          owner: {
            email: 'phone_13619654020@purelyprofit.local',
            name: null,
            realName: '张三',
            avatar: null,
            lastActiveAt: null,
          },
        },
      },
      {
        id: 20,
        storeId: 18,
        source: 'expire',
        changeType: 'decrease',
        changeAmount: 30,
        description: '积分过期扣减',
        expireAt: null,
        createdAt: new Date('2026-05-20T10:00:00.000Z'),
        store: {
          name: '纯利宝南山店',
          contactPhone: '13619654020',
          owner: {
            email: 'phone_13619654020@purelyprofit.local',
            name: null,
            realName: '张三',
            avatar: null,
            lastActiveAt: null,
          },
        },
      },
    ]);

    context.prismaService.storeMembershipPointsLog.groupBy.mockResolvedValue([
      { source: 'purchase_bonus', _count: { _all: 9 } },
      { source: 'admin_adjust', _count: { _all: 2 } },
    ]);
    context.prismaService.storeMembershipPointsLog.count.mockResolvedValueOnce(
      4,
    );

    const result = await context.service.listAdminPointsLogs(context.user, {
      cursor: '1747821600000_99',
      limit: 1,
    });

    expect(
      context.prismaService.storeMembershipPointsLog.findMany,
    ).toHaveBeenCalledWith({
      where: {
        storeId: { in: [18] },
        // 游标与其他条件统一走 AND 组合，避免平铺的 OR 被相互覆盖
        AND: [
          {
            OR: [
              { createdAt: { lt: new Date('2025-05-21T10:00:00.000Z') } },
              {
                createdAt: new Date('2025-05-21T10:00:00.000Z'),
                id: { lt: 99 },
              },
            ],
          },
        ],
      },
      select: {
        id: true,
        storeId: true,
        source: true,
        changeType: true,
        changeAmount: true,
        description: true,
        expireAt: true,
        createdAt: true,
        store: {
          select: {
            name: true,
            contactPhone: true,
            owner: {
              select: {
                avatar: true,
                email: true,
                name: true,
                realName: true,
                wechatPhone: true,
              },
            },
          },
        },
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: 2,
    });
    expect(result).toEqual({
      items: [
        {
          id: '21',
          userId: '18',
          userName: '张三',
          userPhone: '13619654020',
          avatarUrl: undefined,
          amount: 100,
          type: 'earn',
          source: 'purchase_bonus',
          description: '购买会员赠送积分',
          createdAt: new Date('2026-05-21T10:00:00.000Z').getTime(),
          expireAt: new Date('2027-01-01T00:00:00.000Z').getTime(),
        },
      ],
      hasMore: true,
      nextCursor: `${new Date('2026-05-21T10:00:00.000Z').getTime()}_21`,
      // 统计吃「同筛选、不含游标」的完整结果集：本页只切出 1 条，概览仍是全量口径
      stats: {
        totalRecords: 11,
        adminAdjustCount: 2,
        todayChangeCount: 4,
      },
    });
    // 统计查询不带游标，否则概览会随翻页越数越少；
    // 管理员调整条数由 groupBy 结果派生，不再单独 count。
    expect(
      context.prismaService.storeMembershipPointsLog.groupBy,
    ).toHaveBeenCalledWith({
      by: ['source'],
      where: { storeId: { in: [18] } },
      _count: { _all: true },
    });
    expect(
      context.prismaService.storeMembershipPointsLog.count,
    ).toHaveBeenNthCalledWith(1, {
      where: { storeId: { in: [18] }, createdAt: { gte: expect.any(Date) } },
    });
  });

  it('listAdminPointsLogs 把 pointsTab 与 keyword 下推到查询层', async () => {
    context.prismaService.storeMembershipProfile.findMany.mockResolvedValue([
      { storeId: 18 },
    ]);
    context.prismaService.storeMembershipPointsLog.findMany.mockResolvedValue(
      [],
    );

    await context.service.listAdminPointsLogs(context.user, {
      pointsTab: 'earn',
      keyword: '张三',
      limit: 20,
    });

    expect(
      context.prismaService.storeMembershipPointsLog.findMany,
    ).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          storeId: { in: [18] },
          AND: [
            {
              source: { notIn: ['admin_adjust', 'expire'] },
              changeType: 'increase',
            },
            {
              OR: [
                { description: { contains: '张三' } },
                { store: { name: { contains: '张三' } } },
                { store: { contactPhone: { contains: '张三' } } },
                { store: { owner: { realName: { contains: '张三' } } } },
                { store: { owner: { name: { contains: '张三' } } } },
                { store: { owner: { wechatPhone: { contains: '张三' } } } },
                { store: { owner: { email: { contains: '张三' } } } },
              ],
            },
          ],
        },
        take: 21,
      }),
    );
  });

  it('listAdminPointsLogs 的获得 / 消耗边界与 type 推导一致，过期记录不丢', async () => {
    context.prismaService.storeMembershipProfile.findMany.mockResolvedValue([
      { storeId: 18 },
    ]);
    context.prismaService.storeMembershipPointsLog.findMany.mockResolvedValue(
      [],
    );

    await context.service.listAdminPointsLogs(context.user, {
      pointsTab: 'earn',
    });
    // type = source!=='expire' && increase 才算 earn，过期必须留在 spend 侧
    expect(
      context.prismaService.storeMembershipPointsLog.findMany,
    ).toHaveBeenLastCalledWith(
      expect.objectContaining({
        where: {
          storeId: { in: [18] },
          AND: [
            {
              source: { notIn: ['admin_adjust', 'expire'] },
              changeType: 'increase',
            },
          ],
        },
      }),
    );

    await context.service.listAdminPointsLogs(context.user, {
      pointsTab: 'spend',
    });
    expect(
      context.prismaService.storeMembershipPointsLog.findMany,
    ).toHaveBeenLastCalledWith(
      expect.objectContaining({
        where: {
          storeId: { in: [18] },
          AND: [
            {
              source: { not: 'admin_adjust' },
              OR: [{ source: 'expire' }, { changeType: 'decrease' }],
            },
          ],
        },
      }),
    );

    await context.service.listAdminPointsLogs(context.user, {
      pointsTab: 'admin',
    });
    expect(
      context.prismaService.storeMembershipPointsLog.findMany,
    ).toHaveBeenLastCalledWith(
      expect.objectContaining({
        where: {
          storeId: { in: [18] },
          AND: [{ source: 'admin_adjust' }],
        },
      }),
    );
  });

  it('listAdminBeanLogs 将 cursor 下推到查询层并返回 nextCursor', async () => {
    context.prismaService.storeMembershipProfile.findMany.mockResolvedValue([
      { storeId: 18 },
    ]);
    context.prismaService.storePartnerBeanLog.findMany.mockResolvedValue([
      {
        id: 11,
        storeId: 18,
        source: 'promo_reward',
        changeAmount: 10,
        description: '推广奖励',
        relatedPromoRecordId: 101,
        relatedUser: '138****0001',
        createdAt: new Date('2026-05-21T10:00:00.000Z'),
        store: {
          name: '纯利宝南山店',
          contactPhone: '13619654020',
          owner: {
            email: 'phone_13619654020@purelyprofit.local',
            name: null,
            realName: '张三',
            avatar: null,
            lastActiveAt: null,
          },
        },
      },
      {
        id: 10,
        storeId: 18,
        source: 'withdrawal',
        changeAmount: -4,
        description: '提现扣减',
        relatedPromoRecordId: null,
        relatedUser: null,
        createdAt: new Date('2026-05-20T10:00:00.000Z'),
        store: {
          name: '纯利宝南山店',
          contactPhone: '13619654020',
          owner: {
            email: 'phone_13619654020@purelyprofit.local',
            name: null,
            realName: '张三',
            avatar: null,
            lastActiveAt: null,
          },
        },
      },
    ]);

    context.prismaService.storePartnerBeanLog.groupBy.mockResolvedValue([
      { source: 'promo_reward', _count: { _all: 8 } },
      { source: 'withdrawal', _count: { _all: 3 } },
      { source: 'admin_adjust', _count: { _all: 2 } },
    ]);

    const result = await context.service.listAdminBeanLogs(context.user, {
      limit: 1,
    });

    expect(
      context.prismaService.storePartnerBeanLog.findMany,
    ).toHaveBeenCalledWith({
      where: {
        storeId: { in: [18] },
      },
      select: {
        id: true,
        storeId: true,
        source: true,
        changeAmount: true,
        description: true,
        relatedPromoRecordId: true,
        relatedUser: true,
        createdAt: true,
        store: {
          select: {
            name: true,
            contactPhone: true,
            owner: {
              select: {
                avatar: true,
                email: true,
                name: true,
                realName: true,
                wechatPhone: true,
              },
            },
          },
        },
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: 2,
    });
    expect(result).toEqual({
      items: [
        {
          id: '11',
          userId: '18',
          userName: '张三',
          userPhone: '13619654020',
          avatarUrl: undefined,
          amount: 10,
          type: 'earn',
          source: 'promo_reward',
          description: '推广奖励',
          relatedPromoId: '101',
          relatedUser: '138****0001',
          createdAt: new Date('2026-05-21T10:00:00.000Z').getTime(),
        },
      ],
      hasMore: true,
      nextCursor: `${new Date('2026-05-21T10:00:00.000Z').getTime()}_11`,
      // 统计来自 groupBy 的完整结果集：即使本页只切出 1 条，概览仍是全量口径
      stats: {
        totalRecords: 13,
        adminAdjustCount: 2,
        withdrawCount: 3,
        promoRewardCount: 8,
      },
    });
  });

  it('listAdminBeanLogs 把 beanTab 与 keyword 下推到查询层', async () => {
    context.prismaService.storeMembershipProfile.findMany.mockResolvedValue([
      { storeId: 18 },
    ]);
    context.prismaService.storePartnerBeanLog.findMany.mockResolvedValue([]);
    context.prismaService.storePartnerBeanLog.groupBy.mockResolvedValue([]);

    await context.service.listAdminBeanLogs(context.user, {
      beanTab: 'earn',
      keyword: '张三',
      limit: 20,
    });

    expect(
      context.prismaService.storePartnerBeanLog.findMany,
    ).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          storeId: { in: [18] },
          AND: [
            {
              source: { notIn: ['admin_adjust', 'withdrawal'] },
              changeAmount: { gt: 0 },
            },
            {
              OR: [
                { description: { contains: '张三' } },
                { store: { name: { contains: '张三' } } },
                { store: { contactPhone: { contains: '张三' } } },
                { store: { owner: { realName: { contains: '张三' } } } },
                { store: { owner: { name: { contains: '张三' } } } },
                { store: { owner: { wechatPhone: { contains: '张三' } } } },
                { store: { owner: { email: { contains: '张三' } } } },
              ],
            },
          ],
        },
        take: 21,
      }),
    );
  });

  it('listAdminBeanLogs 的获得 / 消耗提现边界与 type 推导一致，0 金额流水不丢', async () => {
    context.prismaService.storeMembershipProfile.findMany.mockResolvedValue([
      { storeId: 18 },
    ]);
    context.prismaService.storePartnerBeanLog.findMany.mockResolvedValue([]);
    context.prismaService.storePartnerBeanLog.groupBy.mockResolvedValue([]);

    await context.service.listAdminBeanLogs(context.user, { beanTab: 'earn' });
    // type = amount > 0 才算 earn，0 必须留在 spend 侧
    expect(
      context.prismaService.storePartnerBeanLog.findMany,
    ).toHaveBeenLastCalledWith(
      expect.objectContaining({
        where: {
          storeId: { in: [18] },
          AND: [
            {
              source: { notIn: ['admin_adjust', 'withdrawal'] },
              changeAmount: { gt: 0 },
            },
          ],
        },
      }),
    );

    await context.service.listAdminBeanLogs(context.user, { beanTab: 'spend' });
    expect(
      context.prismaService.storePartnerBeanLog.findMany,
    ).toHaveBeenLastCalledWith(
      expect.objectContaining({
        where: {
          storeId: { in: [18] },
          AND: [
            {
              source: { not: 'admin_adjust' },
              OR: [{ source: 'withdrawal' }, { changeAmount: { lte: 0 } }],
            },
          ],
        },
      }),
    );
  });

  it('listAdminBeanLogs 的消耗/提现 Tab 与关键词条件都保留，不被 OR 互相覆盖', async () => {
    context.prismaService.storeMembershipProfile.findMany.mockResolvedValue([
      { storeId: 18 },
    ]);
    context.prismaService.storePartnerBeanLog.findMany.mockResolvedValue([]);
    context.prismaService.storePartnerBeanLog.groupBy.mockResolvedValue([]);

    await context.service.listAdminBeanLogs(context.user, {
      beanTab: 'spend',
      keyword: '提现',
      limit: 20,
    });

    expect(
      context.prismaService.storePartnerBeanLog.findMany,
    ).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          storeId: { in: [18] },
          AND: [
            {
              source: { not: 'admin_adjust' },
              OR: [{ source: 'withdrawal' }, { changeAmount: { lte: 0 } }],
            },
            {
              OR: [
                { description: { contains: '提现' } },
                { store: { name: { contains: '提现' } } },
                { store: { contactPhone: { contains: '提现' } } },
                { store: { owner: { realName: { contains: '提现' } } } },
                { store: { owner: { name: { contains: '提现' } } } },
                { store: { owner: { wechatPhone: { contains: '提现' } } } },
                { store: { owner: { email: { contains: '提现' } } } },
              ],
            },
          ],
        },
      }),
    );
  });

  it('listAdminPointsLogs cursor 非法时抛错', async () => {
    context.prismaService.storeMembershipProfile.findMany.mockResolvedValue([
      { storeId: 18 },
    ]);

    await expect(
      context.service.listAdminPointsLogs(context.user, {
        cursor: 'bad-cursor',
      }),
    ).rejects.toThrow('cursor 格式不合法');
  });

  /** 还原 $queryRaw 模板 SQL（内含 Prisma.sql 片段时取其 text）。 */
  const readSql = (call: unknown[]): string => {
    const [strings, ...values] = call as [TemplateStringsArray, ...unknown[]];
    return strings.reduce((acc, chunk, index) => {
      const value = values[index] as { text?: string } | undefined;
      const rendered =
        typeof value?.text === 'string'
          ? value.text
          : index < values.length
            ? '?'
            : '';
      return `${acc}${chunk}${rendered}`;
    }, '');
  };

  /** 递归收集模板及其嵌套 Prisma.sql 片段里的全部标量参数（按出现顺序）。 */
  const scalarParams = (call: unknown[]): unknown[] => {
    const out: unknown[] = [];
    const walk = (value: unknown): void => {
      if (Array.isArray(value)) {
        value.forEach(walk);
        return;
      }
      if (
        value &&
        typeof value === 'object' &&
        'values' in value &&
        Array.isArray((value as { values?: unknown[] }).values)
      ) {
        ((value as { values?: unknown[] }).values ?? []).forEach(walk);
        return;
      }
      if (
        value &&
        typeof value === 'object' &&
        'text' in value &&
        typeof (value as { text?: unknown }).text === 'string'
      ) {
        return;
      }
      out.push(value);
    };
    (call.slice(1) as unknown[]).forEach(walk);
    return out;
  };

  /** 递归收集模板及其嵌套 Prisma.sql 片段里的全部字符串参数。 */
  const collectStringParams = (call: unknown[]): string[] => {
    const out: string[] = [];
    const walk = (value: unknown): void => {
      if (typeof value === 'string') {
        out.push(value);
        return;
      }
      if (Array.isArray(value)) {
        value.forEach(walk);
        return;
      }
      if (value && typeof value === 'object' && 'values' in value) {
        ((value as { values?: unknown[] }).values ?? []).forEach(walk);
      }
    };
    (call.slice(1) as unknown[]).forEach(walk);
    return out;
  };

  /** 一页会员行的最小完整形态（列名与 SQL 别名一致）。 */
  const buildMemberPageRow = (
    overrides: Record<string, unknown> = {},
  ): Record<string, unknown> => ({
    storeId: 18,
    storeName: '纯利宝南山店',
    contactPhone: null,
    createdAt: new Date('2026-05-01T00:00:00.000Z'),
    updatedAt: new Date('2026-05-21T00:00:00.000Z'),
    ownerEmail: 'phone_13619654020@purelyprofit.local',
    ownerName: null,
    ownerRealName: '张三',
    ownerAvatar: null,
    ownerWechatPhone: null,
    ownerLastActiveAt: null,
    profileStoreId: 18,
    currentPlanId: 'quarterly',
    previousPlanId: null,
    startsAt: null,
    expiresAt: new Date('2027-11-09T02:22:50.155Z'),
    totalPoints: 2100,
    availablePoints: 2100,
    subAccountQuota: 0,
    pulseSubAccountQuota: 0,
    partnerId: null,
    partnerStatus: null,
    beanBalance: null,
    totalEarnedBeans: null,
    totalWithdrawnBeans: null,
    banReason: null,
    rechargeCount: 1,
    rechargedAmountFen: 9900,
    lastRechargedAt: new Date('2026-05-21T10:48:50.390Z'),
    ...overrides,
  });

  /** 会员详情合并快照行的最小完整形态（列名与 SQL 别名一致）。 */
  const buildMemberSnapshotRow = (
    overrides: Record<string, unknown> = {},
  ): Record<string, unknown> => ({
    storeId: 18,
    storeName: '纯利宝南山店',
    contactPhone: '13619654020',
    storeCreatedAt: new Date('2026-05-01T00:00:00.000Z'),
    storeUpdatedAt: new Date('2026-05-21T00:00:00.000Z'),
    storeDeletedAt: null,
    ownerEmail: 'phone_13619654020@purelyprofit.local',
    ownerName: null,
    ownerRealName: '张三',
    ownerAvatar: null,
    ownerWechatPhone: null,
    ownerLastActiveAt: null,
    profileCurrentPlanId: 'yearly',
    profilePreviousPlanId: null,
    profileStartsAt: null,
    profileExpiresAt: new Date('2027-11-09T02:22:50.155Z'),
    profileTotalPoints: 0,
    profileAvailablePoints: 0,
    profileSubAccountQuota: 0,
    profilePulseSubAccountQuota: null,
    banReason: null,
    rechargeCount: 0,
    rechargedAmountFen: 0,
    adminGrantCount: 0,
    partnerId: null,
    partnerStatus: null,
    partnerBeanBalance: null,
    partnerTotalEarnedBeans: null,
    partnerTotalWithdrawnBeans: null,
    ...overrides,
  });

  /**
   * 让 $queryRaw 按语句类型分流：分页 / 统计 / 总数。
   *
   * 页面查询不再包含 `COUNT(*) OVER ()` 窗口函数，总条数由独立的 COUNT 查询并发取回。
   * - 统计：SQL 含 `"activeCount"`
   * - 总数：SQL 含 `COUNT(*) AS total` 但不含 `"activeCount"`
   * - 分页行：其余 SQL
   */
  const mockMemberPageQueries = (
    pageRows: Array<Record<string, unknown>>,
    stats: Record<string, unknown> = {
      totalCount: BigInt(1),
      activeCount: BigInt(1),
      inactiveCount: BigInt(0),
      bannedCount: BigInt(0),
      partnerCount: BigInt(0),
    },
    countTotal: bigint | number = BigInt(1),
  ): void => {
    context.prismaService.$queryRaw.mockImplementation(
      (strings: TemplateStringsArray) => {
        const sql = strings.join('?');
        if (sql.includes('"activeCount"')) {
          return Promise.resolve([stats]);
        }
        if (
          sql.includes('COUNT(*)') &&
          sql.includes('AS total') &&
          !sql.includes('"activeCount"')
        ) {
          return Promise.resolve([{ total: countTotal }]);
        }
        // 分页行
        return Promise.resolve(pageRows);
      },
    );
  };

  it('listAdminMembers 将库内分页结果映射为 Pulse 会员列表', async () => {
    context.prismaService.storeMembershipProfile.findMany.mockResolvedValue([
      { storeId: 18 },
    ]);
    mockMemberPageQueries([buildMemberPageRow()]);

    const result = await context.service.listAdminMembers(context.user, {});

    expect(result.total).toBe(1);
    expect(result.page).toBe(1);
    expect(result.hasMore).toBe(false);
    expect(result.items[0]).toMatchObject({
      id: '18',
      name: '张三',
      phone: '13619654020',
      status: 'active',
      level: 'quarterly',
      availablePoints: 2100,
      totalRecharged: 9900,
    });
  });

  it('listAdminMembers 把分页与排序下推进 SQL（LIMIT / OFFSET）', async () => {
    context.prismaService.storeMembershipProfile.findMany.mockResolvedValue([
      { storeId: 18 },
    ]);
    mockMemberPageQueries([buildMemberPageRow()], undefined, BigInt(45));

    const result = await context.service.listAdminMembers(context.user, {
      page: 2,
      pageSize: 20,
    });

    const pageCall = context.prismaService.$queryRaw.mock.calls.find(
      (call: unknown[]) =>
        readSql(call).includes('LIMIT') &&
        !readSql(call).includes('"activeCount"') &&
        !readSql(call).includes('AS total'),
    ) as unknown[];
    const pageSql = readSql(pageCall);
    expect(pageSql).toContain('LIMIT');
    expect(pageSql).toContain('OFFSET');
    // page=2 / pageSize=20 → LIMIT 20 OFFSET 20
    expect(scalarParams(pageCall).slice(-2)).toEqual([20, 20]);
    expect(result.total).toBe(45);
    expect(result.hasMore).toBe(true);
  });

  it('listAdminMembers 统计走独立聚合，与分页无关', async () => {
    context.prismaService.storeMembershipProfile.findMany.mockResolvedValue([
      { storeId: 18 },
    ]);
    mockMemberPageQueries(
      [buildMemberPageRow()],
      {
        totalCount: BigInt(2),
        activeCount: BigInt(1),
        inactiveCount: BigInt(0),
        bannedCount: BigInt(1),
        partnerCount: BigInt(1),
      },
      BigInt(12),
    );

    const result = await context.service.listAdminMembers(context.user, {
      page: 2,
      pageSize: 2,
    });

    expect(result.stats).toEqual({
      totalCount: 2,
      activeCount: 1,
      inactiveCount: 0,
      bannedCount: 1,
      partnerCount: 1,
    });
    const statsCall = context.prismaService.$queryRaw.mock.calls.find(
      (call: unknown[]) => readSql(call).includes('"activeCount"'),
    ) as unknown[];
    // 统计 SQL 不带分页参数（LATERAL 里的 `LIMIT 1` 不算）
    expect(readSql(statsCall)).not.toContain('OFFSET');
  });

  it('listAdminMembers 将 keyword / level / status / expiry / partner 下推 SQL', async () => {
    context.prismaService.storeMembershipProfile.findMany.mockResolvedValue([
      { storeId: 18 },
    ]);
    mockMemberPageQueries([buildMemberPageRow()]);

    await context.service.listAdminMembers(context.user, {
      keyword: ' 张三 ',
      level: 'annual',
      status: 'banned',
      expiry: '1m',
      partner: true,
    });

    const pageCall = context.prismaService.$queryRaw.mock.calls.find(
      (call: unknown[]) =>
        readSql(call).includes('LIMIT') &&
        !readSql(call).includes('"activeCount"') &&
        !readSql(call).includes('AS total'),
    ) as unknown[];
    const pageSql = readSql(pageCall);

    expect(pageSql).toContain('LIKE'); // keyword 下推
    expect(pageSql).toContain("p.current_plan_id = 'yearly'"); // level=annual
    expect(pageSql).toContain('banned'); // status 走状态表达式
    expect(pageSql).toContain('p.expires_at <='); // expiry 阈值
    expect(pageSql).toContain('pt.id IS NOT NULL'); // partner 下推
    expect(collectStringParams(pageCall)).toContain('%张三%');
  });

  it('开发者无清单筛选时按测试门店排除，不拼门店 IN 列表', async () => {
    context.prismaService.storeMembershipProfile.findMany.mockResolvedValue([
      { storeId: 18 },
    ]);
    mockMemberPageQueries([buildMemberPageRow()]);

    await context.service.listAdminMembers(context.user, {});

    const pageCall = context.prismaService.$queryRaw.mock.calls.find(
      (call: unknown[]) =>
        readSql(call).includes('LIMIT') &&
        !readSql(call).includes('"activeCount"') &&
        !readSql(call).includes('AS total'),
    ) as unknown[];
    const pageSql = readSql(pageCall);
    expect(pageSql).toContain('u.email NOT IN');
    expect(pageSql).not.toContain('s.id IN');
  });

  it('普通商家只在自己的门店范围内查询', async () => {
    const memberUser = {
      ...context.user,
      pulseMode: 'normal' as const,
      isPulseDeveloper: false,
      currentMembership: {
        storeId: 18,
        subjectType: 'owner' as const,
        role: 'owner' as const,
        staffId: 88,
        linkedEmployeeId: null,
        subAccountId: null,
        subAccountRole: null,
        subAccountStatus: null,
        subAccountAssigned: false,
        canAccessHome: true,
        canUseHandover: true,
        permissions: ['*'],
        isActive: true,
      },
    };
    mockMemberPageQueries([buildMemberPageRow()]);

    await context.service.listAdminMembers(memberUser as never, {});

    const pageCall = context.prismaService.$queryRaw.mock.calls.find(
      (call: unknown[]) =>
        readSql(call).includes('LIMIT') &&
        !readSql(call).includes('"activeCount"') &&
        !readSql(call).includes('AS total'),
    ) as unknown[];
    const pageSql = readSql(pageCall);
    expect(pageSql).toContain('s.id IN');
    expect(pageSql).not.toContain('u.email NOT IN');
  });

  it('普通商家没有可见门店时直接返回空分页，不触达数据库', async () => {
    const memberUser = {
      ...context.user,
      pulseMode: 'normal' as const,
      isPulseDeveloper: false,
      currentMembership: null,
    };
    context.pulseStoreContextService.resolveTargetStore.mockResolvedValue({
      store: null,
      source: null,
    });

    const result = await context.service.listAdminMembers(
      memberUser as never,
      {},
    );

    expect(result.items).toEqual([]);
    expect(result.total).toBe(0);
    expect(result.stats).toEqual({
      totalCount: 0,
      activeCount: 0,
      inactiveCount: 0,
      bannedCount: 0,
      partnerCount: 0,
    });
    expect(context.prismaService.$queryRaw).not.toHaveBeenCalled();
  });

  it('页码越界时仍返回真实总数（items 为空）', async () => {
    context.prismaService.storeMembershipProfile.findMany.mockResolvedValue([
      { storeId: 18 },
    ]);
    mockMemberPageQueries([], undefined, BigInt(7));

    const result = await context.service.listAdminMembers(context.user, {
      page: 99,
      pageSize: 20,
    });

    expect(result.items).toEqual([]);
    expect(result.total).toBe(7);
    expect(result.hasMore).toBe(false);
  });

  it('setAdminMemberMembership 支持显式确认后设置为免费会员', async () => {
    const loggerWarnSpy = jest
      .spyOn(context.membershipMutationService['logger'], 'warn')
      .mockImplementation(() => undefined);
    jest
      .spyOn(
        context.mutationService as never,
        'assertAdminMemberMutationAccess' as never,
      )
      .mockResolvedValue(undefined as never);
    jest
      .spyOn(
        context.memberReadService as never,
        'findMembershipProfileByStoreId' as never,
      )
      .mockResolvedValue({
        currentPlanId: 'quarterly',
        expiresAt: new Date('2099-05-21T00:00:00.000Z'),
        totalPoints: 320,
        availablePoints: 260,
        subAccountQuota: 0,
      } as never);
    jest
      .spyOn(
        context.memberReadService as never,
        'buildAdminMemberDetail' as never,
      )
      .mockResolvedValue({
        id: '18',
        name: '张三',
        phone: '13619654020',
        avatarChar: '张',
        avatarColorIdx: 0,
        status: 'active',
        level: 'free',
        registeredAt: new Date('2026-05-01T00:00:00.000Z').getTime(),
        lastActiveAt: new Date('2026-05-21T00:00:00.000Z').getTime(),
        availablePoints: 260,
        totalPointsEarned: 320,
        beanBalance: 0,
        isPartner: false,
        totalRecharged: 0,
        rechargeCount: 0,
        invitedCount: 0,
        rechargeHistory: [],
        membershipExpiry: null,
      } as never);
    context.prismaService.store.findUnique.mockResolvedValue({
      id: 18,
      ownerId: 301,
      staffs: [],
    });
    context.prismaService.storePartner.findFirst.mockResolvedValue(null);

    const result = await context.service.setAdminMemberMembership(
      context.user,
      18,
      {
        level: 'free',
        confirmDowngradeToFree: true,
        actionSource: 'member-detail-membership-modal',
        auditContext: {
          requestId: 'req-001',
          userAgent: 'jest-agent',
          ip: '127.0.0.1',
        },
      },
    );

    expect(
      context.prismaService.storeMembershipProfile.upsert,
    ).toHaveBeenCalledWith({
      where: { storeId: 18 },
      create: {
        storeId: 18,
        currentPlanId: null,
        // 降级为免费时把原档位转存下来：currentPlanId 被清空后，续费页只能靠它
        // 判断原档位，否则AGES会员会丢掉 AGES 续费入口
        previousPlanId: 'quarterly',
        // 降级为免费也保留 startsAt，标记档案已被显式管理，防止订单重建逻辑恢复付费会员
        startsAt: expect.any(Date),
        expiresAt: null,
        totalPoints: 320,
        availablePoints: 260,
      },
      update: {
        currentPlanId: null,
        previousPlanId: 'quarterly',
        startsAt: expect.any(Date),
        expiresAt: null,
      },
    });
    expect(result.level).toBe('free');
    expect(result.membershipExpiry).toBeNull();
    expect(
      context.cacheInvalidatorService.invalidatePulseDashboardHome,
    ).toHaveBeenCalledTimes(1);
    expect(loggerWarnSpy).toHaveBeenCalledWith(
      expect.stringContaining('pulse_admin_membership_level_mutation'),
    );
    expect(loggerWarnSpy).toHaveBeenCalledWith(
      expect.stringContaining('member-detail-membership-modal'),
    );
  });

  it('setAdminMemberMembership 未显式确认时拒绝把有效会员降级为免费会员', async () => {
    jest
      .spyOn(
        context.mutationService as never,
        'assertAdminMemberMutationAccess' as never,
      )
      .mockResolvedValue(undefined as never);
    jest
      .spyOn(
        context.memberReadService as never,
        'findMembershipProfileByStoreId' as never,
      )
      .mockResolvedValue({
        currentPlanId: 'monthly',
        expiresAt: new Date('2099-05-21T00:00:00.000Z'),
        totalPoints: 120,
        availablePoints: 80,
        subAccountQuota: 0,
      } as never);
    context.prismaService.store.findUnique.mockResolvedValue({ id: 18 });
    context.prismaService.storePartner.findFirst.mockResolvedValue(null);

    await expect(
      context.service.setAdminMemberMembership(context.user, 18, {
        level: 'free',
      }),
    ).rejects.toThrow('当前会员仍在有效期内，降级到免费会员需要显式确认');
    expect(
      context.prismaService.storeMembershipProfile.upsert,
    ).not.toHaveBeenCalled();
  });

  it('setAdminMemberMembership 设置为 lifetime 时按配置有效期落盘', async () => {
    const fixedNow = new Date('2026-05-23T00:00:00.000Z');
    const expectedExpiry = new Date(
      fixedNow.getTime() + 730 * 24 * 60 * 60 * 1000,
    );
    jest.useFakeTimers().setSystemTime(fixedNow);
    jest
      .spyOn(
        context.mutationService as never,
        'assertAdminMemberMutationAccess' as never,
      )
      .mockResolvedValue(undefined as never);
    jest
      .spyOn(
        context.memberReadService as never,
        'findMembershipProfileByStoreId' as never,
      )
      .mockResolvedValue({
        currentPlanId: null,
        expiresAt: null,
        totalPoints: 0,
        availablePoints: 0,
        subAccountQuota: 0,
      } as never);
    jest
      .spyOn(
        context.memberReadService as never,
        'buildAdminMemberDetail' as never,
      )
      .mockResolvedValue({
        id: '18',
        name: '张三',
        phone: '13619654020',
        avatarChar: '张',
        avatarColorIdx: 0,
        avatarUrl: '',
        status: 'active',
        level: 'lifetime',
        registeredAt: fixedNow.getTime(),
        lastActiveAt: fixedNow.getTime(),
        availablePoints: 0,
        totalPointsEarned: 0,
        beanBalance: 0,
        isPartner: false,
        totalRecharged: 0,
        rechargeCount: 0,
        invitedCount: 0,
        rechargeHistory: [],
        membershipExpiry: expectedExpiry.getTime(),
      } as never);
    context.prismaService.store.findUnique.mockResolvedValue({
      id: 18,
      ownerId: 301,
      staffs: [],
    });
    context.prismaService.storePartner.findFirst.mockResolvedValue(null);
    context.platformMembershipService.getPlanConfig.mockResolvedValue({
      id: 'lifetime',
      name: 'AGES会员',
      price: 39800,
      originalPrice: null,
      durationMonths: null,
      validDays: 730,
    });

    try {
      const result = await context.service.setAdminMemberMembership(
        context.user,
        18,
        {
          level: 'lifetime',
        },
      );

      expect(
        context.platformMembershipService.getPlanConfig,
      ).toHaveBeenCalledWith('lifetime');
      expect(
        context.prismaService.storeMembershipProfile.upsert,
      ).toHaveBeenCalledWith({
        where: { storeId: 18 },
        create: {
          storeId: 18,
          currentPlanId: 'lifetime',
          // 设置付费档位时清空原档位：currentPlanId 本身就是续费依据
          previousPlanId: null,
          startsAt: fixedNow,
          expiresAt: expectedExpiry,
          totalPoints: 0,
          availablePoints: 0,
        },
        update: {
          currentPlanId: 'lifetime',
          previousPlanId: null,
          startsAt: fixedNow,
          expiresAt: expectedExpiry,
        },
      });
      expect(result.level).toBe('lifetime');
      expect(result.membershipExpiry).toBe(expectedExpiry.getTime());
      expect(
        context.cacheInvalidatorService.invalidatePulseDashboardHome,
      ).toHaveBeenCalledTimes(1);
    } finally {
      jest.useRealTimers();
    }
  });

  /** 桩掉「设置会员等级」链路上与本组用例无关的读取与审计依赖 */
  const stubMembershipMutationDependencies = (): void => {
    jest
      .spyOn(
        context.mutationService as never,
        'assertAdminMemberMutationAccess' as never,
      )
      .mockResolvedValue(undefined as never);
    jest
      .spyOn(
        context.memberReadService as never,
        'findMembershipProfileByStoreId' as never,
      )
      .mockResolvedValue({
        currentPlanId: null,
        previousPlanId: null,
        startsAt: null,
        expiresAt: null,
        totalPoints: 0,
        availablePoints: 0,
        subAccountQuota: 0,
      } as never);
    jest
      .spyOn(
        context.memberReadService as never,
        'buildAdminMemberDetail' as never,
      )
      .mockResolvedValue({ id: '18', level: 'annual' } as never);
    context.prismaService.store.findUnique.mockResolvedValue({
      id: 18,
      ownerId: 301,
      staffs: [],
    });
    context.prismaService.storePartner.findFirst.mockResolvedValue(null);
  };

  it('setAdminMemberMembership 带成交价时按元转分写入成交价（source=admin）', async () => {
    stubMembershipMutationDependencies();

    await context.service.setAdminMemberMembership(context.user, 18, {
      level: 'annual',
      membershipExpiry: new Date('2027-05-21T00:00:00.000Z').getTime(),
      priceDisplay: '598',
    });

    // 管理端设置会员等级是一次显式成交，必须覆盖旧价（运营改价要立刻生效）
    expect(
      context.prismaService.storeMembershipLockedPrice.upsert,
    ).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { storeId_planId: { storeId: 18, planId: 'yearly' } },
        update: expect.objectContaining({
          price: 59800,
          source: 'admin',
        }),
      }),
    );
    expect(
      context.prismaService.storeMembershipLockedPrice.createMany,
    ).not.toHaveBeenCalled();
  });

  it('setAdminMemberMembership 带子账号加价与数量时一并写入成交价', async () => {
    stubMembershipMutationDependencies();

    await context.service.setAdminMemberMembership(context.user, 18, {
      level: 'annual',
      membershipExpiry: new Date('2027-05-21T00:00:00.000Z').getTime(),
      priceDisplay: '650',
      subAccountCount: 3,
      subAccountAmountDisplay: '150',
    });

    expect(
      context.prismaService.storeMembershipLockedPrice.upsert,
    ).toHaveBeenCalledWith(
      expect.objectContaining({
        update: expect.objectContaining({
          price: 65000,
          subAccountAmount: 15000,
          subAccountCount: 3,
        }),
      }),
    );
  });

  it('setAdminMemberMembership 不带子账号字段时不覆盖已录入的加价', async () => {
    stubMembershipMutationDependencies();

    await context.service.setAdminMemberMembership(context.user, 18, {
      level: 'annual',
      membershipExpiry: new Date('2027-05-21T00:00:00.000Z').getTime(),
      priceDisplay: '369',
    });

    const [upsertArgs] =
      context.prismaService.storeMembershipLockedPrice.upsert.mock.calls.at(
        -1,
      ) ?? [];
    const { update } = upsertArgs as { update: Record<string, unknown> };

    expect(update).not.toHaveProperty('subAccountAmount');
    expect(update).not.toHaveProperty('subAccountCount');
  });

  it('setAdminMemberMembership 未开通子账号功能时也要写入成交价', async () => {
    stubMembershipMutationDependencies();
    context.platformMembershipAccessService.getSubAccountBenefitSnapshot.mockResolvedValue(
      {
        level: 'yearly',
        eligible: true,
        quota: 0,
        quotaMax: 10,
        enabled: false,
        rawQuota: 0,
        featureOwned: false,
        previousLevel: 'yearly',
      },
    );

    await context.service.setAdminMemberMembership(context.user, 18, {
      level: 'annual',
      membershipExpiry: new Date('2027-05-21T00:00:00.000Z').getTime(),
      priceDisplay: '598',
    });

    // 运营谈下的价格必须留痕：否则这家店次年续费会被打回配置价，溢价直接蒸发。
    // 「是否开通子账号」只影响档位裁剪，不该决定要不要记录成交价。
    expect(
      context.prismaService.storeMembershipLockedPrice.upsert,
    ).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { storeId_planId: { storeId: 18, planId: 'yearly' } },
        update: expect.objectContaining({ price: 59800, source: 'admin' }),
      }),
    );
  });

  it('setAdminMemberMembership 未带成交价 / 成交价非法时不写入锁定价', async () => {
    stubMembershipMutationDependencies();
    const expireAt = new Date('2027-05-21T00:00:00.000Z').getTime();

    await context.service.setAdminMemberMembership(context.user, 18, {
      level: 'annual',
      membershipExpiry: expireAt,
    });
    await context.service.setAdminMemberMembership(context.user, 18, {
      level: 'annual',
      membershipExpiry: expireAt,
      priceDisplay: '0',
    });
    await context.service.setAdminMemberMembership(context.user, 18, {
      level: 'annual',
      membershipExpiry: expireAt,
      priceDisplay: 'abc',
    });

    expect(
      context.prismaService.storeMembershipLockedPrice.createMany,
    ).not.toHaveBeenCalled();
  });

  /** 桩出门店详情的读取依赖；ownerLastActiveAt 用于验证在线判定 */
  const stubMemberDetailStore = (
    ownerLastActiveAt: Date | null,
    storeOverrides: Record<string, unknown> = {},
  ): void => {
    context.prismaService.store.findUnique.mockResolvedValue({
      id: 18,
      name: '纯利宝南山店',
      contactPhone: '13619654020',
      createdAt: new Date('2026-05-01T00:00:00.000Z'),
      updatedAt: new Date('2026-05-21T00:00:00.000Z'),
      owner: {
        email: 'phone_13619654020@purelyprofit.local',
        name: null,
        realName: '张三',
        avatar: null,
        wechatPhone: null,
        lastActiveAt: ownerLastActiveAt,
      },
      ...storeOverrides,
    });
    context.prismaService.storeMembershipProfile.findUnique.mockResolvedValue({
      currentPlanId: 'yearly',
      expiresAt: new Date('2027-11-09T02:22:50.155Z'),
      totalPoints: 0,
      availablePoints: 0,
    });
    context.prismaService.storeMembershipPromoRecord.count.mockResolvedValue(0);
    context.prismaService.$queryRaw.mockResolvedValue([
      buildMemberSnapshotRow({
        ownerLastActiveAt,
        ...(storeOverrides as Record<string, unknown>),
      }),
    ]);
  };

  it('getAdminMemberDetail 最近 10 分钟内有鉴权请求时 isOnline=true', async () => {
    stubMemberDetailStore(new Date(Date.now() - 5 * 60 * 1000));
    context.prismaService.storeMembershipOrder.findMany.mockResolvedValue([]);

    const result = await context.service.getAdminMemberDetail(context.user, 18);

    expect(result.isOnline).toBe(true);
  });

  it('getAdminMemberDetail 离线账号 isOnline=false，且刚充过值不会误判为在线', async () => {
    // 关键反例：lastActiveAt 为空但最近有充值订单 —— 充值时间只用于「活跃」展示兜底，
    // 不能作为在线依据
    stubMemberDetailStore(null);
    const recentOrderAt = new Date(Date.now() - 60 * 1000);
    context.prismaService.storeMembershipOrder.findMany.mockResolvedValue([
      {
        id: 9,
        planId: 'yearly',
        planName: '年度会员',
        amount: 36900,
        // 商家端真实充值：「最近活跃」的展示兜底只认这一档
        paymentChannel: 'wechat',
        createdAt: recentOrderAt,
      },
    ]);

    const result = await context.service.getAdminMemberDetail(context.user, 18);

    expect(result.isOnline).toBe(false);
    // 展示用的「活跃」仍会兜底到最近充值时间，与在线状态解耦
    expect(result.lastActiveAt).toBe(recentOrderAt.getTime());
  });

  it('getAdminMemberDetail 三天前活跃的账号 isOnline=false', async () => {
    stubMemberDetailStore(new Date(Date.now() - 3 * 24 * 60 * 60 * 1000));
    context.prismaService.storeMembershipOrder.findMany.mockResolvedValue([]);

    const result = await context.service.getAdminMemberDetail(context.user, 18);

    expect(result.isOnline).toBe(false);
  });

  it('resetAdminMemberLockedPrices 清空门店锁定价并写审计日志', async () => {
    const loggerWarnSpy = jest
      .spyOn(context.membershipMutationService['logger'], 'warn')
      .mockImplementation(() => undefined);
    jest
      .spyOn(
        context.mutationService as never,
        'assertAdminMemberMutationAccess' as never,
      )
      .mockResolvedValue(undefined as never);
    jest
      .spyOn(
        context.memberReadService as never,
        'buildAdminMemberDetail' as never,
      )
      .mockResolvedValue({ id: '18', level: 'annual' } as never);
    context.prismaService.storeMembershipLockedPrice.deleteMany.mockResolvedValue(
      { count: 2 },
    );

    const result = await context.service.resetAdminMemberLockedPrices(
      context.user,
      18,
    );

    // 有议定价的行只作废成交分量并清掉子账号加价（保留运营议定的续费价），无议定价的整行删除
    expect(
      context.prismaService.storeMembershipLockedPrice.updateMany,
    ).toHaveBeenCalledWith({
      where: { storeId: 18, renewalPriceOverride: { not: null } },
      data: {
        dealLockedAt: null,
        subAccountAmount: null,
        subAccountCount: null,
      },
    });
    expect(
      context.prismaService.storeMembershipLockedPrice.deleteMany,
    ).toHaveBeenCalledWith({
      where: { storeId: 18, renewalPriceOverride: null },
    });
    expect(loggerWarnSpy).toHaveBeenCalledWith(
      expect.stringContaining('pulse_admin_membership_locked_price_reset'),
    );
    expect(result.id).toBe('18');
  });

  it('getAdminMemberDetail 返回平台会员详情', async () => {
    context.prismaService.store.findUnique.mockResolvedValue({
      id: 18,
      name: '纯利宝南山店',
      contactPhone: '13619654020',
      createdAt: new Date('2026-05-01T00:00:00.000Z'),
      updatedAt: new Date('2026-05-21T00:00:00.000Z'),
      owner: {
        email: 'phone_13619654020@purelyprofit.local',
        name: null,
        realName: '张三',
        avatar: null,
        lastActiveAt: null,
      },
    });
    context.prismaService.storeMembershipProfile.findUnique.mockResolvedValue({
      currentPlanId: 'yearly',
      expiresAt: new Date('2027-11-09T02:22:50.155Z'),
      totalPoints: 2100,
      availablePoints: 2100,
    });
    context.prismaService.storeMembershipOrder.findMany.mockResolvedValue([
      {
        id: 3,
        planId: 'quarterly',
        planName: '季度会员',
        amount: 9900,
        paymentChannel: 'wechat',
        createdAt: new Date('2026-05-21T10:48:50.390Z'),
      },
      {
        id: 1,
        planId: 'yearly',
        planName: '年度会员',
        amount: 36900,
        paymentChannel: 'wechat',
        createdAt: new Date('2026-05-18T02:22:50.168Z'),
      },
      {
        // 管理端设置会员等级：勾选计入收入
        id: 4,
        planId: 'yearly',
        planName: '年度会员',
        amount: 39800,
        paymentChannel: 'admin',
        createdAt: new Date('2026-05-22T10:00:00.000Z'),
      },
      {
        // 管理端设置会员等级：按赠送处理
        id: 5,
        planId: 'yearly',
        planName: '年度会员',
        amount: 0,
        paymentChannel: 'gift',
        createdAt: new Date('2026-05-23T10:00:00.000Z'),
      },
    ]);
    context.prismaService.storePartner.findFirst.mockResolvedValue({
      beanBalance: 12,
      status: 'approved',
      totalEarnedBeans: 12,
      totalWithdrawnBeans: 0,
    });
    context.prismaService.storeMembershipPromoRecord.count.mockResolvedValue(2);
    context.prismaService.storeMemberMetric.findUnique.mockResolvedValue({
      storeId: 18,
      rechargeCount: 2,
      rechargedAmountFen: 46800,
      lastRechargedAt: new Date('2026-05-21T10:48:50.390Z'),
      adminGrantCount: 2,
      totalRevenueFen: BigInt(0),
    });
    context.prismaService.storeMembershipLockedPrice.findMany.mockResolvedValue(
      [
        {
          planId: 'lifetime',
          price: 59800,
          // 尚未补录子账号加价：详情需下发 null，让运营在弹窗里看到补录入口
          subAccountAmount: null,
          subAccountCount: null,
          // 未议定续费价覆盖：按配置价续费
          renewalPriceOverride: null,
          source: 'admin',
          lockedAt: new Date('2026-05-20T00:00:00.000Z'),
        },
        {
          planId: 'yearly',
          price: 58800,
          subAccountAmount: 15000,
          subAccountCount: 3,
          // 议定价 298 已被配置价 398 涨过（取高者），定价基数按 398 走
          renewalPriceOverride: 29800,
          source: 'purchase',
          lockedAt: new Date('2026-05-21T00:00:00.000Z'),
        },
      ],
    );

    context.prismaService.$queryRaw.mockResolvedValue([
      buildMemberSnapshotRow({
        profileTotalPoints: 2100,
        profileAvailablePoints: 2100,
        rechargeCount: 2,
        rechargedAmountFen: 46800,
        adminGrantCount: 2,
        partnerId: 7,
        partnerStatus: 'approved',
        partnerBeanBalance: 12,
        partnerTotalEarnedBeans: 12,
        partnerTotalWithdrawnBeans: 0,
      }),
    ]);
    const result = await context.service.getAdminMemberDetail(context.user, 18);

    expect(result).toMatchObject({
      id: '18',
      name: '张三',
      phone: '13619654020',
      level: 'annual',
      isPartner: true,
      beanBalance: 12,
      invitedCount: 2,
      // 充值次数只统计商家端充值，不含后台设置
      rechargeCount: 2,
      // 累计充值只统计商家端充值 468；后台设置的 398 走营收看板与「设置记录」，
      // 不混进会员的充值口径
      totalRecharged: 46800,
      // 设置会员等级记录单独成组，不混进充值记录
      adminGrantCount: 2,
    });
    expect(result.rechargeHistory).toHaveLength(2);
    expect(result.adminGrantHistory).toHaveLength(2);
    // 勾选了「计入收入」的那次：显示金额
    expect(result.adminGrantHistory.find((item) => item.id === '4')).toEqual({
      id: '4',
      planName: '年度会员',
      amount: 39800,
      amountDisplay: '398',
      pointsAwarded: 0,
      channel: 'admin',
      createdAt: new Date('2026-05-22T10:00:00.000Z').getTime(),
    });
    // 未勾选（赠送）的那次：金额显示「赠送」
    expect(result.adminGrantHistory.find((item) => item.id === '5')).toEqual({
      id: '5',
      planName: '年度会员',
      amount: 0,
      amountDisplay: '赠送',
      pointsAwarded: 0,
      channel: 'gift',
      createdAt: new Date('2026-05-23T10:00:00.000Z').getTime(),
    });
    // 成交价快照：元 / 分双口径 + 来源 + 锁定时点 + 子账号加价补录状态
    expect(result.lockedPrices).toEqual([
      {
        planId: 'lifetime',
        price: 59800,
        priceDisplay: '598',
        // 未补录：下发 null，前端据此提示运营补录
        subAccountAmountDisplay: null,
        subAccountCount: null,
        renewalPriceDisplay: null,
        // 未议定覆盖：下发 null，前端据此展示「按配置价」
        renewalPriceOverrideDisplay: null,
        source: 'admin',
        lockedAt: new Date('2026-05-20T00:00:00.000Z').getTime(),
        isDealLocked: true,
      },
      {
        planId: 'yearly',
        price: 58800,
        priceDisplay: '588',
        subAccountAmountDisplay: '150',
        subAccountCount: 3,
        // 续费价 = max(配置价 39800, 议定价 29800) + 加价 15000 = 54800
        renewalPriceDisplay: '548',
        // 议定价原值照常下发（供运营回看当初谈了多少），只是当期不参与定价
        renewalPriceOverrideDisplay: '298',
        source: 'purchase',
        lockedAt: new Date('2026-05-21T00:00:00.000Z').getTime(),
        isDealLocked: true,
      },
    ]);
  });

  it('getAdminMemberDetail 未锁价时返回空数组（而不是字段缺失）', async () => {
    context.prismaService.store.findUnique.mockResolvedValue({
      id: 18,
      name: '纯利宝南山店',
      contactPhone: '13619654020',
      createdAt: new Date('2026-05-01T00:00:00.000Z'),
      updatedAt: new Date('2026-05-21T00:00:00.000Z'),
      owner: {
        email: 'phone_13619654020@purelyprofit.local',
        name: null,
        realName: '张三',
        avatar: null,
        lastActiveAt: null,
      },
    });
    context.prismaService.storeMembershipProfile.findUnique.mockResolvedValue({
      currentPlanId: 'monthly',
      expiresAt: new Date('2026-06-21T00:00:00.000Z'),
      totalPoints: 0,
      availablePoints: 0,
    });
    context.prismaService.storeMembershipPromoRecord.count.mockResolvedValue(0);
    context.prismaService.storeMembershipOrder.findMany.mockResolvedValue([]);
    context.prismaService.$queryRaw.mockResolvedValue([
      buildMemberSnapshotRow({
        profileCurrentPlanId: 'monthly',
        profileExpiresAt: new Date('2026-06-21T00:00:00.000Z'),
      }),
    ]);

    const result = await context.service.getAdminMemberDetail(context.user, 18);

    expect(result.lockedPrices).toEqual([]);
  });

  it('getAdminMemberDetail 返回调整续费记录：档位名 + 未议定 / 清除覆盖的 null 语义', async () => {
    context.prismaService.store.findUnique.mockResolvedValue({
      id: 18,
      name: '纯利宝南山店',
      contactPhone: '13619654020',
      createdAt: new Date('2026-05-01T00:00:00.000Z'),
      updatedAt: new Date('2026-05-21T00:00:00.000Z'),
      owner: {
        email: 'phone_13619654020@purelyprofit.local',
        name: null,
        realName: '张三',
        avatar: null,
        lastActiveAt: null,
      },
    });
    context.prismaService.storeMembershipProfile.findUnique.mockResolvedValue({
      currentPlanId: 'yearly',
      expiresAt: new Date('2027-11-09T02:22:50.155Z'),
      totalPoints: 0,
      availablePoints: 0,
    });
    context.prismaService.storeMembershipPromoRecord.count.mockResolvedValue(0);
    context.prismaService.storeMembershipOrder.findMany.mockResolvedValue([]);
    context.prismaService.$queryRaw.mockResolvedValue([
      buildMemberSnapshotRow(),
    ]);
    context.prismaService.storeMembershipPriceOverrideAudit.count.mockResolvedValue(
      2,
    );
    context.prismaService.storeMembershipPriceOverrideAudit.findMany.mockResolvedValueOnce(
      [
        {
          // 首次议价：oldPrice 为 null 表示此前未覆盖
          id: 7,
          planId: 'yearly',
          oldPrice: null,
          newPrice: 49800,
          operatorName: '李四',
          createdAt: new Date('2026-05-24T10:00:00.000Z'),
        },
        {
          // 清除覆盖：newPrice 为 null 表示回到配置价
          id: 6,
          planId: 'yearly',
          oldPrice: 49800,
          newPrice: null,
          operatorName: null,
          createdAt: new Date('2026-05-23T10:00:00.000Z'),
        },
      ],
    );

    const result = await context.service.getAdminMemberDetail(context.user, 18);

    expect(result.renewalPriceAdjustCount).toBe(2);
    expect(result.renewalPriceAdjustHistory).toEqual([
      {
        id: '7',
        planId: 'yearly',
        planName: '年度会员',
        oldPriceDisplay: null,
        newPriceDisplay: '498',
        operatorName: '李四',
        createdAt: new Date('2026-05-24T10:00:00.000Z').getTime(),
      },
      {
        id: '6',
        planId: 'yearly',
        planName: '年度会员',
        oldPriceDisplay: '498',
        newPriceDisplay: null,
        operatorName: null,
        createdAt: new Date('2026-05-23T10:00:00.000Z').getTime(),
      },
    ]);
    expect(
      context.prismaService.storeMembershipPriceOverrideAudit.findMany,
    ).toHaveBeenCalledWith(expect.objectContaining({ where: { storeId: 18 } }));
  });

  it('getAdminMemberDetail 返回子账号设置记录：额度变更 + 操作人 + 变更原因', async () => {
    context.prismaService.store.findUnique.mockResolvedValue({
      id: 18,
      name: '纯利宝南山店',
      contactPhone: '13619654020',
      createdAt: new Date('2026-05-01T00:00:00.000Z'),
      updatedAt: new Date('2026-05-21T00:00:00.000Z'),
      owner: {
        email: 'phone_13619654020@purelyprofit.local',
        name: null,
        realName: '张三',
        avatar: null,
        lastActiveAt: null,
      },
    });
    context.prismaService.storeMembershipProfile.findUnique.mockResolvedValue({
      currentPlanId: 'yearly',
      expiresAt: new Date('2027-11-09T02:22:50.155Z'),
      totalPoints: 0,
      availablePoints: 0,
    });
    context.prismaService.storeMembershipPromoRecord.count.mockResolvedValue(0);
    context.prismaService.storeMembershipOrder.findMany.mockResolvedValue([]);
    context.prismaService.$queryRaw.mockResolvedValue([
      buildMemberSnapshotRow(),
    ]);
    context.prismaService.storeSubAccountQuotaAudit.count.mockResolvedValue(2);
    context.prismaService.storeSubAccountQuotaAudit.findMany.mockResolvedValueOnce(
      [
        {
          id: 11,
          oldQuota: 2,
          newQuota: 5,
          operatorUserId: 9,
          reason: '门店扩张，新增收银员',
          createdAt: new Date('2026-05-26T10:00:00.000Z'),
        },
        {
          // 历史数据：没有操作人、没填原因
          id: 10,
          oldQuota: 0,
          newQuota: 2,
          operatorUserId: null,
          reason: null,
          createdAt: new Date('2026-05-25T10:00:00.000Z'),
        },
      ],
    );
    context.prismaService.user.findMany.mockResolvedValueOnce([
      { id: 9, name: null, realName: '王五' },
    ]);

    const result = await context.service.getAdminMemberDetail(context.user, 18);

    expect(result.subAccountQuotaRecordCount).toBe(2);
    expect(result.subAccountQuotaRecordHistory).toEqual([
      {
        id: '11',
        oldQuota: 2,
        newQuota: 5,
        operatorName: '王五',
        reason: '门店扩张，新增收银员',
        createdAt: new Date('2026-05-26T10:00:00.000Z').getTime(),
      },
      {
        id: '10',
        oldQuota: 0,
        newQuota: 2,
        operatorName: null,
        reason: null,
        createdAt: new Date('2026-05-25T10:00:00.000Z').getTime(),
      },
    ]);
    // 只为出现过的操作人补名字，空集合不该白查一次库
    expect(context.prismaService.user.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: { in: [9] } } }),
    );
  });

  it('getAdminMemberDetail 不返回开发者账号自身门店', async () => {
    context.prismaService.store.findUnique.mockResolvedValue({
      owner: {
        email: 'dev@example.com',
      },
    });

    await expect(
      context.service.getAdminMemberDetail(context.user, 101),
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  it('banAdminMember 封号时会主动踢下线门店所有用户', async () => {
    jest
      .spyOn(
        context.mutationService as never,
        'assertAdminMemberMutationAccess' as never,
      )
      .mockResolvedValue(undefined as never);
    jest
      .spyOn(
        context.memberReadService as never,
        'buildAdminMemberDetail' as never,
      )
      .mockResolvedValue({
        id: '18',
        name: '张三',
        phone: '13619654020',
        avatarChar: '张',
        avatarColorIdx: 0,
        avatarUrl: '',
        status: 'banned',
        level: 'annual',
        registeredAt: new Date('2026-05-01T00:00:00.000Z').getTime(),
        lastActiveAt: new Date('2026-05-21T00:00:00.000Z').getTime(),
        availablePoints: 0,
        totalPointsEarned: 0,
        beanBalance: 0,
        isPartner: false,
        totalRecharged: 0,
        rechargeCount: 0,
        invitedCount: 0,
        rechargeHistory: [],
        membershipExpiry: null,
      } as never);

    context.prismaService.store.findUnique.mockResolvedValue({
      ownerId: 301,
      staffs: [{ userId: 302 }],
    });
    // bumpTokenVersionBatch 使用 mgetJson 批量读取 token version
    context.redisService.mgetJson.mockResolvedValue(['0', '1']);
    // bumpTokenVersionBatch 使用 pipeline 批量设置 token version
    const mockPipeline = {
      set: jest.fn().mockReturnThis(),
      exec: jest.fn().mockResolvedValue(undefined),
    };
    context.redisService.getClient.mockReturnValue({
      pipeline: () => mockPipeline,
    });
    context.redisService.set.mockResolvedValue(undefined);

    await context.service.banAdminMember(context.user, 18, {
      reason: '违规操作',
    });

    // 封禁原因落库（Redis 不再是唯一来源，列表可按状态下推 SQL）
    expect(context.prismaService.pulseMemberState.upsert).toHaveBeenCalledWith({
      where: { storeId: 18 },
      create: {
        storeId: 18,
        banReason: '违规操作',
        bannedAt: expect.any(Date),
      },
      update: {
        banReason: '违规操作',
        bannedAt: expect.any(Date),
      },
    });
    // 封禁原因必须同步到鉴权链路读取的 Redis key：
    // 只写库不写缓存时 AuthBanGuardService 读不到原因，已封禁门店仍可登录
    expect(context.redisService.setJson).toHaveBeenCalledWith(
      'pulse:membership:admin:member:18:ban-reason',
      '违规操作',
      30 * 24 * 60 * 60,
    );
    // 验证 pipeline.set 被调用两次（userId 301 和 302）
    expect(mockPipeline.set).toHaveBeenCalledWith(
      'auth:token-version:301',
      '1',
      'EX',
      7 * 24 * 60 * 60,
    );
    expect(mockPipeline.set).toHaveBeenCalledWith(
      'auth:token-version:302',
      '2',
      'EX',
      7 * 24 * 60 * 60,
    );
    // 封禁必须吊销 refresh token 与会话，防止客户端静默续签重新上线
    expect(context.authSessionService.removeAllSessions).toHaveBeenCalledWith(
      301,
    );
    expect(context.authSessionService.removeAllSessions).toHaveBeenCalledWith(
      302,
    );
    // 同步清除鉴权链路缓存，避免缓存 TTL 内旧会员行放行
    expect(context.redisService.delByPattern).toHaveBeenCalledWith(
      'auth:membership-rows:301:*',
    );
    expect(context.redisService.del).toHaveBeenCalledWith(
      'auth:user-related-stores:301',
    );
  });

  it('unbanAdminMember 解封时同步清掉鉴权链路的封禁缓存', async () => {
    await context.statusMutationService.unbanAdminMember(18);

    expect(
      context.prismaService.pulseMemberState.updateMany,
    ).toHaveBeenCalledWith({
      where: { storeId: 18 },
      data: { banReason: null, bannedAt: null },
    });
    // 库已在上面清空，缓存必须同步删除，否则热路径会一直拒绝已解封门店
    expect(context.redisService.del).toHaveBeenCalledWith(
      'pulse:membership:admin:member:18:ban-reason',
    );
  });

  it('cancelAdminMember 注销时软删除并立即踢下线门店所有用户', async () => {
    const loggerWarnSpy = jest
      .spyOn(context.statusMutationService['logger'], 'warn')
      .mockImplementation(() => undefined);
    jest
      .spyOn(
        context.mutationService as never,
        'assertAdminMemberMutationAccess' as never,
      )
      .mockResolvedValue(undefined as never);
    jest
      .spyOn(
        context.memberReadService as never,
        'buildAdminMemberDetail' as never,
      )
      .mockResolvedValue({
        id: '18',
        name: '张三',
        phone: '13619654020',
        avatarChar: '张',
        avatarColorIdx: 0,
        avatarUrl: '',
        status: 'cancelled',
        level: 'free',
        registeredAt: new Date('2026-05-01T00:00:00.000Z').getTime(),
        lastActiveAt: new Date('2026-05-21T00:00:00.000Z').getTime(),
        availablePoints: 0,
        totalPointsEarned: 0,
        beanBalance: 0,
        isPartner: false,
        totalRecharged: 0,
        rechargeCount: 0,
        invitedCount: 0,
        rechargeHistory: [],
        membershipExpiry: null,
      } as never);
    context.prismaService.store.update.mockResolvedValue({});
    context.prismaService.store.findUnique.mockResolvedValue({
      ownerId: 301,
      staffs: [{ userId: 302 }],
    });
    // owner 无其他在营门店 → 释放登录身份
    context.prismaService.store.count.mockResolvedValue(0);
    context.prismaService.staff.updateMany.mockResolvedValue({ count: 2 });
    context.prismaService.user.update.mockResolvedValue({});
    context.redisService.mgetJson.mockResolvedValue(['0', '1']);
    const mockPipeline = {
      set: jest.fn().mockReturnThis(),
      exec: jest.fn().mockResolvedValue(undefined),
    };
    context.redisService.getClient.mockReturnValue({
      pipeline: () => mockPipeline,
    });

    await context.service.cancelAdminMember(context.user, 18);

    expect(context.prismaService.store.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 18 },
        data: expect.objectContaining({ deletedAt: expect.any(Date) }),
      }),
    );
    // 注销后释放登录身份：员工行停用且 email/phone/login_account 改写为占位值，
    // 绕过单账号单门店唯一索引与触发器，owner 唯一登录邮箱改写后手机号可重新注册
    const rawUpdate = context.prismaService.$executeRaw.mock.calls[0]?.[0];
    expect(rawUpdate).toBeDefined();
    expect(String(rawUpdate.text ?? rawUpdate)).toContain('UPDATE "staffs"');
    expect(context.prismaService.user.update).toHaveBeenCalledWith({
      where: { id: 301 },
      data: {
        email: expect.stringMatching(
          /^cancelled_u301_\d+@purelyprofit\.invalid$/,
        ),
        wechatPhone: null,
      },
    });
    expect(context.prismaService.user.update).toHaveBeenCalledWith({
      where: { id: 301 },
      data: {
        email: expect.stringMatching(
          /^cancelled_u301_\d+@purelyprofit\.invalid$/,
        ),
        wechatPhone: null,
      },
    });
    // 注销必须立即踢下线：bump token version + 吊销 refresh token 与会话
    expect(context.authSessionService.removeAllSessions).toHaveBeenCalledWith(
      301,
    );
    expect(context.authSessionService.removeAllSessions).toHaveBeenCalledWith(
      302,
    );
    expect(loggerWarnSpy).toHaveBeenCalledWith(
      expect.stringContaining('pulse_admin_member_cancel'),
    );
  });

  it('banAdminMember 缺少封号原因时抛出 BadRequestException', async () => {
    jest
      .spyOn(
        context.mutationService as never,
        'assertAdminMemberMutationAccess' as never,
      )
      .mockResolvedValue(undefined as never);

    await expect(
      context.service.banAdminMember(context.user, 18, {}),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(context.redisService.set).not.toHaveBeenCalled();
  });
});
