// ClubCurrentContextInterceptor：默认解析当前门店不变，显式元数据路由跳过门店强解析
import { NotFoundException, SetMetadata } from '@nestjs/common';
import type { ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { of } from 'rxjs';
import type { Observable } from 'rxjs';
import type { AuthenticatedUser } from '../../purely-profit/auth/strategies/jwt.strategy';
import {
  ClubCurrentContextInterceptor,
  SKIP_CLUB_CURRENT_CONTEXT_KEY,
} from './club-current-context.interceptor';
import type { ClubCurrentStoreContextService } from './club-current-store-context.service';
import { CLUB_NO_ACCESSIBLE_STORE_CODE } from './club-current-store-context.service';
import type { ClubCurrentContext } from './club-stores.types';

const USER = { id: 201, phone: '13800138000' } as AuthenticatedUser;

const buildContext = (): ClubCurrentContext =>
  ({
    user: USER,
    store: { id: 11, name: '望京店', businessMode: 'general' },
  }) as unknown as ClubCurrentContext;

const plainHandler = (): void => undefined;

interface RequestShape {
  user?: AuthenticatedUser;
  clubCurrentContext?: ClubCurrentContext;
}

const buildExecutionContext = (
  request: RequestShape,
  handler: object = plainHandler,
  controllerClass: object = Object,
): ExecutionContext =>
  ({
    getHandler: () => handler,
    getClass: () => controllerClass,
    switchToHttp: () => ({ getRequest: () => request }),
  }) as unknown as ExecutionContext;

const buildInterceptor = () => {
  const resolveCurrentContext = jest.fn().mockRejectedValue(
    new NotFoundException({
      code: CLUB_NO_ACCESSIBLE_STORE_CODE,
      message: '当前账号暂无可访问门店',
    }),
  );
  const interceptor = new ClubCurrentContextInterceptor(new Reflector(), {
    resolveCurrentContext,
  } as unknown as ClubCurrentStoreContextService);
  const next = { handle: jest.fn((): Observable<unknown> => of('ok')) };
  return { interceptor, resolveCurrentContext, next };
};

describe('ClubCurrentContextInterceptor', () => {
  it('未声明元数据：未挂载上下文时解析当前门店并回写（原行为不变）', async () => {
    const { interceptor, resolveCurrentContext, next } = buildInterceptor();
    const storeContext = buildContext();
    resolveCurrentContext.mockResolvedValue(storeContext);
    const request: RequestShape = { user: USER };

    await interceptor.intercept(buildExecutionContext(request), next);

    expect(resolveCurrentContext).toHaveBeenCalledWith(USER);
    expect(request.clubCurrentContext).toBe(storeContext);
    expect(next.handle).toHaveBeenCalledTimes(1);
  });

  it('未声明元数据：已挂载上下文时不重复解析（原行为不变）', async () => {
    const { interceptor, resolveCurrentContext, next } = buildInterceptor();
    const request: RequestShape = {
      user: USER,
      clubCurrentContext: buildContext(),
    };

    await interceptor.intercept(buildExecutionContext(request), next);

    expect(resolveCurrentContext).not.toHaveBeenCalled();
    expect(next.handle).toHaveBeenCalledTimes(1);
  });

  it('未声明元数据：未选店导致解析失败时照常抛错（其它模块行为零变化）', async () => {
    const { interceptor, next } = buildInterceptor();
    const request: RequestShape = { user: USER };

    await expect(
      interceptor.intercept(buildExecutionContext(request), next),
    ).rejects.toThrow(NotFoundException);
    expect(next.handle).not.toHaveBeenCalled();
  });

  it('声明 SKIP_CLUB_CURRENT_CONTEXT_KEY 的路由：未选店也不解析、不伪造上下文', async () => {
    class AssetController {
      @SetMetadata(SKIP_CLUB_CURRENT_CONTEXT_KEY, true)
      listMyCards(): void {}
    }

    const { interceptor, resolveCurrentContext, next } = buildInterceptor();
    const request: RequestShape = { user: USER };

    await interceptor.intercept(
      buildExecutionContext(
        request,
        AssetController.prototype.listMyCards,
        AssetController,
      ),
      next,
    );

    expect(resolveCurrentContext).not.toHaveBeenCalled();
    expect(request.clubCurrentContext).toBeUndefined();
    expect(next.handle).toHaveBeenCalledTimes(1);
  });

  it('handler 级元数据优先于 class 级：handler 显式 false 时仍解析门店上下文', async () => {
    @SetMetadata(SKIP_CLUB_CURRENT_CONTEXT_KEY, true)
    class MixedController {
      @SetMetadata(SKIP_CLUB_CURRENT_CONTEXT_KEY, false)
      orderStatus(): void {}
    }

    const { interceptor, resolveCurrentContext, next } = buildInterceptor();
    resolveCurrentContext.mockResolvedValue(buildContext());
    const request: RequestShape = { user: USER };

    await interceptor.intercept(
      buildExecutionContext(
        request,
        MixedController.prototype.orderStatus,
        MixedController,
      ),
      next,
    );

    expect(resolveCurrentContext).toHaveBeenCalledWith(USER);
    expect(request.clubCurrentContext).toBeDefined();
    expect(next.handle).toHaveBeenCalledTimes(1);
  });

  it('声明跳过的路由在无登录态时仍抛 UnauthorizedException，不进入 next.handle', async () => {
    class AssetController {
      @SetMetadata(SKIP_CLUB_CURRENT_CONTEXT_KEY, true)
      listMyCards(): void {}
    }

    const { interceptor, next } = buildInterceptor();

    await expect(
      interceptor.intercept(
        buildExecutionContext(
          { user: undefined },
          AssetController.prototype.listMyCards,
          AssetController,
        ),
        next,
      ),
    ).rejects.toThrow('当前请求未鉴权，无法解析 purely-club 上下文');
    expect(next.handle).not.toHaveBeenCalled();
  });
});
