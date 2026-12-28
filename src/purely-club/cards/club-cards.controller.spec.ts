// ClubCardsController 路由豁免矩阵：Guard / Interceptor 元数据与本人归属参数透传核对
import {
  BadRequestException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import type { ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { of } from 'rxjs';
import type { Observable } from 'rxjs';
import type { AuthenticatedUser } from '../../purely-profit/auth/strategies/jwt.strategy';
import {
  ClubCurrentContextInterceptor,
  SKIP_CLUB_CURRENT_CONTEXT_KEY,
} from '../stores/club-current-context.interceptor';
import type { ClubCurrentStoreContextService } from '../stores/club-current-store-context.service';
import { CLUB_NO_ACCESSIBLE_STORE_CODE } from '../stores/club-current-store-context.service';
import type { ClubCurrentContext } from '../stores/club-stores.types';
import { CLUB_CARD_CATERING_STORE_UNSUPPORTED_MESSAGE } from './club-cards.constants';
import { CLUB_CARD_SKIP_BUSINESS_MODE_KEY } from './club-card-asset-access.decorator';
import { ClubCardBusinessModeGuard } from './club-card-business-mode.guard';
import { ClubCardsController } from './club-cards.controller';
import type { ClubCardOrderService } from './club-card-order.service';
import type { ClubCardQueryService } from './club-card-query.service';
import type { ListClubCardsQueryDto } from './dto/club-cards.dto';

const USER = { id: 201, phone: '13800138000' } as AuthenticatedUser;

const buildStoreContext = (
  businessMode: 'catering' | 'general',
): ClubCurrentContext =>
  ({
    user: USER,
    store: { id: 9, name: '当前门店', businessMode },
  }) as unknown as ClubCurrentContext;

const buildNoAccessibleStoreError = (): NotFoundException =>
  new NotFoundException({
    code: CLUB_NO_ACCESSIBLE_STORE_CODE,
    message: '当前账号暂无可访问门店',
  });

interface PipelineOptions {
  businessMode?: 'catering' | 'general';
  hasCurrentStore?: boolean;
  user?: AuthenticatedUser;
}

interface TestRequest {
  user?: AuthenticatedUser;
  clubCurrentContext?: ClubCurrentContext;
}

const buildTestBed = () => {
  const queryService = {
    listPlans: jest.fn().mockResolvedValue({ items: [] }),
    listMyCards: jest.fn().mockResolvedValue({
      items: [],
      nextCursor: null,
      total: 0,
      hasMore: false,
    }),
    getCardDetail: jest.fn().mockResolvedValue({ id: '88' }),
  };
  const orderService = {
    getOrderStatus: jest.fn().mockResolvedValue({ id: 'MC1' }),
    createOrder: jest.fn().mockResolvedValue({ id: 'MC1' }),
    createOrderPaymentParams: jest.fn().mockResolvedValue({}),
    confirmOrderPaid: jest.fn().mockResolvedValue({ id: 'MC1' }),
  };
  const resolveCurrentContext = jest.fn();
  const contextService = {
    resolveCurrentContext,
  } as unknown as ClubCurrentStoreContextService;
  const reflector = new Reflector();
  const guard = new ClubCardBusinessModeGuard(reflector, contextService);
  const interceptor = new ClubCurrentContextInterceptor(
    reflector,
    contextService,
  );
  const controller = new ClubCardsController(
    queryService as unknown as ClubCardQueryService,
    orderService as unknown as ClubCardOrderService,
  );

  return {
    queryService,
    orderService,
    resolveCurrentContext,
    reflector,
    guard,
    interceptor,
    controller,
  };
};

/**
 * 按 Nest 真实生命周期串联 Guard → Interceptor → Controller 方法：
 * 任一环节抛异常即短路，不会调用控制器方法。
 */
const runRoute = async (
  bed: ReturnType<typeof buildTestBed>,
  handlerName: keyof ClubCardsController,
  invoke: (request: TestRequest) => unknown,
  options: PipelineOptions = {},
) => {
  const { businessMode = 'general', hasCurrentStore = true } = options;
  const user = 'user' in options ? options.user : USER;
  const storeContext = buildStoreContext(businessMode);
  bed.resolveCurrentContext.mockImplementation(() =>
    hasCurrentStore
      ? Promise.resolve(storeContext)
      : Promise.reject(buildNoAccessibleStoreError()),
  );

  const request: TestRequest = { user };
  const handler = ClubCardsController.prototype[handlerName];
  const executionContext = {
    getHandler: () => handler,
    getClass: () => ClubCardsController,
    switchToHttp: () => ({ getRequest: () => request }),
  } as unknown as ExecutionContext;

  let result: unknown;
  const next = {
    handle: (): Observable<unknown> => {
      result = invoke(request);
      return of(result);
    },
  };

  const allowed = await bed.guard.canActivate(executionContext);
  if (allowed) {
    await bed.interceptor.intercept(executionContext, next);
  }

  return { result: await result, request };
};

describe('ClubCardsController 业态门禁与门店上下文豁免矩阵', () => {
  it('元数据精确落在目标路由方法上，控制器类与其它路由均不带豁免标记', () => {
    const readMeta = (target: object, key: string): boolean | undefined =>
      Reflect.getMetadata(key, target) as boolean | undefined;

    expect(
      readMeta(
        ClubCardsController.prototype.listMyCards,
        CLUB_CARD_SKIP_BUSINESS_MODE_KEY,
      ),
    ).toBe(true);
    expect(
      readMeta(
        ClubCardsController.prototype.getCardDetail,
        CLUB_CARD_SKIP_BUSINESS_MODE_KEY,
      ),
    ).toBe(true);
    expect(
      readMeta(
        ClubCardsController.prototype.getOrder,
        CLUB_CARD_SKIP_BUSINESS_MODE_KEY,
      ),
    ).toBe(true);
    expect(
      readMeta(
        ClubCardsController.prototype.listMyCards,
        SKIP_CLUB_CURRENT_CONTEXT_KEY,
      ),
    ).toBe(true);
    expect(
      readMeta(
        ClubCardsController.prototype.getCardDetail,
        SKIP_CLUB_CURRENT_CONTEXT_KEY,
      ),
    ).toBe(true);
    // 查单只依赖本人登录身份，同样跳过当前门店上下文解析
    expect(
      readMeta(
        ClubCardsController.prototype.getOrder,
        SKIP_CLUB_CURRENT_CONTEXT_KEY,
      ),
    ).toBe(true);

    const guardedMethods = [
      ClubCardsController.prototype.listPlans,
      ClubCardsController.prototype.createOrder,
      ClubCardsController.prototype.createOrderPaymentParams,
      ClubCardsController.prototype.confirmOrderPaid,
    ];
    for (const method of guardedMethods) {
      expect(
        readMeta(method, CLUB_CARD_SKIP_BUSINESS_MODE_KEY),
      ).toBeUndefined();
      expect(readMeta(method, SKIP_CLUB_CURRENT_CONTEXT_KEY)).toBeUndefined();
    }
    expect(
      readMeta(ClubCardsController, CLUB_CARD_SKIP_BUSINESS_MODE_KEY),
    ).toBeUndefined();
    expect(
      readMeta(ClubCardsController, SKIP_CLUB_CURRENT_CONTEXT_KEY),
    ).toBeUndefined();
  });

  it('餐饮当前店下：我的卡包放行，且不强解析门店上下文（即使未选店）', async () => {
    const bed = buildTestBed();
    const query = { status: 'active' } as ListClubCardsQueryDto;

    for (const opts of [
      { businessMode: 'catering' as const },
      { businessMode: 'catering' as const, hasCurrentStore: false },
    ]) {
      const { result } = await runRoute(
        bed,
        'listMyCards',
        (request) =>
          bed.controller.listMyCards(request.user as AuthenticatedUser, query),
        opts,
      );
      expect(result).toEqual({
        items: [],
        nextCursor: null,
        total: 0,
        hasMore: false,
      });
    }

    expect(bed.resolveCurrentContext).not.toHaveBeenCalled();
    expect(bed.queryService.listMyCards).toHaveBeenCalledTimes(2);
    for (const call of bed.queryService.listMyCards.mock.calls) {
      // 只传登录用户本人身份，不伪造 store 字段
      expect(call[0]).toEqual({ user: USER });
      expect(call[0]).not.toHaveProperty('store');
    }
  });

  it('餐饮当前店 / 未选店下：卡详情放行并传本人身份；非法卡 ID 仍 400', async () => {
    const bed = buildTestBed();

    await runRoute(
      bed,
      'getCardDetail',
      (request) =>
        bed.controller.getCardDetail(request.user as AuthenticatedUser, '88'),
      { businessMode: 'catering', hasCurrentStore: false },
    );
    expect(bed.queryService.getCardDetail).toHaveBeenCalledWith(
      { user: USER },
      88,
    );
    expect(bed.resolveCurrentContext).not.toHaveBeenCalled();

    await expect(
      runRoute(
        bed,
        'getCardDetail',
        (request) =>
          bed.controller.getCardDetail(
            request.user as AuthenticatedUser,
            'not-a-number',
          ),
        { businessMode: 'catering', hasCurrentStore: false },
      ),
    ).rejects.toThrow(BadRequestException);
  });

  it('餐饮当前店下：购卡订单状态查询跳过业态 403 与门店解析，只传本人身份', async () => {
    const bed = buildTestBed();

    await runRoute(
      bed,
      'getOrder',
      (request) =>
        bed.controller.getOrder(request.user as AuthenticatedUser, 'MC123', {
          verify: false,
        } as never),
      { businessMode: 'catering', hasCurrentStore: true },
    );

    expect(bed.resolveCurrentContext).not.toHaveBeenCalled();
    expect(bed.orderService.getOrderStatus).toHaveBeenCalledTimes(1);
    const [passedContext, passedId] =
      bed.orderService.getOrderStatus.mock.calls[0];
    expect(passedContext).toEqual({ user: USER });
    expect(passedId).toBe('MC123');
  });

  it('购卡订单状态查询在未选店时正常放行（跨店本人单据不应抛 NO_ACCESSIBLE_STORE）', async () => {
    const bed = buildTestBed();

    await runRoute(
      bed,
      'getOrder',
      (request) =>
        bed.controller.getOrder(
          request.user as AuthenticatedUser,
          'MC123',
          {} as never,
        ),
      { businessMode: 'general', hasCurrentStore: false },
    );

    expect(bed.resolveCurrentContext).not.toHaveBeenCalled();
    expect(bed.orderService.getOrderStatus).toHaveBeenCalledWith(
      { user: USER },
      'MC123',
      { verify: undefined },
    );
  });

  it('餐饮当前店下：购卡/取参/确认支付/可购卡列表仍全部被 403 拦截', async () => {
    const bed = buildTestBed();
    const guardedInvocations: Array<(request: TestRequest) => unknown> = [
      (req) =>
        bed.controller.listPlans(
          req.clubCurrentContext as ClubCurrentContext,
          {},
        ),
      (req) =>
        bed.controller.createOrder(
          req.clubCurrentContext as ClubCurrentContext,
          {} as never,
        ),
      (req) =>
        bed.controller.createOrderPaymentParams(
          req.clubCurrentContext as ClubCurrentContext,
          'MC1',
          {} as never,
        ),
      (req) =>
        bed.controller.confirmOrderPaid(
          req.clubCurrentContext as ClubCurrentContext,
          'MC1',
        ),
    ];
    const methodNames = [
      'listPlans',
      'createOrder',
      'createOrderPaymentParams',
      'confirmOrderPaid',
    ] as const;

    for (let i = 0; i < guardedInvocations.length; i++) {
      await expect(
        runRoute(bed, methodNames[i], guardedInvocations[i], {
          businessMode: 'catering',
        }),
      ).rejects.toThrow(CLUB_CARD_CATERING_STORE_UNSUPPORTED_MESSAGE);
    }
    expect(bed.queryService.listPlans).not.toHaveBeenCalled();
    expect(bed.orderService.createOrder).not.toHaveBeenCalled();
    expect(bed.orderService.createOrderPaymentParams).not.toHaveBeenCalled();
    expect(bed.orderService.confirmOrderPaid).not.toHaveBeenCalled();
  });

  it('跨店本人卡包/详情豁免不放宽登录要求：无登录态一律拒绝', async () => {
    const bed = buildTestBed();

    await expect(
      runRoute(
        bed,
        'listMyCards',
        (request) =>
          bed.controller.listMyCards(
            request.user as AuthenticatedUser,
            {} as ListClubCardsQueryDto,
          ),
        { businessMode: 'catering', user: undefined },
      ),
    ).rejects.toThrow(ForbiddenException);
    expect(bed.queryService.listMyCards).not.toHaveBeenCalled();
  });
});
