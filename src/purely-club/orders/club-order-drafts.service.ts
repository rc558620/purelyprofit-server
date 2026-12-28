import {
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { CLUB_ORDER_ERROR_CODE, clubOrderError } from './club-orders.errors';
import type { AuthenticatedUser } from '../../purely-profit/auth/strategies/jwt.strategy';
import { RedisService } from '../../redis/redis.service';
import type {
  ClubOrderStatusResponseDto,
  ClubServiceOrderResponseDto,
  ClubWechatPaymentParamsDto,
} from './dto/club-order.dto';
import type { ClubOrderTypeValue } from './club-order.types';
import type {
  ClubOrderDraftPayload,
  ClubOrderPaidObservationOptions,
  ClubServiceOrderMetadata,
} from './club-order-drafts.types';
import {
  buildDraftKey,
  buildPaidDraft,
  CLUB_ORDER_DRAFT_TTL_SECONDS,
  createDraftPayload,
  isSamePaidObservation,
  normalizeDraft,
  toOrderStatusResponse,
  toServiceOrderResponse,
} from './club-order-drafts.utils';

/**
 * 在 Redis 端原子追加尝试商户单号（新的插到数组头部、去重），并把草稿 TTL 重置为 2 小时。
 *
 * 整段读 → 改 → 写在同一个 Lua 脚本内执行：只改 `paymentAttemptNos` 字段，
 * 其余字段一律取 Redis 当前最新值，不会用取参开始时的旧 draft 快照覆盖并发写入的
 * `status` / `paymentTransactionId`。返回 1 表示已写入，0 表示草稿已不存在。
 */
const APPEND_PAYMENT_ATTEMPT_NO_SCRIPT = `
local raw = redis.call('GET', KEYS[1])
if not raw then
  return 0
end
local draft = cjson.decode(raw)
if type(draft) ~= 'table' then
  return 0
end
local attemptNos = {}
local existing = draft['paymentAttemptNos']
if type(existing) == 'table' then
  for _, no in ipairs(existing) do
    if type(no) == 'string' and no ~= ARGV[1] then
      table.insert(attemptNos, no)
    end
  end
end
table.insert(attemptNos, 1, ARGV[1])
draft['paymentAttemptNos'] = attemptNos
redis.call('SET', KEYS[1], cjson.encode(draft), 'EX', tonumber(ARGV[2]))
return 1
`;

@Injectable()
export class ClubOrderDraftsService {
  constructor(private readonly redisService: RedisService) {}

  async createDraft<
    TMetadata extends object = Record<string, unknown>,
    TOrderType extends ClubOrderTypeValue = ClubOrderTypeValue,
  >(params: {
    user: AuthenticatedUser;
    orderType: TOrderType;
    storeId: number;
    storeName: string;
    customerId: number | null;
    title: string;
    amountFen: number;
    metadata: TMetadata;
    /**
     * 外部预生成的订单号（与 JSAPI out_trade_no 保持一致）；
     * 不传时内部自动生成。
     */
    orderNo?: string;
    /**
     * 真实 JSAPI 下单返回的支付参数；
     * 不传时 createDraftPayload 会生成开发态 mock 参数。
     */
    paymentParams?: ClubWechatPaymentParamsDto;
    /**
     * 跳过开发态 mock 支付参数（建单 prepay=false 时传）：
     * 草稿的 paymentParams 固定为 null，等按需取参接口回填。
     */
    skipMockPaymentParams?: boolean;
    /**
     * 统一的草稿创建时间锚点（毫秒）；不传时取当前时间。
     * 内联预下单链路传入与 JSAPI `timeExpire` 同源的时间，避免两边各自 `Date.now()` 漂移。
     */
    now?: number;
  }): Promise<ClubOrderDraftPayload<TMetadata, TOrderType>> {
    const draft = createDraftPayload({
      ...params,
      now: params.now ?? Date.now(),
    });

    await this.persistDraftIfAbsent(draft);
    return draft;
  }

  async getDraft<
    TMetadata extends object = Record<string, unknown>,
    TOrderType extends ClubOrderTypeValue = ClubOrderTypeValue,
  >(
    user: AuthenticatedUser,
    orderId: string,
    expectedType: TOrderType,
  ): Promise<ClubOrderDraftPayload<TMetadata, TOrderType>> {
    const draft = await this.getDraftByOrderId<TMetadata, TOrderType>(
      orderId,
      expectedType,
    );

    if (draft.userId !== user.id) {
      throw new NotFoundException(
        clubOrderError(
          CLUB_ORDER_ERROR_CODE.RESOURCE_DRAFT_NOT_FOUND,
          '订单不存在',
        ),
      );
    }

    return draft;
  }

  async getDraftByOrderId<
    TMetadata extends object = Record<string, unknown>,
    TOrderType extends ClubOrderTypeValue = ClubOrderTypeValue,
  >(
    orderId: string,
    expectedType: TOrderType,
  ): Promise<ClubOrderDraftPayload<TMetadata, TOrderType>> {
    const draft = await this.redisService.getJson<
      ClubOrderDraftPayload<TMetadata, TOrderType>
    >(buildDraftKey(orderId));

    if (!draft || draft.orderType !== expectedType) {
      throw new NotFoundException(
        clubOrderError(
          CLUB_ORDER_ERROR_CODE.RESOURCE_DRAFT_NOT_FOUND,
          '订单不存在',
        ),
      );
    }

    const normalizedDraft = normalizeDraft(draft);
    if (normalizedDraft.status !== draft.status) {
      await this.persistDraft(normalizedDraft);
    }

    return normalizedDraft;
  }

  async markPaid<
    TMetadata extends object,
    TOrderType extends ClubOrderTypeValue,
  >(
    draft: ClubOrderDraftPayload<TMetadata, TOrderType>,
    options?: ClubOrderPaidObservationOptions,
  ): Promise<ClubOrderDraftPayload<TMetadata, TOrderType>> {
    const paidDraft = buildPaidDraft(draft, options);

    if (isSamePaidObservation(draft, paidDraft)) {
      return draft;
    }

    await this.persistDraft(paidDraft);
    return paidDraft;
  }

  /**
   * 把从 DB 订单表还原出来的草稿写回 Redis。
   *
   * 用于 Redis 草稿丢失（重启 / 淘汰 / 过期）后的兜底：还原出的快照写回后，
   * 后续查单与支付回调可以复用同一份数据，不必每次都回源数据库。
   */
  async restoreDraft<
    TMetadata extends object,
    TOrderType extends ClubOrderTypeValue,
  >(draft: ClubOrderDraftPayload<TMetadata, TOrderType>): Promise<void> {
    await this.persistDraft(draft);
  }

  /**
   * 删除指定订单草稿（用于外部调用失败时回滚清理）
   */
  async deleteDraft(orderId: string): Promise<void> {
    await this.redisService.del(buildDraftKey(orderId));
  }

  /**
   * 更新草稿的支付参数并持久化（用于先创建草稿、再调用微信下单后回写支付参数）
   */
  async updateDraftPaymentParams<
    TMetadata extends object,
    TOrderType extends ClubOrderTypeValue,
  >(
    draft: ClubOrderDraftPayload<TMetadata, TOrderType>,
    paymentParams: import('./dto/club-order.dto').ClubWechatPaymentParamsDto,
  ): Promise<ClubOrderDraftPayload<TMetadata, TOrderType>> {
    const updated = { ...draft, paymentParams };
    await this.persistDraft(updated);
    return updated;
  }

  /**
   * 把按需取参分配到的尝试商户单号原子写入草稿（新的在前、去重），并刷新草稿 TTL 为 2 小时。
   *
   * 由 `ClubPrepayAttemptService` 的 `onAttemptAllocated` 在微信下单前调用：
   * 若草稿恰好已过期/被淘汰（脚本返回非 1），抛错中止本次取参，避免在微信侧产生孤儿预下单。
   */
  async appendPaymentAttemptNo(
    orderId: string,
    merchantPaymentNo: string,
  ): Promise<void> {
    const result = await this.redisService.evalScript(
      APPEND_PAYMENT_ATTEMPT_NO_SCRIPT,
      [buildDraftKey(orderId)],
      [merchantPaymentNo, String(CLUB_ORDER_DRAFT_TTL_SECONDS)],
    );

    if (Number(result) !== 1) {
      throw new NotFoundException(
        clubOrderError(
          CLUB_ORDER_ERROR_CODE.RESOURCE_DRAFT_NOT_FOUND,
          '订单草稿不存在或已过期，请重新下单',
        ),
      );
    }
  }

  toOrderStatusResponse<
    TMetadata extends object,
    TOrderType extends ClubOrderTypeValue,
  >(
    draft: ClubOrderDraftPayload<TMetadata, TOrderType>,
  ): ClubOrderStatusResponseDto {
    return toOrderStatusResponse(draft);
  }

  toServiceOrderResponse(
    draft: ClubOrderDraftPayload<ClubServiceOrderMetadata, 'service'>,
  ): ClubServiceOrderResponseDto {
    return toServiceOrderResponse(draft);
  }

  private async persistDraft<
    TMetadata extends object,
    TOrderType extends ClubOrderTypeValue,
  >(draft: ClubOrderDraftPayload<TMetadata, TOrderType>): Promise<void> {
    await this.redisService.setJson(
      buildDraftKey(draft.id),
      draft,
      CLUB_ORDER_DRAFT_TTL_SECONDS,
    );
  }

  /**
   * 仅当 key 不存在时写入草稿（SET NX），防止重复提交创建同一订单
   * 若 key 已存在（重复提交），抛出 ConflictException
   */
  private async persistDraftIfAbsent<
    TMetadata extends object,
    TOrderType extends ClubOrderTypeValue,
  >(draft: ClubOrderDraftPayload<TMetadata, TOrderType>): Promise<void> {
    const created = await this.redisService.setIfAbsent(
      buildDraftKey(draft.id),
      JSON.stringify(draft),
      CLUB_ORDER_DRAFT_TTL_SECONDS,
    );
    if (!created) {
      throw new ConflictException(
        clubOrderError(
          CLUB_ORDER_ERROR_CODE.STATUS_DRAFT_DUPLICATE,
          '订单已存在，请勿重复提交',
        ),
      );
    }
  }
}
