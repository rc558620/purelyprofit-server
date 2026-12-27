// 客存 Socket.IO 网关：服务 B 端门店房间与 C 端 H5 会员房间。
//
// C 端微信小程序走 `/api/ws/custody` 原生 WebSocket；本命名空间用于 B 端与 C 端 H5。
// 鉴权复用 CustodyWsAuthService（sessionVersion / sessionActive / 封禁 / scope / aud），
// 订阅时复核会话并先退出旧房间，避免换店后仍留在旧房间收跨店/跨会员推送。
import {
  CLUB_CUSTODY_ERROR_CODE,
  clubCustodyError,
} from './club-custody.errors';
import {
  ConnectedSocket,
  MessageBody,
  OnGatewayConnection,
  SubscribeMessage,
  WebSocketGateway,
  WebSocketServer,
} from '@nestjs/websockets';
import {
  BadRequestException,
  ForbiddenException,
  Logger,
  UnauthorizedException,
} from '@nestjs/common';
import type { Namespace, Socket } from 'socket.io';
import { PrismaService } from '../../prisma/prisma.service';
import { CommerceAccessService } from '../../purely-profit/commerce/commerce-access.service';
import type { AuthenticatedAccountScope } from '../../shared/auth/auth-account.types';
import { resolveCustodyMemberId } from '../../shared/custody/custody-member.resolver';
import {
  CUSTODY_NAMESPACE,
  CustodyRealtimeService,
} from './custody-realtime.service';
import {
  CustodyWsAuthService,
  type CustodyWsVerifiedIdentity,
  type CustodyWsAuthOptions,
} from './custody-ws-auth.service';

interface SocketData {
  token?: string;
  identity?: CustodyWsVerifiedIdentity;
  custodyStoreRoom?: string;
  custodyMemberRoom?: string;
}

interface JoinStorePayload {
  storeId: number;
}

interface SubscribeMemberResult {
  room: string;
  storeId: number;
  memberId: number;
}

const SOCKET_WS_AUTH_OPTIONS: CustodyWsAuthOptions = {
  allowedScopes: ['purely_profit', 'purely_club', 'developer'],
  allowedAudiences: ['purely_profit', 'purely_club', 'developer'],
  withMembership: true,
};

const PROFIT_WS_SCOPES: readonly AuthenticatedAccountScope[] = [
  'purely_profit',
  'developer',
];
const CLUB_WS_SCOPES: readonly AuthenticatedAccountScope[] = [
  'purely_club',
  'developer',
];

@WebSocketGateway({
  namespace: CUSTODY_NAMESPACE,
  path: '/socket.io',
  transports: ['websocket', 'polling'],
  allowUpgrades: true,
  cors: { origin: true, credentials: true },
})
export class CustodyGateway implements OnGatewayConnection {
  @WebSocketServer()
  server: Namespace;

  private readonly logger = new Logger(CustodyGateway.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly commerceAccessService: CommerceAccessService,
    private readonly wsAuthService: CustodyWsAuthService,
    private readonly realtimeService: CustodyRealtimeService,
  ) {}

  afterInit(server: Namespace): void {
    this.realtimeService.bindNamespace(server);
    server.use((client, next) => {
      void this.authenticateBeforeConnection(client, next);
    });
  }

  handleConnection(client: Socket): void {
    const identity = this.dataOf(client).identity;
    if (!identity) {
      client.disconnect(true);
      return;
    }
    this.logger.log(
      `custody socket connected: id=${client.id}, userId=${identity.userId}`,
    );
    client.on('disconnect', (reason) => {
      this.logger.log(
        `custody socket disconnected: id=${client.id}, userId=${identity.userId}, reason=${reason}`,
      );
    });
  }

  /** B 端订阅门店房间：校验产品线 scope、会话活性与门店权限，换店先退旧房间 */
  @SubscribeMessage('subscribe.custody-store')
  async subscribeCustodyStore(
    @ConnectedSocket() client: Socket,
    @MessageBody() payload: JoinStorePayload,
  ): Promise<{ room: string; storeId: number }> {
    const identity = await this.requireFreshIdentity(client);
    const data = this.dataOf(client);
    try {
      if (!PROFIT_WS_SCOPES.includes(identity.accountScope)) {
        throw new ForbiddenException('当前账号产品线不可订阅商家门店房间');
      }
      const storeId = this.requireStoreId(payload?.storeId);
      await this.commerceAccessService.ensureCanAccessStoreWithAnyPermission(
        this.wsAuthService.toAuthenticatedUser(identity),
        storeId,
        ['custody:view', 'custody:pickup'],
        '无权订阅该门店客存',
      );
      const room = this.realtimeService.storeRoom(storeId);
      if (data.custodyStoreRoom && data.custodyStoreRoom !== room) {
        await client.leave(data.custodyStoreRoom);
      }
      await client.join(room);
      data.custodyStoreRoom = room;
      this.logger.log(
        `subscribe.custody-store joined: socketId=${client.id}, userId=${identity.userId}, room=${room}`,
      );
      return { room, storeId };
    } catch (error) {
      // 目标房间订阅失败时退出旧门店房间，避免前端已切店却仍收旧店事件
      await this.leaveStoreRoom(client);
      throw error;
    }
  }

