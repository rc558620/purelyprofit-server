// 录入订单建单服务：编排幂等控制、表单校验、服务端定价、库存预留与 ScanOrders 落库，
// 后置处理含配额累加与实时事件推送（金额全部服务端权威计算，出餐时才由 bridge 落 SaleOrder）

import { ConflictException, Injectable, Logger } from '@nestjs/common';
import {
  PrismaService,
  TX_TIMEOUT_MEDIUM,
} from '../../../../prisma/prisma.service';
import { Money } from '../../../../shared/money.utils';
import { CommerceAccessService } from '../../../commerce/commerce-access.service';
import { StoreBusinessCapabilityService } from '../../../stores/store-business-capability.service';
import type { AuthenticatedUser } from '../../../auth/strategies/jwt.strategy';
import { ScanOrderingRealtimeService } from '../../../../purely-club/scan-ordering/scan-ordering-realtime.service';
import { MembershipDowngradeService } from '../../../member/platform-membership/membership-downgrade.service';
import {
  ManualEntryPricingService,
  type ManualEntryAmounts,
} from './manual-entry-pricing.service';
import type { ManualEntryPricedItem } from './manual-entry-pricing.service';
import { ManualEntryStockService } from './manual-entry-stock.service';
import { ManualEntryVoucherService } from './manual-entry-voucher.service';
import { ManualEntryVoucherRedemptionService } from './manual-entry-voucher-redemption.service';
import type { VoucherOrderOperatorSnapshot } from '../../voucher-orders/voucher-order-operator.helper';
import { ManualEntryIdempotencyService } from './manual-entry-idempotency.service';
import { ManualEntryOrderValidator } from './manual-entry-order-validator.service';
import {
  ManualEntryScanOrderWriter,
  type ManualEntryWrittenScanOrder,
} from './manual-entry-scan-order-writer.service';
import type {
  CreateManualEntryOrderDto,
  ManualEntryPreviewDto,
} from './dto/manual-entry.dto';
import type {
  ManualEntryOrderCreatedResponse,
  ManualEntryPreviewResponse,
} from './manual-entry.types';

/** 建单成功后的券核销回执（用于事务提交后的实时广播） */
interface ManualEntryVoucherOutcome {
  orderNo: string;
  voucherCode: string;
  usedAt: Date;
}

/** 建单编排结果：订单写入结果、定价明细与纯利宝券回执 */
interface ManualEntryCreateOutcome {
  created: ManualEntryWrittenScanOrder;
  pricedItems: ManualEntryPricedItem[];
  voucher: ManualEntryVoucherOutcome | null;
}

/**
 * 录入订单建单与预览编排服务。
 *
 * 编排顺序（与 reviewers 约定一致）：幂等 → 门店/权限 → 额度原子预占 → 表单校验
 * → 服务端权威定价 → 事务（幂等占位 + 库存预留 + 落 ScanOrders）
 * → 实时推送。建单失败时归还预占额度，成功后额度即被这一单占用。
 */
@Injectable()
export class ManualEntryOrderService {
  private readonly logger = new Logger(ManualEntryOrderService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly commerceAccessService: CommerceAccessService,
    private readonly pricingService: ManualEntryPricingService,
    private readonly stockService: ManualEntryStockService,
    private readonly realtimeService: ScanOrderingRealtimeService,
    private readonly downgradeService: MembershipDowngradeService,
    private readonly idempotencyService: ManualEntryIdempotencyService,
    private readonly validator: ManualEntryOrderValidator,
    private readonly writer: ManualEntryScanOrderWriter,
    private readonly capabilityService: StoreBusinessCapabilityService,
    private readonly voucherService: ManualEntryVoucherService,
    private readonly voucherRedemptionService: ManualEntryVoucherRedemptionService,
  ) {}

  /** 价格预览：含纯利宝团购券时走券套餐展开与权威报价，否则沿用原定价 + 券面抵扣。 */
  async preview(
    user: AuthenticatedUser,
    dto: ManualEntryPreviewDto,
  ): Promise<ManualEntryPreviewResponse> {
    const storeId = await this.resolveStoreId(user);
    if (dto.sourceChannel === 'chunlibao') {
      return this.voucherService.previewVoucher(storeId, dto);
    }
    const pricedItems = await this.pricingService.priceItems(
      storeId,
      dto.items,
    );
    const amounts = this.pricingService.calculateAmounts(
      pricedItems,
      dto.paymentMethod,
      dto.voucherAmount,
    );
    return this.pricingService.toPreviewResponse(pricedItems, amounts);
  }

