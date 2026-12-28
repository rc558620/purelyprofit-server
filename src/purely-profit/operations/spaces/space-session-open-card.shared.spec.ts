// 开台卡解析：作废卡必须被服务端拒绝，且与作废事务互斥（行锁）
import { BadRequestException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { resolveOpenSessionMemberCardSnapshot } from './space-session-open-card.shared';

const space = {
  storeId: 18,
  name: 'A05',
  type: { id: 3, name: '台球桌' },
} as unknown as Parameters<typeof resolveOpenSessionMemberCardSnapshot>[1];

const payload = {
  activeCardId: 36,
  customerId: 128,
} as unknown as Parameters<typeof resolveOpenSessionMemberCardSnapshot>[2];

const buildCard = (overrides: Record<string, unknown> = {}) => ({
  id: 36,
  storeId: 18,
  customerId: 128,
  cardNo: 'MC20260101',
  kind: 'times',
  status: 'active',
  startsAt: new Date('2026-01-01T00:00:00.000Z'),
  expiresAt: new Date('2027-01-01T00:00:00.000Z'),
  remainTimes: 5,
  plan: {
    perUseTimes: 1,
    usableSpaceTypes: [],
    usableWeekdays: [],
    maxGuestPerUse: null,
  },
  ...overrides,
});

describe('resolveOpenSessionMemberCardSnapshot - 作废卡与行锁', () => {
  it('未使用会员卡时不加锁、不校验', async () => {
    const tx = {
      $queryRaw: jest.fn(),
      memberCard: { findFirst: jest.fn() },
    } as unknown as Prisma.TransactionClient;

    const result = await resolveOpenSessionMemberCardSnapshot(tx, space, {
      activeCardId: undefined,
    } as unknown as Parameters<typeof resolveOpenSessionMemberCardSnapshot>[2]);

    expect(result).toBeNull();
    expect(tx.$queryRaw).not.toHaveBeenCalled();
  });

  it('使用会员卡时先对卡行加排他锁，串行化并发作废', async () => {
    const tx = {
      $queryRaw: jest.fn().mockResolvedValue([{ id: 36 }]),
      memberCard: { findFirst: jest.fn().mockResolvedValue(buildCard()) },
      spaceSession: { findFirst: jest.fn().mockResolvedValue(null) },
    } as unknown as Prisma.TransactionClient;

    await resolveOpenSessionMemberCardSnapshot(tx, space, payload);

    expect(tx.$queryRaw).toHaveBeenCalledTimes(1);
    const lockSql = (tx.$queryRaw as jest.Mock).mock.calls[0][0].join('');
    expect(lockSql).toContain('FOR UPDATE');
    expect(lockSql).toContain('member_cards');
  });

  it('时长卡开台同样加锁：时长卡不扣次，不加锁会被并发作废击穿', async () => {
    const tx = {
      $queryRaw: jest.fn().mockResolvedValue([{ id: 36 }]),
      memberCard: {
        findFirst: jest
          .fn()
          .mockResolvedValue(buildCard({ kind: 'monthly', remainTimes: null })),
      },
      spaceSession: { findFirst: jest.fn().mockResolvedValue(null) },
    } as unknown as Prisma.TransactionClient;

    const snapshot = await resolveOpenSessionMemberCardSnapshot(
      tx,
      space,
      payload,
    );

    expect(snapshot?.perUseTimes).toBe(0);
    expect(tx.$queryRaw).toHaveBeenCalledTimes(1);
  });

  it('作废卡拒绝开台（服务端最终保障，绕过前端旧缓存也会被拒）', async () => {
    const tx = {
      $queryRaw: jest.fn().mockResolvedValue([{ id: 36 }]),
      memberCard: {
        findFirst: jest.fn().mockResolvedValue(buildCard({ status: 'voided' })),
      },
      spaceSession: { findFirst: jest.fn().mockResolvedValue(null) },
    } as unknown as Prisma.TransactionClient;

    await expect(
      resolveOpenSessionMemberCardSnapshot(tx, space, payload),
    ).rejects.toThrow('该会员卡已作废，无法使用');
  });

  it('同一张卡已被其它未结账场次占用时拒绝再次开台（时长卡也不能一卡多开）', async () => {
    const tx = {
      $queryRaw: jest.fn().mockResolvedValue([{ id: 36 }]),
      memberCard: {
        findFirst: jest
          .fn()
          .mockResolvedValue(buildCard({ kind: 'monthly', remainTimes: null })),
      },
      spaceSession: { findFirst: jest.fn().mockResolvedValue({ id: 999 }) },
    } as unknown as Prisma.TransactionClient;

    await expect(
      resolveOpenSessionMemberCardSnapshot(tx, space, payload),
    ).rejects.toThrow('该会员卡正在其他未结账的空间场次使用');
    expect(tx.spaceSession.findFirst).toHaveBeenCalledWith({
      where: { activeCardId: 36, status: 'active' },
      select: { id: true },
    });
  });

  it('缺少会员信息时拒绝，不加锁', async () => {
    const tx = {
      $queryRaw: jest.fn(),
      memberCard: { findFirst: jest.fn() },
    } as unknown as Prisma.TransactionClient;

    await expect(
      resolveOpenSessionMemberCardSnapshot(tx, space, {
        activeCardId: 36,
        customerId: undefined,
      } as unknown as Parameters<
        typeof resolveOpenSessionMemberCardSnapshot
      >[2]),
    ).rejects.toThrow(BadRequestException);
    expect(tx.$queryRaw).not.toHaveBeenCalled();
  });
});
