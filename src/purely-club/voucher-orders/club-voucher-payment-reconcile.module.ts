// 团购券未支付补偿模块：定时任务据此主动查单，不依赖微信回调是否可达
import { Module } from '@nestjs/common';
import { PrismaModule } from '../../prisma/prisma.module';
import { RedisModule } from '../../redis/redis.module';
import { ClubVoucherOrdersModule } from './club-voucher-orders.module';
import { ClubVoucherPaymentReconcileService } from './club-voucher-payment-reconcile.service';

@Module({
  imports: [ClubVoucherOrdersModule, PrismaModule, RedisModule],
  providers: [ClubVoucherPaymentReconcileService],
  exports: [ClubVoucherPaymentReconcileService],
})
export class ClubVoucherPaymentReconcileModule {}