  /**
   * 建单：幂等 + 额度原子预占 + 事务内库存预留 + 创建 ScanOrders
   *（走扫码订单状态机，出餐时 bridge 落 SaleOrder）。
   * 纯利宝团购券在同一事务内完成券/报价/桌台重验、库存预留、建单与券核销绑定。
   */
  async create(
    user: AuthenticatedUser,
    idempotencyKey: string | undefined,
    dto: CreateManualEntryOrderDto,
  ): Promise<ManualEntryOrderCreatedResponse> {
    const key = this.idempotencyService.ensureValidKey(idempotencyKey);
    const requestHash = this.idempotencyService.hashRequest(dto);

    // 先确认账号与门店，再查幂等结果：成功回放优先于「券已使用」等业务状态错误
    const storeId = await this.resolveStoreId(user);
    const existing = await this.idempotencyService.find(user.id, key);
    if (existing) {
      this.idempotencyService.ensureSameRequest(existing, requestHash);
      return this.idempotencyService.resolveExistingResponse(
        existing.resourceId,
      );
    }

    // 纯利宝入参守卫先于额度预占：非法渠道组合/手填覆盖不消耗录单额度
    if (dto.sourceChannel === 'chunlibao') {
      this.voucherRedemptionService.assertVoucherCreateFields(dto);
    }

    /*
     * 会员过期账号的营业兜底通道：先原子预占一次额度，再进入校验 / 定价 / 建单。
     *
     * 「先占后建」而不是「先查后建再累加」：
     * - 旧实现的校验与递增是两次独立往返，并发请求会读到同一份计数而全部放行；
     * - 且递增发生在建单成功之后，一旦递增失败，订单已提交但接口报错。
     * 预占成功后的任何失败都必须在 catch 里归还，否则额度会被白吃。
     */
    const quotaReserved =
      await this.downgradeService.consumeManualEntryQuota(storeId);

    let outcome: ManualEntryCreateOutcome;

    try {
      outcome = await this.createOrderChecked(
        user,
        storeId,
        dto,
        key,
        requestHash,
      );
    } catch (error) {
      // 本次预占没有换来新订单（校验失败 / 事务回滚 / 并发双击回放），额度必须归还
      if (quotaReserved) {
        await this.downgradeService.releaseManualEntryQuota(storeId);
      }
      return this.replayRacedOrThrow(user.id, key, requestHash, error);
    }

    const { created, pricedItems, voucher } = outcome;

    /*
     * 订单已提交：后面的日志 / 位置查询 / 实时推送都是「尽力而为」的附带动作。
     * 它们失败不能让接口报错（客户端重试会命中幂等回放），也**不能再归还额度**
     * ——额度已经被这一单真实占用。
     */
    this.logger.log(
      `录入订单已落库（ScanOrders）：orderId=${created.id}, orderNo=${created.orderNo}, storeId=${storeId}` +
        (voucher
          ? `, voucherOrderNo=${voucher.orderNo}, voucherRedemption=used`
          : ''),
    );
    // 商家端新订单通知需要展示「位置 · 商品摘要 · 金额」：位置单独查一次并静默降级
    let tableName: string | null = null;
    let locationLabel: string | null = null;
    if (dto.tableId) {
      try {
        const table = await this.prisma.scanOrderingTable.findUnique({
          where: { id: dto.tableId },
          select: {
            name: true,
            area: { select: { name: true } },
            type: { select: { name: true } },
          },
        });
        tableName = table?.name ?? null;
        // 位置口径与服务呼叫通知一致：区域 · 类型 · 桌位（如「1楼 · 大厅 · A01」）
        locationLabel =
          [table?.area?.name, table?.type?.name, table?.name]
            .filter((value): value is string => Boolean(value?.trim()))
            .join(' · ') || null;
      } catch {
        tableName = null;
        locationLabel = null;
      }
    }
    // 推送实时事件：商家端订单页自动刷新（订单接收区 + dashboard + 桌台）+ 新订单通知
    this.realtimeService.publishOrderCreated({
      storeId,
      orderId: created.id,
      sessionId: null,
      version: created.version,
      status: 'pending_acceptance',
      paymentStatus: 'paid',
      fulfillmentStatus: 'preparing',
      pickupNumber: created.pickupNumber,
      pickupNumberLabel: created.pickupNumberLabel,
      orderNo: created.orderNo,
      tableName,
      locationLabel,
      items: pricedItems.map((item) => ({
        productName: item.displayName,
        quantity: item.quantity,
      })),
      amountFen: created.payableAmount,
      remark: dto.remark?.trim() || null,
      createdAt: created.createdAt.toISOString(),
    });
    if (voucher) {
      // 券侧状态广播（C 端详情/券列表与商家券列表刷新）；fire-and-forget 不影响成功响应
      this.realtimeService.publishVoucherOrderStatusChanged({
        storeId,
        orderNo: voucher.orderNo,
        voucherCode: voucher.voucherCode,
        status: 'used',
        usedAt: voucher.usedAt.toISOString(),
      });
    }

    return {
      orderId: created.id,
      orderNo: created.orderNo,
      payableAmount: Money.fromDbCents(created.payableAmount).toOutputYuan(),
      createdAt: created.createdAt.getTime(),
    };
  }

