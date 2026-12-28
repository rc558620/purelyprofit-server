import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
} from '@nestjs/common';
import { CLUB_ORDER_ERROR_CODE, clubOrderError } from './club-orders.errors';
import { AlertService } from '../../shared/alert/alert.service';
import type { ClubCurrentContext } from '../stores/club-stores.types';
import type {
  ClubOrderDraftPayload,
  ClubServiceOrderMetadata,
} from './club-order-drafts.types';
import type { ClubPaymentCallbackSettlementParams } from '../payments/club-payments.types';
import { ClubPaymentConfirmationOrchestrator } from '../payments/club-payment-confirmation.orchestrator';
import { ClubPaymentModeService } from '../payments/club-payment-mode.service';
import {
  ClubPrepayAttemptService,
  type ClubPrepayFailureReason,
} from '../payments/club-prepay-attempt.service';
import { ClubOrderDraftsService } from './club-order-drafts.service';
import { ClubOrderSettlementService } from './club-order-settlement.service';
import { ClubOrderServiceQueryService } from './club-order-service-query.service';
import type {
  ClubOrderPaymentParamsResponseDto,
  ClubServiceOrderResponseDto,
} from './dto/club-order.dto';

@Injectable()
export class ClubOrderServicePaymentService {
  private readonly logger = new Logger(ClubOrderServicePaymentService.name);

  private readonly paymentConfirmationOrchestrator: ClubPaymentConfirmationOrchestrator<
    ClubCurrentContext,
    ClubOrderDraftPayload<ClubServiceOrderMetadata, 'service'>,
    ClubServiceOrderResponseDto
  >;

  constructor(
    private readonly clubPaymentModeService: ClubPaymentModeService,
    private readonly clubOrderSettlementService: ClubOrderSettlementService,
    private readonly clubOrderServiceQueryService: ClubOrderServiceQueryService,
    private readonly clubPrepayAttemptService: ClubPrepayAttemptService,
    private readonly alertService: AlertService,
    private readonly clubOrderDraftsService: ClubOrderDraftsService,
  ) {
    this.paymentConfirmationOrchestrator =
      new ClubPaymentConfirmationOrchestrator({
        isManualConfirmPaidAllowed: () =>
          this.clubPaymentModeService.isManualConfirmPaidAllowed(),
        loadDraftForManualConfirm: (
          currentContext: ClubCurrentContext,
          orderNo: string,
        ) =>
          this.clubOrderServiceQueryService.getServiceDraft(
            currentContext,
            orderNo,
          ),
        loadDraftByOrderNo: (orderNo: string) =>
          this.clubOrderServiceQueryService.getServiceDraftByOrderNo(orderNo),
        resolveDraftAmountFen: (draft) => draft.amountFen,
        completePaidDraft: (draft, paymentMeta) =>
          this.clubOrderSettlementService.completePaidDraft(draft, paymentMeta),
      });
  }

  /**
   * 按需取支付参数（建单 prepay=false 时由前端单独调用）。
   *
   * 与建单解耦后：微信变慢只影响「拉起收银台」这一步，订单已经落好，
   * 失败可原样重试而不会重复建单、不会重复扣新客额度。
   */
  async createServiceOrderPaymentParams(
    currentContext: ClubCurrentContext,
    orderNo: string,
    openid?: string,
  ): Promise<ClubOrderPaymentParamsResponseDto> {
    const draft = await this.clubOrderServiceQueryService.getServiceDraft(
      currentContext,
      orderNo,
    );
    this.assertDraftPayable(draft);
    if (draft.metadata.paymentMethod === 'balance') {
      throw new BadRequestException(
        clubOrderError(
          CLUB_ORDER_ERROR_CODE.STATUS_CONFIRM_NOT_ALLOWED,
          '该订单已选择储值余额支付，不能发起微信支付',
        ),
      );
    }

    const result = await this.clubPrepayAttemptService.createPaymentParams({
      baseOrderNo: draft.orderNo,
      storeId: draft.storeId,
      description: `购买${draft.metadata.productName}`,
      amountFen: draft.amountFen,
      userId: currentContext.user.id,
      openid,
      // 微信侧预下单有效期与本地草稿 expiresAtMs 严格对齐，避免本地过期后微信仍能付款
      timeExpire: new Date(draft.expiresAtMs),
      // 调微信下单前先把尝试单号原子写进草稿（TTL 2 小时），15 分钟 Redis 热缓存过期后仍可核对
      onAttemptAllocated: (merchantPaymentNo) =>
        this.clubOrderDraftsService.appendPaymentAttemptNo(
          draft.id,
          merchantPaymentNo,
        ),
      buildError: (reason) => this.buildPrepayError(reason),
    });

    return { orderNo: draft.orderNo, ...result };
  }

