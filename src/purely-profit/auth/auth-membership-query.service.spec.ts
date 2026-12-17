import { AuthMembershipQueryService } from './auth-membership-query.service';
import { buildMembershipRowsCacheKey } from './auth.utils';

describe('AuthMembershipQueryService 预取缓存', () => {
  const prisma = { $queryRaw: jest.fn() };
  const redisService = {
    getJson: jest.fn(),
    setJson: jest.fn().mockResolvedValue(undefined),
  };
  const payload = {
    sub: 1,
    phone: '13800138000',
    sessionVersion: 0,
  };
  const dbRows = [
    {
      id: 21,
      storeId: 9,
      userId: 1,
      role: 'owner',
      permissions: ['*'],
      isActive: true,
    },
  ];

  const createService = (): AuthMembershipQueryService =>
    new AuthMembershipQueryService(prisma as never, redisService as never);

  beforeEach(() => {
    jest.clearAllMocks();
    redisService.setJson.mockResolvedValue(undefined);
  });

  it('预取命中时直接解析，不读 Redis 也不查库', async () => {
    const service = createService();

    await expect(
      service.findMembershipRows(payload, JSON.stringify(dbRows)),
    ).resolves.toEqual(dbRows);

    expect(redisService.getJson).not.toHaveBeenCalled();
    expect(prisma.$queryRaw).not.toHaveBeenCalled();
  });

  it('预取未命中（null）时回源数据库并回填缓存', async () => {
    const service = createService();
    prisma.$queryRaw.mockResolvedValue(dbRows);

    await expect(service.findMembershipRows(payload, null)).resolves.toEqual(
      dbRows,
    );

    expect(redisService.getJson).not.toHaveBeenCalled();
    expect(redisService.setJson).toHaveBeenCalledWith(
      buildMembershipRowsCacheKey(1),
      dbRows,
      expect.any(Number),
    );
  });

  it('预取内容损坏时降级回源数据库', async () => {
    const service = createService();
    prisma.$queryRaw.mockResolvedValue(dbRows);

    await expect(
      service.findMembershipRows(payload, '{invalid-json'),
    ).resolves.toEqual(dbRows);

    expect(prisma.$queryRaw).toHaveBeenCalledTimes(1);
  });
});
