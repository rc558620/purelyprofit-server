import {
  ForbiddenException,
  Injectable,
  Logger,
  UnauthorizedException,
} from '@nestjs/common';
import type { Socket } from 'socket.io';
import { PrismaService } from '../../prisma/prisma.service';
import type { PermissionCode } from '../../purely-profit/access-control/access-control.constants';
import { CommerceAccessService } from '../../purely-profit/commerce/commerce-access.service';
import {
  CLUB_SCAN_ORDERING_ERROR_CODE,
  clubScanOrderingError,
} from './club-scan-ordering.errors';
import { ScanOrderingRealtimeService } from './scan-ordering-realtime.service';
import { ScanOrderingSocketAuthService } from './scan-ordering-socket-auth.service';
import type {
  JoinOrderPayload,
  JoinRoomResult,
  JoinSessionPayload,
  JoinStorePayload,
  JoinStoreRoomResult,
  JoinVoucherOrderPayload,
} from './scan-ordering-socket.types';

/** 在线态心跳刷新间隔（毫秒）：早于在线态 TTL，保证长连接期间门店持续视为在线 */
const SPACE_STORE_PRESENCE_REFRESH_INTERVAL_MS = 5 * 60 * 1000;

/** 门店维度房间订阅的权限口径（订阅事件、权限集、拒绝文案）。 */
interface StoreRoomSubscriptionSpec {
  event: string;
  storeId: number;
  permissions: readonly PermissionCode[];
  forbiddenMessage: string;
}

/**
 * 扫码点餐 Socket 房间订阅：归属校验 + 门店权限校验 + 入房。
 * gateway 只保留 `@SubscribeMessage` 装饰器与协议类型，业务判定收敛在此。
 */
@Injectable()
export class ScanOrderingSubscriptionService {
  private readonly logger = new Logger(ScanOrderingSubscriptionService.name);
  /** 本实例上已订阅空间门店房间的连接（用于周期性刷新 Redis 在线态 TTL） */
  private readonly spaceStoreConnections = new Map<string, number>();
  private presenceHeartbeatTimer: ReturnType<typeof setInterval> | null = null;

  constructor(
    private readonly prisma: PrismaService,
    private readonly commerceAccessService: CommerceAccessService,
    private readonly realtimeService: ScanOrderingRealtimeService,
    private readonly socketAuthService: ScanOrderingSocketAuthService,
  ) {}

  /** C 端会员订阅自己的扫码点餐订单。 */
  async subscribeOrder(
    client: Socket,
    payload: JoinOrderPayload,
  ): Promise<JoinRoomResult> {
    const identity = this.socketAuthService.identityOf(client);
    this.logger.debug(
      `subscribe.order requested: socketId=${client.id}, userId=${identity.userId}, orderId=${payload.orderId}`,
    );
    const order = await this.prisma.scanOrders.findFirst({
      where: {
        id: payload.orderId,
        clubUserId: identity.userId,
        deletedAt: null,
      },
      select: { id: true },
    });
    if (!order)
      throw new UnauthorizedException(
        clubScanOrderingError(
          CLUB_SCAN_ORDERING_ERROR_CODE.AUTH_WS_ORDER_SUBSCRIBE_FORBIDDEN,
          '无权订阅该订单',
        ),
      );
    const room = this.realtimeService.orderRoom(order.id);
    await this.joinRoom(client, 'subscribe.order', room);
    return { room };
  }

  /** C 端会员订阅自己的点餐会话。 */
  async subscribeSession(
    client: Socket,
    payload: JoinSessionPayload,
  ): Promise<JoinRoomResult> {
    const identity = this.socketAuthService.identityOf(client);
    this.logger.debug(
      `subscribe.session requested: socketId=${client.id}, userId=${identity.userId}, sessionId=${payload.sessionId}`,
    );
    const session = await this.prisma.scanOrderingSession.findFirst({
      where: {
        id: payload.sessionId,
        clubUserId: identity.userId,
        deletedAt: null,
      },
      select: { id: true },
    });
    if (!session)
      throw new UnauthorizedException(
        clubScanOrderingError(
          CLUB_SCAN_ORDERING_ERROR_CODE.AUTH_WS_SESSION_SUBSCRIBE_FORBIDDEN,
          '无权订阅该点餐会话',
        ),
      );
    const room = this.realtimeService.sessionRoom(session.id);
    await this.joinRoom(client, 'subscribe.session', room);
    return { room };
  }

