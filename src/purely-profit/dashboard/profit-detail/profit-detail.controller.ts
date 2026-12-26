import { CurrentUser } from '../../auth/current-user.decorator';
import { Controller, Get, Query, Res, UseGuards } from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
} from '@nestjs/swagger';
import { RequirePermissions } from '../../access-control/decorators/require-permissions.decorator';
import { PermissionsGuard } from '../../access-control/guards/permissions.guard';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import type { ServerResponse } from 'node:http';
import type { AuthenticatedUser } from '../../auth/strategies/jwt.strategy';
import { GetProfitDetailQueryDto } from './dto/profit-detail-query.dto';
import {
  ProfitDetailResponseDto,
  ProfitReportResponseDto,
} from './dto/profit-detail-response.dto';
import { ProfitDetailService } from './profit-detail.service';
import { runStreamingCsvReply } from '../../../shared/stream-export.utils';

@ApiTags('ProfitDetail')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, PermissionsGuard)
@Controller('profit-detail')
export class ProfitDetailController {
  constructor(private readonly profitDetailService: ProfitDetailService) {}

  @Get('report')
  @RequirePermissions('report:view')
  @ApiOperation({ summary: '获取报表中心利润报表数据' })
  @ApiOkResponse({
    description: '返回报表中心利润 Tab 所需的概况与商品排行数据',
    type: ProfitReportResponseDto,
  })
  async getReport(
    @CurrentUser() user: AuthenticatedUser,
    @Query() query: GetProfitDetailQueryDto,
    @Res({ passthrough: true }) reply: { raw: ServerResponse },
  ): Promise<ProfitReportResponseDto | void> {
    if (query.format === 'csv') {
      // 与 business-analysis B1 修复一致：强制置 export 走套餐门控，
      // 避免无 reportExportEnabled 权限的账号借 format=csv 绕过导出校验。
      query.export = true;
      await runStreamingCsvReply(reply, (raw) =>
        this.profitDetailService.streamReportCsv(raw, user, query),
      );
      return;
    }
    return this.profitDetailService.getReport(user, query);
  }

  @Get()
  @RequirePermissions('report:view')
  @ApiOperation({ summary: '获取利润详情数据' })
  @ApiOkResponse({
    description: '返回利润详情页所需的总览、趋势、排行和成本结构数据',
    type: ProfitDetailResponseDto,
  })
  getProfitDetail(
    @CurrentUser() user: AuthenticatedUser,
    @Query() query: GetProfitDetailQueryDto,
  ): Promise<ProfitDetailResponseDto> {
    return this.profitDetailService.getProfitDetail(user, query);
  }
}
