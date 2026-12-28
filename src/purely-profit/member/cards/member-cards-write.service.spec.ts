// 调次幂等：写成功但响应丢失后，同键重试必须在「当前余次校验」之前命中核对
import { ConflictException } from '@nestjs/common';
import type { MemberCard } from '@prisma/client';
import type { PrismaService } from '../../../prisma/prisma.service';
import type { AuthenticatedUser } from '../../auth/strategies/jwt.strategy';
import type { MarketingSharedService } from '../../marketing/marketing-shared.service';
import type { MemberCardDto } from './dto/member-card.response.dto';
import { MemberCardsWriteService } from './member-cards-write.service';
import type { MemberCardsService } from './member-cards.service';

/** 卡已有 3 次；一次「扣 3 次」落库后余次变 0，重试时余次已不够再扣 */
const card = {
  id: 11,
  storeId: 3,
  kind: 'times',
  status: 'active',
  remainTimes: 3,
  expiresAt: new Date('2099-01-01T00:00:00.000Z'),
} as MemberCard;

const cardDto = { id: 11, remainTimes: 0 } as unknown as MemberCardDto;

interface HarnessOptions {
  transaction?: jest.Mock;
  /** 幂等核对查到的 adjust 流水；null 表示不存在 */
  existingAudit?: { deltaTimes: number } | null;
  card?: MemberCard;
}

const createService = (options: HarnessOptions = {}) => {
  const {
    transaction = jest.fn().mockResolvedValue(2),
    existingAudit = null,
    card: cardOverride = card,
  } = options;

  const memberCardsService = {
    getCardOrThrow: jest.fn().mockResolvedValue(cardOverride),
    buildCardDtoById: jest.fn().mockResolvedValue(cardDto),
  };
  const shared = {
    ensureMarketingStoreAccess: jest.fn().mockResolvedValue(undefined),
  };
  const findFirst = jest.fn().mockResolvedValue(existingAudit);
  const prisma = {
    $transaction: transaction,
    memberCardTransaction: { findFirst },
  };

  return {
    service: new MemberCardsWriteService(
      prisma as unknown as PrismaService,
      shared as unknown as MarketingSharedService,
      memberCardsService as unknown as MemberCardsService,
    ),
    transaction,
    findFirst,
    memberCardsService,
  };
};

const user = {} as AuthenticatedUser;

describe('MemberCardsWriteService - 调次同键重试', () => {
  it('扣 3 次已落库后同键重试：返回成功，不再开事务、不再报余次不足', async () => {
    const harness = createService({ existingAudit: { deltaTimes: -3 } });

    await expect(
      harness.service.adjustTimes(user, 11, {
        delta: -3,
        remark: '核销扣 3 次',
        requestId: 'req-1',
      }),
    ).resolves.toEqual(cardDto);

    // 已确认原操作成功：绝不重复写库
    expect(harness.transaction).not.toHaveBeenCalled();
    expect(harness.findFirst).toHaveBeenCalledWith({
      where: { cardId: 11, changeType: 'adjust', requestId: 'req-1' },
      select: { deltaTimes: true },
    });
  });

  it('同键但 delta 不同：按请求键被复用处理，抛冲突', async () => {
    const harness = createService({ existingAudit: { deltaTimes: -3 } });

    await expect(
      harness.service.adjustTimes(user, 11, {
        delta: -1,
        remark: '另一次扣次',
        requestId: 'req-1',
      }),
    ).rejects.toThrow(ConflictException);
    expect(harness.transaction).not.toHaveBeenCalled();
  });

  it('无同键流水时按正常流程调次', async () => {
    const harness = createService({ existingAudit: null });

    await expect(
      harness.service.adjustTimes(user, 11, {
        delta: -3,
        remark: '核销扣 3 次',
        requestId: 'req-1',
      }),
    ).resolves.toEqual(cardDto);
    expect(harness.transaction).toHaveBeenCalledTimes(1);
  });

  it('未携带 requestId 时不做幂等核对，正常调次', async () => {
    const harness = createService({ existingAudit: null });

    await harness.service.adjustTimes(user, 11, {
      delta: 1,
      remark: '补 1 次',
    });

    expect(harness.findFirst).not.toHaveBeenCalled();
    expect(harness.transaction).toHaveBeenCalledTimes(1);
  });

  it('卡已作废时仍按原流水确认成功（原操作确实已生效）', async () => {
    const harness = createService({
      existingAudit: { deltaTimes: -3 },
      card: { ...card, status: 'voided', remainTimes: 0 } as MemberCard,
    });

    await expect(
      harness.service.adjustTimes(user, 11, {
        delta: -3,
        remark: '核销扣 3 次',
        requestId: 'req-1',
      }),
    ).resolves.toEqual(cardDto);
    expect(harness.transaction).not.toHaveBeenCalled();
  });
});

