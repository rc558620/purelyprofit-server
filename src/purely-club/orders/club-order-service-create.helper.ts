/**
 * 服务购买单（SV）建单执行辅助：内联预下单（prepay=true 兼容链路）、落草稿、扣新客额度与失败补偿。
 */
import type { ClubOrderDraftsService } from './club-order-drafts.service';
import { CLUB_ORDER_EXPIRE_MS } from './club-order-drafts.utils';
import type { ClubWechatJsapiService } from '../payments/club-wechat-jsapi.service';
import type { ClubOrderIdempotencyService } from '../shared/club-order-idempotency.service';
import type { ClubNewCustomerQuotaService } from '../shared/club-new-customer-quota.service';
import type { ClubCurrentContext } from '../stores/club-stores.types';
import type { ClubServicePricingResolution } from './club-order-promotions.service';
import type {
  ClubCreateServiceOrderContext,
  ClubOrderServiceContextService,
} from './club-order-service-context.service';
import type {
  ClubServiceOrderResponseDto,
  ClubWechatPaymentParamsDto,
} from './dto/club-order.dto';

/** 服务购买订单的幂等作用域（与团购券订单区分开） */
export const SERVICE_ORDER_IDEMPOTENCY_SCOPE = 'club:service-order:create';

/** 建单算价结果（金额口径全部在此固化，后续落库/预下单只读） */
export interface ClubServiceOrderAmounts {
  pricing: ClubServicePricingResolution;
  quantity: number;
  /** 满减前应付总额（分）= 竞争胜出单价 × 数量（与预览同源） */
  beforeReduceTotalFen: number;
  orderReduceFen: number;
  pointsDeductFen: number;
  pointsUsed: number;
  finalAmountFen: number;
}

export interface InlineJsapiPrepayInput {
  storeId: number;
  productName: string;
  orderNo: string;
  amountFen: number;
  openid: string | null;
  prepayInline: boolean;
  /** 草稿与微信 time_expire 共用的创建时间锚点（毫秒），避免两边各自取时间产生漂移 */
  nowMs: number;
}

/**
 * 兼容链路（prepay=true）内联向微信下单。
 *
 * `timeExpire` 取 `nowMs + CLUB_ORDER_EXPIRE_MS`，与随后 createDraft 用同一 `nowMs`
 * 算出的 `expiresAtMs` 毫秒级一致，不会出现微信侧与本地草稿两套过期时间。
 */
export async function createInlineJsapiPaymentParams(
  jsapiService: Pick<ClubWechatJsapiService, 'createJsapiPaymentParams'>,
  input: InlineJsapiPrepayInput,
): Promise<ClubWechatPaymentParamsDto | undefined> {
  if (!input.prepayInline || !input.openid) {
    return undefined;
  }

  return jsapiService.createJsapiPaymentParams({
    storeId: input.storeId,
    orderNo: input.orderNo,
    description: `购买${input.productName}`,
    amountFen: input.amountFen,
    openid: input.openid,
    timeExpire: new Date(input.nowMs + CLUB_ORDER_EXPIRE_MS),
  });
}

export interface ServiceOrderCreateDeps {
  draftsService: ClubOrderDraftsService;
  contextService: Pick<ClubOrderServiceContextService, 'buildDraftMetadata'>;
  jsapiService: Pick<ClubWechatJsapiService, 'createJsapiPaymentParams'>;
  quotaService: Pick<ClubNewCustomerQuotaService, 'consumeForOrder'>;
  idempotencyService: Pick<
    ClubOrderIdempotencyService,
    'findOrderNo' | 'release'
  >;
}

export interface ServiceOrderCreateInput {
  currentContext: ClubCurrentContext;
  context: ClubCreateServiceOrderContext;
  amounts: ClubServiceOrderAmounts;
  orderNo: string;
  nowMs: number;
  /** 解析到的预下单 openid（测试模式 / prepay=false / 解析不到时为 null） */
  prepayOpenid: string | null;
  paymentMethod: 'wechat' | 'balance';
  /** 本次建单是否已同步向微信预下单（false 时草稿不带任何支付参数） */
  prepayInline: boolean;
  idempotency: string | null;
}

