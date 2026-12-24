import { Module } from '@nestjs/common';
import { CommerceModule } from '../../commerce/commerce.module';
import { MarketingModule } from '../../marketing/marketing.module';
import { PlatformMembershipModule } from '../../member/platform-membership/platform-membership.module';
import { PrismaModule } from '../../../prisma/prisma.module';
import { RedisModule } from '../../../redis/redis.module';
import { ClubScanOrderingModule } from '../../../purely-club/scan-ordering/club-scan-ordering.module';
import { ScanOrderingModule } from '../scan-ordering/scan-ordering.module';
import { SalesRecordModule } from '../sales-record/sales-record.module';
import { CommissionModule } from '../commission/commission.module';
import { SpaceAutoCheckoutSchedulerService } from './space-auto-checkout-scheduler.service';
import { SpaceQrCodeService } from './space-qr-code.service';
import { SpaceSessionAutoCheckoutService } from './space-session-auto-checkout.service';
import { SpaceDashboardService } from './space-dashboard.service';
import { SpaceReservationsController } from './space-reservations.controller';
import { SpacesRefResolverService } from './spaces-ref-resolver.service';
import { SpaceReservationsStateService } from './space-reservations-state.service';
import { SpaceReservationsService } from './space-reservations.service';
import { SpaceReservationsWriteService } from './space-reservations-write.service';
import { SpaceSessionCheckoutLockService } from './space-session-checkout-lock.service';
import { SpaceSessionCheckoutService } from './space-session-checkout.service';
import { SpaceSessionOpenService } from './space-session-open.service';
import { SpaceSessionPreviewService } from './space-session-preview.service';
import { SpaceSessionReadService } from './space-session-read.service';
import { SpaceSessionReadStateService } from './space-session-read-state.service';
import { SpaceSessionRenewService } from './space-session-renew.service';
import { SpaceSessionVoucherReadService } from './space-session-voucher-read.service';
import { SpaceDashboardSummaryService } from './space-dashboard-summary.service';
import { SpaceSessionSettlementService } from './space-session-settlement.service';
import { SpaceCareRecordWriterService } from './space-care-record-writer.service';
import { SpaceCareRecordsController } from './space-care-records.controller';
import { SpaceCareRecordsService } from './space-care-records.service';
import { SpaceSessionSaleOrderService } from './space-session-sale-order.service';
import { SpaceSessionTransferService } from './space-session-transfer.service';
import { SpaceSessionWriteService } from './space-session-write.service';
import { StoresModule } from '../../stores/stores.module';
import { SpaceSessionsController } from './space-sessions.controller';
import { SpaceSessionsService } from './space-sessions.service';
import { SpaceTypesController } from './space-types.controller';
import { SpaceTypesService } from './space-types.service';
import { SpaceZonesController } from './space-zones.controller';
import { SpaceZonesService } from './space-zones.service';
import { SpacesController } from './spaces.controller';
import { SpaceManagementVoiceSettingsService } from './space-management-voice-settings.service';
import { SpaceQrPosterController } from './space-qr-poster.controller';
import { SpaceQrPosterService } from './space-qr-poster.service';
import { SpacePrintController } from './space-print.controller';
import { SpacePrintService } from './space-print.service';
import { SpacePrintDispatchService } from './space-print-dispatch.service';
import { SpacePrintSubmitLockService } from './space-print-submit-lock.service';
import { SpacePrintDataService } from './space-print-data.service';
import { SpacePrintSettingsService } from './space-print-settings.service';
import { ProductsModule } from '../../goods/products/products.module';
import { SpacesReadService } from './spaces-read.service';
import { SpacesService } from './spaces.service';
import { SpacesStatusService } from './spaces-status.service';
import { SpacesWriteService } from './spaces-write.service';
import { StoreBusinessCapabilityModule } from '../../stores/store-business-capability.module';
import { SpaceSessionLivePreviewModule } from './space-session-live-preview.module';

@Module({
  imports: [
    PrismaModule,
    CommerceModule,
    MarketingModule,
    PlatformMembershipModule,
    SalesRecordModule,
    RedisModule,
    ClubScanOrderingModule,
    StoresModule,
    // 复用扫码点餐的打印通道基础设施（云/USB/代理/ESC-POS）
    ScanOrderingModule,
    // 服务人员提成：结账生成提成记录、开台解析提成分配
    CommissionModule,
    // 追加点单的规格校验与权威定价
    ProductsModule,
    // 会员护理档案档位判定（BusinessModeGuard / MemberCareGuard 与能力服务）
    StoreBusinessCapabilityModule,
    // 实时金额预览推送（开台 / 加单 / 续费 / 换房 / 分钟任务共用发布器）
    SpaceSessionLivePreviewModule,
  ],
  controllers: [
    SpaceTypesController,
    SpaceZonesController,
    // 静态配置路由必须先于 /spaces/:id 注册，避免 qr-poster 被解析为空间 ID。
    SpaceQrPosterController,
    SpacesController,
    SpaceReservationsController,
    // 会员护理档案的静态路由（/space-care-records/customers）必须早于
    // SpaceSessionsController 注册，避免被 :id 形态的路由抢先匹配。
    SpaceCareRecordsController,
    SpaceSessionsController,
    SpacePrintController,
  ],
  providers: [
    SpacesService,
    SpaceManagementVoiceSettingsService,
    SpacesReadService,
    SpacesWriteService,
    SpacesStatusService,
    SpacesRefResolverService,
    SpaceTypesService,
    SpaceZonesService,
    SpaceReservationsStateService,
    SpaceReservationsService,
    SpaceReservationsWriteService,
    SpaceSessionCheckoutLockService,
    SpaceSessionCheckoutService,
    SpaceSessionAutoCheckoutService,
    SpaceSessionOpenService,
    SpaceSessionPreviewService,
    SpaceSessionReadService,
    SpaceSessionReadStateService,
    SpaceSessionRenewService,
    SpaceSessionVoucherReadService,
    SpaceDashboardSummaryService,
    SpaceSessionSaleOrderService,
    SpaceSessionSettlementService,
    SpaceCareRecordWriterService,
    SpaceCareRecordsService,
    SpaceSessionTransferService,
    SpaceSessionWriteService,
    SpaceSessionsService,
    SpaceDashboardService,
    SpaceAutoCheckoutSchedulerService,
    SpaceQrCodeService,
    SpaceQrPosterService,
    SpacePrintSettingsService,
    SpacePrintDataService,
    SpacePrintSubmitLockService,
    SpacePrintDispatchService,
    SpacePrintService,
  ],
  exports: [SpaceSessionSettlementService, SpaceSessionAutoCheckoutService],
})
export class SpacesModule {}
