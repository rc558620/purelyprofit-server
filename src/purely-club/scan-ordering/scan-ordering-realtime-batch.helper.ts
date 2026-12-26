/**
 * 空间会话实时预览「批量内部 envelope」的分块纯函数工具。
 * 批量 envelope 只在 Redis 内部流转，绝不直接作为 Socket.IO 事件名发给前端。
 */
import type { SpaceSessionLivePreviewPayload } from './scan-ordering-realtime.types';

/** 单批最多携带的会话预览条数上限 */
export const SPACE_LIVE_PREVIEW_BATCH_MAX_ITEMS = 100;
/** 单批 items JSON 估算字节数上限（256KB） */
export const SPACE_LIVE_PREVIEW_BATCH_MAX_BYTES = 256 * 1024;

/**
 * 将同一门店的变更预览按「条数 + 序列化体积」双阈值分块。
 * 单条超大 item 也会独立成批发出（不丢弃任何会话更新）。
 */
export const chunkSpaceLivePreviewItems = (
  items: readonly SpaceSessionLivePreviewPayload[],
  maxItems = SPACE_LIVE_PREVIEW_BATCH_MAX_ITEMS,
  maxBytes = SPACE_LIVE_PREVIEW_BATCH_MAX_BYTES,
): SpaceSessionLivePreviewPayload[][] => {
  const chunks: SpaceSessionLivePreviewPayload[][] = [];
  let current: SpaceSessionLivePreviewPayload[] = [];
  let currentBytes = 0;

  for (const item of items) {
    const itemBytes = Buffer.byteLength(JSON.stringify(item), 'utf8');
    if (
      current.length > 0 &&
      (current.length >= maxItems || currentBytes + itemBytes > maxBytes)
    ) {
      chunks.push(current);
      current = [];
      currentBytes = 0;
    }
    current.push(item);
    currentBytes += itemBytes;
  }
  if (current.length > 0) chunks.push(current);
  return chunks;
};
