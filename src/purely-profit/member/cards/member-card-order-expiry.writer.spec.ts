// 售卡订单惰性关单：只关闭「过期且超过宽限期」的未支付订单
import {
  closeExpiredUnpaidOrders,
  MEMBER_CARD_ORDER_CLOSE_GRACE_MINUTES,
} from './member-card-order-expiry.writer';

const NOW = new Date('2026-12-04T12:00:00.000Z');
const MINUTE = 60_000;

const createClient = (count = 0) => {
  const updateMany = jest.fn().mockResolvedValue({ count });
  return {
    client: { memberCardOrder: { updateMany } } as never,
    updateMany,
  };
};

describe('closeExpiredUnpaidOrders - 关单口径', () => {
  it('只命中「过期后再过宽限期」的未支付订单', async () => {
    const { client, updateMany } = createClient();

    await closeExpiredUnpaidOrders(client, { storeId: 42, now: NOW });

    const arg = updateMany.mock.calls[0][0];
    expect(arg.where.status).toBe('unpaid');

    // cutoff = now - 宽限期；expiresAt 严格早于它才关单
    const expectedCutoff = new Date(
      NOW.getTime() - MEMBER_CARD_ORDER_CLOSE_GRACE_MINUTES * MINUTE,
    );
    expect(arg.where.expiresAt).toEqual({ lt: expectedCutoff });
    // 宽限期必须为正：刚过期就关单会把「支付回调未到但已扣款」的订单关掉
    expect(MEMBER_CARD_ORDER_CLOSE_GRACE_MINUTES).toBeGreaterThan(0);
  });

  it('状态置为 closed，不改动其它字段', async () => {
    const { client, updateMany } = createClient();

    await closeExpiredUnpaidOrders(client, { storeId: 42, now: NOW });

    expect(updateMany.mock.calls[0][0].data).toEqual({ status: 'closed' });
  });

  it('按门店关单时带上 storeId，避免跨店误伤', async () => {
    const { client, updateMany } = createClient();

    await closeExpiredUnpaidOrders(client, { storeId: 42, now: NOW });

    expect(updateMany.mock.calls[0][0].where.storeId).toBe(42);
    expect(updateMany.mock.calls[0][0].where.id).toBeUndefined();
  });

  it('按单笔订单关单时只带 id，不扩大范围', async () => {
    const { client, updateMany } = createClient();

    await closeExpiredUnpaidOrders(client, { orderId: 7, now: NOW });

    expect(updateMany.mock.calls[0][0].where.id).toBe(7);
    expect(updateMany.mock.calls[0][0].where.storeId).toBeUndefined();
  });

  it('返回真实影响行数，供调用方决定是否记账 / 重读', async () => {
    const { client } = createClient(3);

    await expect(
      closeExpiredUnpaidOrders(client, { storeId: 42, now: NOW }),
    ).resolves.toBe(3);
  });

  it('不指定任何范围时直接拒绝，避免误扫全表', async () => {
    const { client, updateMany } = createClient();

    await expect(
      closeExpiredUnpaidOrders(client, { now: NOW }),
    ).rejects.toThrow('必须指定 storeId 或 orderId');
    expect(updateMany).not.toHaveBeenCalled();
  });
});