  /** 把取参互斥 / 序号耗尽原因映射为服务订单本域业务错误 */
  private buildPrepayError(reason: ClubPrepayFailureReason): Error {
    if (reason === 'in_flight') {
      return new ConflictException(
        clubOrderError(
          CLUB_ORDER_ERROR_CODE.STATUS_PAYMENT_IN_FLIGHT,
          '支付请求正在处理中，请稍后重试',
        ),
      );
    }
    return new ConflictException(
      clubOrderError(
        CLUB_ORDER_ERROR_CODE.STATUS_PAYMENT_ATTEMPT_EXHAUSTED,
        '支付尝试次数过多，请重新下单',
      ),
    );
  }

  /**
   * 只有「仍待支付且未过期」的草稿才允许取参。
   *
   * 草稿读取时已按 expiresAtMs 归一（超时置 expired），这里再兜一层未来时间，
   * 避免临界秒内把参数发给一个马上失效的订单。
   */
  private assertDraftPayable(
    draft: ClubOrderDraftPayload<ClubServiceOrderMetadata, 'service'>,
  ): void {
    if (draft.status !== 'pending') {
      throw new ConflictException(
        clubOrderError(
          CLUB_ORDER_ERROR_CODE.STATUS_CONFIRM_NOT_ALLOWED,
          '订单当前状态不可发起支付',
        ),
      );
    }
    if (draft.expiresAtMs <= Date.now()) {
      throw new ConflictException(
        clubOrderError(
          CLUB_ORDER_ERROR_CODE.STATUS_CONFIRM_NOT_ALLOWED,
          '订单已超时关闭，请重新下单',
        ),
      );
    }
  }

  confirmOrderPaid(
    currentContext: ClubCurrentContext,
    orderNo: string,
  ): Promise<ClubServiceOrderResponseDto> {
    return this.paymentConfirmationOrchestrator.confirmOrderPaid(
      currentContext,
      orderNo,
    );
  }

  /**
   * 储值余额支付服务订单。
   *
   * 不能复用 `:id/confirm-paid`：那是「跳过真实扣款」的开发态兜底闸门，
   * 生产环境恒禁用；余额支付是真实资金路径，需要独立入口并校验
   * 「本单确实选择了余额支付」，否则任何人都能把微信单改成余额结算。
   */
  async payOrderByBalance(
    currentContext: ClubCurrentContext,
    orderNo: string,
  ): Promise<ClubServiceOrderResponseDto> {
    const draft = await this.clubOrderServiceQueryService.getServiceDraft(
      currentContext,
      orderNo,
    );
    if ((draft.metadata.paymentMethod ?? 'wechat') !== 'balance') {
      throw new BadRequestException(
        clubOrderError(
          CLUB_ORDER_ERROR_CODE.STATUS_CONFIRM_NOT_ALLOWED,
          '该订单不是储值余额支付，请通过微信支付完成',
        ),
      );
    }
    // paymentMeta 留空：结算据此按草稿固化的余额渠道扣款（而不是微信回调）
    return this.clubOrderSettlementService.completePaidDraft(draft);
  }

  async confirmOrderPaidByCallback(
    orderNo: string,
    params: ClubPaymentCallbackSettlementParams,
  ): Promise<ClubServiceOrderResponseDto> {
    const result =
      await this.paymentConfirmationOrchestrator.confirmOrderPaidByCallback(
        orderNo,
        params,
      );
    await this.alertIfDuplicatePayment(
      orderNo,
      result.paymentTransactionId,
      params.transactionId,
    );
    return result;
  }

  /** 结算返回首笔已落账的微信流水，额外收款交人工核对和退款。 */
  private async alertIfDuplicatePayment(
    orderNo: string,
    settledTransactionId: string | null,
    transactionId: string,
  ): Promise<void> {
    if (!settledTransactionId || settledTransactionId === transactionId) return;

    try {
      this.logger.error(
        `服务订单重复支付：orderNo=${orderNo} 已落账流水=${settledTransactionId} ` +
          `新回调流水=${transactionId}`,
      );
      await this.alertService.send({
        level: 'error',
        title: '服务订单重复支付，需人工退款',
        content:
          `orderNo=${orderNo}：已落账流水 ${settledTransactionId}，` +
          `又收到另一笔支付成功回调 ${transactionId}，` +
          '请到商户平台核对并在原收款主体上原路退款',
        suppressKey: `club-service-duplicate-paid:${orderNo}:${transactionId}`,
      });
    } catch (error) {
      // 已落账时，告警通道故障不应打回支付回调
      this.logger.warn(
        `重复支付探测失败 orderNo=${orderNo}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }
}