describe('MemberCardsWriteService - 调次并发双写兜底', () => {
  it('P2002 且存在同键同参数流水：按幂等返回', async () => {
    const harness = createService({
      transaction: jest.fn().mockRejectedValue({
        code: 'P2002',
        meta: { target: ['cardId', 'requestId'] },
      }),
      existingAudit: { deltaTimes: 1 },
    });

    await expect(
      harness.service.adjustTimes(user, 11, {
        delta: 1,
        remark: '补 1 次',
        requestId: 'req-1',
      }),
    ).resolves.toEqual(cardDto);
  });

  it('P2002 但无同键 adjust 流水（冲突来自其他用途的请求键）：原样抛错', async () => {
    const harness = createService({
      transaction: jest.fn().mockRejectedValue({ code: 'P2002' }),
      existingAudit: null,
    });

    await expect(
      harness.service.adjustTimes(user, 11, {
        delta: 1,
        remark: '补 1 次',
        requestId: 'req-1',
      }),
    ).rejects.toMatchObject({ code: 'P2002' });
  });

  /*
   * 并发重试的核心回归：首笔已扣完余次，本笔的条件更新命中 0 行，
   * applyTimesAdjustment 抛的是 ConflictException（不是 P2002）。
   * 只按 P2002 兜底会让操作员持续收到 409，无法确认原操作已成功。
   */
  it('条件更新冲突（余次已被首笔扣完）且存在同键同扣次流水：按幂等返回', async () => {
    const harness = createService({
      transaction: jest
        .fn()
        .mockRejectedValue(
          new ConflictException('会员卡状态已变更或剩余次数不足，请刷新后重试'),
        ),
      existingAudit: { deltaTimes: -3 },
    });

    await expect(
      harness.service.adjustTimes(user, 11, {
        delta: -3,
        remark: '核销扣 3 次',
        requestId: 'req-1',
      }),
    ).resolves.toEqual(cardDto);
  });

  it('条件更新冲突但无同键流水：原样抛出冲突', async () => {
    const harness = createService({
      transaction: jest
        .fn()
        .mockRejectedValue(
          new ConflictException('会员卡状态已变更或剩余次数不足，请刷新后重试'),
        ),
      existingAudit: null,
    });

    await expect(
      harness.service.adjustTimes(user, 11, {
        delta: -3,
        remark: '核销扣 3 次',
        requestId: 'req-1',
      }),
    ).rejects.toThrow('剩余次数不足');
  });

  it('条件更新冲突且流水扣次值不同：按请求键被复用处理，抛冲突', async () => {
    const harness = createService({
      transaction: jest
        .fn()
        .mockRejectedValue(
          new ConflictException('会员卡状态已变更或剩余次数不足'),
        ),
      existingAudit: { deltaTimes: -1 },
    });

    await expect(
      harness.service.adjustTimes(user, 11, {
        delta: -3,
        remark: '核销扣 3 次',
        requestId: 'req-1',
      }),
    ).rejects.toThrow('该请求键已用于另一次次数调整');
  });

  it('未携带 requestId 时不吞唯一约束异常', async () => {
    const harness = createService({
      transaction: jest.fn().mockRejectedValue({ code: 'P2002' }),
    });

    await expect(
      harness.service.adjustTimes(user, 11, { delta: 1, remark: '补 1 次' }),
    ).rejects.toMatchObject({ code: 'P2002' });
  });

  it('未携带 requestId 时不做幂等核对，冲突原样抛出', async () => {
    const harness = createService({
      transaction: jest
        .fn()
        .mockRejectedValue(new ConflictException('剩余次数不足')),
    });

    await expect(
      harness.service.adjustTimes(user, 11, {
        delta: -3,
        remark: '核销扣 3 次',
      }),
    ).rejects.toThrow('剩余次数不足');
    expect(harness.findFirst).not.toHaveBeenCalled();
  });

  it('普通业务异常原样抛出', async () => {
    const harness = createService({
      transaction: jest.fn().mockRejectedValue(new Error('lock timeout')),
    });

    await expect(
      harness.service.adjustTimes(user, 11, {
        delta: 1,
        remark: '补 1 次',
        requestId: 'req-2',
      }),
    ).rejects.toThrow('lock timeout');
  });
});

