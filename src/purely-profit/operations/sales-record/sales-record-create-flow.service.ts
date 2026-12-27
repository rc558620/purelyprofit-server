import { Injectable } from '@nestjs/common';
import { Prisma, type FinanceCashFlowPayment } from '@prisma/client';
import { Money } from '../../../shared/money.utils';
import { InventoryService } from '../../goods/inventory/inventory.service';
import { PrismaService } from '../../../prisma/prisma.service';
import { addStoreMemberRevenue } from '../../member/platform-membership/store-member-metric.query';
import type {
  CreateSalesRecordDto,
  SalesRecordResponseDto,
} from './dto/sales-record.dto';
import type { SaleOrderWithItems } from './sales-record.domain';
import { mapSalesRecordResponse } from './sales-record-response.mapping';
import { generateOrderNo } from './sales-record.query';
import type {
  CreateSalesRecordOptions,
  PreparedSalesItem,
} from './sales-record-item-preparation.service';
import {
  buildSaleOrderCreateData,
  SALE_ORDER_CREATE_COMPACT_SELECT,
  SALE_ORDER_CREATE_SELECT,
} from './sales-record-create-flow.args';
import {
  resolveCashFlowAmounts,
  resolveCashFlowPayment,
} from './sales-record-create-flow.utils';

export interface CreateRecordFlowParams {
  storeId: number;
  operatorStaffId: number | null;
  operatorNameSnapshot?: string | null;
  dto: CreateSalesRecordDto;
  preparedItems: PreparedSalesItem[];
  totalRevenue: number;
  totalProfit: number;
  totalQuantity: number;
  note: string | null;
  orderDate: Date;
  options?: CreateSalesRecordOptions;
}

interface FinanceCashFlowPayload {
  saleOrderId: number;
  title: string;
  amount: number;
  payment: FinanceCashFlowPayment;
}

@Injectable()
export class SalesRecordCreateFlowService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly inventoryService: InventoryService,
  ) {}

  async createRecord(
    params: CreateRecordFlowParams,
  ): Promise<SalesRecordResponseDto> {
    const created = params.options?.transactionClient
      ? await this.createWithinTransaction(
          params.options.transactionClient,
          params,
        )
      : await this.prisma.$transaction((transaction) =>
          this.createWithinTransaction(transaction, params),
        );

    return mapSalesRecordResponse(created);
  }

  private async createWithinTransaction(
    transaction: Prisma.TransactionClient,
    params: CreateRecordFlowParams,
  ): Promise<SaleOrderWithItems> {
    const orderNo = await generateOrderNo(
      transaction,
      params.storeId,
      params.orderDate,
      params.options?.manualEntry ? 'manual' : 'standard',
    );
    const preload = params.options?.spaceSettlementPreload;
    const createdOrder = await transaction.saleOrder.create({
      data: buildSaleOrderCreateData({ ...params, orderNo }),
      select: preload
        ? SALE_ORDER_CREATE_COMPACT_SELECT
        : SALE_ORDER_CREATE_SELECT,
    });

    await this.deductInventoryIfNeeded(transaction, params, createdOrder.id);
    await this.writeCashFlowRecords(transaction, params, createdOrder);
    // 累计营业额物化（会员列表「按营业额排序」与 Pulse 会员详情都读它）：
    // 与建单同事务，避免订单已落库而累计值没加上。
    await addStoreMemberRevenue(transaction, {
      storeId: params.storeId,
      deltaFen: Money.fromInputYuan(params.totalRevenue).toDbCents(),
    });

    if (preload) {
      // 保持旧路径建单当刻的关系快照：spaceSession 尚未回写 saleOrderId 故为 null，
      // operatorStaff 用事务外已预读的同形状员工角色对象，省去 10 条关系回查 SQL。
      return {
        ...createdOrder,
        refund: null,
        spaceSession: null,
        operatorStaff:
          preload.operatorStaffId === params.operatorStaffId
            ? preload.operatorStaff
            : null,
      } as unknown as SaleOrderWithItems;
    }

    return {
      ...createdOrder,
      refund: null,
    } as unknown as SaleOrderWithItems;
  }

  private async deductInventoryIfNeeded(
    transaction: Prisma.TransactionClient,
    params: CreateRecordFlowParams,
    saleOrderId: number,
  ): Promise<void> {
    const stockItems = params.preparedItems
      .filter(
        (item): item is PreparedSalesItem & { productId: number } =>
          item.productId !== null,
      )
      .map((item) => ({
        productId: item.productId,
        quantity: item.quantity,
      }));

    if (
      stockItems.length === 0 ||
      params.options?.skipInventoryValidationAndDeduction
    ) {
      return;
    }

    await this.inventoryService.recordSaleDeduction(transaction, {
      storeId: params.storeId,
      saleOrderId,
      operatorStaffId: params.operatorStaffId,
      items: stockItems,
    });
  }

  /**
   * 写入建单财务流水：
   * - 空间套餐已付单独按平台来源落账（券在 purelyClub 已在线支付，不是本班现金收入）；
   * - 现场消费按本次实际收款入账：券面抵扣、会员卡抵扣等非现金部分不计入，
   *   避免现金对账比应收多出抵扣额；等价现金预付（非券）已在开台/续费阶段收取，
   *   仍计入本次现场流水。
   * 例：消费 ¥44 + 现金预付款 -¥44 → 流水 ¥44（开台已收现金）；
   * 消费 ¥90 + 团购券抵扣 -¥20 → 流水 ¥70（现场实收现金）。
   */
  private async writeCashFlowRecords(
    transaction: Prisma.TransactionClient,
    params: CreateRecordFlowParams,
    createdOrder: { id: number; orderNo: string },
  ): Promise<void> {
    const { packageConsumptionCents, onSiteConsumptionCents } =
      resolveCashFlowAmounts({
        preparedItems: params.preparedItems,
        dto: params.dto,
        balancePaidAmountCents: params.options?.balancePaidAmountCents,
        cashFlowAmountOverride: params.options?.cashFlowAmountOverride,
      });

    if (packageConsumptionCents > 0) {
      await this.createFinanceCashFlowRecord(transaction, params, {
        saleOrderId: createdOrder.id,
        title: `${createdOrder.orderNo} 空间套餐已付`,
        amount: packageConsumptionCents,
        payment: 'platform' as FinanceCashFlowPayment,
      });
    }

    // 使用商品消费总额判断是否创建现金流水，
    // 而非净额 totalRevenue（可能因抵扣而为零）。
    if (onSiteConsumptionCents > 0) {
      await this.createFinanceCashFlowRecord(transaction, params, {
        saleOrderId: createdOrder.id,
        title: `${createdOrder.orderNo} 销售收入`,
        amount: onSiteConsumptionCents,
        payment: resolveCashFlowPayment(params.dto, params.options),
      });
    }
  }

  private async createFinanceCashFlowRecord(
    transaction: Prisma.TransactionClient,
    params: CreateRecordFlowParams,
    payload: FinanceCashFlowPayload,
  ): Promise<void> {
    await transaction.financeCashFlowRecord.create({
      data: {
        storeId: params.storeId,
        saleOrderId: payload.saleOrderId,
        operatorStaffId: params.operatorStaffId,
        direction: 'income',
        category: 'sales',
        title: payload.title,
        amount: payload.amount,
        payment: payload.payment,
        note: params.note,
        date: params.orderDate,
      },
    });
  }
}