  /** 建单前校验与定价：纯利宝走事务内核销链，普通录单沿用原校验 + 定价。 */
  private async createOrderChecked(
    user: AuthenticatedUser,
    storeId: number,
    dto: CreateManualEntryOrderDto,
    idempotencyKey: string,
    requestHash: string,
  ): Promise<ManualEntryCreateOutcome> {
    if (dto.sourceChannel === 'chunlibao') {
      const operator = await this.voucherRedemptionService.resolveOperator(
        user,
        storeId,
      );
      return this.createVoucherWithinTransaction(
        storeId,
        user,
        dto,
        idempotencyKey,
        requestHash,
        operator,
      );
    }
    await this.validator.validate(storeId, dto);

    // 服务端权威定价：不信任前端任何金额
    const pricedItems = await this.pricingService.priceItems(
      storeId,
      dto.items,
    );
    const amounts = this.pricingService.calculateAmounts(
      pricedItems,
      dto.paymentMethod,
      dto.voucherAmount,
    );
    const created = await this.createWithinTransaction(
      storeId,
      user,
      dto,
      idempotencyKey,
      requestHash,
      { pricedItems, amounts },
    );
    return { created, pricedItems, voucher: null };
  }

  /** 事务编排：幂等占位 → 库存预留 → 落 ScanOrders，任一失败整体回滚。 */
  private createWithinTransaction(
    storeId: number,
    user: AuthenticatedUser,
    dto: CreateManualEntryOrderDto,
    idempotencyKey: string,
    requestHash: string,
    priced: {
      pricedItems: ManualEntryPricedItem[];
      amounts: ManualEntryAmounts;
    },
  ): Promise<ManualEntryWrittenScanOrder> {
    return this.prisma.$transaction(
      async (tx) => {
        await this.idempotencyService.claim(
          tx,
          user.id,
          idempotencyKey,
          requestHash,
        );
        await this.stockService.reserveStock(tx, storeId, priced.pricedItems);
        return this.writer.create(tx, {
          storeId,
          actorId: user.id,
          dto,
          idempotencyKey,
          pricedItems: priced.pricedItems,
          amounts: priced.amounts,
        });
      },
      { timeout: TX_TIMEOUT_MEDIUM },
    );
  }

  /**
   * 纯利宝核销建单事务：幂等占位 → 重验券/明细/报价版本 → 重验表单桌台 → 预留库存
   * → 写 ScanOrders/明细/规格/状态历史/取餐号 → 条件绑定券；任一步失败整体回滚。
   */
  private createVoucherWithinTransaction(
    storeId: number,
    user: AuthenticatedUser,
    dto: CreateManualEntryOrderDto,
    idempotencyKey: string,
    requestHash: string,
    operator: VoucherOrderOperatorSnapshot,
  ): Promise<ManualEntryCreateOutcome> {
    return this.prisma.$transaction(
      async (tx) => {
        await this.idempotencyService.claim(
          tx,
          user.id,
          idempotencyKey,
          requestHash,
        );
        const prepared = await this.voucherRedemptionService.prepare(
          tx,
          storeId,
          dto,
        );
        await this.validator.validate(storeId, dto, tx);
        await this.stockService.reserveStock(tx, storeId, prepared.pricedItems);
        const created = await this.writer.create(tx, {
          storeId,
          actorId: user.id,
          dto,
          idempotencyKey,
          pricedItems: prepared.pricedItems,
          amounts: prepared.amounts,
          voucher: prepared.metadata,
        });
        const redemption = await this.voucherRedemptionService.redeem(tx, {
          order: prepared.order,
          storeId,
          scanOrderId: created.id,
          operator,
        });
        return {
          created,
          pricedItems: prepared.pricedItems,
          voucher: {
            orderNo: prepared.order.orderNo,
            voucherCode: redemption.voucherCode,
            usedAt: redemption.usedAt,
          },
        };
      },
      { timeout: TX_TIMEOUT_MEDIUM },
    );
  }

  /**
   * 异常兜底：并发双击撞幂等唯一键时读取既有记录回放；其余异常原样抛出。
   */
  private async replayRacedOrThrow(
    actorId: number,
    idempotencyKey: string,
    requestHash: string,
    error: unknown,
  ): Promise<ManualEntryOrderCreatedResponse> {
    if (error instanceof ConflictException) throw error;
    // 并发双击撞幂等唯一键：读取既有记录返回
    const raced = await this.idempotencyService.find(actorId, idempotencyKey);
    if (raced) {
      this.idempotencyService.ensureSameRequest(raced, requestHash);
      return this.idempotencyService.resolveExistingResponse(raced.resourceId);
    }
    throw error;
  }

  /** 统一解析当前商家门店并校验餐饮业态与录入订单操作权限。 */
  private async resolveStoreId(user: AuthenticatedUser): Promise<number> {
    await this.capabilityService.ensureCateringStore(user);
    return this.commerceAccessService.resolveSingleStoreId(
      user,
      undefined,
      'scan-ordering:order-process',
      '无权操作录入订单',
    );
  }
}
