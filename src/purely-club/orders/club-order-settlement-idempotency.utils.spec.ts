// 结算幂等：只认「消费流水订单号」唯一冲突，其它唯一约束冲突必须原样抛出
import { isConsumptionOrderNoDuplicate } from './club-order-settlement-idempotency.utils';

describe('isConsumptionOrderNoDuplicate', () => {
  const uniqueError = (target: unknown): Error =>
    Object.assign(new Error('Unique constraint failed'), {
      code: 'P2002',
      meta: { target },
    });

  it('字段数组指向 order_no 时认定为本单已结算', () => {
    expect(isConsumptionOrderNoDuplicate(uniqueError(['order_no']))).toBe(true);
  });

  it('约束名指向消费流水唯一索引时同样认定', () => {
    expect(
      isConsumptionOrderNoDuplicate(
        uniqueError('uq_marketing_consumptions_order_no'),
      ),
    ).toBe(true);
  });

  it('其它唯一约束冲突不得当成幂等命中（否则会整笔跳过结算）', () => {
    expect(isConsumptionOrderNoDuplicate(uniqueError(['voucher_code']))).toBe(
      false,
    );
    expect(isConsumptionOrderNoDuplicate(uniqueError(['user_id']))).toBe(false);
  });

  it('非唯一约束错误与空值一律不认定', () => {
    expect(isConsumptionOrderNoDuplicate(new Error('db down'))).toBe(false);
    expect(
      isConsumptionOrderNoDuplicate(
        Object.assign(new Error('timeout'), { code: 'P2024' }),
      ),
    ).toBe(false);
    expect(isConsumptionOrderNoDuplicate(null)).toBe(false);
    expect(isConsumptionOrderNoDuplicate(undefined)).toBe(false);
  });
});
