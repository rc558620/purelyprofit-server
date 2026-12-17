// 纯利宝餐饮团购券核销服务：建单事务内重验券/明细/报价版本，映射明细与金额，原子绑定券
import { Injectable } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { PrismaService } from '../../../../prisma/prisma.service';
import type { AuthenticatedUser } from '../../../auth/strategies/jwt.strategy';
import { CommerceAccessService } from '../../../commerce/commerce-access.service';
import {
  resolveVoucherOrderOperatorSnapshot,
  type VoucherOrderOperatorSnapshot,
} from '../../voucher-orders/voucher-order-operator.helper';
import { ManualEntryVoucherService } from './manual-entry-voucher.service';
import {
  assertManualEntryVoucherItemsMatch,
  buildManualEntryVoucherQuoteVersion,
  buildManualEntryVoucherVersion,
  calculateManualEntryVoucherAmounts,
  type ManualEntryVoucherOrderRecord,
} from './manual-entry-voucher.helper';
import {
  assertManualEntryVoucherCreateFields,
  assertManualEntryVoucherQuoteVersion,
  buildManualEntryVoucherRedemptionMetadata,
  redeemManualEntryVoucherInTransaction,
  toManualEntryVoucherOrderAmounts,
  toManualEntryVoucherPricedItems,
  type ManualEntryVoucherRedemptionMetadata,
  type ManualEntryVoucherRedemptionOutcome,
} from './manual-entry-voucher-redemption.helper';
import type {
  ManualEntryAmounts,
  ManualEntryPricedItem,
} from './manual-entry-pricing.service';
import type { CreateManualEntryOrderDto } from './dto/manual-entry.dto';

/** 事务内重验后的核销建单上下文 */
export interface PreparedManualEntryVoucherRedemption {
  /** 核销前读取的券快照（含券 ID/订单号/版本，绑定条件以它为准） */
  order: ManualEntryVoucherOrderRecord;
  /** 按冻结套餐展开的建单明细（分） */
  pricedItems: ManualEntryPricedItem[];
  /** 扫码订单金额汇总（分） */
  amounts: ManualEntryAmounts;
  /** 写入 manualEntryMetadata 的券核销快照 */
  metadata: ManualEntryVoucherRedemptionMetadata;
}

@Injectable()
export class ManualEntryVoucherRedemptionService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly voucherService: ManualEntryVoucherService,
    private readonly commerceAccessService: CommerceAccessService,
  ) {}

  /** 建单前入参守卫（不查库）：非法渠道组合或手填覆盖不消耗录单额度 */
  assertVoucherCreateFields(dto: CreateManualEntryOrderDto): void {
    assertManualEntryVoucherCreateFields(dto);
  }

  /** 解析当前操作员快照（员工 ID/姓名/角色），供核销经办人落库 */
  resolveOperator(
    user: AuthenticatedUser,
    storeId: number,
  ): Promise<VoucherOrderOperatorSnapshot> {
    return resolveVoucherOrderOperatorSnapshot(
      this.prisma,
      this.commerceAccessService,
      user,
      storeId,
    );
  }

  /**
   * 事务内重验券与报价：重新查券并校验归属/状态/套餐可履约、核对明细与报价版本，
   * 生成服务端权威明细与订单金额（不信任客户端菜品、金额或折扣）。
   */
  async prepare(
    tx: Prisma.TransactionClient,
    storeId: number,
    dto: CreateManualEntryOrderDto,
  ): Promise<PreparedManualEntryVoucherRedemption> {
    const { order, items } = await this.voucherService.loadReadableVoucher(
      storeId,
      dto.grouponCode ?? '',
      tx,
    );
    assertManualEntryVoucherItemsMatch(dto.items, items);
    const voucherAmounts = calculateManualEntryVoucherAmounts(order, items);
    const expectedQuoteVersion = buildManualEntryVoucherQuoteVersion({
      storeId,
      order,
      items,
      amounts: voucherAmounts,
    });
    assertManualEntryVoucherQuoteVersion(
      dto.quoteVersion,
      expectedQuoteVersion,
    );
    return {
      order,
      pricedItems: toManualEntryVoucherPricedItems(items),
      amounts: toManualEntryVoucherOrderAmounts(voucherAmounts),
      metadata: buildManualEntryVoucherRedemptionMetadata(
        order,
        voucherAmounts,
        buildManualEntryVoucherVersion(order),
      ),
    };
  }

  /** 事务内核销绑定：条件更新券记录并校验影响行数，失败按最新状态给出可操作错误 */
  redeem(
    tx: Prisma.TransactionClient,
    input: {
      order: ManualEntryVoucherOrderRecord;
      storeId: number;
      scanOrderId: number;
      operator: VoucherOrderOperatorSnapshot;
    },
  ): Promise<ManualEntryVoucherRedemptionOutcome> {
    return redeemManualEntryVoucherInTransaction(tx, input);
  }
}
