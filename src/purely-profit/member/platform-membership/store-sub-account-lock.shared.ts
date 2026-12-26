import type { Prisma } from '@prisma/client';

/**
 * 子账号配额 / 槽位写操作的 advisory lock 命名空间。
 *
 * 与库内其它 advisory lock 通过第一个 int4 key 隔离，第二个 key 用 storeId，
 * 保证同门店的「额度调整 / 槽位配置 / 员工子账号分配」串行执行，避免并发写
 * 读到旧快照后突破额度或产生幽灵子账号。命名空间 1017~1023 已被员工、营销、
 * 商品、空间占用，这里取 1024。
 */
export const STORE_SUB_ACCOUNT_WRITE_LOCK_NAMESPACE = 1024;

type SubAccountLockExecutor = Pick<Prisma.TransactionClient, '$executeRaw'>;

export const acquireStoreSubAccountWriteLock = async (
  tx: SubAccountLockExecutor,
  storeId: number,
): Promise<void> => {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(${STORE_SUB_ACCOUNT_WRITE_LOCK_NAMESPACE}, ${storeId})`;
};
