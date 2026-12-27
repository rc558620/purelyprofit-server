import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import { Money } from '../../../shared/money.utils';
import { deriveProductProfit } from '../../goods/products/products.domain';
import type {
  CreateSalesRecordDto,
  SalesRecordItemInputDto,
} from './dto/sales-record.dto';
import {
  normalizeSignedMoney,
  parseNumericProductId,
} from './sales-record.utils';
import {
  buildCatalogProductsFindManyArgs,
  mapCatalogProductRows,
  mapPreparedSalesItems,
  type CatalogProductRecord,
  type PreparedSalesItem,
} from './sales-record-item-preparation.mapper';

export type {
  CatalogProductRecord,
  PreparedSalesItem,
} from './sales-record-item-preparation.mapper';

/** 预读操作员员工行形状（与建单 select 中 operatorStaff 子集一致，另含 name） */
export const PRELOADED_OPERATOR_STAFF_SELECT = {
  name: true,
  role: true,
  employeeProfile: {
    select: { subAccounts: { select: { role: true } } },
  },
} as const satisfies Prisma.StaffSelect;

export type PreloadedOperatorStaffRow = Prisma.StaffGetPayload<{
  select: typeof PRELOADED_OPERATOR_STAFF_SELECT;
}>;

/**
 * 空间结算主事务外预读快照：仅供 SpaceSessionSaleOrderService 传入。
 * 预读查询原本就在事务外通过普通 Prisma 客户端执行（非 FOR UPDATE 保护），
 * 提前到 $transaction 之前只是移出空间行锁持有窗口；商品 ID 未覆盖时回退原查询。
 */
export interface SpaceSettlementSaleOrderPreload {
  catalogProductMap: Map<number, CatalogProductRecord>;
  catalogQueriedIds: ReadonlySet<number>;
  operatorStaffId: number | null;
  operatorName: string | null;
  operatorStaff: Omit<PreloadedOperatorStaffRow, 'name'> | null;
}

export interface CreateSalesRecordOptions {
  skipInventoryValidationAndDeduction?: boolean;
  /** 空间结算专用：主事务外预读的商品目录与操作员快照；普通建单不传，行为不变 */
  spaceSettlementPreload?: SpaceSettlementSaleOrderPreload;
  /** 跳过 sales:create 权限校验，由调用方自行保证已完成上游权限检查（如空间结账） */
  skipAccessCheck?: boolean;
  /** 复用外层事务，避免跨业务写链路出现部分提交 */
  transactionClient?: Prisma.TransactionClient;
  /** 保留调用方传入的单价/利润，不用商品目录当前价格覆盖（空间结账等场景） */
  preserveCallerPrices?: boolean;
  /** 保留调用方的服务端权威成交单价，但利润仍由商品目录成本计算。 */
  preserveCallerSalePrices?: boolean;
  /**
   * 覆盖 SaleOrder.totalRevenue（元）。
   * 空间结账等场景下，抵扣项（预付款/续费抵扣）在 SaleOrderItem 中以正数存储，
   * 但 totalRevenue 必须反映实际结算金额（消费 - 抵扣，可能为负数），
   * 因此需要使用结算层计算的权威值，而非从 items 重新聚合。
   */
  totalRevenueOverride?: number;
  /** 覆盖 SaleOrder.totalProfit（元），与 totalRevenueOverride 同理。 */
  totalProfitOverride?: number;
  /**
   * 覆盖本次销售单写入现场支付渠道财务流水的金额（元）。
   * 空间结账按权威收款构成传入：现场应收 + 开台/续费阶段已收的非券款项；
   * 券面、会员卡、储值余额等非现金抵扣不计入现金流水。
   */
  cashFlowAmountOverride?: number;
  /** 会员卡抵扣台位费金额（分）：与销售单同事务直接落列，供收款事件拆分 */
  cardDeductAmountCents?: number;
  /** 储值余额抵扣金额（分）：与销售单同事务直接落列，供收款事件拆分 */
  balancePaidAmountCents?: number;
  /** 扫码点餐订单的唯一来源关联，用于支付回调幂等。 */
  scanOrderId?: number;
  /** 纯利宝团购券核销单关联的购券订单 ID（仅券核销履约单传入） */
  voucherOrderId?: number;
  /** 纯利宝团购券核销单关联的购券订单号快照 */
  voucherOrderNo?: string;
  /**
   * 建单幂等键（`Idempotency-Key` 请求头）。
   *
   * 仅 HTTP 建单入口使用，且与 `transactionClient` 互斥：外层事务最终是否提交
   * 在这一层未知，写入「已成功」快照可能与实际结果相反，因此传了
   * `transactionClient` 的调用方不参与幂等。
   */
  idempotencyKey?: string;
  /**
   * 手工补录（录入订单）元数据：传入后订单落入手工补录号段（#M-），
   * 并携带就餐方式/来源渠道等补录字段。
   */
  manualEntry?: {
    diningMode: 'dineIn' | 'takeaway' | 'platform';
    sourceChannel?:
      | 'meituan'
      | 'eleme'
      | 'meituanVoucher'
      | 'douyin'
      | 'dianping'
      | 'other'
      | 'chunlibao';
    externalOrderNo?: string | null;
    guestCount?: number | null;
    customerPhone?: string | null;
    diningTableId?: number | null;
  };
}

