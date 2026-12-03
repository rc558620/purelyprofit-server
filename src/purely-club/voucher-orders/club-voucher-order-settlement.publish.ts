// 团购券落账事务提交后的副作用：商家新单广播 → C 端状态补发 → 营销衍生缓存失效
//
// 独立成文件的两个原因：
//  1. 三步的顺序本身是口径的一部分（广播不能被缓存失效挡死，见下方注释），
//     埋在 450 行的落账服务里很难被单独审阅；
//  2. 落账服务已超过 400 行质量门，新增副作用只会让它更难维护。
import { Logger } from '@nestjs/common';
import type { CacheInvalidatorService } from '../../redis/invalidator';
import type { ScanOrderingRealtimeService } from '../scan-ordering/scan-ordering-realtime.service';
import type { PaidVoucherOrderSnapshot } from './club-voucher-order-payment.types';

const logger = new Logger('ClubVoucherOrderSettlementPublish');

export interface SettledVoucherOrderPublishDeps {
  realtimeService: Pick<
    ScanOrderingRealtimeService,
    'publishVoucherOrderCreated' | 'publishVoucherOrderStatusChanged'
  >;
  cacheInvalidatorService: Pick<
    CacheInvalidatorService,
    'invalidateMarketingCustomerDerived'
  >;
}

/**
 * 事务提交后触发落账副作用。
 *
 * 只有本次真正落账（`paidOrder` 非空）才触发：幂等命中已结算订单时重复广播，
 * 会让商家端收到假的「新订单」通知。
 */
export async function publishSettledVoucherOrder(
  deps: SettledVoucherOrderPublishDeps,
  paidOrder: PaidVoucherOrderSnapshot | null,
): Promise<void> {
  if (!paidOrder) {
    return;
  }

  // 先广播再失效缓存：广播是「商家立刻看到新单」的唯一通道，不能被缓存失效的抖动
  // 挡住 —— 一旦抛错，job 失败重试时幂等命中会让 paidOrder 变成 null，
  // 这次广播就永久丢失了（只剩列表 TTL 到期才可见）。
  deps.realtimeService.publishVoucherOrderCreated({
    storeId: paidOrder.storeId,
    orderNo: paidOrder.orderNo,
    voucherCode: paidOrder.voucherCode,
    guestName: paidOrder.guestName,
    guestPhone: paidOrder.guestPhone,
    productName: paidOrder.productName,
    categoryName: paidOrder.categoryName,
    quantity: paidOrder.quantity,
    paidAmountFen: paidOrder.paidAmountFen,
    remark: paidOrder.remark,
    createdAt: paidOrder.createdAt.toISOString(),
  });
  // C 端详情页只监听 status_changed：用户停在「待支付」详情页时，晚到的落账若不补发
  // 这条事件，券码要等重新进详情才显示。
  // customerOnly：商家端已收到 created，不必为同一笔单再刷一次列表。
  deps.realtimeService.publishVoucherOrderStatusChanged({
    storeId: paidOrder.storeId,
    orderNo: paidOrder.orderNo,
    voucherCode: paidOrder.voucherCode,
    status: 'pending',
    customerOnly: true,
  });

  // 余额/积分已落账：失效营销衍生缓存（概览 / 顾客列表 / 顾客详情），
  // 否则商家端要等 TTL 才看得到变化。
  // 事务已提交，失效只是加速动作：失败只告警，不能冒泡成落账失败。
  try {
    await deps.cacheInvalidatorService.invalidateMarketingCustomerDerived(
      paidOrder.storeId,
    );
  } catch (error) {
    logger.warn(
      `团购券落账后缓存失效失败 storeId=${paidOrder.storeId} orderNo=${paidOrder.orderNo}: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
}
