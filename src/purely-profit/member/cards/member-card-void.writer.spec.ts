// 门店作废会员卡事务：状态矩阵 / 占用冲突 / 幂等重放 / 原子性
import { ConflictException } from '@nestjs/common';
import type { MemberCard, Prisma } from '@prisma/client';
import { applyCardVoid, assertCardVoidable } from './member-card-void.writer';

const buildCard = (overrides: Partial<MemberCard> = {}): MemberCard =>
  ({
    id: 11,
    storeId: 3,
    status: 'active',
    orderId: 77,
    remainTimes: 5,
    ...overrides,
  }) as MemberCard;

interface TxMocks {
  $queryRaw: jest.Mock;
  memberCard: {
    findUnique: jest.Mock;
    updateMany: jest.Mock;
  };
  memberCardTransaction: {
    findFirst: jest.Mock;
    create: jest.Mock;
  };
  spaceSession: { findFirst: jest.Mock };
}

/** 默认「无占用」的事务替身：卡状态 active、无活动场次、无 pending 预扣 */
const buildTx = (patch: Partial<TxMocks> = {}): Prisma.TransactionClient => {
  const base: TxMocks = {
    $queryRaw: jest.fn().mockResolvedValue([{ id: 11 }]),
    memberCard: {
      findUnique: jest.fn().mockResolvedValue({
        status: 'active',
        orderId: 77,
        remainTimes: 5,
      }),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    memberCardTransaction: {
      findFirst: jest.fn().mockResolvedValue(null),
      create: jest.fn().mockResolvedValue({ id: 1 }),
    },
    spaceSession: { findFirst: jest.fn().mockResolvedValue(null) },
  };
  return { ...base, ...patch } as unknown as Prisma.TransactionClient;
};

const context = {
  reason: '顾客协商一致，门店已按线下流程另行补偿',
  operatorStaffId: 8,
  operatorName: '李四',
  requestId: 'req-void-1',
};

describe('assertCardVoidable - 事务外状态矩阵', () => {
  it.each(['active', 'expired', 'exhausted', 'frozen'] as const)(
    '%s 允许作废',
    (status) => {
      expect(() => assertCardVoidable(status)).not.toThrow();
    },
  );

  it('已作废卡禁止重复作废', () => {
    expect(() => assertCardVoidable('voided')).toThrow(ConflictException);
    expect(() => assertCardVoidable('voided')).toThrow('该会员卡已作废');
  });

  it('已退款卡禁止作废', () => {
    expect(() => assertCardVoidable('refunded')).toThrow('该会员卡已退款');
  });
});

describe('applyCardVoid - 成功路径与语义红线', () => {
  it('成功作废：卡置 voided + 写 void 审计流水', async () => {
    const tx = buildTx();
    const card = buildCard();

    await expect(applyCardVoid(tx, { card, ...context })).resolves.toBe(
      'voided',
    );

    expect(tx.memberCard.updateMany).toHaveBeenCalledWith({
      where: {
        id: 11,
        storeId: 3,
        status: { in: ['active', 'expired', 'exhausted', 'frozen'] },
      },
      data: { status: 'voided' },
    });
  });

  it('审计流水记录原因、操作人快照与关联订单，deltaTimes 恒为 0', async () => {
    const tx = buildTx();

    await applyCardVoid(tx, { card: buildCard(), ...context });

    expect(tx.memberCardTransaction.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        storeId: 3,
        cardId: 11,
        changeType: 'void',
        status: 'done',
        deltaTimes: 0,
        relatedOrderId: 77,
        operatorType: 'cashier',
        operatorStaffId: 8,
        operatorName: '李四',
        remark: context.reason,
        requestId: 'req-void-1',
      }),
    });
  });

  it('作废不改动 usedTimes / remainTimes，保留历史使用事实', async () => {
    const tx = buildTx();

    await applyCardVoid(tx, { card: buildCard(), ...context });

    const updateArg = (tx.memberCard.updateMany as jest.Mock).mock.calls[0][0];
    expect(Object.keys(updateArg.data)).toEqual(['status']);
  });

  it('作废不触碰售卡订单：事务内没有任何订单写入', async () => {
    const tx = buildTx() as unknown as Record<string, unknown>;

    await applyCardVoid(tx as unknown as Prisma.TransactionClient, {
      card: buildCard(),
      ...context,
    });

    expect(tx.memberCardOrder).toBeUndefined();
  });

  it('先加卡行排他锁再校验，串行化并发开台 / 结账', async () => {
    const tx = buildTx();

    await applyCardVoid(tx, { card: buildCard(), ...context });

    expect(tx.$queryRaw).toHaveBeenCalledTimes(1);
    const lockSql = (tx.$queryRaw as jest.Mock).mock.calls[0][0].join('');
    expect(lockSql).toContain('FOR UPDATE');
    expect(lockSql).toContain('member_cards');
  });
});

