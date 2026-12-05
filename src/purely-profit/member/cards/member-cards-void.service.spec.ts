// 门店作废编排：权限 / 门店隔离 / 状态矩阵 / 幂等核对 / 事务回滚不得误报成功
import { ConflictException, NotFoundException } from '@nestjs/common';
import type { MemberCard } from '@prisma/client';
import type { PrismaService } from '../../../prisma/prisma.service';
import type { AuthenticatedUser } from '../../auth/strategies/jwt.strategy';
import type { MarketingSharedService } from '../../marketing/marketing-shared.service';
import type { MemberCardDto } from './dto/member-card.response.dto';
import { MemberCardsWriteService } from './member-cards-write.service';
import type { MemberCardsService } from './member-cards.service';

const voidedDto = { id: '11', status: 'voided' } as unknown as MemberCardDto;
const activeDto = { id: '11', status: 'active' } as unknown as MemberCardDto;

const buildCard = (overrides: Partial<MemberCard> = {}): MemberCard =>
  ({
    id: 11,
    storeId: 3,
    kind: 'times',
    status: 'active',
    remainTimes: 5,
    ...overrides,
  }) as MemberCard;

const dto = {
  reason: '顾客协商一致，门店已按线下流程另行补偿',
  requestId: 'req-void-1',
};

interface HarnessOptions {
  /** 事务外读到的卡快照（getCardOrThrow 返回值） */
  card?: MemberCard;
  /** 事务行为；默认成功 */
  transaction?: jest.Mock;
  /** 幂等核对时回读到的库内状态；默认 voided */
  persistedStatus?: string;
  /** 幂等核对时是否存在本请求的 void 流水；默认 true */
  hasVoidAudit?: boolean;
  /** 写后回读的 DTO；默认 voided */
  dto?: MemberCardDto;
}

interface Harness {
  service: MemberCardsWriteService;
  memberCardsService: {
    getCardOrThrow: jest.Mock;
    buildCardDtoById: jest.Mock;
  };
  shared: { ensureMarketingStoreAccess: jest.Mock };
  transaction: jest.Mock;
}

const createHarness = (options: HarnessOptions = {}): Harness => {
  const {
    card = buildCard(),
    transaction = jest.fn().mockResolvedValue('voided'),
    persistedStatus = 'voided',
    hasVoidAudit = true,
    dto: resolvedDto = voidedDto,
  } = options;

  const memberCardsService = {
    getCardOrThrow: jest.fn().mockResolvedValue(card),
    buildCardDtoById: jest.fn().mockResolvedValue(resolvedDto),
  };
  const shared = {
    ensureMarketingStoreAccess: jest.fn().mockResolvedValue(undefined),
  };
  const prisma = {
    $transaction: transaction,
    memberCard: {
      findUnique: jest.fn().mockResolvedValue({ status: persistedStatus }),
    },
    memberCardTransaction: {
      findFirst: jest.fn().mockResolvedValue(hasVoidAudit ? { id: 501 } : null),
    },
  };

  return {
    service: new MemberCardsWriteService(
      prisma as unknown as PrismaService,
      shared as unknown as MarketingSharedService,
      memberCardsService as unknown as MemberCardsService,
    ),
    memberCardsService,
    shared,
    transaction,
  };
};

const user = {
  name: '李四',
  currentMembership: { staffId: 8 },
} as unknown as AuthenticatedUser;

describe('MemberCardsWriteService.voidCard - 权限与门店隔离', () => {
  it('按卡自身 storeId 校验 member-card:void，不信任前端传参', async () => {
    const harness = createHarness();

    await harness.service.voidCard(user, 11, dto);

    expect(harness.shared.ensureMarketingStoreAccess).toHaveBeenCalledWith(
      user,
      3,
      'member-card:void',
    );
  });

  it('越权（无 member-card:void）时拒绝，且不开事务', async () => {
    const harness = createHarness();
    harness.shared.ensureMarketingStoreAccess.mockRejectedValue(
      new Error('权限不足'),
    );

    await expect(harness.service.voidCard(user, 11, dto)).rejects.toThrow(
      '权限不足',
    );
    expect(harness.transaction).not.toHaveBeenCalled();
  });

  it('卡不存在时抛 404，不开事务', async () => {
    const harness = createHarness();
    harness.memberCardsService.getCardOrThrow.mockRejectedValue(
      new NotFoundException('会员卡不存在'),
    );

    await expect(harness.service.voidCard(user, 999, dto)).rejects.toThrow(
      NotFoundException,
    );
    expect(harness.transaction).not.toHaveBeenCalled();
  });
});

