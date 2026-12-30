// 商家端自助订单只读列表模块（非餐饮门店已入账自助订单查询）
import { Module } from '@nestjs/common';
import { PrismaModule } from '../../../prisma/prisma.module';
import { RedisModule } from '../../../redis/redis.module';
import { AuthModule } from '../../auth/auth.module';
import { AccessControlModule } from '../../access-control/access-control.module';
import { CommerceModule } from '../../commerce/commerce.module';
import { StoresModule } from '../../stores/stores.module';
import { StoreBusinessCapabilityModule } from '../../stores/store-business-capability.module';
import { ClubScanOrderingModule } from '../../../purely-club/scan-ordering/club-scan-ordering.module';
import { SpaceSessionLivePreviewModule } from '../spaces/space-session-live-preview.module';
import { ProfitSelfOrderingManageController } from './self-ordering-manage.controller';
import { ProfitSelfOrderingManageService } from './self-ordering-manage.service';

@Module({
  imports: [
    PrismaModule,
    RedisModule,
    AuthModule,
    AccessControlModule,
    CommerceModule,
    StoresModule,
    StoreBusinessCapabilityModule,
    ClubScanOrderingModule,
    SpaceSessionLivePreviewModule,
  ],
  controllers: [ProfitSelfOrderingManageController],
  providers: [ProfitSelfOrderingManageService],
})
export class SelfOrderingManageModule {}