@Injectable()
export class SalesRecordItemPreparationService {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * 按明细中的商品 ID 批量加载门店商品目录。
   *
   * preview 与 create 共用，保证两侧拿到的目录快照口径一致。
   */
  async loadProductMap(
    storeId: number,
    items: SalesRecordItemInputDto[],
  ): Promise<Map<number, CatalogProductRecord>> {
    const queryArgs = buildCatalogProductsFindManyArgs(storeId, items);
    if (!queryArgs) return new Map();
    const products = await this.prisma.product.findMany(queryArgs);
    return mapCatalogProductRows(products);
  }

  /**
   * 解析单条明细的权威单价与单件利润。
   *
   * ⚠️ preview 与 create **必须**共用此方法：早期 preview 直接用调用方传入的
   * salePrice/profit，而 create 用商品目录价格，导致「预览金额 ≠ 实际入账金额」
   * （商品在录入期间被改价时必现）。现在两条链路统一从这里取价。
   *
   * 目录商品的利润一律以目录（或 preserveCallerSalePrices 下按成本价推导）为准，
   * 手动项则忽略调用方 profit、由售价推导，杜绝金额篡改。
   */
  resolveItemPrices(
    matchedProduct: CatalogProductRecord | null,
    item: SalesRecordItemInputDto,
    options: CreateSalesRecordOptions = {},
  ): { salePrice: Money; profit: Money } {
    if (matchedProduct) {
      const salePrice =
        options.preserveCallerPrices || options.preserveCallerSalePrices
          ? normalizeSignedMoney(item.salePrice, '销售单价格式不正确')
          : Money.fromDbCents(matchedProduct.price);

      const profit = options.preserveCallerPrices
        ? normalizeSignedMoney(item.profit, '单件利润格式不正确')
        : options.preserveCallerSalePrices
          ? deriveProductProfit(
              salePrice,
              matchedProduct.costPrice == null
                ? null
                : Money.fromDbCents(matchedProduct.costPrice),
            )
          : Money.fromDbCents(matchedProduct.profit);

      return { salePrice, profit };
    }

    // ⚠️ 手动项利润默认由服务端从售价推导（无成本价时利润 = 售价），
    //    前端传入的 profit 字段一律忽略，杜绝金额篡改风险。
    //    与商品目录 deriveProductProfit(price, costPrice) 语义一致。
    //    例外：空间会话结账等可信服务端链路传 preserveCallerPrices，
    //    需保留其已算好的利润（如套餐父行「已付 - 整包成本」）。
    const salePrice = normalizeSignedMoney(
      item.salePrice,
      '销售单价格式不正确',
    );
    if (options.preserveCallerPrices) {
      return {
        salePrice,
        profit: normalizeSignedMoney(item.profit, '单件利润格式不正确'),
      };
    }

    return { salePrice, profit: deriveProductProfit(salePrice, null) };
  }

  async prepareItems(
    storeId: number,
    dto: CreateSalesRecordDto,
    options: CreateSalesRecordOptions = {},
  ): Promise<PreparedSalesItem[]> {
    const productMap = await this.resolveProductMapForPrepare(
      storeId,
      dto,
      options,
    );
    return mapPreparedSalesItems(
      dto,
      productMap,
      (matched, item) => this.resolveItemPrices(matched, item, options),
      options,
    );
  }

  /** 预读快照覆盖全部数值商品 ID 时直接复用；否则回退原目录查询（兼容并发新加商品） */
  private async resolveProductMapForPrepare(
    storeId: number,
    dto: CreateSalesRecordDto,
    options: CreateSalesRecordOptions,
  ): Promise<Map<number, CatalogProductRecord>> {
    const preload = options.spaceSettlementPreload;
    if (
      preload &&
      dto.items.every((item) => {
        const id = parseNumericProductId(item.productId);
        return id === null || preload.catalogQueriedIds.has(id);
      })
    ) {
      return preload.catalogProductMap;
    }
    return this.loadProductMap(storeId, dto.items);
  }
}
