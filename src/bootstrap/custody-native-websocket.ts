// 客存 C 端原生 WebSocket 路由（微信小程序专用，/api/ws/custody）：
// - 握手鉴权与 60s 会话活性周期复核（CustodyWsAuthService，与 HTTP 会话口径一致）
// - 订阅串行状态机（CustodyNativeWsSession），杜绝并发订阅覆盖与旧房残留
// - 推送格式 `{ type: 事件名, payload }`，订阅成功回 `subscribed.custody-member` ACK
//
// 注意：@fastify/websocket 插件已由 registerScanOrderingNativeWebsocket 注册，
// 本函数只追加路由，重复 register 会抛插件已注册错误。
import { Logger } from '@nestjs/common';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import type { FastifyInstance } from 'fastify';
import { PrismaService } from '../prisma/prisma.service';
import {
  CustodyRealtimeService,
  type CustodyRealtimeEvent,
  type CustodyRealtimePayload,
} from '../purely-club/custody/custody-realtime.service';
import { CustodyWsAuthService } from '../purely-club/custody/custody-ws-auth.service';
import { resolveCustodyMemberId } from '../shared/custody/custody-member.resolver';
import { CustodyNativeWsSession } from './custody-native-ws-session';

type RawData = string | Buffer | ArrayBuffer | Buffer[];

interface WebSocket {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, data?: string): void;
  on(event: 'message', listener: (raw: RawData) => void): void;
  on(event: 'close' | 'error', listener: () => void): void;
}

interface SocketStream {
  socket?: WebSocket;
}

const resolveWebSocket = (connection: unknown): WebSocket => {
  const stream = connection as SocketStream;
  const socket = stream.socket ?? (connection as WebSocket);
  if (typeof socket.send !== 'function' || typeof socket.on !== 'function') {
    throw new Error('原生 WebSocket 连接无效');
  }
  return socket;
};

const send = (socket: WebSocket, message: Record<string, unknown>): void => {
  if (socket.readyState === 1) socket.send(JSON.stringify(message));
};

const requireStoreId = (value: unknown): number | null => {
  const storeId = Number(value);
  return Number.isInteger(storeId) && storeId > 0 ? storeId : null;
};

/** C 端客存原生通道允许的 accountScope / audience（与 ClubJwtAuthGuard 一致） */
const CLUB_WS_AUTH_OPTIONS = {
  allowedScopes: ['purely_club', 'developer'] as const,
  allowedAudiences: ['purely_club', 'developer'] as const,
};

/** 会话活性周期复核间隔：被顶下线 / 登出 / 封禁后最多 60s 内断开并退订 WS */
const WS_SESSION_RECHECK_INTERVAL_MS = 60_000;

export function registerCustodyNativeWebsocket(
  app: NestFastifyApplication,
): void {
  const fastify = app.getHttpAdapter().getInstance() as FastifyInstance;
  const logger = new Logger('CustodyNativeWebsocket');
  const wsAuthService = app.get(CustodyWsAuthService);
  const prisma = app.get(PrismaService);
  const realtime = app.get(CustodyRealtimeService);

  fastify.get('/api/ws/custody', { websocket: true }, (connection, request) => {
    const socket = resolveWebSocket(connection);
    const { token, storeId: storeIdQuery } = request.query as {
      token?: string;
      storeId?: string;
    };
    const rawToken = token ?? '';
    const earlyMessages: RawData[] = [];
    let session: CustodyNativeWsSession | null = null;
    let closed = false;
    let recheckTimer: ReturnType<typeof setInterval> | null = null;

    const cleanup = (): void => {
      if (closed) return;
      closed = true;
      if (recheckTimer) clearInterval(recheckTimer);
      recheckTimer = null;
      session?.close();
      session = null;
      earlyMessages.length = 0;
    };

    socket.on('message', (raw: RawData) => {
      if (closed) return;
      if (session) {
        session.handleRawMessage(raw);
      } else {
        earlyMessages.push(raw);
      }
    });
    socket.on('close', cleanup);
    socket.on('error', cleanup);

    const closeUnauthorized = (message: string): void => {
      send(socket, { type: 'error', code: 'UNAUTHORIZED', message });
      try {
        socket.close(4001, 'unauthorized');
      } finally {
        cleanup();
      }
    };

    void (async (): Promise<void> => {
      try {
        const verified = await wsAuthService.verifyToken(
          rawToken,
          CLUB_WS_AUTH_OPTIONS,
        );
        if (closed || socket.readyState !== 1) {
          cleanup();
          return;
        }

        session = new CustodyNativeWsSession({
          logger,
          send: (message) => send(socket, message),
          resolveMemberId: (storeId) =>
            resolveCustodyMemberId(prisma, storeId, {
              clubUserId: verified.userId,
              phone: verified.phone,
            }),
          subscribeMemberRoom: (
            memberId: number,
            onEvent: (
              event: CustodyRealtimeEvent,
              payload: CustodyRealtimePayload,
            ) => void,
          ) => realtime.subscribeMember(memberId, onEvent),
        });

        send(socket, { type: 'authenticated' });

        // URL 带 storeId 的首帧订阅先于消息缓冲入队，同店重复订阅由状态机幂等合并并回 ACK
        const initialStoreId = requireStoreId(storeIdQuery);
        if (initialStoreId !== null) {
          session.subscribe(initialStoreId);
        }
        for (const raw of earlyMessages) {
          session?.handleRawMessage(raw);
        }
        earlyMessages.length = 0;

        const recheckSession = async (): Promise<void> => {
          try {
            await wsAuthService.verifyToken(rawToken, CLUB_WS_AUTH_OPTIONS);
            if (closed || socket.readyState !== 1) cleanup();
          } catch {
            if (!closed) closeUnauthorized('登录态已失效，请重新登录');
          }
        };
        recheckTimer = setInterval(() => {
          void recheckSession();
        }, WS_SESSION_RECHECK_INTERVAL_MS);
        recheckTimer.unref?.();
      } catch (error) {
        if (!closed) {
          logger.warn(
            `客存原生 WebSocket 握手鉴权拒绝: reason=${error instanceof Error ? error.message : String(error)}`,
          );
          closeUnauthorized('认证失败，请重新登录');
        }
      }
    })();
  });
}
