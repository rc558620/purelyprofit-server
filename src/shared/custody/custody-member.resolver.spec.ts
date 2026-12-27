// 客存会员解析单测：回归「同手机号多条档案 / 换绑手机号」下串到他人档案导致冒领客存的问题
import type { PrismaService } from '../../prisma/prisma.service';
import { resolveCustodyMemberId } from './custody-member.resolver';

const STORE_ID = 21;
const CURRENT_USER_ID = 42;
const PHONE = '13800138000';

const createPrismaMock = (
  impl: (args: { where: Record<string, unknown> }) => { id: number } | null,
) => {
  const findFirst = jest
    .fn()
    .mockImplementation((args) =>
      Promise.resolve(impl(args as { where: Record<string, unknown> })),
    );
  return {
    prisma: { member: { findFirst } } as unknown as PrismaService,
    findFirst,
  };
};

describe('resolveCustodyMemberId', () => {
  it('优先命中 clubUserId 权威锚点，即使存在同手机号无主档案也不串号', async () => {
    const { prisma, findFirst } = createPrismaMock(({ where }) => {
      if (where.clubUserId === CURRENT_USER_ID) return { id: 500 };
      if (where.clubUserId === null) return { id: 10 };
      return null;
    });

    const result = await resolveCustodyMemberId(prisma, STORE_ID, {
      clubUserId: CURRENT_USER_ID,
      phone: PHONE,
    });

    expect(result).toBe(500);
    expect(findFirst).toHaveBeenCalledTimes(1);
    expect(findFirst.mock.calls[0][0].where).toEqual(
      expect.objectContaining({
        storeId: STORE_ID,
        clubUserId: CURRENT_USER_ID,
        deletedAt: null,
        status: { not: 'banned' },
      }),
    );
  });

  it('锚点不存在时只认领 phone 相同且 clubUserId 为 null 的无主档案', async () => {
    const { prisma, findFirst } = createPrismaMock(({ where }) => {
      if (where.clubUserId === null && where.phone === PHONE) return { id: 10 };
      return null;
    });

    const result = await resolveCustodyMemberId(prisma, STORE_ID, {
      clubUserId: CURRENT_USER_ID,
      phone: PHONE,
    });

    expect(result).toBe(10);
    expect(findFirst).toHaveBeenCalledTimes(2);
    expect(findFirst.mock.calls[1][0].where).toEqual(
      expect.objectContaining({ phone: PHONE, clubUserId: null }),
    );
  });

  it('手机号属于他人已绑定档案时绝不认领（返回 null 而非串到他人 memberId）', async () => {
    // 同手机号唯一一条档案属于 clubUserId=999 的其他账号，锚点与无主查询都查不到
    const { prisma } = createPrismaMock(({ where }) => {
      if (where.clubUserId === 999) {
        return { id: 888 };
      }
      return null;
    });

    const result = await resolveCustodyMemberId(prisma, STORE_ID, {
      clubUserId: CURRENT_USER_ID,
      phone: PHONE,
    });

    expect(result).toBeNull();
  });

  it('未绑手机号（club_wechat 占位串）不做手机号兜底认领', async () => {
    const { prisma, findFirst } = createPrismaMock(() => null);

    const result = await resolveCustodyMemberId(prisma, STORE_ID, {
      clubUserId: CURRENT_USER_ID,
      phone: 'club_wechat:openid123456',
    });

    expect(result).toBeNull();
    expect(findFirst).toHaveBeenCalledTimes(1);
  });
});
