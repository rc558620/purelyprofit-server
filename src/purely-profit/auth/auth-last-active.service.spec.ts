import { Logger } from '@nestjs/common';
import { AuthLastActiveService } from './auth-last-active.service';
import {
  AUTH_LAST_ACTIVE_FLUSH_INTERVAL_MS,
  AUTH_LAST_ACTIVE_THROTTLE_MS,
} from './auth.constants';

describe('AuthLastActiveService', () => {
  const buildPrisma = () => ({
    user: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
  });

  beforeEach(() => {
    jest.useFakeTimers();
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it('同一用户节流窗口内只入队一次，flush 批量 updateMany 写入', async () => {
    const prisma = buildPrisma();
    const service = new AuthLastActiveService(prisma as never);
    const t0 = new Date('2026-01-01T00:00:00.000Z');

    service.touch(1, t0);
    service.touch(1, new Date(t0.getTime() + 1000));
    service.touch(2, t0);

    await service.flush();

    expect(prisma.user.updateMany).toHaveBeenCalledTimes(1);
    expect(prisma.user.updateMany).toHaveBeenCalledWith({
      where: { id: { in: [1, 2] } },
      data: { lastActiveAt: expect.any(Date) },
    });
    await service.onModuleDestroy();
  });

  it('超过节流窗口后允许再次入队', async () => {
    const prisma = buildPrisma();
    const service = new AuthLastActiveService(prisma as never);
    const t0 = new Date('2026-01-01T00:00:00.000Z');

    service.touch(1, t0);
    await service.flush();
    service.touch(1, new Date(t0.getTime() + AUTH_LAST_ACTIVE_THROTTLE_MS + 1));
    await service.flush();

    expect(prisma.user.updateMany).toHaveBeenCalledTimes(2);
    await service.onModuleDestroy();
  });

  it('定时器到点自动批量落库', async () => {
    const prisma = buildPrisma();
    const service = new AuthLastActiveService(prisma as never);

    service.touch(1);
    await jest.advanceTimersByTimeAsync(AUTH_LAST_ACTIVE_FLUSH_INTERVAL_MS);

    expect(prisma.user.updateMany).toHaveBeenCalledTimes(1);
    await service.onModuleDestroy();
  });

  it('批量写入失败时保留队列并告警，下一轮重试成功', async () => {
    const warnSpy = jest
      .spyOn(Logger.prototype, 'warn')
      .mockImplementation(() => undefined);
    const prisma = buildPrisma();
    prisma.user.updateMany.mockRejectedValueOnce(new Error('db down'));
    const service = new AuthLastActiveService(prisma as never);

    service.touch(1);
    await service.flush();
    expect(warnSpy).toHaveBeenCalledTimes(1);

    await service.flush();
    expect(prisma.user.updateMany).toHaveBeenCalledTimes(2);
    await service.onModuleDestroy();
  });
});