describe('MemberCardsWriteService.voidCard - 状态矩阵', () => {
  it('已退款卡拒绝作废，且不开事务', async () => {
    const harness = createHarness({ card: buildCard({ status: 'refunded' }) });

    await expect(harness.service.voidCard(user, 11, dto)).rejects.toThrow(
      '该会员卡已退款',
    );
    expect(harness.transaction).not.toHaveBeenCalled();
  });

  it('已作废卡且键不匹配：拒绝重复作废，且不开事务', async () => {
    const harness = createHarness({
      card: buildCard({ status: 'voided' }),
      hasVoidAudit: false,
    });

    await expect(harness.service.voidCard(user, 11, dto)).rejects.toThrow(
      ConflictException,
    );
    expect(harness.transaction).not.toHaveBeenCalled();
  });

  it('已作废卡且未携带幂等键：拒绝重复作废', async () => {
    const harness = createHarness({
      card: buildCard({ status: 'voided' }),
      hasVoidAudit: false,
    });

    await expect(
      harness.service.voidCard(user, 11, { reason: dto.reason }),
    ).rejects.toThrow('该会员卡已作废');
  });
});

describe('MemberCardsWriteService.voidCard - 事务与幂等核对', () => {
  it('作废成功后回读最新卡返回', async () => {
    const harness = createHarness();

    await expect(harness.service.voidCard(user, 11, dto)).resolves.toEqual(
      voidedDto,
    );
    expect(harness.memberCardsService.buildCardDtoById).toHaveBeenCalledWith(
      11,
    );
  });

  it('流水写入失败时事务整体回滚，不返回成功', async () => {
    const harness = createHarness({
      transaction: jest.fn().mockRejectedValue(new Error('流水写入失败')),
    });

    await expect(harness.service.voidCard(user, 11, dto)).rejects.toThrow(
      '流水写入失败',
    );
    expect(harness.memberCardsService.buildCardDtoById).not.toHaveBeenCalled();
  });

  /*
   * P1 回归：事务已回滚（回读仍是 active）时接口绝不能返回成功——
   * 门店会据此线下转账，而卡还能继续开台核销。
   */
  it('事务成功但卡未真正置为 voided：不返回成功', async () => {
    const harness = createHarness({
      persistedStatus: 'active',
      dto: activeDto,
    });

    await expect(harness.service.voidCard(user, 11, dto)).rejects.toThrow(
      '作废未生效',
    );
  });

  /*
   * P1 回归：P2002 可能来自调次流水（两者共用 (cardId, requestId) 约束），
   * 也可能是事务内其他唯一约束失败并整体回滚。没有对应 void 流水就不能当成功。
   */
  it('P2002 来自调次流水（无对应 void 流水）时不吞异常', async () => {
    const harness = createHarness({
      transaction: jest.fn().mockRejectedValue({
        code: 'P2002',
        meta: { target: ['cardId', 'requestId'] },
      }),
      // 卡仍生效，且不存在本请求的 void 流水（冲突来自调次）
      persistedStatus: 'active',
      hasVoidAudit: false,
    });

    await expect(harness.service.voidCard(user, 11, dto)).rejects.toMatchObject(
      { code: 'P2002' },
    );
    expect(harness.memberCardsService.buildCardDtoById).not.toHaveBeenCalled();
  });

  it('P2002 且卡已作废但流水不存在时不吞异常', async () => {
    const harness = createHarness({
      transaction: jest.fn().mockRejectedValue({ code: 'P2002' }),
      persistedStatus: 'voided',
      hasVoidAudit: false,
    });

    await expect(harness.service.voidCard(user, 11, dto)).rejects.toMatchObject(
      { code: 'P2002' },
    );
  });

  it('P2002 且确认存在本请求的 void 流水：按幂等成功返回', async () => {
    const harness = createHarness({
      transaction: jest.fn().mockRejectedValue({ code: 'P2002' }),
      persistedStatus: 'voided',
      hasVoidAudit: true,
    });

    await expect(harness.service.voidCard(user, 11, dto)).resolves.toEqual(
      voidedDto,
    );
  });

  it('未携带 requestId 时不吞唯一约束异常', async () => {
    const harness = createHarness({
      transaction: jest.fn().mockRejectedValue({ code: 'P2002' }),
    });

    await expect(
      harness.service.voidCard(user, 11, { reason: dto.reason }),
    ).rejects.toMatchObject({ code: 'P2002' });
  });

  /*
   * P2 回归：写成功但响应丢失后，用同一个 requestId 重试必须返回原成功结果，
   * 不能被事务外的「已作废」快速判定拦成 409。
   */
  it('已作废且同一 requestId 重试：返回成功而不是 409', async () => {
    const harness = createHarness({
      card: buildCard({ status: 'voided' }),
      persistedStatus: 'voided',
      hasVoidAudit: true,
    });

    await expect(harness.service.voidCard(user, 11, dto)).resolves.toEqual(
      voidedDto,
    );
    // 幂等重放不再开事务，避免重复写流水
    expect(harness.transaction).not.toHaveBeenCalled();
  });

  it('占用冲突等业务异常原样抛出，不被幂等分支吞掉', async () => {
    const harness = createHarness({
      transaction: jest
        .fn()
        .mockRejectedValue(
          new ConflictException('该会员卡正在被未结账的空间场次使用'),
        ),
    });

    await expect(harness.service.voidCard(user, 11, dto)).rejects.toThrow(
      '未结账的空间场次',
    );
  });
});