describe('applyCardVoid - 占用冲突', () => {
  it('存在未结账场次时拒绝作废', async () => {
    const tx = buildTx({
      spaceSession: { findFirst: jest.fn().mockResolvedValue({ id: 21 }) },
    });

    await expect(
      applyCardVoid(tx, { card: buildCard(), ...context }),
    ).rejects.toThrow('未结账的空间场次');
    expect(tx.memberCard.updateMany).not.toHaveBeenCalled();
  });

  it('存在未释放的 pending 预扣时拒绝作废', async () => {
    const tx = buildTx({
      memberCardTransaction: {
        findFirst: jest.fn().mockResolvedValue({ id: 5 }),
        create: jest.fn(),
      },
    });

    await expect(
      applyCardVoid(tx, { card: buildCard(), ...context }),
    ).rejects.toThrow('开台未结账的预扣占用');
    expect(tx.memberCard.updateMany).not.toHaveBeenCalled();
  });

  it('条件更新命中 0 行（并发抢占）时抛冲突且不写流水', async () => {
    const tx = buildTx({
      memberCard: {
        findUnique: jest.fn().mockResolvedValue({
          status: 'active',
          orderId: 77,
          remainTimes: 5,
        }),
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
      },
    });

    await expect(
      applyCardVoid(tx, { card: buildCard(), ...context }),
    ).rejects.toThrow('会员卡状态已变更');
    expect(tx.memberCardTransaction.create).not.toHaveBeenCalled();
  });
});

describe('applyCardVoid - 锁后状态复核与幂等', () => {
  it('锁后重读发现已退款：拒绝作废', async () => {
    const tx = buildTx({
      memberCard: {
        findUnique: jest.fn().mockResolvedValue({
          status: 'refunded',
          orderId: 77,
          remainTimes: 5,
        }),
        updateMany: jest.fn(),
      },
    });

    await expect(
      applyCardVoid(tx, { card: buildCard({ status: 'active' }), ...context }),
    ).rejects.toThrow('该会员卡已退款');
  });

  it('同一 requestId 重放：按幂等返回，不写第二条流水', async () => {
    const tx = buildTx({
      memberCard: {
        findUnique: jest.fn().mockResolvedValue({
          status: 'voided',
          orderId: 77,
          remainTimes: 5,
        }),
        updateMany: jest.fn(),
      },
      memberCardTransaction: {
        findFirst: jest.fn().mockResolvedValue({ id: 9 }),
        create: jest.fn(),
      },
    });

    await expect(
      applyCardVoid(tx, { card: buildCard(), ...context }),
    ).resolves.toBe('idempotent');
    expect(tx.memberCardTransaction.create).not.toHaveBeenCalled();
    expect(tx.memberCard.updateMany).not.toHaveBeenCalled();
  });

  it('不同 requestId 对已作废卡：按重复作废拒绝，不静默成功', async () => {
    const tx = buildTx({
      memberCard: {
        findUnique: jest.fn().mockResolvedValue({
          status: 'voided',
          orderId: 77,
          remainTimes: 5,
        }),
        updateMany: jest.fn(),
      },
      memberCardTransaction: {
        findFirst: jest.fn().mockResolvedValue(null),
        create: jest.fn(),
      },
    });

    await expect(
      applyCardVoid(tx, {
        card: buildCard(),
        ...context,
        requestId: 'req-other',
      }),
    ).rejects.toThrow('该会员卡已作废');
  });

  it('未携带 requestId 对已作废卡：按重复作废拒绝', async () => {
    const tx = buildTx({
      memberCard: {
        findUnique: jest.fn().mockResolvedValue({
          status: 'voided',
          orderId: 77,
          remainTimes: 5,
        }),
        updateMany: jest.fn(),
      },
    });

    await expect(
      applyCardVoid(tx, {
        card: buildCard(),
        ...context,
        requestId: null,
      }),
    ).rejects.toThrow('该会员卡已作废');
  });

  it('锁后重读发现卡已不存在：抛冲突而不是写入悬空流水', async () => {
    const tx = buildTx({
      memberCard: {
        findUnique: jest.fn().mockResolvedValue(null),
        updateMany: jest.fn(),
      },
    });

    await expect(
      applyCardVoid(tx, { card: buildCard(), ...context }),
    ).rejects.toThrow('会员卡不存在');
    expect(tx.memberCardTransaction.create).not.toHaveBeenCalled();
  });
});