/**
 * 执行内联预下单 → 落草稿 → 扣新客额度 → 组装响应；任一步失败做草稿/幂等键补偿后原样抛错。
 */
export async function executeServiceOrderCreate(
  deps: ServiceOrderCreateDeps,
  input: ServiceOrderCreateInput,
): Promise<ClubServiceOrderResponseDto> {
  try {
    // 微信预下单是远程调用，必须在落草稿之前完成（事务内禁止远程调用）
    const paymentParams = await createInlineJsapiPaymentParams(
      deps.jsapiService,
      {
        storeId: input.context.store.id,
        productName: input.context.product.name,
        orderNo: input.orderNo,
        amountFen: input.amounts.finalAmountFen,
        openid: input.prepayOpenid,
        prepayInline: input.prepayInline,
        nowMs: input.nowMs,
      },
    );

    return await persistServiceOrderDraft(deps, input, paymentParams);
  } catch (error) {
    await releaseServiceOrderAfterFailure(deps, input);
    throw error;
  }
}

/** 查幂等键对应的历史单号（未命中返回 null） */
export function findReplayableServiceOrderNo(
  idempotencyService: Pick<ClubOrderIdempotencyService, 'findOrderNo'>,
  userId: number,
  idempotency: string | null,
): Promise<string | null> {
  if (!idempotency) {
    return Promise.resolve(null);
  }
  return idempotencyService.findOrderNo({
    scope: SERVICE_ORDER_IDEMPOTENCY_SCOPE,
    userId,
    key: idempotency,
  });
}

/** 落草稿 → 扣新客额度 → 组装响应（草稿只存 Redis，扣不到额度时靠补偿删草稿） */
async function persistServiceOrderDraft(
  deps: ServiceOrderCreateDeps,
  input: ServiceOrderCreateInput,
  paymentParams: ClubWechatPaymentParamsDto | undefined,
): Promise<ClubServiceOrderResponseDto> {
  const { currentContext, context, amounts } = input;
  const draft = await deps.draftsService.createDraft({
    user: currentContext.user,
    orderType: 'service',
    storeId: context.store.id,
    storeName: context.store.name,
    customerId: context.customer.id,
    title: `购买${context.product.name}`,
    amountFen: amounts.finalAmountFen,
    metadata: deps.contextService.buildDraftMetadata({
      product: context.product,
      pricing: {
        ...amounts.pricing,
        totalReduceFen: amounts.orderReduceFen,
        // 元数据优惠口径 = (会员售价 product.price − 竞争胜出单价) × 数量 + 整单满减金额；
        // 不含 originalPrice 价差与积分抵扣，不等于「原价小计 − 实付金额」。
        discountAmountFen:
          context.product.price * amounts.quantity -
          amounts.beforeReduceTotalFen +
          amounts.orderReduceFen,
      },
      pointsDeductFen: amounts.pointsDeductFen,
      pointsUsed: amounts.pointsUsed,
      quantity: amounts.quantity,
      paymentMethod: input.paymentMethod,
    }),
    orderNo: input.orderNo,
    now: input.nowMs,
    paymentParams,
    // 未预下单时不要生成开发态 mock 参数：否则前端会拿伪 prepay_id 拉起收银台
    skipMockPaymentParams: !input.prepayInline,
  });

  await deps.quotaService.consumeForOrder(
    context.store.id,
    currentContext.user.id,
    currentContext.user.phone || null,
  );

  return deps.draftsService.toServiceOrderResponse(draft);
}

/** 失败补偿：删掉残留草稿并释放幂等键（清理异常只吞掉，不影响原业务异常抛出） */
async function releaseServiceOrderAfterFailure(
  deps: ServiceOrderCreateDeps,
  input: ServiceOrderCreateInput,
): Promise<void> {
  try {
    await deps.draftsService.deleteDraft(input.orderNo);
  } catch {
    // 清理失败不影响主错误，草稿本身有 TTL 兜底
  }

  if (!input.idempotency) {
    return;
  }

  try {
    await deps.idempotencyService.release({
      scope: SERVICE_ORDER_IDEMPOTENCY_SCOPE,
      userId: input.currentContext.user.id,
      key: input.idempotency,
    });
  } catch {
    // 释放失败只会让对方多等一个 TTL，不影响已抛出的业务错误
  }
}
