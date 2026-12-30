import { randomBytes } from 'crypto';
import { ForbiddenException } from '@nestjs/common';
import {
  CLUB_SELF_ORDERING_ERROR_CODE,
  clubSelfOrderingError,
} from './club-self-ordering.errors';

/**
 * 自助下单业态门禁：仅面向非餐饮（空间场景）门店。
 * 餐饮门店走既有扫码点餐链路，所有自助下单入口（扫码定位 / 菜单 / 建单）
 * 必须统一经过该校验，避免直接调用 API 绕过。
 */
export function assertGeneralStoreForSelfOrdering(store: {
  businessMode: string;
}): void {
  if (store.businessMode === 'catering') {
    throw new ForbiddenException(
      clubSelfOrderingError(
        CLUB_SELF_ORDERING_ERROR_CODE.RULE_BUSINESS_MODE_CATERING,
        '餐饮门店请使用扫码点餐',
      ),
    );
  }
}

/**
 * 自助下单订单号前缀
 * 微信支付回调按订单号前缀路由（见 club-payment-callback-dispatch.service），
 * 与既有前缀并列：RC 充值 / SV 服务 / SO 扫码点餐 / VC 团购券 / SF 自助下单
 */
const SELF_ORDER_NO_PREFIX = 'SF';

/** 生成自助下单订单号：SF + 毫秒时间戳 + 6 位大写十六进制随机 */
export const createSelfOrderNo = (): string =>
  `${SELF_ORDER_NO_PREFIX}${Date.now()}${randomBytes(3).toString('hex').toUpperCase()}`;

/**
 * 生成商户支付单号：订单号 + 4 位随机后缀
 * 同一订单可能发起多次支付尝试（首次失败后重试），后缀保证微信侧 out_trade_no 不重复
 */
export const createMerchantPaymentNo = (orderNo: string): string =>
  `${orderNo}-${randomBytes(2).toString('hex').toUpperCase()}`;

/** 空间账单商品行来源标识：区分会员自助下单与员工手工追加 */
export const SESSION_ITEM_SOURCE_TYPE = 'member_self_order';

/**
 * 请求指纹：写入幂等记录，用于识别同一 Idempotency-Key 下内容不一致的重复请求
 * 使用与扫码点餐同款的 djb2 变体，仅作一致性校验，不用于安全用途
 */
export const hashSelfOrderRequest = (payload: unknown): string => {
  const json = JSON.stringify(payload);
  let hash = 0;
  for (let index = 0; index < json.length; index += 1) {
    hash = (hash << 5) - hash + json.charCodeAt(index);
    hash |= 0;
  }
  return hash.toString(16);
};

/**
 * 建单入参的规范化请求指纹：与幂等键一起校验「同键是否提交了不同内容」。
 * 合并同商品同规格行、对行与规格排序，保证仅行顺序不同的重试指纹一致，
 * 而商品、数量、规格、备注或会话任一不同则指纹不同。
 */
export const hashSelfOrderCreateRequest = (dto: {
  sessionId: number;
  items: ReadonlyArray<{
    productId: string;
    quantity: number;
    specOptionIds?: number[];
  }>;
  remark?: string;
}): string => {
  const merged = new Map<
    string,
    { productId: string; specKey: string; quantity: number }
  >();
  for (const item of dto.items) {
    const specKey = [...new Set(item.specOptionIds ?? [])]
      .sort((left, right) => left - right)
      .join(',');
    const key = `${item.productId}:${specKey}`;
    const hit = merged.get(key);
    if (hit) {
      hit.quantity += item.quantity;
    } else {
      merged.set(key, {
        productId: item.productId,
        specKey,
        quantity: item.quantity,
      });
    }
  }
  const rows = [...merged.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([, row]) => [row.productId, row.specKey, row.quantity]);
  return hashSelfOrderRequest({
    sessionId: dto.sessionId,
    items: rows,
    remark: dto.remark?.trim() || null,
  });
};