  /** C 端会员订阅自己的团购券订单核销/退款状态。 */
  async subscribeVoucherOrder(
    client: Socket,
    payload: JoinVoucherOrderPayload,
  ): Promise<JoinRoomResult> {
    const identity = this.socketAuthService.identityOf(client);
    this.logger.debug(
      `subscribe.voucher-order requested: socketId=${client.id}, userId=${identity.userId}, orderNo=${payload.orderNo}`,
    );
    // 与 subscribe.order 对齐：强制归属校验，
    // 否则任何登录用户凭 orderNo 即可订阅他人团购券订单的核销/退款实时状态。
    const order = await this.prisma.clubVoucherOrder.findFirst({
      where: {
        orderNo: payload.orderNo,
        userId: identity.userId,
      },
      select: { orderNo: true },
    });
    if (!order)
      throw new UnauthorizedException(
        clubScanOrderingError(
          CLUB_SCAN_ORDERING_ERROR_CODE.AUTH_WS_VOUCHER_SUBSCRIBE_FORBIDDEN,
          '该团购券订单不存在',
        ),
      );
    const room = this.realtimeService.voucherOrderRoom(payload.orderNo);
    await this.joinRoom(client, 'subscribe.voucher-order', room);
    return { room };
  }

  /** 商家端订阅门店团购券订单房间。 */
  async subscribeVoucherStore(
    client: Socket,
    payload: JoinStorePayload,
  ): Promise<JoinStoreRoomResult> {
    // 团购券订单实时订阅按门店真实业态选择权限：
    // - 非餐饮沿用 space:view / operation-entry:create；
    // - 餐饮基于 scan-ordering:view（不再要求 space:view，也不因仅有操作权限放行）。
    const store = await this.prisma.store.findUnique({
      where: { id: payload.storeId },
      select: { businessMode: true },
    });
    if (!store?.businessMode) {
      throw new ForbiddenException('无权订阅该门店团购券订单');
    }
    const isCateringStore = store.businessMode === 'catering';
    await this.assertStoreSubscribable(client, {
      event: 'subscribe.voucher-store',
      storeId: payload.storeId,
      permissions: isCateringStore
        ? ['scan-ordering:view']
        : ['space:view', 'operation-entry:create'],
      forbiddenMessage: '无权订阅该门店团购券订单',
    });
    const room = this.realtimeService.voucherOrderStoreRoom(payload.storeId);
    await this.joinRoom(client, 'subscribe.voucher-store', room);
    return { room, storeId: payload.storeId };
  }

  /** 商家端订阅扫码点餐门店房间。 */
  async subscribeStore(
    client: Socket,
    payload: JoinStorePayload,
  ): Promise<JoinStoreRoomResult> {
    await this.assertStoreSubscribable(client, {
      event: 'subscribe.store',
      storeId: payload.storeId,
      permissions: ['scan-ordering:view', 'scan-ordering:order-process'],
      forbiddenMessage: '无权订阅该门店',
    });
    const room = this.realtimeService.storeRoom(payload.storeId);
    await this.joinRoom(client, 'subscribe.store', room);
    return { room, storeId: payload.storeId };
  }

  /** 自助下单门店房间订阅（purelyProfit 商家端新订单弹窗），权限与扫码点餐分开 */
  async subscribeSelfOrderingStore(
    client: Socket,
    payload: JoinStorePayload,
  ): Promise<JoinStoreRoomResult> {
    await this.assertStoreSubscribable(client, {
      event: 'subscribe.self-ordering-store',
      storeId: payload.storeId,
      permissions: ['self-ordering:view', 'self-ordering:order-process'],
      forbiddenMessage: '无权订阅该门店',
    });
    const room = this.realtimeService.selfOrderingStoreRoom(payload.storeId);
    await this.joinRoom(client, 'subscribe.self-ordering-store', room);
    return { room, storeId: payload.storeId };
  }

