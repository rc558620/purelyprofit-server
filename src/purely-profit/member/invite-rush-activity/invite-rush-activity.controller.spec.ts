import { GUARDS_METADATA } from '@nestjs/common/constants';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { SubAccountBlockGuard } from '../../access-control/guards/sub-account-block.guard';
import { PermissionsGuard } from '../../access-control/guards/permissions.guard';
import type { AuthenticatedUser } from '../../auth/strategies/jwt.strategy';
import { InviteRushActivityController } from './invite-rush-activity.controller';
import { QueryInviteRushRankingDto } from './dto/invite-rush-activity-query.dto';
import type { InviteRushActivityService } from './invite-rush-activity.service';
import type { InviteRushRankingResponseDto } from './dto/invite-rush-activity-response.dto';

describe('InviteRushActivityController', () => {
  it('仅挂载 JwtAuthGuard，保证普通店员/子账号不被会员中心守卫拦截', () => {
    const guards = Reflect.getMetadata(
      GUARDS_METADATA,
      InviteRushActivityController,
    ) as unknown[];
    expect(guards).toEqual([JwtAuthGuard]);
    expect(guards).not.toContain(SubAccountBlockGuard);
    expect(guards).not.toContain(PermissionsGuard);
  });

  it('getRanking 将 CurrentUser 与 DTO 透传给 service', async () => {
    const expected: InviteRushRankingResponseDto = {
      period: { startAt: 1, endAt: 2, timezone: 'Asia/Shanghai' },
      entries: [],
      myStats: {
        isListed: false,
        rank: 0,
        displayName: '我的门店',
        rechargeAmountFen: 0,
      },
    };
    const mockGetRanking = jest.fn().mockResolvedValue(expected);
    const controller = new InviteRushActivityController({
      getRanking: mockGetRanking,
    } as unknown as InviteRushActivityService);
    const user = { id: 1 } as AuthenticatedUser;
    const query = new QueryInviteRushRankingDto();
    query.limit = 20;

    const result = await controller.getRanking(user, query);
    expect(result).toBe(expected);
    expect(mockGetRanking).toHaveBeenCalledWith(user, query);
  });

  it('QueryInviteRushRankingDto 校验 limit 边界并支持数字字符串转换', async () => {
    const valid = plainToInstance(QueryInviteRushRankingDto, { limit: '10' });
    expect(valid.limit).toBe(10);
    expect(await validate(valid)).toHaveLength(0);

    const tooLarge = plainToInstance(QueryInviteRushRankingDto, { limit: 500 });
    expect(await validate(tooLarge)).not.toHaveLength(0);

    const zero = plainToInstance(QueryInviteRushRankingDto, { limit: 0 });
    expect(await validate(zero)).not.toHaveLength(0);

    const empty = plainToInstance(QueryInviteRushRankingDto, {});
    expect(await validate(empty)).toHaveLength(0);
  });
});
