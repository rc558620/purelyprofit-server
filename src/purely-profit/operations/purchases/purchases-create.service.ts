/**
 * 进货建单写入侧：前置校验（门店 / 供应商 / 商品 / 单位 / 金额 / 业务日期）
 * 与「进货单 + 入库 + 成本」的单事务落库。
 *
 * 幂等闸门与派生缓存失效仍留在 PurchasesService：
 * 前者是接口层编排，后者是写操作后的统一收尾，与建单明细解析无关。
 */
import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import type { AuthenticatedUser } from '../../auth/strategies/jwt.strategy';
import { CommerceAccessService } from '../../commerce/commerce-access.service';
import { InventoryService } from '../../goods/inventory/inventory.service';
import { PrismaService } from '../../../prisma/prisma.service';
import { Money } from '../../../shared/money.utils';
import { CostsService } from '../costs/costs.service';
import type { CreatePurchaseDto } from './dto/purchase.dto';
import {
  assertPurchaseSupplierInput,
  buildPurchaseCostTitle,
  createPurchaseProductMap,
  extractUniqueProductIds,
  normalizePurchaseNote,
  normalizePurchaseSupplierName,
  preparePurchaseItems,
  sumPreparedPurchaseAmount,
} from './purchases.domain';
import {
  createPurchaseOrderEntity,
  findPurchaseSupplier,
  queryPurchaseProducts,
} from './purchases.query';
import type {
  PreparedPurchaseItem,
  PurchaseOrderWithItems,
} from './purchases.types';

/** 建单前的校验结果：一次性解析出门店、供应商、明细与金额，供事务与幂等指纹复用 */
export interface PreparedPurchaseCreate {
  storeId: number;
  operatorStaffId: number | null;
  supplierId: number | null;
  supplierName: string | null;
  preparedItems: PreparedPurchaseItem[];
  totalAmount: number;
  purchaseDate: Date;
  note: string | null;
}

@Injectable()
export class PurchasesCreateService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly commerceAccessService: CommerceAccessService,
    private readonly inventoryService: InventoryService,
    private readonly costsService: CostsService,
  ) {}

  /** 建单前置校验：解析门店、供应商、商品、单位与金额，并校验业务日期。 */
  async prepare(
    user: AuthenticatedUser,
    dto: CreatePurchaseDto,
  ): Promise<PreparedPurchaseCreate> {
    const storeId = await this.commerceAccessService.resolveSingleStoreId(
      user,
      dto.storeId,
      'purchase:create',
      '无权操作该门店进货单',
    );
    const operatorStaffId =
      await this.commerceAccessService.findOperatorStaffIdForStore(
        user,
        storeId,
      );

    const normalizedSupplierName = normalizePurchaseSupplierName(
      dto.supplierName,
    );
    const note = normalizePurchaseNote(dto.note);
    assertPurchaseSupplierInput(dto.supplierId, normalizedSupplierName);

    const supplier = dto.supplierId
      ? await findPurchaseSupplier(this.prisma, {
          storeId,
          supplierId: dto.supplierId,
        })
      : null;

    if (dto.supplierId && !supplier) {
      throw new NotFoundException('供应商不存在');
    }

    const productIds = extractUniqueProductIds(dto.items);
    const productMap = createPurchaseProductMap(
      await queryPurchaseProducts(this.prisma, { storeId, productIds }),
      productIds,
    );
    const preparedItems = preparePurchaseItems(dto.items, productMap);
    const totalAmount = sumPreparedPurchaseAmount(preparedItems);

    return {
      storeId,
      operatorStaffId,
      supplierId: supplier?.id ?? null,
      supplierName: supplier?.name ?? normalizedSupplierName,
      preparedItems,
      totalAmount,
      purchaseDate: this.resolvePurchaseDate(dto.date),
      note,
    };
  }

  /** 单事务写入：进货单 + 入库 + 成本，任一失败整笔回滚。 */
  createInTransaction(
    prepared: PreparedPurchaseCreate,
  ): Promise<PurchaseOrderWithItems> {
    const {
      storeId,
      operatorStaffId,
      supplierId,
      supplierName,
      preparedItems,
      totalAmount,
      purchaseDate,
      note,
    } = prepared;

    return this.prisma.$transaction(async (transaction) => {
      const order = await createPurchaseOrderEntity(transaction, {
        storeId,
        supplierId,
        supplierName,
        operatorStaffId,
        totalAmount,
        date: purchaseDate,
        note,
        items: preparedItems,
      });

      // 进货即入库：与订单在同一事务内同步库存，避免前端补偿导致的丢失/重复入库
      await this.inventoryService.recordPurchaseRestock(transaction, {
        storeId,
        operatorStaffId,
        purchaseOrderId: order.id,
        // 无码商品（productId 为空）无库存可入，跳过
        items: preparedItems
          .filter(
            (item): item is typeof item & { productId: number } =>
              item.productId !== null,
          )
          .map((item) => ({
            productId: item.productId,
            quantity: item.quantity,
          })),
      });

      await this.costsService.syncPurchaseCost(transaction, {
        storeId,
        operatorStaffId,
        purchaseOrderId: order.id,
        // totalAmount 是分，syncPurchaseCost 期望元（内部会调用 toCostDbCents 转分）
        amount: Money.fromDbCents(totalAmount).toOutputYuan(),
        title: buildPurchaseCostTitle(supplierName),
        note,
        date: purchaseDate,
      });

      return order;
    });
  }

  /** 业务日期校验：非法值或未来时间都会污染成本统计周期。 */
  private resolvePurchaseDate(timestamp: number): Date {
    const purchaseDate = new Date(timestamp);

    if (!Number.isFinite(purchaseDate.getTime())) {
      throw new BadRequestException('进货日期不合法');
    }

    // 与手动成本记录保持一致：进货日期不允许晚于当前时间，
    // 否则会生成“未来成本记录”，导致成本统计/报表在当前周期缺失、未来周期突增。
    if (purchaseDate.getTime() > Date.now()) {
      throw new BadRequestException('进货日期不能晚于当前时间');
    }

    return purchaseDate;
  }
}
