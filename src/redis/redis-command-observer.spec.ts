import { Logger } from '@nestjs/common';
import type Redis from 'ioredis';
import { RedisCommandObserver } from './redis-command-observer';
import { createRedisOpsContext } from './redis-command-observer';

/**
 * Redis 连接自愈回归。
 *
 * 真实故障：ioredis 客户端进入 `end`（进程关闭流程里 quit 过、或连接被外部终止）后，
 * 后续每条命令都抛 `Connection is closed.` 且 retryStrategy 不再触发。
 * 症状是「队列任务每轮都在跑，但所有 Redis 操作静默失败」：
 * 支付补偿的订单级节流永远抛错 → 被判成「跳过」→ 支付成功要等顾客点「返回商家」才出订单。
 *
 * 因此命令上下文必须通过 getter 拿连接，RedisService 在 status=end 时重建。
 */
describe('RedisOpsContext 连接自愈', () => {
  const observer = new RedisCommandObserver(new Logger('test'), {
    slowLogEnabled: false,
    slowThresholdMs: 1_000,
  });

  it('每次命令都取当前连接：连接被替换后命令走新实例', async () => {
    const oldClient = {
      set: jest.fn().mockRejectedValue(new Error('Connection is closed.')),
    };
    const newClient = { set: jest.fn().mockResolvedValue('OK') };
    let current: Redis = oldClient as unknown as Redis;

    const ops = createRedisOpsContext(() => current, observer);

    await expect(
      ops.observe('SET', () => ops.client.set('k', 'v')),
    ).rejects.toThrow('Connection is closed.');

    // 模拟 RedisService 检测到 end 后重建连接
    current = newClient as unknown as Redis;

    await expect(
      ops.observe('SET', () => ops.client.set('k', 'v')),
    ).resolves.toBe('OK');
    expect(newClient.set).toHaveBeenCalledWith('k', 'v');
  });

  it('上下文保持同一对象引用，连接替换不需要调用方改引用', () => {
    const gain = { status: 'ready' } as unknown as Redis;
    let current = gain;
    const ops = createRedisOpsContext(() => current, observer);
    const referenced = ops;

    current = { status: 'ready' } as unknown as Redis;

    expect(referenced.client).toBe(current);
  });
});
