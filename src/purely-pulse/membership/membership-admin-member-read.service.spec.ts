import type { RedisService } from '../../redis/redis.service';
import { PulseMembershipAdminMemberReadService } from './membership-admin-member-read.service';

/** 会员详情缓存失效：写路径后必须删除详情 key，避免 silent 刷新读到旧快照 */
describe('PulseMembershipAdminMemberReadService detail cache', () => {
  it('invalidateAdminMemberDetail 删除对应门店的详情缓存键', async () => {
    const redisService = {
      getJson: jest.fn(),
      setJson: jest.fn(),
      del: jest.fn().mockResolvedValue(undefined),
    };
    const service = new PulseMembershipAdminMemberReadService(
      {} as never,
      redisService as unknown as RedisService,
      {} as never,
      {} as never,
      {} as never,
    );

    await service.invalidateAdminMemberDetail(37);

    expect(redisService.del).toHaveBeenCalledWith(
      'pulse:membership:member-detail:store:37',
    );
  });
});
