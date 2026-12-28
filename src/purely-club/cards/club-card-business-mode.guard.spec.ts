// C 端会员卡业态门禁：餐饮当前店拦截购卡类路由，跨店本人资产路由按元数据豁免
import { ForbiddenException, SetMetadata } from '@nestjs/common';
import type { ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { AuthenticatedUser } from '../../purely-profit/auth/strategies/jwt.strategy';
import { ClubCardBusinessModeGuard } from './club-card-business-mode.guard';
import type { ClubCurrentStoreContextService } from '../stores/club-current-store-context.service';
import type { ClubCurrentContext } from '../stores/club-stores.types';
import { CLUB_CARD_CATERING_STORE_UNSUPPORTED_MESSAGE } from './club-cards.constants';
import {
  CLUB_CARD_SKIP_BUSINESS_MODE_KEY,
  SkipClubCardBusinessMode,
} from './club-card-asset-access.decorator';

const USER = { id: 11, phone: '13800000000' } as AuthenticatedUser;

const buildContext = (
  businessMode: 'catering' | 'general',
): ClubCurrentContext =>
  ({
    user: USER,
    store: { id: 9, name: '测试门店', businessMode },
  }) as unknown as ClubCurrentContext;

const plainHandler = (): void => undefined;

/** 只实现 guard 用到的 switchToHttp().getRequest() 与 Reflector 读取所需的 handler/class */
const buildExecutionContext = (
  request: {
    user?: AuthenticatedUser;
    clubCurrentContext?: ClubCurrentContext;
  },
  handler: object = plainHandler,
  controllerClass: object = Object,
): ExecutionContext =>
  ({
    getHandler: () => handler,
    getClass: () => controllerClass,
    switchToHttp: () => ({ getRequest: () => request }),
  }) as unknown as ExecutionContext;

const buildGuard = (currentContext: ClubCurrentContext) => {
  const resolveCurrentContext = jest.fn().mockResolvedValue(currentContext);
  const guard = new ClubCardBusinessModeGuard(new Reflector(), {
    resolveCurrentContext,
  } as unknown as ClubCurrentStoreContextService);

  return { guard, resolveCurrentContext };
};

describe('ClubCardBusinessModeGuard', () => {
  it('非餐饮门店放行，并把上下文回写给后续拦截器', async () => {
    const { guard } = buildGuard(buildContext('general'));
    const request: {
      user?: AuthenticatedUser;
      clubCurrentContext?: ClubCurrentContext;
    } = { user: USER };

    await expect(
      guard.canActivate(buildExecutionContext(request)),
    ).resolves.toBe(true);
    expect(request.clubCurrentContext?.store.businessMode).toBe('general');
  });

  it('餐饮门店抛 403 并使用统一文案', async () => {
    const { guard } = buildGuard(buildContext('catering'));

    await expect(
      guard.canActivate(buildExecutionContext({ user: USER })),
    ).rejects.toThrow(ForbiddenException);
    await expect(
      guard.canActivate(buildExecutionContext({ user: USER })),
    ).rejects.toThrow(CLUB_CARD_CATERING_STORE_UNSUPPORTED_MESSAGE);
  });

  it('已由上游挂载上下文时不重复解析门店', async () => {
    const { guard, resolveCurrentContext } = buildGuard(
      buildContext('general'),
    );
    const request = { user: USER, clubCurrentContext: buildContext('general') };

    await guard.canActivate(buildExecutionContext(request));

    expect(resolveCurrentContext).not.toHaveBeenCalled();
  });

  it('无登录态时拒绝，不触发门店解析', async () => {
    const { guard, resolveCurrentContext } = buildGuard(
      buildContext('general'),
    );

    await expect(
      guard.canActivate(
        buildExecutionContext({ clubCurrentContext: undefined }),
      ),
    ).rejects.toThrow(ForbiddenException);
    expect(resolveCurrentContext).not.toHaveBeenCalled();
  });

  it('声明 SkipClubCardBusinessMode 的路由在餐饮当前店放行，且不解析门店上下文', async () => {
    class AssetHost {
      @SkipClubCardBusinessMode()
      listMyCards(): void {}
    }

    const { guard, resolveCurrentContext } = buildGuard(
      buildContext('catering'),
    );
    resolveCurrentContext.mockRejectedValue(new Error('不应解析当前门店'));
    const request: {
      user?: AuthenticatedUser;
      clubCurrentContext?: ClubCurrentContext;
    } = { user: USER };

    await expect(
      guard.canActivate(
        buildExecutionContext(
          request,
          AssetHost.prototype.listMyCards,
          AssetHost,
        ),
      ),
    ).resolves.toBe(true);
    expect(resolveCurrentContext).not.toHaveBeenCalled();
    expect(request.clubCurrentContext).toBeUndefined();
  });

  it('未声明豁免的路由不受类上其它元数据影响，餐饮仍 403', async () => {
    class PurchaseHost {
      buyCard(): void {}
    }

    const { guard } = buildGuard(buildContext('catering'));

    await expect(
      guard.canActivate(
        buildExecutionContext(
          { user: USER },
          PurchaseHost.prototype.buyCard,
          PurchaseHost,
        ),
      ),
    ).rejects.toThrow(CLUB_CARD_CATERING_STORE_UNSUPPORTED_MESSAGE);
  });

  it('handler 级元数据优先于 class 级元数据（显式 false 覆盖类级 true）', async () => {
    @SkipClubCardBusinessMode()
    class MixedHost {
      @SetMetadata(CLUB_CARD_SKIP_BUSINESS_MODE_KEY, false)
      purchaseOnly(): void {}
    }

    const { guard } = buildGuard(buildContext('catering'));

    await expect(
      guard.canActivate(
        buildExecutionContext(
          { user: USER },
          MixedHost.prototype.purchaseOnly,
          MixedHost,
        ),
      ),
    ).rejects.toThrow(CLUB_CARD_CATERING_STORE_UNSUPPORTED_MESSAGE);
  });

  it('声明豁免的路由同样拒绝无登录态请求', async () => {
    class AssetHost {
      @SkipClubCardBusinessMode()
      listMyCards(): void {}
    }

    const { guard, resolveCurrentContext } = buildGuard(
      buildContext('catering'),
    );

    await expect(
      guard.canActivate(
        buildExecutionContext(
          { user: undefined },
          AssetHost.prototype.listMyCards,
          AssetHost,
        ),
      ),
    ).rejects.toThrow(ForbiddenException);
    expect(resolveCurrentContext).not.toHaveBeenCalled();
  });
});
