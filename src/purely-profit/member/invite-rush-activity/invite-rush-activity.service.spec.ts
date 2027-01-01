import { ForbiddenException } from '@nestjs/common';
import type { PrismaService } from '../../../prisma/prisma.service';
import type { AuthenticatedUser } from '../../auth/strategies/jwt.strategy';
import {
  INVITE_RUSH_END_AT_EXCLUSIVE_MS,
  INVITE_RUSH_END_AT_MS,
  INVITE_RUSH_MOCK_TOP3_ENABLED,
  INVITE_RUSH_START_AT_MS,
} from './invite-rush-activity.constants';
import { InviteRushActivityService } from './invite-rush-activity.service';

const buildUser = (storeId?: number): AuthenticatedUser =>
  ({
    id: 9001,
    currentMembership: storeId
      ? { storeId, staffId: 1, role: 'staff', permissions: [], isActive: true }
      : null,
  }) as unknown as AuthenticatedUser;

describe('InviteRushActivityService', () => {
  const mockGroupBy = jest.fn();
  const mockStoreFindMany = jest.fn();

  const prismaMock = {
    storeMembershipPromoRecord: { groupBy: mockGroupBy },
    store: { findMany: mockStoreFindMany },
  } as unknown as PrismaService;

  let service: InviteRushActivityService;

  beforeEach(() => {
    jest.clearAllMocks();
    service = new InviteRushActivityService(prismaMock);
    mockGroupBy.mockResolvedValue([
      { storeId: 10, _sum: { chargedAmount: 1_860_000 } },
      { storeId: 20, _sum: { chargedAmount: 1_520_000 } },
      { storeId: 30, _sum: { chargedAmount: null } },
      { storeId: 40, _sum: { chargedAmount: 258_000 } },
    ]);
    mockStoreFindMany.mockResolvedValue([
      { id: 10, name: '蜀香阁餐饮', contactName: '张志强' },
      { id: 20, name: '鲜果时光', contactName: '李建国' },
      { id: 30, name: '悦己美业', contactName: '周雅琴' },
      { id: 40, name: '示例餐饮门店', contactName: '陈思远' },
    ]);
  });

  it('按活动时间窗与 hasCharged 条件聚合，仅查未软删门店并返回脱敏榜单与我的名次', async () => {
    const result = await service.getRanking(buildUser(40), {});

    expect(mockGroupBy).toHaveBeenCalledWith({
      by: ['storeId'],
      where: {
        hasCharged: true,
        chargedAt: {
          gte: new Date(INVITE_RUSH_START_AT_MS),
          lt: new Date(INVITE_RUSH_END_AT_EXCLUSIVE_MS),
        },
        chargedAmount: { gt: 0 },
      },
      _sum: { chargedAmount: true },
    });

    const findManyArg = mockStoreFindMany.mock.calls[0][0] as {
      where: { deletedAt: null; id: { in: number[] } };
      select: Record<string, boolean>;
    };
    expect(findManyArg.where.deletedAt).toBeNull();
    expect(findManyArg.where.id.in.sort()).toEqual([10, 20, 30, 40]);
    expect(findManyArg.select).toEqual({
      id: true,
      name: true,
      contactName: true,
    });

    expect(result.period).toEqual({
      startAt: INVITE_RUSH_START_AT_MS,
      endAt: INVITE_RUSH_END_AT_MS,
      timezone: 'Asia/Shanghai',
    });
    if (INVITE_RUSH_MOCK_TOP3_ENABLED) {
      // 开关开启：前 3 名为 mock 账号，真实门店顺延且 myStats 同步重排
      expect(result.entries).toHaveLength(6);
      expect(result.entries[0]).toMatchObject({
        rank: 1,
        displayName: '云味坊餐饮·林*店',
        rechargeAmountFen: 2342300,
        rewardBeans: 3000,
      });
      expect(result.entries[3]).toMatchObject({
        id: 'store-10',
        rank: 4,
        rechargeAmountFen: 1860000,
      });
      expect(result.myStats.rank).toBe(6);
      return;
    }

    // 开关关闭：纯真实门店榜单
    expect(result.entries).toHaveLength(3);
    expect(result.entries[0]).toMatchObject({
      rank: 1,
      displayName: '蜀香阁餐饮·张*店',
      rechargeAmountFen: 1860000,
      rewardBeans: 3000,
    });
    expect(result.entries[2]).toMatchObject({
      rank: 3,
      displayName: '示例餐饮门店·陈*店',
      rechargeAmountFen: 258000,
      rewardBeans: 1000,
      isCurrentUser: true,
    });
    expect(result.myStats).toEqual({
      isListed: true,
      rank: 3,
      displayName: '示例餐饮门店·陈*店',
      rechargeAmountFen: 258000,
      rewardBeans: 1000,
    });
  });

  it('普通店员/子账号只要有 currentMembership.storeId 也可查询（无 owner 权限限制）', async () => {
    const result = await service.getRanking(buildUser(40), { limit: 1 });
    expect(result.entries).toHaveLength(1);
    expect(result.myStats.rank).toBe(INVITE_RUSH_MOCK_TOP3_ENABLED ? 6 : 3);
  });

  it('当前用户无绑定门店时抛出 ForbiddenException 且不查询数据库', async () => {
    await expect(service.getRanking(buildUser(), {})).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    expect(mockGroupBy).not.toHaveBeenCalled();
  });

  it('真实榜单为空时，按 mock 开关状态返回 mock 占位或空列表，且 myStats 未上榜', async () => {
    mockGroupBy.mockResolvedValue([]);
    mockStoreFindMany.mockResolvedValue([
      { id: 40, name: '示例餐饮门店', contactName: '陈思远' },
    ]);

    const result = await service.getRanking(buildUser(40), {});
    expect(result.entries.length).toBe(INVITE_RUSH_MOCK_TOP3_ENABLED ? 3 : 0);
    expect(result.myStats).toEqual({
      isListed: false,
      rank: 0,
      displayName: '示例餐饮门店·陈*店',
      rechargeAmountFen: 0,
    });
  });
});
