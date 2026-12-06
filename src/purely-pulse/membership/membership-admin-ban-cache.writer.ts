import { Logger } from '@nestjs/common';
import { PULSE_ADMIN_MEMBER_BAN_REASON_TTL_SECONDS } from '../../purely-profit/auth/auth.constants';
import { buildPulseAdminMemberBanReasonKey } from '../../purely-profit/auth/auth.utils';
import type { RedisService } from '../../redis/redis.service';

const logger = new Logger('PulseAdminMemberBanCache');

/**
 * 把门店封禁状态同步到鉴权链路读取的 Redis key。
 *
 * 封禁事实源是 `pulse_member_states`，Redis 只是鉴权热路径的加速层；
 * 写库时漏写缓存会让 `AuthBanGuardService` 读不到原因，已封禁门店仍可登录。
 *
 * 缓存写失败只告警不抛错：数据库已提交即代表封禁/解封生效（登录闸门以库为准），
 * 此时抛错会让管理员误判为操作失败并重复提交。残留脏缓存由 TTL 与 Guard 的库复核收敛。
 */
export async function syncAdminMemberBanReasonCache(
  redisService: RedisService,
  storeId: number,
  reason: string | null,
): Promise<void> {
  const cacheKey = buildPulseAdminMemberBanReasonKey(storeId);

  try {
    if (reason === null) {
      await redisService.del(cacheKey);
      return;
    }

    await redisService.setJson(
      cacheKey,
      reason,
      PULSE_ADMIN_MEMBER_BAN_REASON_TTL_SECONDS,
    );
  } catch (error: unknown) {
    logger.warn(
      `同步门店 ${storeId} 封禁缓存失败，已落库待后续收敛: ${describeError(error)}`,
    );
  }
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
