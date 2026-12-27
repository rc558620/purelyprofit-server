// 核销预留令牌的令牌集合追踪、取消原子吊销与事务失败补偿恢复（纯 Redis 操作，供 CustodyCodeService 委托）
import { RedisService } from '../../redis/redis.service';
import { safeJsonStringify } from '../../redis/redis-json.util';
import {
  CUSTODY_PICKUP_CODE_KEY_PREFIX,
  CUSTODY_PICKUP_ORDER_KEY_PREFIX,
  CUSTODY_VERIFY_ORDER_KEY_PREFIX,
  CUSTODY_VERIFY_REVOKED_KEY_PREFIX,
  CUSTODY_VERIFY_TOKEN_KEY_PREFIX,
  VERIFY_TOKEN_TTL_SECONDS,
} from './custody-code.constants';
import {
  CANCEL_PICKUP_CODE_ATOMIC_LUA,
  RESTORE_VERIFY_TOKEN_LUA,
} from './custody-code.lua';
import type { CustodyVerifyTokenPayload } from './custody-code.types';

/** 存单已签发令牌集合 key */
export const buildVerifyOrderTokensKey = (custodyOrderId: number): string =>
  `${CUSTODY_VERIFY_ORDER_KEY_PREFIX}${custodyOrderId}`;

/** 存单取消墓碑 key */
export const buildVerifyRevokedKey = (custodyOrderId: number): string =>
  `${CUSTODY_VERIFY_REVOKED_KEY_PREFIX}${custodyOrderId}`;

/** 核销令牌 key */
export const buildVerifyTokenKey = (token: string): string =>
  `${CUSTODY_VERIFY_TOKEN_KEY_PREFIX}${token}`;

/**
 * 原子取消存单取件码：一次 EVAL 完成吊销本单未消费 verifyToken、作废本单绑定码、
 * 删绑定键、写取消墓碑（防止在飞事务补偿复活）。返回后旧码与旧预留令牌均不可用。
 */
export async function cancelPickupCodeAndTokensInRedis(
  redisService: RedisService,
  custodyOrderId: number,
): Promise<void> {
  await redisService
    .getClient()
    .eval(
      CANCEL_PICKUP_CODE_ATOMIC_LUA,
      1,
      `${CUSTODY_PICKUP_ORDER_KEY_PREFIX}${custodyOrderId}`,
      CUSTODY_PICKUP_CODE_KEY_PREFIX,
      String(custodyOrderId),
      CUSTODY_VERIFY_TOKEN_KEY_PREFIX,
      buildVerifyOrderTokensKey(custodyOrderId),
      buildVerifyRevokedKey(custodyOrderId),
      String(VERIFY_TOKEN_TTL_SECONDS),
    );
}

/**
 * 事务回滚后补偿恢复已被 GETDEL 的核销令牌：若取消墓碑已存在（会员已主动取消）则不恢复。
 */
export async function restoreVerifyTokenInRedis(
  redisService: RedisService,
  token: string,
  payload: CustodyVerifyTokenPayload,
): Promise<void> {
  await redisService
    .getClient()
    .eval(
      RESTORE_VERIFY_TOKEN_LUA,
      3,
      buildVerifyTokenKey(token),
      buildVerifyRevokedKey(payload.custodyOrderId),
      buildVerifyOrderTokensKey(payload.custodyOrderId),
      safeJsonStringify(payload),
      String(VERIFY_TOKEN_TTL_SECONDS),
      token,
    );
}
