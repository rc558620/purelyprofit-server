import {
  ConflictException,
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { RedisService } from '../../../redis/redis.service';
import { SUBMIT_LOCK_TTL_SECONDS } from './space-print.constants';

/** 提交占位键：门店 + 业务订单（空间小票同一订单并发提交只允许一个穿过）。 */
const buildSubmitLockKey = (storeId: number, saleOrderId: number): string =>
  `spaces:print-submit:${storeId}:${saleOrderId}`;

/**
 * 持有者释放：只有锁上仍是本次请求写入的令牌才删除。
 * 否则旧请求的失败回调会把新一轮请求的锁删掉，等于没锁。
 * 下发成功后锁值会被换成 taskId，此时 ARGV[1] 传 taskId 即为「按任务释放」。
 */
const RELEASE_LOCK_SCRIPT = `
if redis.call('GET', KEYS[1]) == ARGV[1] then
  return redis.call('DEL', KEYS[1])
end
return 0
`;

/**
 * 把订单级占位升级为任务级占位：锁值由请求令牌换成 taskId（保留剩余租约）。
 * 之后只有持有该 taskId 的一方才能释放锁，无法按订单盲删别人正在用的锁。
 *
 * ttl <= 0 时直接放弃绑定：PTTL 返回 0 表示租约已到期（键毫秒内消失）、-1 表示键没有过期时间。
 * 此时若补写一次不带 PX 的 SET，会把「快过期的锁」变成永久锁（PTTL=-1），
 * 后续这张票即使打印成功，补打也会一直 409，只能人工删 key。
 * 放弃绑定最坏只是锁值仍是请求令牌、补打要等租约自然到期，不会留下永久锁。
 */
const BIND_LOCK_TASK_SCRIPT = `
local current = redis.call('GET', KEYS[1])
if current ~= ARGV[1] then
  return 0
end
local ttl = redis.call('PTTL', KEYS[1])
if ttl <= 0 then
  return 0
end
redis.call('SET', KEYS[1], ARGV[2], 'PX', ttl)
return 1
`;

/**
 * 空间小票提交占位（防重复下发）：基于 Redis 的 SET NX 原子占位、
 * 任务级绑定与按持有者释放，云打印 / USB / 浏览器补打共用同一把锁。
 */
@Injectable()
export class SpacePrintSubmitLockService {
  private readonly logger = new Logger(SpacePrintSubmitLockService.name);

  constructor(private readonly redisService: RedisService) {}

  /**
   * 占位本次提交：SET NX 原子抢占，避免两个请求都查不到近期任务后各自下发。
   * 返回持有者令牌。
   *
   * Redis 故障时云打印与 USB 一律拒绝下发：
   * - 云打印不落本地台账，没有第二道防重，放行会在并发补打时直接重复出纸；
   * - USB 也没有可靠兜底——服务器本机 USB 根本不写代理台账，代理下发又是
   *   「先查台账再写台账」，Redis 故障时两个并发请求都会查空，各自下发一张。
   * 宁可让收银员稍后重试（并人工确认是否已出纸），也不要静默打出两张。
   */
  async acquire(
    storeId: number,
    saleOrderId: number,
    channel: 'cloud' | 'usb' | 'browser',
  ): Promise<string | null> {
    const token = randomUUID();
    try {
      const acquired = await this.redisService.setIfAbsent(
        buildSubmitLockKey(storeId, saleOrderId),
        token,
        SUBMIT_LOCK_TTL_SECONDS,
      );
      if (!acquired) {
        throw new ConflictException('该订单正在打印中，请稍后确认出纸结果');
      }
      return token;
    } catch (error) {
      if (error instanceof ConflictException) throw error;
      this.logger.warn(
        `[space-print] 提交占位不可用，拒绝下发 storeId=${storeId} saleOrderId=${saleOrderId} channel=${channel} reason=${error instanceof Error ? error.name : 'UnknownError'}`,
      );
      throw new ServiceUnavailableException(
        '打印并发保护暂不可用，请稍后确认是否已出纸后再试',
      );
    }
  }

  /**
   * 把提交占位从请求令牌绑定到任务 ID（下发成功后调用，保留剩余租约）。
   * 令牌不匹配说明锁已被新请求接管，此时不覆盖，避免抢走别人的锁；
   * 租约已到期或无过期时间（PTTL <= 0）时放弃绑定，绝不写入无期限的锁
   * ——绑定失败只影响「按任务释放」的粒度，不会产生永久 409。
   */
  async bindTask(
    storeId: number,
    saleOrderId: number,
    token: string | null,
    taskId: string,
  ): Promise<void> {
    if (!token) return;
    try {
      await this.redisService.evalScript(
        BIND_LOCK_TASK_SCRIPT,
        [buildSubmitLockKey(storeId, saleOrderId)],
        [token, taskId],
      );
    } catch {
      // 绑定失败退化为原令牌锁：仍可用令牌释放，只是补打要等租约到期
    }
  }

  /**
   * 释放提交占位（仅明确失败或确认任务最终失败时调用）。
   * 按持有者比对删除：holder 为请求令牌（下发当场失败）或 taskId（补打前确认失败），
   * 因此不会误删另一终端正在下发的锁。
   */
  async release(
    storeId: number,
    saleOrderId: number,
    holder: string | null,
  ): Promise<void> {
    if (!holder) return;
    try {
      await this.redisService.evalScript(
        RELEASE_LOCK_SCRIPT,
        [buildSubmitLockKey(storeId, saleOrderId)],
        [holder],
      );
    } catch {
      // 释放失败只影响连点窗口，等租约自然过期
    }
  }
}
