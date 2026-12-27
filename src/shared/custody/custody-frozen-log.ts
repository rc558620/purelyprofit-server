// 客存库存台账：
// - 冻结占用 / 作废退架（库存释放）记录「可用库存 = 物理库存 − 在存冻结量」的变化；
// - 冻结取出实物记录「物理库存」的扣减（同一事务内物理库存与冻结占用同步减少 qty，
//   因此可用库存净变化为 0；记物理库存 before → after 才能在盘点时解释货架少了多少货）。
import type { Prisma } from '@prisma/client';
import { sumCustodyFrozenQty } from './custody-frozen-stock';

/** 写台账所需的最小客户端：事务客户端与非事务客户端均满足 */
export type CustodyFrozenLogClient = Pick<
  Prisma.TransactionClient,
  'product' | 'custodyOrder' | 'inventoryAdjustmentLog'
>;

export interface CustodyFrozenLogParams {
  storeId: number;
  productId: number;
  productName: string;
  /** 本次冻结量的变化绝对量 */
  qty: number;
  operatorStaffId: number | null;
  orderNo: string;
  note: string;
  /**
   * 已读到的物理库存。冻结校验与台账在同一事务内顺序发生，
   * 传值即可让台账省掉对同一商品行的一次重读；不传则自行回源。
   */
  physicalStock?: number | null;
  /** 聚合有效冻结量的参考时刻：与本次作废 / 确认校验使用同一 now，避免临界时刻口径漂移 */
  now?: Date;
}

export interface CustodyPickupStockLogParams {
  storeId: number;
  productId: number;
  productName: string;
  operatorStaffId: number | null;
  orderNo: string;
  /** 扣减前物理库存（已加行锁读取） */
  beforeStock: number;
  /** 扣减后物理库存 */
  afterStock: number;
  note: string;
}

async function writeFrozenLedgerLog(
  client: CustodyFrozenLogClient,
  params: CustodyFrozenLogParams,
  adjustType: 'custody_freeze' | 'custody_release',
): Promise<void> {
  /*
   * 带门店条件查询：避免跨店商品 ID 撞号时把台账记到别家门店。
   * 不过滤 deletedAt：商品软删只是下架（products 行仍在），外键
   * inventory_adjustment_logs.product_id（ON DELETE RESTRICT）依然有效，
   * 商品名取存单快照 params.productName 即可，软删后作废退架/冻结台账不能静默缺失。
   * 只有商品行在本店彻底不存在（findFirst 返回 null）才跳过，防止外键失败或跨店串账。
   */
  let physicalStock = params.physicalStock;
  if (physicalStock === null || physicalStock === undefined) {
    const product = await client.product.findFirst({
      where: { id: params.productId, storeId: params.storeId },
      select: { stock: true },
    });
    if (!product) {
      return;
    }
    physicalStock = product.stock;
  }

  /*
   * 台账写入时机固定在状态 / 余量变更之后：
   * - 冻结：存单已转为 stored，聚合已含本单；
   * - 作废退架：存单已作废，聚合已不含本单。
   * 因此此时聚合出的就是变更后的真实可用量，before 按方向反推即可。
   */
  const frozenQtyByProduct = await sumCustodyFrozenQty(
    client,
    params.storeId,
    [params.productId],
    params.now ?? new Date(),
  );
  const availableAfter = Math.max(
    0,
    physicalStock - (frozenQtyByProduct.get(params.productId) ?? 0),
  );
  const availableBefore =
    adjustType === 'custody_freeze'
      ? availableAfter + params.qty
      : Math.max(0, availableAfter - params.qty);

  await client.inventoryAdjustmentLog.create({
    data: {
      storeId: params.storeId,
      productId: params.productId,
      operatorStaffId: params.operatorStaffId,
      productName: params.productName,
      beforeStock: availableBefore,
      afterStock: availableAfter,
      delta: adjustType === 'custody_freeze' ? -params.qty : params.qty,
      adjustType,
      note: params.note,
    },
  });
}

/** 存入占用：可用库存减少 qty（物理库存不变） */
export function writeCustodyFreezeLog(
  client: CustodyFrozenLogClient,
  params: CustodyFrozenLogParams,
): Promise<void> {
  return writeFrozenLedgerLog(client, params, 'custody_freeze');
}

/** 作废释放：可用库存增加 qty（库存退回可售，物理库存不变） */
export function writeCustodyVoidReleaseLog(
  client: CustodyFrozenLogClient,
  params: CustodyFrozenLogParams,
): Promise<void> {
  return writeFrozenLedgerLog(client, params, 'custody_release');
}

/**
 * 取出实物台账：记录物理库存从 beforeStock 到 afterStock 的真实扣减。
 *
 * 同一事务内存单 remainingQty 已先扣减（冻结占用同步下降），调用方传入加锁后读到的
 * 物理库存，保证 delta = afterStock − beforeStock 与实际 `products.stock` 变动严格一致。
 */
export async function writeCustodyPickupStockLog(
  client: Pick<Prisma.TransactionClient, 'inventoryAdjustmentLog'>,
  params: CustodyPickupStockLogParams,
): Promise<void> {
  await client.inventoryAdjustmentLog.create({
    data: {
      storeId: params.storeId,
      productId: params.productId,
      operatorStaffId: params.operatorStaffId,
      productName: params.productName,
      beforeStock: params.beforeStock,
      afterStock: params.afterStock,
      delta: params.afterStock - params.beforeStock,
      adjustType: 'custody_pickup',
      note: params.note,
    },
  });
}
