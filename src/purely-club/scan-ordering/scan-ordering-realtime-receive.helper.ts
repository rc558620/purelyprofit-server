/**
 * 扫码点餐实时消息接收端处理：JSON 解析、批量预览 envelope 本地展开、
 * 分片模式非本机活跃门店消息 O(1) 本地丢弃。
 */
import { readPositiveInt } from './scan-ordering-realtime.shared';
import {
  dispatchRealtimeMessage,
  type RealtimeDispatchDeps,
} from './scan-ordering-realtime-dispatch.helper';
import { shouldDispatchLocally } from './scan-ordering-realtime-shard.helper';
import {
  SPACE_LIVE_PREVIEW_BATCH_EVENT,
  type RealtimeMessage,
  type SpaceSessionLivePreviewPayload,
} from './scan-ordering-realtime.types';

export interface RealtimeReceiveDeps {
  shardedEnabled: () => boolean;
  dispatchDeps: RealtimeDispatchDeps;
  hasLocalActiveStore: (storeId: number) => boolean;
  hasNativeOrderSubscriber: (orderId: number) => boolean;
  hasNativeVoucherSubscriber: (orderNo: string) => boolean;
  hasNativeSelfOrderSubscriber?: (orderNo: string) => boolean;
}

interface PreviewBatchEnvelope {
  storeId: number;
  items: SpaceSessionLivePreviewPayload[];
}

export const handleRealtimeRedisMessage = async (
  raw: string,
  deps: RealtimeReceiveDeps,
): Promise<void> => {
  const logger = deps.dispatchDeps.logger;
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (parsed.event === SPACE_LIVE_PREVIEW_BATCH_EVENT) {
      await dispatchPreviewBatchLocally(parsed.payload, deps);
      return;
    }
    const realtimeMessage = parsed as unknown as RealtimeMessage;
    if (
      !realtimeMessage ||
      typeof realtimeMessage.event !== 'string' ||
      !realtimeMessage.payload ||
      typeof realtimeMessage.payload !== 'object'
    ) {
      return;
    }
    if (!shouldDispatchLocallyForReceive(realtimeMessage, deps)) return;
    await dispatchRealtimeMessage(realtimeMessage, deps.dispatchDeps);
  } catch (error) {
    logger.error(
      `解析扫码点餐实时事件失败: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
};

/**
 * 批量预览在 Worker 本地逐项走原有单条空间事件分发逻辑：
 * 前端仍收到一条条的 `space_session.live_preview`（payload 逐字段一致），
 * 且绝不触发原生 WS 回调，也绝不会把内部批量事件名发给客户端。
 */
const dispatchPreviewBatchLocally = async (
  payload: unknown,
  deps: RealtimeReceiveDeps,
): Promise<void> => {
  const batch = readPreviewBatchEnvelope(payload);
  if (!batch) return;
  const logger = deps.dispatchDeps.logger;
  if (deps.shardedEnabled() && !deps.hasLocalActiveStore(batch.storeId)) {
    // 空间实时预览没有原生订阅者，本机无该门店活跃连接时整批 O(1) 丢弃
    return;
  }
  try {
    for (const item of batch.items) {
      if (!item || typeof item !== 'object') continue;
      await dispatchRealtimeMessage(
        {
          event: 'space_session.live_preview',
          payload: item as unknown as Record<string, unknown>,
        },
        deps.dispatchDeps,
      );
    }
  } catch (error) {
    logger.error(
      `分发空间预览批量事件失败: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
};

const readPreviewBatchEnvelope = (
  value: unknown,
): PreviewBatchEnvelope | null => {
  if (!value || typeof value !== 'object') return null;
  const record = value as { storeId?: unknown; items?: unknown };
  const storeId = readPositiveInt(record.storeId);
  if (!storeId || !Array.isArray(record.items)) return null;
  return { storeId, items: record.items as SpaceSessionLivePreviewPayload[] };
};

const shouldDispatchLocallyForReceive = (
  message: RealtimeMessage,
  deps: RealtimeReceiveDeps,
): boolean =>
  shouldDispatchLocally({
    shardedEnabled: deps.shardedEnabled(),
    message,
    hasLocalActiveStore: deps.hasLocalActiveStore,
    hasNativeOrderSubscriber: deps.hasNativeOrderSubscriber,
    hasNativeVoucherSubscriber: deps.hasNativeVoucherSubscriber,
    ...(deps.hasNativeSelfOrderSubscriber
      ? { hasNativeSelfOrderSubscriber: deps.hasNativeSelfOrderSubscriber }
      : {}),
  });
