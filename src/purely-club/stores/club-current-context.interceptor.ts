import {
  CallHandler,
  ExecutionContext,
  Injectable,
  NestInterceptor,
  UnauthorizedException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Observable } from 'rxjs';
import type { AuthenticatedUser } from '../../purely-profit/auth/strategies/jwt.strategy';
import { ClubCurrentStoreContextService } from './club-current-store-context.service';
import type { ClubCurrentContext } from './club-stores.types';

/**
 * 跳过当前门店上下文解析的元数据键。
 *
 * 只有显式声明该元数据的路由才跳过门店解析；未声明的所有模块与路由保持原行为。
 */
export const SKIP_CLUB_CURRENT_CONTEXT_KEY =
  'club:skipCurrentContextResolution';

interface ClubContextRequest {
  user?: AuthenticatedUser;
  clubCurrentContext?: ClubCurrentContext;
}

@Injectable()
export class ClubCurrentContextInterceptor implements NestInterceptor {
  constructor(
    private readonly reflector: Reflector,
    private readonly clubCurrentStoreContextService: ClubCurrentStoreContextService,
  ) {}

  async intercept(
    context: ExecutionContext,
    next: CallHandler,
  ): Promise<Observable<unknown>> {
    const request = context.switchToHttp().getRequest<ClubContextRequest>();
    if (!request.user) {
      // 当前请求未携带有效登录态，不应该到达此拦截器
      // 抛出更明确的异常以区分「未鉴权」和「上下文解析失败」
      throw new UnauthorizedException(
        '当前请求未鉴权，无法解析 purely-club 上下文',
      );
    }

    const skipCurrentContext = this.reflector.getAllAndOverride<boolean>(
      SKIP_CLUB_CURRENT_CONTEXT_KEY,
      [context.getHandler(), context.getClass()],
    );
    if (skipCurrentContext === true) {
      // 只依赖登录用户的路由：不强解析当前门店，也不伪造 clubCurrentContext
      return next.handle();
    }

    if (!request.clubCurrentContext) {
      request.clubCurrentContext =
        await this.clubCurrentStoreContextService.resolveCurrentContext(
          request.user,
        );
    }

    return next.handle();
  }
}
