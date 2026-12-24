// 普通券转空间套餐保护回归：缺少历史计费配置的未履约旧券阻断原地转换
import { BadRequestException } from '@nestjs/common';
import { assertNoLegacyUnfulfilledVoucherOrders } from './marketing-products-space.helpers';

describe('marketing-products-space.helpers 普通券转套餐保护', () => {
  it('存在缺少计费快照的未履约普通券时拒绝转换，并排除已过期券', async () => {
    const count = jest.fn().mockResolvedValue(1);
    const db = { clubVoucherOrder: { count } };
    const now = new Date('2026-12-22T00:00:00.000Z');

    await expect(
      assertNoLegacyUnfulfilledVoucherOrders(db as never, 7, now),
    ).rejects.toThrow(BadRequestException);
    expect(count).toHaveBeenCalledWith({
      where: expect.objectContaining({
        productId: 7,
        usage: 'space',
        packageVersionId: null,
        billingModeSnapshot: null,
        AND: expect.arrayContaining([
          expect.objectContaining({
            OR: expect.arrayContaining([
              { expiresAt: null },
              { expiresAt: { gt: now } },
            ]),
          }),
        ]),
      }),
    });
  });

  it('没有缺少快照的未履约旧券时允许转换', async () => {
    const count = jest.fn().mockResolvedValue(0);
    const db = { clubVoucherOrder: { count } };

    await expect(
      assertNoLegacyUnfulfilledVoucherOrders(db as never, 7),
    ).resolves.toBeUndefined();
  });
});
