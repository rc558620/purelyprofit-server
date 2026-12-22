import { Module } from '@nestjs/common';
import { ClubMemberLevelsService } from '../../purely-club/member/member-levels/club-member-levels.service';
import { ClubMemberProfileService } from '../../purely-club/member/member-profile/club-member-profile.service';
import { AccessControlModule } from '../access-control/access-control.module';
import { PlatformMembershipModule } from '../member/platform-membership/platform-membership.module';
import { StoresModule } from '../stores/stores.module';
import { PrismaModule } from '../../prisma/prisma.module';
import { CommerceModule } from '../commerce/commerce.module';
import { NewCustomerQuotaModule } from '../member/new-customer-quota/new-customer-quota.module';
import { StoreInviteCodeService } from '../stores/store-invite-code.service';
import { StoreInviteQrImageService } from '../stores/store-invite-qr-image.service';
import { MarketingAccessService } from './marketing-access.service';
import {
  EntryQrPosterController,
  MarketingCustomersController,
  MarketingInviteCodeController,
  MarketingInviteQrIssueController,
  MarketingNewCustomerQuotaController,
  MarketingOverviewController,
  MarketingProductCategoriesController,
  MarketingProductsController,
  MarketingPromotionsController,
  MarketingStoreLocationController,
  MarketingTransactionsController,
} from './marketing.controller';
import { EntryQrPosterService } from './entry-qr-poster.service';
import { MarketingInviteCodeService } from './marketing-invite-code.service';
import { MarketingInviteQrIssueService } from './marketing-invite-qr-issue.service';
import { MarketingConsumptionsService } from './marketing-consumptions.service';
import { MarketingConsumptionLinkService } from './marketing-consumption-link.service';
import { MarketingCustomerListService } from './marketing-customer-list.service';
import { MarketingCustomerPointsService } from './marketing-customer-points.service';
import { MarketingCustomersService } from './marketing-customers.service';
import { MarketingMemberLevelSettingsService } from './marketing-member-level-settings.service';
import { MarketingMemberLevelSettingsStoreService } from './marketing-member-level-settings.store.service';
import { MarketingOverviewService } from './marketing-overview.service';
import { MarketingPointsRecordsService } from './marketing-points-records.service';
import { MarketingPackageService } from './marketing-package.service';
import { MarketingProductCategoriesService } from './marketing-product-categories.service';
import { MarketingProductsCateringService } from './marketing-products-catering.service';
import { MarketingProductsSpaceService } from './marketing-products-space.service';
import { MarketingSpacePackageService } from './marketing-space-package.service';
import { MarketingProductsService } from './marketing-products.service';
import { MarketingPromotionsService } from './marketing-promotions.service';
import { MarketingRechargesService } from './marketing-recharges.service';
import {
  MarketingCustomersFacadeService,
  MarketingOverviewFacadeService,
  MarketingProductsFacadeService,
  MarketingPromotionsFacadeService,
  MarketingService,
  MarketingTransactionsFacadeService,
} from './marketing.service';
import { MarketingSharedService } from './marketing-shared.service';

@Module({
  imports: [
    PrismaModule,
    AccessControlModule,
    PlatformMembershipModule,
    StoresModule,
    CommerceModule,
    NewCustomerQuotaModule,
  ],
  controllers: [
    EntryQrPosterController,
    MarketingOverviewController,
    MarketingNewCustomerQuotaController,
    MarketingCustomersController,
    MarketingInviteCodeController,
    MarketingInviteQrIssueController,
    MarketingTransactionsController,
    MarketingProductCategoriesController,
    MarketingProductsController,
    MarketingPromotionsController,
    MarketingStoreLocationController,
  ],
  providers: [
    MarketingService,
    EntryQrPosterService,
    StoreInviteCodeService,
    StoreInviteQrImageService,
    MarketingInviteCodeService,
    MarketingInviteQrIssueService,
    MarketingOverviewFacadeService,
    MarketingCustomersFacadeService,
    MarketingTransactionsFacadeService,
    MarketingPromotionsFacadeService,
    MarketingProductsFacadeService,
    MarketingAccessService,
    MarketingSharedService,
    MarketingMemberLevelSettingsService,
    MarketingMemberLevelSettingsStoreService,
    MarketingOverviewService,
    MarketingCustomersService,
    MarketingCustomerListService,
    MarketingCustomerPointsService,
    MarketingRechargesService,
    MarketingPointsRecordsService,
    MarketingConsumptionsService,
    MarketingConsumptionLinkService,
    MarketingPromotionsService,
    MarketingPackageService,
    MarketingProductCategoriesService,
    MarketingProductsCateringService,
    MarketingSpacePackageService,
    MarketingProductsSpaceService,
    MarketingProductsService,
    ClubMemberProfileService,
    ClubMemberLevelsService,
  ],
  exports: [
    MarketingOverviewService,
    MarketingConsumptionLinkService,
    // 群发短信模块复用门店解析逻辑（前端不传 storeId）
    MarketingSharedService,
  ],
})
export class MarketingModule {}