  /** 空间管理门店房间订阅（结账完成广播，商家端空间管理页实时刷新房态） */
  async subscribeSpaceStore(
    client: Socket,
    payload: JoinStorePayload,
  ): Promise<JoinStoreRoomResult> {
    await this.assertStoreSubscribable(client, {
      event: 'subscribe.space-store',
      storeId: payload.storeId,
      permissions: ['space:view'],
      forbiddenMessage: '无权订阅该门店空间状态',
    });
    const room = this.realtimeService.spaceStoreRoom(payload.storeId);
    await this.joinRoom(client, 'subscribe.space-store', room);
    // 记录门店在线订阅态（分钟任务据此跳过无人在线门店的计算）；
    // 断开连接时清理，TTL 兜底进程异常退出，周期心跳续期长连接
    this.spaceStoreConnections.set(client.id, payload.storeId);
    this.ensurePresenceHeartbeat();
    await this.realtimeService.trackSpaceStorePresence(
      payload.storeId,
      client.id,
    );
    if (typeof client.once === 'function') {
      client.once('disconnect', () => {
        this.spaceStoreConnections.delete(client.id);
        this.stopPresenceHeartbeatIfIdle();
        void this.realtimeService.clearSpaceStorePresence(
          payload.storeId,
          client.id,
        );
      });
    }
    return { room, storeId: payload.storeId };
  }

  /** 启动在线态心跳：只在本实例存在空间门店订阅时运行，避免空转定时器 */
  private ensurePresenceHeartbeat(): void {
    if (this.presenceHeartbeatTimer) return;
    this.presenceHeartbeatTimer = setInterval(() => {
      this.spaceStoreConnections.forEach((storeId, socketId) => {
        void this.realtimeService.trackSpaceStorePresence(storeId, socketId);
      });
    }, SPACE_STORE_PRESENCE_REFRESH_INTERVAL_MS);
    // 心跳不应阻止进程退出
    this.presenceHeartbeatTimer.unref?.();
  }

  private stopPresenceHeartbeatIfIdle(): void {
    if (this.spaceStoreConnections.size > 0) return;
    if (this.presenceHeartbeatTimer) {
      clearInterval(this.presenceHeartbeatTimer);
      this.presenceHeartbeatTimer = null;
    }
  }

  /** 门店维度订阅统一权限校验，失败时保留可定位的审计日志。 */
  private async assertStoreSubscribable(
    client: Socket,
    spec: StoreRoomSubscriptionSpec,
  ): Promise<void> {
    const identity = this.socketAuthService.identityOf(client);
    this.logger.debug(
      `${spec.event} requested: socketId=${client.id}, userId=${identity.userId}, storeId=${spec.storeId}`,
    );
    try {
      await this.commerceAccessService.ensureCanAccessStoreWithAnyPermission(
        this.socketAuthService.toAuthenticatedUser(identity),
        spec.storeId,
        spec.permissions,
        spec.forbiddenMessage,
      );
    } catch (error) {
      const logLine = `${spec.event} failed: socketId=${client.id}, userId=${identity.userId}, storeId=${spec.storeId}, membership=${JSON.stringify(identity.currentMembership)}, error=${error instanceof Error ? error.message : String(error)}`;
      // 权限不满足属于可预期的订阅边界拒绝（前端传错/缓存门店分叉），不是服务端未处理异常：
      // 降级为 warn 且不输出堆栈，避免客户端重试时持续刷 ERROR 告警
      if (
        error instanceof ForbiddenException ||
        error instanceof UnauthorizedException
      ) {
        this.logger.warn(logLine);
      } else {
        this.logger.error(
          logLine,
          error instanceof Error ? error.stack : undefined,
        );
      }
      throw error;
    }
  }

  private async joinRoom(
    client: Socket,
    event: string,
    room: string,
  ): Promise<void> {
    await client.join(room);
    this.logger.debug(`${event} joined: socketId=${client.id}, room=${room}`);
  }
}