describe('MemberCardsWriteService - 过期次数卡禁止调次', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it.each(['active', 'exhausted'] as const)(
    'expiresAt 已过但 DB status 仍为 %s 时拒绝调次，不开事务',
    async (status) => {
      const harness = createService({
        card: {
          ...card,
          status,
          remainTimes: status === 'exhausted' ? 0 : 3,
          expiresAt: new Date('2020-01-01T00:00:00.000Z'),
        } as MemberCard,
      });

      await expect(
        harness.service.adjustTimes(user, 11, {
          delta: 1,
          remark: '补 1 次',
          requestId: 'req-expired',
        }),
      ).rejects.toBeInstanceOf(ConflictException);
      await expect(
        harness.service.adjustTimes(user, 11, {
          delta: 1,
          remark: '补 1 次',
          requestId: 'req-expired',
        }),
      ).rejects.toThrow('会员卡已过期，无法调整次数');
      expect(harness.transaction).not.toHaveBeenCalled();
    },
  );

  it('expiresAt 恰好等于当前时刻（<= now）也拒绝调次', async () => {
    const nowMs = 1_800_000_000_000;
    jest.spyOn(Date, 'now').mockReturnValue(nowMs);
    const harness = createService({
      card: { ...card, expiresAt: new Date(nowMs) } as MemberCard,
    });

    await expect(
      harness.service.adjustTimes(user, 11, { delta: 1, remark: '补 1 次' }),
    ).rejects.toThrow('会员卡已过期，无法调整次数');
    expect(harness.transaction).not.toHaveBeenCalled();
  });

  it('expiresAt 为 null（不设到期）时允许正常调次', async () => {
    const harness = createService({
      card: { ...card, expiresAt: null } as MemberCard,
    });

    await expect(
      harness.service.adjustTimes(user, 11, { delta: 1, remark: '补 1 次' }),
    ).resolves.toEqual(cardDto);
    expect(harness.transaction).toHaveBeenCalledTimes(1);
  });

  it('已过期卡命中同键幂等流水时仍按原成功结果返回，不重复写库', async () => {
    const harness = createService({
      card: {
        ...card,
        expiresAt: new Date('2020-01-01T00:00:00.000Z'),
      } as MemberCard,
      existingAudit: { deltaTimes: -3 },
    });

    await expect(
      harness.service.adjustTimes(user, 11, {
        delta: -3,
        remark: '核销扣 3 次',
        requestId: 'req-1',
      }),
    ).resolves.toEqual(cardDto);
    expect(harness.transaction).not.toHaveBeenCalled();
  });
});
