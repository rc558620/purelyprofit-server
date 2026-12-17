// 录入订单模块装配：菜单聚合、定价、库存扣减与建单服务

import { Module } from '@nestjs/common';
import { CommerceModule } from '../../../commerce/commerce.module';
import { StoreBusinessCapabilityModule } from '../../../stores/store-business-capability.module';
import { PrismaModule } from '../../../../prisma/prisma.module';
import { RedisModule } from '../../../../redis/redis.module';
import { ClubScanOrderingModule } from '../../../../purely-club/scan-ordering/club-scan-ordering.module';
import { ManualEntryController } from './manual-entry.controller';
import { PlatformMembershipAccessModule } from '../../../member/platform-membership/platform-membership-access.module';
import { ManualEntryIdempotencyService } from './manual-entry-idempotency.service';
import { ManualEntryOrderValidator } from './manual-entry-order-validator.service';
import { ManualEntryScanOrderWriter } from './manual-entry-scan-order-writer.service';
import { ManualEntryMenuService } from './manual-entry-menu.service';
import { ManualEntryOrderDetailService } from './manual-entry-order-detail.service';
import { ManualEntryOrderService } from './manual-entry-order.service';
import { ManualEntryPricingService } from './manual-entry-pricing.service';
import { ManualEntryStockService } from './manual-entry-stock.service';
import { ManualEntryVoucherService } from './manual-entry-voucher.service';
import { ManualEntryVoucherRedemptionService } from './manual-entry-voucher-redemption.service';

/** 录入订单（手工补录）领域模块。 */
@Module({
  imports: [
    PrismaModule,
    CommerceModule,
    // 会员过期账号的手动录单每日限额，依赖该模块提供的 MembershipDowngradeService
    PlatformMembershipAccessModule,
    ClubScanOrderingModule,
    RedisModule,
    StoreBusinessCapabilityModule,
  ],
  controllers: [ManualEntryController],
  providers: [
    ManualEntryMenuService,
    ManualEntryOrderService,
    ManualEntryOrderDetailService,
    ManualEntryPricingService,
    ManualEntryStockService,
    ManualEntryVoucherService,
    ManualEntryVoucherRedemptionService,
    // 建单编排的下游协作服务：幂等、表单校验与 ScanOrders 落库
    ManualEntryIdempotencyService,
    ManualEntryOrderValidator,
    ManualEntryScanOrderWriter,
  ],
  exports: [ManualEntryOrderDetailService],
})
export class ManualEntryModule {}
