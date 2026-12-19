// 结算幂等判定：只认「消费流水订单号」唯一冲突，其它唯一约束冲突必须原样抛出
//
// 独立成文件的原因：这是资金链路的判定口径，既要在结算服务里用，
// 又要能单独回归「不能把别的唯一冲突误判成已结算」；放在 400 行的结算服务里
// 只能通过完整事务链路间接验证。

/**
 * 是否为「消费流水订单号」唯一索引冲突。
 *
 * 服务购买单的支付状态存在 Redis 草稿里，「事务已提交 → 写 Redis」之间失败后重放，
 * 会再次进入结算；消费流水以 `order_no` 唯一，冲突即说明本单已结算过。
 *
 * 必须同时校验 target：同一事务里的券码、活动等唯一约束冲突若被误判成幂等命中，
 * 会把一笔**从未落账**的订单当成已结算，钱收了但余额/库存/积分全都不动。
 */
export function isConsumptionOrderNoDuplicate(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const { code, meta } = error as { code?: unknown; meta?: unknown };
  if (code !== 'P2002') return false;
  const details = meta as
    | {
        target?: unknown;
        driverAdapterError?: {
          cause?: { constraint?: { fields?: unknown; index?: unknown } };
        };
      }
    | undefined;
  const constraint = details?.driverAdapterError?.cause?.constraint;
  return [details?.target, constraint?.fields, constraint?.index].some(
    (target) => {
      const key =
        Array.isArray(target) && target.length === 1 ? target[0] : target;
      return (
        key === 'order_no' ||
        key === 'orderNo' ||
        key === 'uq_marketing_consumptions_order_no'
      );
    },
  );
}
