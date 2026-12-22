import { Injectable } from '@nestjs/common';
import { Prisma, type FinanceCashFlowPayment } from '@prisma/client';
import { Money } from '../../../shared/money.utils';
import {
  isDeductionItem,
  isSpacePackageConsumptionItemName,
} from '../../commerce/commerce.utils';
import { resolveSelfOrderPairing } from '../../commerce/sales-item-pairing.utils';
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

/**
 * 将团购平台名称/枚举值映射到 FinanceCashFlowPayment 枚举值。
 * meituan/美团→meituan，douyin/抖音→douyin，其他平台或未知→platform。
 */
function resolveGrouponCashFlowPayment(
  grouponPlatform: string | undefined,
): string {
  if (!grouponPlatform) return 'platform';
  const normalized = grouponPlatform.trim().toLowerCase();
  if (normalized === 'meituan' || normalized.includes('美团')) return 'meituan';
  if (normalized === 'douyin' || normalized.includes('抖音')) return 'douyin';
  return 'platform';
}

@Injectable()
export class SalesRecordCreateFlowService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly inventoryService: InventoryService,
  ) {}

  async createRecord(params: {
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
  }): Promise<SalesRecordResponseDto> {
    const createRecordWithinTransaction = async (
      transaction: Prisma.TransactionClient,
    ): Promise<SaleOrderWithItems> => {
      const orderNo = await generateOrderNo(
        transaction,
        params.storeId,
        params.orderDate,
        params.options?.manualEntry ? 'manual' : 'standard',
      );
      const createdOrder = await transaction.saleOrder.create({
        data: {
          storeId: params.storeId,
          operatorStaffId: params.operatorStaffId,
          operatorNameSnapshot: params.operatorNameSnapshot ?? null,
          orderNo,
          totalRevenue: Money.fromInputYuan(params.totalRevenue).toDbCents(),
          totalProfit: Money.fromInputYuan(params.totalProfit).toDbCents(),
          totalQuantity: params.totalQuantity,
          paymentMethod: params.dto.paymentMethod,
          calcMode: params.dto.calcMode,
          note: params.note,
          date: params.orderDate,
          ...(params.options?.scanOrderId !== undefined
            ? { scanOrderId: params.options.scanOrderId }
            : {}),
          ...(params.options?.voucherOrderId !== undefined
            ? { voucherOrderId: params.options.voucherOrderId }
            : {}),
          ...(params.options?.voucherOrderNo !== undefined
            ? { voucherOrderNo: params.options.voucherOrderNo }
            : {}),
          // ─── 手工补录（录入订单）元数据 ─────────────────────────────
          ...(params.options?.manualEntry
            ? {
                manualEntry: true,
                diningMode: params.options.manualEntry.diningMode,
                ...(params.options.manualEntry.sourceChannel !== undefined
                  ? {
                      sourceChannel: params.options.manualEntry.sourceChannel,
                    }
                  : {}),
                ...(params.options.manualEntry.externalOrderNo != null
                  ? {
                      externalOrderNo:
                        params.options.manualEntry.externalOrderNo,
                    }
                  : {}),
                ...(params.options.manualEntry.guestCount != null
                  ? { guestCount: params.options.manualEntry.guestCount }
                  : {}),
                ...(params.options.manualEntry.customerPhone != null
                  ? {
                      customerPhone: params.options.manualEntry.customerPhone,
                    }
                  : {}),
                ...(params.options.manualEntry.diningTableId != null
                  ? {
                      diningTableId: params.options.manualEntry.diningTableId,
                    }
                  : {}),
              }
            : {}),
          // ─── 团购 / 券 / 平台结算元数据 ─────────────────────────────
          ...(params.dto.customerPaymentMethod !== undefined
            ? { customerPaymentMethod: params.dto.customerPaymentMethod }
            : {}),
          ...(params.dto.grouponCode !== undefined
            ? { grouponCode: params.dto.grouponCode }
            : {}),
          ...(params.dto.grouponPlatform !== undefined
            ? { grouponPlatform: params.dto.grouponPlatform }
            : {}),
          ...(params.dto.settlementChannel !== undefined
            ? { settlementChannel: params.dto.settlementChannel }
            : {}),
          ...(params.dto.voucherCode !== undefined
            ? { voucherCode: params.dto.voucherCode }
            : {}),
          ...(params.dto.voucherPlatform !== undefined
            ? { voucherPlatform: params.dto.voucherPlatform }
            : {}),
          ...(params.dto.voucherFaceAmount !== undefined
            ? {
                voucherFaceAmount: Money.fromInputYuan(
                  params.dto.voucherFaceAmount,
                ).toDbCents(),
              }
            : {}),
          ...(params.dto.settlementStatus !== undefined
            ? { grouponSettlementStatus: params.dto.settlementStatus }
            : {}),
          ...(params.dto.platformReceivable !== undefined
            ? {
                grouponPlatformReceivable: Money.fromInputYuan(
                  params.dto.platformReceivable,
                ).toDbCents(),
              }
            : {}),
          ...(params.dto.platformSettledAmount !== undefined
            ? {
                grouponPlatformSettledAmount: Money.fromInputYuan(
                  params.dto.platformSettledAmount,
                ).toDbCents(),
              }
            : {}),
          ...(params.dto.platformFee !== undefined
            ? {
                grouponPlatformFee: Money.fromInputYuan(
                  params.dto.platformFee,
                ).toDbCents(),
              }
            : {}),
          items: {
            create: params.preparedItems.map((item) => ({
              storeId: params.storeId,
              productId: item.productId,
              productName: item.productName,
              categoryName: item.categoryName,
              salePrice: item.salePrice.toDbCents(),
              profit: item.profit.toDbCents(),
              quantity: item.quantity,
              image: item.image ?? null,
            })),
          },
        },
        select: {
          id: true,
          storeId: true,
          orderNo: true,
          note: true,
          paymentMethod: true,
          calcMode: true,
          operatorNameSnapshot: true,
          date: true,
          createdAt: true,
          scanOrderId: true,
          // ─── 手工补录（录入订单）元数据 ─────────────────────────────
          manualEntry: true,
          diningMode: true,
          sourceChannel: true,
          guestCount: true,
          externalOrderNo: true,
          customerPhone: true,
          // ─── 团购 / 券 / 平台结算元数据 ───────────────────────────
          customerPaymentMethod: true,
          grouponCode: true,
          grouponPlatform: true,
          settlementChannel: true,
          voucherCode: true,
          voucherPlatform: true,
          voucherFaceAmount: true,
          grouponSettlementStatus: true,
          grouponPlatformReceivable: true,
          grouponPlatformSettledAmount: true,
          grouponPlatformFee: true,
          items: {
            select: {
              id: true,
              productId: true,
              productName: true,
              categoryName: true,
              salePrice: true,
              profit: true,
              quantity: true,
            },
            orderBy: [{ id: 'asc' }],
          },
          spaceSession: {
            select: {
              status: true,
              storeId: true,
              hourlyRate: true,
              prepaidAmount: true,
              prepaidPaymentMethod: true,
              prepaidCustomerPaymentMethod: true,
              // 开台信息：与列表接口同一 select 形状（新建单通常尚无会话，取 null）
              startTime: true,
              autoCheckout: true,
              // 空间套餐冻结字段：与列表收款事件口径一致
              voucherOrderId: true,
              packageSpacePolicy: true,
              packagePaidAmountFen: true,
              packageNameSnapshot: true,
              openOperatorNameSnapshot: true,
              openOperatorStaff: {
                select: {
                  role: true,
                  employeeProfile: {
                    select: {
                      subAccounts: {
                        select: { role: true },
                      },
                    },
                  },
                },
              },
              space: {
                select: {
                  name: true,
                },
              },
              sessionRenewRecords: {
                select: {
                  amount: true,
                  paymentMethod: true,
                  voucherFaceAmount: true,
                },
                orderBy: [{ id: 'asc' }],
              },
            },
          },
          operatorStaff: {
            select: {
              role: true,
              employeeProfile: {
                select: {
                  subAccounts: {
                    select: { role: true },
                  },
                },
              },
            },
          },
        },
      });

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
        stockItems.length > 0 &&
        !params.options?.skipInventoryValidationAndDeduction
      ) {
        await this.inventoryService.recordSaleDeduction(transaction, {
          storeId: params.storeId,
          saleOrderId: createdOrder.id,
          operatorStaffId: params.operatorStaffId,
          items: stockItems,
        });
      }

      // 计算商品消费总额（排除抵扣项：预付款、续费抵扣、空间套餐已付，
      // 以及自助下单已在线支付商品与抵扣行成对的两行——避免把已在线支付部分
      // 再算进本班现金收入）。空间结账时抵扣项的 salePrice 已被 Math.abs() 转正，
      // 必须通过 productName / 配对金额而非 salePrice 符号来排除。
      // P2b fix: 使用 systemProductId 优先判定抵扣项
      const selfOrderPairing = resolveSelfOrderPairing(
        params.preparedItems.map((item) => ({
          productName: item.productName,
          salePrice: item.salePrice.toDbCents(),
          profit: item.profit.toDbCents(),
          quantity: item.quantity,
        })),
      );
      const nonDeductionItems = params.preparedItems.filter(
        (item, index) =>
          !isDeductionItem(item) &&
          !selfOrderPairing.pairedPositiveIndexes.has(index) &&
          !selfOrderPairing.deductionIndexes.has(index),
      );
      const sumItemCents = (items: PreparedSalesItem[]): number =>
        items.reduce(
          (sum, item) => sum + item.salePrice.toDbCents() * item.quantity,
          0,
        );
      const grossConsumptionCents = sumItemCents(nonDeductionItems);
      // 空间套餐已付：券在 purelyClub 已在线支付，不是本班现金收入；
      // 必须单独按平台来源落账，现场只把加购与空间费记到结账支付方式。
      const packageConsumptionCents = sumItemCents(
        nonDeductionItems.filter(
          (item) =>
            item.systemProductId === 'SYS_PACKAGE_CONSUMPTION' ||
            isSpacePackageConsumptionItemName(
              item.productName,
              item.categoryName,
            ),
        ),
      );
      const onSiteConsumptionCents = Math.max(
        0,
        grossConsumptionCents - packageConsumptionCents,
      );

      if (packageConsumptionCents > 0) {
        await transaction.financeCashFlowRecord.create({
          data: {
            storeId: params.storeId,
            saleOrderId: createdOrder.id,
            operatorStaffId: params.operatorStaffId,
            direction: 'income',
            category: 'sales',
            title: `${createdOrder.orderNo} 空间套餐已付`,
            amount: packageConsumptionCents,
            payment: 'platform' as FinanceCashFlowPayment,
            note: params.note,
            date: params.orderDate,
          },
        });
      }

      // 使用商品消费总额判断是否创建现金流水，
      // 而非净额 totalRevenue（可能因抵扣而为零）。
      if (onSiteConsumptionCents > 0) {
        // 团购券与手工补录的 platform（平台结算）均不在 FinanceCashFlowPayment 枚举内，
        // 统一按平台来源映射：美团系→meituan、抖音→douyin、其余→platform。
        const isGroupon =
          params.dto.paymentMethod === 'groupon_voucher' ||
          params.dto.customerPaymentMethod === 'groupon_voucher';
        const manualEntryPlatformChannel =
          params.options?.manualEntry?.sourceChannel;
        const cashFlowPayment = (
          isGroupon || params.dto.paymentMethod === 'platform'
            ? resolveGrouponCashFlowPayment(
                manualEntryPlatformChannel ?? params.dto.grouponPlatform,
              )
            : params.dto.paymentMethod
        ) as FinanceCashFlowPayment;

        // 现金流水金额始终使用消费毛额（正数行之和），
        // 确保预付款抵扣场景下财务流水仍能反映实际消费。
        // 例如：消费 ¥44 + 预付款 -¥44 → 毛额 ¥44，净额 ¥0，
        // 现金流水记 ¥44（顾客实际支付了 ¥44）。
        await transaction.financeCashFlowRecord.create({
          data: {
            storeId: params.storeId,
            saleOrderId: createdOrder.id,
            operatorStaffId: params.operatorStaffId,
            direction: 'income',
            category: 'sales',
            title: `${createdOrder.orderNo} 销售收入`,
            amount: onSiteConsumptionCents,
            payment: cashFlowPayment,
            note: params.note,
            date: params.orderDate,
          },
        });
      }

      // 累计营业额物化（会员列表「按营业额排序」与 Pulse 会员详情都读它）：
      // 与建单同事务，避免订单已落库而累计值没加上。
      await addStoreMemberRevenue(transaction, {
        storeId: params.storeId,
        deltaFen: Money.fromInputYuan(params.totalRevenue).toDbCents(),
      });

      return {
        ...createdOrder,
        refund: null,
      };
    };

    const created = params.options?.transactionClient
      ? await createRecordWithinTransaction(params.options.transactionClient)
      : await this.prisma.$transaction(createRecordWithinTransaction);

    return mapSalesRecordResponse(created);
  }
}
