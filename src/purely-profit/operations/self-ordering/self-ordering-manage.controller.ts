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
import { BusinessModeGuard } from '../../stores/business-mode.guard';
import { RequireBusinessMode } from '../../stores/business-mode.decorator';
import { PermissionsGuard } from '../../access-control/guards/permissions.guard';
import { RequirePermissions } from '../../access-control/decorators/require-permissions.decorator';
import { ProfitSelfOrderingManageService } from './self-ordering-manage.service';
import {
  ProfitSelfOrderListResponseDto,
  QueryProfitSelfOrdersDto,
} from './dto/self-ordering-manage.dto';

/** 商家端自助订单只读列表：仅展示线上支付成功已入房账的订单（无手动录入/拒单）。 */
@ApiTags('PurelyProfit Self Ordering')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, PermissionsGuard, BusinessModeGuard)
@RequireBusinessMode('general')
@Controller('profit/self-ordering')
export class ProfitSelfOrderingManageController {
  constructor(
    private readonly manageService: ProfitSelfOrderingManageService,
  ) {}

  @Get('orders')
  @RequirePermissions('self-ordering:view')
  @ApiOperation({ summary: '获取当前非餐饮门店已入账自助订单分页列表' })
  @ApiOkResponse({ type: ProfitSelfOrderListResponseDto })
  list(
    @CurrentUser() user: AuthenticatedUser,
    @Query() query: QueryProfitSelfOrdersDto,
  ): Promise<ProfitSelfOrderListResponseDto> {
    return this.manageService.listOrders(user, query);
  }
}
