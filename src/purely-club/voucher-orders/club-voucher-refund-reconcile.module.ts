// 团购券中断退款补偿模块：只装配补偿服务所需的业务依赖，供 QueueModule 的定时任务消费
import { Module } from '@nestjs/common';
import { PrismaModule } from '../../prisma/prisma.module';
import { AlertModule } from '../../shared/alert/alert.module';
import { ClubVoucherOrdersModule } from './club-voucher-orders.module';
import { ClubVoucherRefundReconcileService } from './club-voucher-refund-reconcile.service';

/**
 * 补偿服务依赖退款核心服务（查单 / 落终态 / 回补 / 广播），
 * 因此复用 ClubVoucherOrdersModule 导出的同一实例，不在这里重复注册 provider，
 * 避免「商家拒绝退款」与「补偿落终态」跑在两个不同实例上。
 */
@Module({
  imports: [ClubVoucherOrdersModule, PrismaModule, AlertModule],
  providers: [ClubVoucherRefundReconcileService],
  exports: [ClubVoucherRefundReconcileService],
})
export class ClubVoucherRefundReconcileModule {}
