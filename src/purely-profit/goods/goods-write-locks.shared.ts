import type { Prisma } from '@prisma/client';

/**
 * 商品目录（商品 / 商品分类）写操作的 advisory lock 命名空间。
 *
 * 与库内其它 advisory lock 通过第一个 int4 key 隔离，第二个 key 用 storeId，
 * 保证「同门店商品目录写入串行、跨门店并行」，避免并发请求同时通过
 * 商品额度 / 分类额度校验后突破上限（含商品写路径隐式新建分类）。
 */
export const GOODS_CATALOG_WRITE_LOCK_NAMESPACE = 1021;

export type GoodsCatalogLockExecutor = Pick<
  Prisma.TransactionClient,
  '$executeRaw'
>;

export const acquireGoodsCatalogWriteLock = async (
  tx: GoodsCatalogLockExecutor,
  storeId: number,
): Promise<void> => {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(${GOODS_CATALOG_WRITE_LOCK_NAMESPACE}, ${storeId})`;
};
