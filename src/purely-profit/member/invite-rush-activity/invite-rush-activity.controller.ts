import { Controller, Get, Query, UseGuards } from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
} from '@nestjs/swagger';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { CurrentUser } from '../../auth/current-user.decorator';
import type { AuthenticatedUser } from '../../auth/strategies/jwt.strategy';
import { QueryInviteRushRankingDto } from './dto/invite-rush-activity-query.dto';
import { InviteRushRankingResponseDto } from './dto/invite-rush-activity-response.dto';
import { InviteRushActivityService } from './invite-rush-activity.service';

// 仅要求登录态与 purely-profit 产品线 audience（JwtAuthGuard），不叠加会员中心 owner 守卫，普通店员也可查看活动榜单。
@ApiTags('InviteRushActivity')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller('invite-rush-activity')
export class InviteRushActivityController {
  constructor(
    private readonly inviteRushActivityService: InviteRushActivityService,
  ) {}

  @Get('ranking')
  @ApiOperation({
    summary: '获取邀请冲榜争霸赛活动排行榜与我的成绩',
    description:
      '排名口径：按参赛门店邀请的用户在活动期间产生的有效首充充值金额（StoreMembershipPromoRecord 已成交口径，单位：分）从高到低排名；' +
      '门店名称与联系人已在服务端脱敏。访问仅需登录态，无需会员中心 owner 权限。',
  })
  @ApiOkResponse({
    description: '返回活动时间窗口、榜单列表与当前门店成绩/名次',
    type: InviteRushRankingResponseDto,
  })
  getRanking(
    @CurrentUser() user: AuthenticatedUser,
    @Query() query: QueryInviteRushRankingDto,
  ): Promise<InviteRushRankingResponseDto> {
    return this.inviteRushActivityService.getRanking(user, query);
  }
}
