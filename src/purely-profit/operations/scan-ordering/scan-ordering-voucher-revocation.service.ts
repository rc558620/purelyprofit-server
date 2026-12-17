// 扫码点餐核销单撤销服务：事务内退券/过期退款占位与审计，提交后实时广播与原路退款续跑
import { Injectable, Logger } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { CommerceAccessService } from '../../commerce/commerce-access.service';
import type { AuthenticatedUser } from '../../auth/strategies/jwt.strategy';
import { CacheInvalidatorService } from '../../../redis/invalidator';
import { ScanOrderingRealtimeService } from '../../../purely-club/scan-ordering/scan-ordering-realtime.service';
import { ClubVoucherOrderRefundService } from '../../../purely-club/voucher-orders/club-voucher-order-refund.service';
import {
  resolveVoucherOrderOperatorSnapshot,
  type VoucherOrderOperatorSnapshot,
} from '../voucher-orders/voucher-order-operator.helper';
import {
  isVoucherExpiredAt,
  revokeBoundVoucherInTransaction,
  type BoundVoucherSnapshot,
  type RevokeVoucherInTransactionInput,
  type VoucherRevocationOutcome,
} from './scan-ordering-voucher-revocation.helper';

/** 过期券撤销退款文案 */
const EXPIRED_REVOCATION_REFUND_REASON =
  '纯利宝团购券核销撤销（原券已过期），按原支付渠道退款';
const EXPIRED_REVOCATION_REFUND_LOG_LABEL = '纯利宝团购券过期撤销退款成功';

/** 读取券绑定与撤销所需字段 */
const BOUND_VOUCHER_SELECT = {
  id: true,
  orderNo: true,
  voucherCode: true,
  paymentChannel: true,
  expiresAt: true,
  packageVersion: true,
  packageName: true,
} as const;

type RevocationTxClient = Pick<
  Prisma.TransactionClient,
  'clubVoucherOrder' | 'clubVoucherOrderRevocation'
>;

type OperatorQueryClient = Pick<Prisma.TransactionClient, 'staff' | 'store'>;

@Injectable()
export class ScanOrderingVoucherRevocationService {
  private readonly logger = new Logger(
    ScanOrderingVoucherRevocationService.name,
  );

  constructor(
    private readonly commerceAccessService: CommerceAccessService,
    private readonly realtimeService: ScanOrderingRealtimeService,
    private readonly voucherRefundService: ClubVoucherOrderRefundService,
    private readonly cacheInvalidatorService: CacheInvalidatorService,
  ) {}

  /** 查询当前绑定到该扫码点餐单的餐饮纯利宝券（无绑定返回 null） */
  findBoundVoucher(
    tx: Pick<Prisma.TransactionClient, 'clubVoucherOrder'>,
    storeId: number,
    scanOrderId: number,
  ): Promise<BoundVoucherSnapshot | null> {
    return tx.clubVoucherOrder.findFirst({
      where: {
        storeId,
        usedScanOrderId: scanOrderId,
        usage: 'scan_ordering',
        platform: 'chunlibao',
      },
      select: BOUND_VOUCHER_SELECT,
    });
  }

  /** 判定券是否在撤销时刻已过期 */
  isExpired(voucher: BoundVoucherSnapshot, now: Date = new Date()): boolean {
    return isVoucherExpiredAt(voucher.expiresAt, now);
  }

  /** 解析核销撤销经办人快照（系统超时为 null） */
  resolveOperator(
    client: OperatorQueryClient,
    user: AuthenticatedUser,
    storeId: number,
    operatorType: 'merchant' | 'system',
  ): Promise<VoucherOrderOperatorSnapshot | null> {
    if (operatorType === 'system' || user.id <= 0) {
      return Promise.resolve(null);
    }
    // 委托时传入事务客户端，避免在事务外再开一次查询
    return resolveVoucherOrderOperatorSnapshot(
      client as unknown as Parameters<
        typeof resolveVoucherOrderOperatorSnapshot
      >[0],
      this.commerceAccessService,
      user,
      storeId,
    );
  }

  /** 事务内核销撤销：原子解绑退券（仍有效）或占有退款单号（已过期）并记审计 */
  revokeInTransaction(
    tx: RevocationTxClient,
    input: RevokeVoucherInTransactionInput,
  ): Promise<VoucherRevocationOutcome> {
    return revokeBoundVoucherInTransaction(tx, input);
  }

  /**
   * 事务提交后的后续动作（尽力而为，异常不影响已提交的关单结果）：
   * - 退券恢复待使用：广播券状态 pending；
   * - 过期原路退款：续跑退款队列（微信/余额），失败保留占位交由补偿任务。
   */
  async applyPostCommit(
    outcome: VoucherRevocationOutcome | null,
  ): Promise<void> {
    if (!outcome) return;
    if (outcome.action === 'restored') {
      this.publishRestored(outcome);
      return;
    }
    await this.continueExpiredRefund(outcome);
  }

  /** 广播券恢复待使用（商家券列表与 C 端详情刷新） */
  private publishRestored(
    outcome: Extract<VoucherRevocationOutcome, { action: 'restored' }>,
  ): void {
    try {
      this.realtimeService.publishVoucherOrderStatusChanged({
        storeId: outcome.storeId,
        orderNo: outcome.voucherOrderNo,
        voucherCode: outcome.voucherCode,
        status: 'pending',
      });
    } catch (error) {
      this.logger.warn(
        `广播团购券恢复待使用失败 orderNo=${outcome.voucherOrderNo}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  /** 过期券按原支付渠道续跑退款（事务内已占位 refundNo，绝不重复发起） */
  private async continueExpiredRefund(
    outcome: Extract<VoucherRevocationOutcome, { action: 'refund' }>,
  ): Promise<void> {
    try {
      await this.voucherRefundService.continueRevokedExpiredRefund({
        orderId: outcome.voucherOrderId,
        refundNo: outcome.refundNo,
        reason: EXPIRED_REVOCATION_REFUND_REASON,
        logLabel: EXPIRED_REVOCATION_REFUND_LOG_LABEL,
      });
    } catch (error) {
      this.logger.error(
        `团购券过期撤销退款未完成，保留占位等待补偿 orderNo=${outcome.voucherOrderNo}, refundNo=${outcome.refundNo}: ${
          error instanceof Error ? error.message : String(error)
        }`,
        error instanceof Error ? error.stack : undefined,
      );
    }
    // 余额/积分/营销库存变化后失效营销衍生缓存（失败不报警失败）
    try {
      await this.cacheInvalidatorService.invalidateMarketingCustomerDerived(
        outcome.storeId,
      );
    } catch (error) {
      this.logger.warn(
        `团购券过期撤销退款后缓存失效失败 storeId=${outcome.storeId}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }
}