  /** C 端 H5 订阅本人会员房间：按 clubUserId 优先解析；无档案或失败先退出旧会员房间 */
  @SubscribeMessage('subscribe.custody-member')
  async subscribeCustodyMember(
    @ConnectedSocket() client: Socket,
    @MessageBody() payload: JoinStorePayload,
  ): Promise<SubscribeMemberResult> {
    const identity = await this.requireFreshIdentity(client);
    try {
      if (!CLUB_WS_SCOPES.includes(identity.accountScope)) {
        throw new ForbiddenException('当前账号产品线不可订阅会员房间');
      }
      const storeId = this.requireStoreId(payload?.storeId);
      const memberId = await resolveCustodyMemberId(this.prisma, storeId, {
        clubUserId: identity.userId,
        phone: identity.phone,
      });
      if (memberId === null) {
        throw new BadRequestException(
          clubCustodyError(
            CLUB_CUSTODY_ERROR_CODE.RESOURCE_MEMBER_NOT_FOUND,
            '该门店无会员档案，无法订阅客存通知',
          ),
        );
      }
      const room = this.realtimeService.memberRoom(memberId);
      await this.leaveMemberRoom(client);
      await client.join(room);
      this.dataOf(client).custodyMemberRoom = room;
      this.logger.log(
        `subscribe.custody-member joined: socketId=${client.id}, room=${room}`,
      );
      return { room, storeId, memberId };
    } catch (error) {
      await this.leaveMemberRoom(client);
      throw error;
    }
  }

  private async requireFreshIdentity(
    client: Socket,
  ): Promise<CustodyWsVerifiedIdentity> {
    const data = this.dataOf(client);
    if (!data.token) {
      throw new UnauthorizedException('连接缺少访问令牌');
    }
    try {
      const identity = await this.wsAuthService.verifyToken(
        data.token,
        SOCKET_WS_AUTH_OPTIONS,
      );
      data.identity = identity;
      return identity;
    } catch (error) {
      await this.leaveStoreRoom(client);
      await this.leaveMemberRoom(client);
      throw error;
    }
  }

  private async leaveStoreRoom(client: Socket): Promise<void> {
    const data = this.dataOf(client);
    if (data.custodyStoreRoom) {
      await client.leave(data.custodyStoreRoom);
      data.custodyStoreRoom = undefined;
    }
  }

  private async leaveMemberRoom(client: Socket): Promise<void> {
    const data = this.dataOf(client);
    if (data.custodyMemberRoom) {
      await client.leave(data.custodyMemberRoom);
      data.custodyMemberRoom = undefined;
    }
  }

  private requireStoreId(value: unknown): number {
    const storeId = Number(value);
    if (!Number.isInteger(storeId) || storeId <= 0) {
      throw new BadRequestException(
        clubCustodyError(
          CLUB_CUSTODY_ERROR_CODE.PARAM_STORE_ID_INVALID,
          '门店编号无效',
        ),
      );
    }
    return storeId;
  }

  private async authenticateBeforeConnection(
    client: Socket,
    next: (error?: Error) => void,
  ): Promise<void> {
    try {
      const rawToken = this.extractToken(client);
      const identity = await this.wsAuthService.verifyToken(
        rawToken,
        SOCKET_WS_AUTH_OPTIONS,
      );
      const data = this.dataOf(client);
      data.token = rawToken;
      data.identity = identity;
      next();
    } catch (_error) {
      this.logger.warn(`拒绝未鉴权客存 Socket 连接: ${client.id}`);
      next(new Error('认证失败，请重新登录'));
    }
  }

  private extractToken(client: Socket): string {
    const rawToken =
      client.handshake.auth?.token ??
      client.handshake.headers.authorization?.replace(/^Bearer\s+/i, '');
    if (typeof rawToken !== 'string' || !rawToken) {
      throw new UnauthorizedException(
        clubCustodyError(
          CLUB_CUSTODY_ERROR_CODE.AUTH_WS_TOKEN_MISSING,
          '缺少访问令牌',
        ),
      );
    }
    return rawToken;
  }

  private dataOf(client: Socket): SocketData {
    return client.data as SocketData;
  }
}
