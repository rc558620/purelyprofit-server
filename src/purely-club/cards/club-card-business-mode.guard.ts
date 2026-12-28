import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { CLUB_CARD_ERROR_CODE, clubCardError } from './club-cards.errors';
import type { AuthenticatedUser } from '../../purely-profit/auth/strategies/jwt.strategy';
import { ClubCurrentStoreContextService } from '../stores/club-current-store-context.service';
import type { ClubCurrentContext } from '../stores/club-stores.types';
import { CLUB_CARD_CATERING_STORE_UNSUPPORTED_MESSAGE } from './club-cards.constants';
import { CLUB_CARD_SKIP_BUSINESS_MODE_KEY } from './club-card-asset-access.decorator';

/**
 * 守卫读取的请求载荷。
 *
 * `clubCurrentContext` 与 `ClubCurrentContextInterceptor` 共用同一挂载点：
 * 守卫先于拦截器执行，这里解析后回写，拦截器命中即跳过，
 * 一次请求只解析一次门店上下文。
 */
interface ClubCardContextRequest {
  user?: AuthenticatedUser;
  clubCurrentContext?: ClubCurrentContext;
}

/**
 * C 端会员卡购卡/当前店相关入口的业态门禁：当前店为餐饮门店时拒绝购卡、取参等操作。
 *
 * 与商家端 `@RequireBusinessMode('general')` 对齐的是「不能给餐饮门店建卡/卖卡」，
 * 而不是剥夺用户查看本人跨店持有卡的权利：卡包是「我的卡」，用户可能在 A 店买卡、
 * 切到 B 店（含餐饮 B 店）查看。因此本人跨店只读资产与购卡订单状态路由可用
 * `@SkipClubCardBusinessMode()` 跳过本业态检查；归属安全仍由 service 内
 * clubUserId / customerIds 过滤保证，登录校验也不受豁免影响。
 *
 * 刻意**不**覆盖微信支付回调：回调走 `ClubCardOrderService.confirmOrderPaidByCallback`，
 * 不经过本控制器。用户下单后门店业态变更不应吞掉已扣款订单的落账，
 * 否则会变成「钱已扣、卡未发」。
 */
@Injectable()
export class ClubCardBusinessModeGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly clubCurrentStoreContextService: ClubCurrentStoreContextService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<ClubCardContextRequest>();
    const user = request.user;

    // 控制器已挂 ClubJwtAuthGuard，走到这里仍无登录态说明装配顺序有误
    if (!user) {
      throw new ForbiddenException(
        clubCardError(CLUB_CARD_ERROR_CODE.AUTH_REQUIRED, '请先登录后再操作'),
      );
    }

    const skipBusinessMode = this.reflector.getAllAndOverride<boolean>(
      CLUB_CARD_SKIP_BUSINESS_MODE_KEY,
      [context.getHandler(), context.getClass()],
    );
    if (skipBusinessMode === true) {
      // 跳过业态检查时不同步解析当前门店：是否解析交给拦截器按自身元数据决定
      return true;
    }

    const currentContext =
      request.clubCurrentContext ??
      (await this.clubCurrentStoreContextService.resolveCurrentContext(user));
    request.clubCurrentContext = currentContext;

    if (currentContext.store.businessMode === 'catering') {
      throw new ForbiddenException(
        clubCardError(
          CLUB_CARD_ERROR_CODE.RULE_CATERING_STORE_UNSUPPORTED,
          CLUB_CARD_CATERING_STORE_UNSUPPORTED_MESSAGE,
        ),
      );
    }

    return true;
  }
}
