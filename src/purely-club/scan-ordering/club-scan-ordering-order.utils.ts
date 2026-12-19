import type { Prisma } from '@prisma/client';
import { getShanghaiDayStartMs } from '../../shared/shanghai-time.utils';

export const hashScanOrderRequest = (payload: unknown): string => {
  const json = JSON.stringify(payload);
  let hash = 0;
  for (let index = 0; index < json.length; index += 1) {
    hash = (hash << 5) - hash + json.charCodeAt(index);
    hash |= 0;
  }
  return hash.toString(16);
};

/**
 * 生成扫码点餐订单号：#M-YYYYMMDD-NNN（C 端扫码单与手工补录单共用同一号段）。
 * 按门店 + 上海自然日计数，通过事务级 advisory lock 串行分配，避免并发重号。
 */
export const generateScanOrderNo = async (
  tx: Prisma.TransactionClient,
  storeId: number,
  date: Date = new Date(),
): Promise<string> => {
  const dayStartMs = getShanghaiDayStartMs(date.getTime());
  const dateStr = new Date(dayStartMs)
    .toISOString()
    .slice(0, 10)
    .replace(/-/g, '');
  const key = Number(dateStr);
  await tx.$executeRaw`
    SELECT pg_advisory_xact_lock(${storeId}, ${key})
  `;
  const dayStart = new Date(dayStartMs);
  const dayEnd = new Date(dayStartMs + 24 * 60 * 60 * 1000);
  const count = await tx.scanOrders.count({
    where: {
      storeId,
      createdAt: { gte: dayStart, lt: dayEnd },
    },
  });
  return `#M-${dateStr}-${String(count + 1).padStart(3, '0')}`;
};
