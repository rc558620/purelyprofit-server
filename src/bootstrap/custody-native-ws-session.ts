// 客存原生 WebSocket 单连接会话状态机（订阅串行队列 + 旧房清理 + 明确 ACK / 失败语义）
import { Logger } from '@nestjs/common';
import type {
  CustodyRealtimeEvent,
  CustodyRealtimePayload,
} from '../purely-club/custody/custody-realtime.service';

type RawData = string | Buffer | ArrayBuffer | Buffer[];

interface ClientMessage {
  type?: string;
  storeId?: number;
}

export interface CustodyNativeWsSessionOptions {
  send: (message: Record<string, unknown>) => void;
  resolveMemberId: (storeId: number) => Promise<number | null>;
  subscribeMemberRoom: (
    memberId: number,
    onEvent: (
      event: CustodyRealtimeEvent,
      payload: CustodyRealtimePayload,
    ) => void,
  ) => () => void;
  logger?: Logger;
}

const requirePositiveStoreId = (value: unknown): number | null => {
  const storeId = Number(value);
  return Number.isInteger(storeId) && storeId > 0 ? storeId : null;
};

const parseClientMessage = (raw: RawData): ClientMessage | null => {
  try {
    const text =
      typeof raw === 'string'
        ? raw
        : Array.isArray(raw)
          ? Buffer.concat(raw).toString('utf8')
          : raw instanceof ArrayBuffer
            ? Buffer.from(new Uint8Array(raw)).toString('utf8')
            : raw.toString('utf8');
    const parsed = JSON.parse(text) as ClientMessage | null;
    return parsed && typeof parsed.type === 'string' ? parsed : null;
  } catch {
    return null;
  }
};

/**
 * 为什么必须串行队列：
 * 原实现 URL 首帧订阅、onReady 重放、客户端消息三条链路并发 await resolveMemberId，
 * 先发起但后完成的旧门店订阅会最后覆盖 subscribedStoreId 与 unsubscribeMember，
 * 造成「前端订了 B 店，socket 却永久留在 A 店房间」。
 * 同时 `NO_MEMBER_PROFILE` 分支原先不清旧订阅也不回 storeId，前后端订阅认知彻底分裂。
 */
export class CustodyNativeWsSession {
  private readonly logger: Logger;
  private unsubscribeMember: (() => void) | null = null;
  private subscribedStoreId: number | null = null;
  private closed = false;
  private subscriptionSeq = 0;
  private queue: Promise<void> = Promise.resolve();

  constructor(private readonly options: CustodyNativeWsSessionOptions) {
    this.logger = options.logger ?? new Logger('CustodyNativeWsSession');
  }

  /** 同步入口：解析失败只回错误帧；业务订阅进入串行队列保证 FIFO 顺序 */
  handleRawMessage(raw: RawData): void {
    if (this.closed) return;
    const message = parseClientMessage(raw);
    if (!message) {
      this.options.send({
        type: 'error',
        code: 'BAD_MESSAGE',
        message: '消息格式错误',
      });
      return;
    }
    if (message.type === 'ping') {
      this.options.send({ type: 'pong' });
      return;
    }
    if (message.type === 'unsubscribe.custody-member') {
      this.enqueue(() => {
        this.clearSubscription();
      });
      return;
    }
    const storeId = requirePositiveStoreId(message.storeId);
    if (storeId === null) {
      this.options.send({
        type: 'error',
        code: 'BAD_STORE_ID',
        message: '门店编号无效',
      });
      return;
    }
    this.subscribe(storeId);
  }

  subscribe(storeId: number): void {
    if (this.closed) return;
    this.enqueue(async () => {
      await this.subscribeNow(storeId);
    }, storeId);
  }

  /** 连接关闭 / 会话失效：立即退订当前房间并阻断后续排队任务产生副作用 */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.clearSubscription();
  }

  private enqueue(task: () => void | Promise<void>, storeId?: number): void {
    this.queue = this.runNextInQueue(task, storeId);
  }

  /** 串行消费队列：前一个任务 settle 后再执行下一个；异常就地捕获保证队列不断链 */
  private async runNextInQueue(
    task: () => void | Promise<void>,
    storeId?: number,
  ): Promise<void> {
    try {
      await this.queue;
      if (this.closed) return;
      await task();
    } catch (error: unknown) {
      this.logger.warn(
        `客存原生 WebSocket 处理任务失败: error=${error instanceof Error ? error.message : String(error)}`,
      );
      if (this.closed || storeId === undefined) return;
      // 订阅链路异常也保持「服务端无残留旧房」与客户端标记一致
      this.clearSubscription();
      this.options.send({
        type: 'error',
        code: 'SUBSCRIBE_FAILED',
        storeId,
        message: '订阅客存通知失败，请稍后重试',
      });
    }
  }

  private async subscribeNow(storeId: number): Promise<void> {
    const memberId = await this.options.resolveMemberId(storeId);
    // await 期间连接可能已关闭：不得把已死连接的回调挂进房间
    if (this.closed) return;

    if (memberId === null) {
      this.clearSubscription();
      this.logger.warn(
        `客存订阅无会员档案，已清空本连接订阅: storeId=${storeId}`,
      );
      this.options.send({
        type: 'error',
        code: 'NO_MEMBER_PROFILE',
        storeId,
        message: '该门店未登记会员档案，无法接收客存通知',
      });
      return;
    }

    if (this.subscribedStoreId === storeId && this.unsubscribeMember) {
      // 幂等重订阅（如重连/补发帧）：不重复挂回调，但必须重发 ACK 让客户端确认状态
      this.options.send({
        type: 'subscribed.custody-member',
        storeId,
        memberId,
      });
      return;
    }

    this.clearSubscription();
    const currentSeq = this.subscriptionSeq;
    this.unsubscribeMember = this.options.subscribeMemberRoom(
      memberId,
      (event, payload) => {
        // 双重保险：即便旧房间退订回调清理滞后，迟到事件也不得发给当前已换房的连接
        if (this.closed || this.subscriptionSeq !== currentSeq) return;
        this.options.send({ type: event, payload });
      },
    );
    this.subscribedStoreId = storeId;
    this.options.send({
      type: 'subscribed.custody-member',
      storeId,
      memberId,
    });
  }

  private clearSubscription(): void {
    this.subscriptionSeq += 1;
    this.unsubscribeMember?.();
    this.unsubscribeMember = null;
    this.subscribedStoreId = null;
  }
}
