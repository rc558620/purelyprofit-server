// 购卡限购计数口径：排除已退款与已作废，已过期/已用尽仍计入
import { ClubCardContextService } from './club-card-context.service';

describe('ClubCardContextService.countOwnedCards', () => {
  it('查询条件排除 refunded 与 voided 两种状态', async () => {
    const count = jest.fn().mockResolvedValue(2);
    const tx = { memberCard: { count } };
    const service = Object.create(
      ClubCardContextService.prototype,
    ) as ClubCardContextService;

    await expect(
      service.countOwnedCards(tx as never, { customerId: 55, planId: 7 }),
    ).resolves.toBe(2);
    expect(count).toHaveBeenCalledWith({
      where: {
        customerId: 55,
        planId: 7,
        status: { notIn: ['refunded', 'voided'] },
      },
    });
  });
});
