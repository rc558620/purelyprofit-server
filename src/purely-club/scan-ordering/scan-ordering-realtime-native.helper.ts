/**
 * 扫码点餐原生 WebSocket 本地订阅者注册表（按 orderId / orderNo 索引）。
 * 仅管理本 Worker 内存中的监听器，跨 Worker 广播仍由 Redis 实时消息分发触发。
 */
type NativeListener = (payload: unknown) => void;

export class NativeRealtimeSubscriberRegistry {
  private readonly orderSubscribers = new Map<number, Set<NativeListener>>();
  private readonly voucherOrderSubscribers = new Map<
    string,
    Set<NativeListener>
  >();
  private readonly selfOrderSubscribers = new Map<
    string,
    Set<NativeListener>
  >();

  constructor(
    private readonly onSubscriberCountChange?: (total: number) => void,
  ) {}

  subscribeOrder(orderId: number, listener: NativeListener): () => void {
    return this.register(this.orderSubscribers, orderId, listener);
  }

  subscribeVoucherOrder(orderNo: string, listener: NativeListener): () => void {
    return this.register(this.voucherOrderSubscribers, orderNo, listener);
  }

  hasOrderSubscriber(orderId: number): boolean {
    return this.orderSubscribers.has(orderId);
  }

  hasVoucherOrderSubscriber(orderNo: string): boolean {
    return this.voucherOrderSubscribers.has(orderNo);
  }

  subscribeSelfOrder(orderNo: string, listener: NativeListener): () => void {
    return this.register(this.selfOrderSubscribers, orderNo, listener);
  }

  hasSelfOrderSubscriber(orderNo: string): boolean {
    return this.selfOrderSubscribers.has(orderNo);
  }

  publishSelfOrder(orderNo: string, message: unknown): void {
    this.emitToListeners(this.selfOrderSubscribers.get(orderNo), message);
  }

  publishOrder(orderId: number, message: unknown): void {
    this.emitToListeners(this.orderSubscribers.get(orderId), message);
  }

  publishVoucherOrder(orderNo: string, message: unknown): void {
    this.emitToListeners(this.voucherOrderSubscribers.get(orderNo), message);
  }

  private register<K>(
    registry: Map<K, Set<NativeListener>>,
    key: K,
    listener: NativeListener,
  ): () => void {
    const listeners = registry.get(key) ?? new Set<NativeListener>();
    listeners.add(listener);
    registry.set(key, listeners);
    this.notifyCountChange();
    return () => {
      const current = registry.get(key);
      if (!current) return;
      current.delete(listener);
      if (current.size === 0) registry.delete(key);
      this.notifyCountChange();
    };
  }

  private notifyCountChange(): void {
    this.onSubscriberCountChange?.(
      this.orderSubscribers.size +
        this.voucherOrderSubscribers.size +
        this.selfOrderSubscribers.size,
    );
  }

  private emitToListeners(
    listeners: Set<NativeListener> | undefined,
    message: unknown,
  ): void {
    for (const listener of listeners ?? []) {
      listener(message);
    }
  }
}
