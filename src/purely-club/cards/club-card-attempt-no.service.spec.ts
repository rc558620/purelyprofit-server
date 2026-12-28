// 购卡预下单尝试单号持久化台账测试（#2）
import {
  buildCardWechatOrderCandidates,
  ClubCardAttemptNoService,
} from './club-card-attempt-no.service';

const ORDER = { id: 900, orderNo: 'MC202612270001' };

const createHarness = (options?: {
  row?: { prepayAttemptNos: string[]; status: string } | null;
  cached?: string[];
}) => {
  const tx = {
    $queryRaw: jest.fn().mockResolvedValue([{ id: 900 }]),
    memberCardOrder: {
      findUnique: jest
        .fn()
        .mockResolvedValue(
          options && 'row' in options
            ? options.row
            : { prepayAttemptNos: [], status: 'unpaid' },
        ),
      update: jest.fn().mockResolvedValue({}),
    },
  };
  const prisma = {
    $transaction: jest
      .fn()
      .mockImplementation((cb: (client: unknown) => Promise<unknown>) =>
        cb(tx),
      ),
  };
  const prepayAttemptService = {
    listAttemptOrderNos: jest.fn().mockResolvedValue(options?.cached ?? []),
  };
  const service = new ClubCardAttemptNoService(
    prisma as never,
    prepayAttemptService as never,
  );
  return { service, prisma, tx, prepayAttemptService };
};

describe('ClubCardAttemptNoService', () => {
  it('分配序号综合库内持久化数组与迁移前 Redis 缓存，落库 push 后返回单号', async () => {
    const { service, tx } = createHarness({
      row: {
        prepayAttemptNos: [`${ORDER.orderNo}-P01`],
        status: 'unpaid',
      },
      cached: [`${ORDER.orderNo}-P02`],
    });

    await expect(service.reserveAttemptNo(ORDER)).resolves.toBe(
      `${ORDER.orderNo}-P03`,
    );
    expect(tx.memberCardOrder.update).toHaveBeenCalledWith({
      where: { id: 900 },
      data: { prepayAttemptNos: { push: `${ORDER.orderNo}-P03` } },
    });
  });

  it('Redis 过期或清空后仍按库内数组继续递增，不会从 01 重号', async () => {
    const { service } = createHarness({
      row: {
        prepayAttemptNos: [`${ORDER.orderNo}-P01`, `${ORDER.orderNo}-P02`],
        status: 'unpaid',
      },
      cached: [],
    });

    await expect(service.reserveAttemptNo(ORDER)).resolves.toBe(
      `${ORDER.orderNo}-P03`,
    );
  });

  it('非 unpaid 订单拒绝分配新尝试单号', async () => {
    const { service, tx } = createHarness({
      row: { prepayAttemptNos: [], status: 'closed' },
    });

    await expect(service.reserveAttemptNo(ORDER)).rejects.toThrow(
      '订单当前状态不可发起支付',
    );
    expect(tx.memberCardOrder.update).not.toHaveBeenCalled();
  });

  it('listAllAttemptOrderNos 合并库内与缓存、去重且不改写原数组', async () => {
    const persisted = [`${ORDER.orderNo}-P01`, `${ORDER.orderNo}-P02`];
    const { service } = createHarness({
      cached: [`${ORDER.orderNo}-P02`, `${ORDER.orderNo}-P03`],
    });

    await expect(
      service.listAllAttemptOrderNos({
        orderNo: ORDER.orderNo,
        prepayAttemptNos: persisted,
      }),
    ).resolves.toEqual([
      `${ORDER.orderNo}-P02`,
      `${ORDER.orderNo}-P01`,
      `${ORDER.orderNo}-P03`,
    ]);
    expect(persisted).toEqual([`${ORDER.orderNo}-P01`, `${ORDER.orderNo}-P02`]);
  });

  it('buildCardWechatOrderCandidates 核对截断后仍附基准单号，关单不截断', () => {
    const attempts = ['P1', 'P2', 'P3', 'P4', 'P5'];
    expect(buildCardWechatOrderCandidates(attempts, 'BASE', 4)).toEqual([
      'P1',
      'P2',
      'P3',
      'P4',
      'BASE',
    ]);
    expect(buildCardWechatOrderCandidates(attempts, 'BASE')).toEqual([
      ...attempts,
      'BASE',
    ]);
  });
});
