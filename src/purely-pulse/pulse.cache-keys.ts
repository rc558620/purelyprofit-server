/**
 * purely-pulse 缓存键统一出口。
 *
 * 键构建按业务域拆分到同目录 `pulse.cache-keys.*.ts`：
 * - `session`：会话启动 / 引导状态 / 会话通知
 * - `dashboard`：首页 / 营收明细 / 总览 / 门店排行
 * - `growth`：收益看板 / 推广后台
 * - `membership`：会员管理列表 / 开发者门店集合
 *
 * 本文件只做聚合导出，保持 `../pulse.cache-keys` 这一既有引用路径不变。
 */

export {
  buildPulseOnboardingStatusCacheKey,
  buildPulseOnboardingStatusCacheKeyFromQuery,
  buildPulseOnboardingStatusPatternByStore,
  buildPulseOnboardingStatusPatternByUser,
  buildPulseOnboardingStatusVersionKeyByStore,
  buildPulseSessionBootstrapCacheKey,
  buildPulseSessionBootstrapCacheKeyFromQuery,
  buildPulseSessionBootstrapPatternByStore,
  buildPulseSessionBootstrapPatternByUser,
  buildPulseSessionBootstrapVersionKeyByStore,
  buildPulseSessionNotificationCacheKey,
} from './pulse.cache-keys.session';

export {
  buildPulseDashboardHomeCacheKey,
  buildPulseDashboardHomePattern,
  buildPulseDashboardHomeVersionKey,
  buildPulseDashboardOverviewCacheKey,
  buildPulseDashboardOverviewPattern,
  buildPulseDashboardOverviewVersionKey,
  buildPulseDashboardRevenueDetailCacheKey,
  buildPulseDashboardRevenueDetailPattern,
  buildPulseDashboardRevenueDetailVersionKey,
  buildPulseDashboardStoresCacheKey,
  buildPulseDashboardStoresPattern,
} from './pulse.cache-keys.dashboard';

export type { PulseDashboardHomeCacheDateRange } from './pulse.cache-keys.dashboard';

export {
  buildPulseGrowthAdminPartnerApplicationsCacheKey,
  buildPulseGrowthAdminPattern,
  buildPulseGrowthAdminPayoutsCacheKey,
  buildPulseGrowthAdminPromoDetailCacheKey,
  buildPulseGrowthAdminVersionKey,
  buildPulseGrowthEarningsLogsCacheKey,
  buildPulseGrowthEarningsOverviewCacheKey,
  buildPulseGrowthEarningsPattern,
  buildPulseGrowthEarningsPatterns,
  buildPulseGrowthEarningsVersionKey,
} from './pulse.cache-keys.growth';

export type {
  PulseGrowthAdminListCacheQuery,
  PulseGrowthAdminPromoDetailCacheQuery,
} from './pulse.cache-keys.growth';

export {
  buildPulseMembershipAdminMemberDetailCacheKey,
  buildPulseMembershipAdminMemberListCacheKey,
  buildPulseMembershipAdminMemberListPattern,
  buildPulseMembershipAdminMemberListVersionKey,
  buildPulseMembershipAdminMemberPageCacheKey,
  buildPulseMembershipAdminMemberStatsCacheKey,
  PULSE_DEV_STORE_IDS_CACHE_KEY,
} from './pulse.cache-keys.membership';

export type { PulseMembershipAdminMemberListCacheQuery } from './pulse.cache-keys.membership';
