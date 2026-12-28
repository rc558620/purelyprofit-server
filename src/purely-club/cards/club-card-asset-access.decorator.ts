import { SetMetadata } from '@nestjs/common';
import { SKIP_CLUB_CURRENT_CONTEXT_KEY } from '../stores/club-current-context.interceptor';

/**
 * 跳过 C 端会员卡「当前店业态门禁」的元数据键。
 *
 * 只允许挂在跨店读取本人资产 / 本人购卡单据的路由上；购卡、取参、确认支付等
 * 依赖当前门店的路由严禁声明。
 */
export const CLUB_CARD_SKIP_BUSINESS_MODE_KEY = 'clubCard:skipBusinessMode';

/**
 * 声明当前路由不受「当前选中门店业态」限制（当前店为餐饮门店也可访问）。
 *
 * 语义边界：卡包是「我的卡」，用户可能在 A 店买卡、B 店查看。这里只跳过业态判断，
 * 不豁免 `ClubJwtAuthGuard` 登录校验，也不豁免 service 内按 clubUserId / customerIds
 * 做的本人归属过滤。
 */
export const SkipClubCardBusinessMode = (): ClassDecorator & MethodDecorator =>
  SetMetadata(CLUB_CARD_SKIP_BUSINESS_MODE_KEY, true) as ClassDecorator &
    MethodDecorator;

/**
 * 声明当前路由跳过 `ClubCurrentContextInterceptor` 的当前门店上下文解析。
 *
 * 仅允许用于只读登录用户身份（user.id）、完全不读 `currentContext.store` 的路由：
 * 多门店账号未显式选店时，查本人卡包 / 卡详情不应抛 404 NO_ACCESSIBLE_STORE。
 *
 * 注意：声明后 `request.clubCurrentContext` 可能不存在，controller 不得再用
 * `@CurrentClubContext()` 取参，必须改用 `@CurrentUser()` 显式传登录用户。
 */
export const SkipClubCardCurrentStoreContext = (): MethodDecorator =>
  SetMetadata(SKIP_CLUB_CURRENT_CONTEXT_KEY, true);
