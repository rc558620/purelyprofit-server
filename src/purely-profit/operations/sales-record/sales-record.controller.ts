import { CurrentUser } from '../../auth/current-user.decorator';
import {
  Body,
  Controller,
  Delete,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Param,
  ParseIntPipe,
  Post,
  Query,
  Res,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiCreatedResponse,
  ApiHeader,
  ApiNoContentResponse,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
} from '@nestjs/swagger';
import { RequirePermissions } from '../../access-control/decorators/require-permissions.decorator';
import { PermissionsGuard } from '../../access-control/guards/permissions.guard';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import type { ServerResponse } from 'node:http';
import type { AuthenticatedUser } from '../../auth/strategies/jwt.strategy';
import {
  CreateSalesRecordDto,
  ListSalesProductsQueryDto,
  ListSalesRecordsQueryDto,
  PreviewSalesRecordResponseDto,
  SalesProductResponseDto,
  SalesRecordListResponseDto,
  SalesRecordResponseDto,
  SalesReportQueryDto,
  SalesReportResponseDto,
  SalesStatsQueryDto,
  SalesStatsResponseDto,
} from './dto/sales-record.dto';
import { SalesRecordService } from './sales-record.service';
import { runStreamingCsvReply } from '../../../shared/stream-export.utils';

@ApiTags('Sales')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, PermissionsGuard)
@Controller('sales-record')
export class SalesRecordController {
  constructor(private readonly salesRecordService: SalesRecordService) {}

  @Get('products')
  @RequirePermissions('operation-entry:view')
  @ApiOperation({ summary: '获取开始营业商品列表' })
  @ApiOkResponse({ type: [SalesProductResponseDto] })
  listProducts(
    @CurrentUser() user: AuthenticatedUser,
    @Query() query: ListSalesProductsQueryDto,
  ): Promise<SalesProductResponseDto[]> {
    return this.salesRecordService.listProducts(user, query);
  }

  @Get()
  @RequirePermissions('sales:view')
  @ApiOperation({ summary: '获取销售记录列表' })
  @ApiOkResponse({ type: SalesRecordListResponseDto })
  list(
    @CurrentUser() user: AuthenticatedUser,
    @Query() query: ListSalesRecordsQueryDto,
  ): Promise<SalesRecordListResponseDto> {
    return this.salesRecordService.list(user, query);
  }

  @Get('stats')
  @RequirePermissions('sales:view')
  @ApiOperation({ summary: '获取销售记录统计' })
  @ApiOkResponse({ type: SalesStatsResponseDto })
  getStats(
    @CurrentUser() user: AuthenticatedUser,
    @Query() query: SalesStatsQueryDto,
  ): Promise<SalesStatsResponseDto> {
    return this.salesRecordService.getStats(user, query);
  }

  @Get('report')
  @RequirePermissions('report:view')
  @ApiOperation({ summary: '获取报表中心销售报表数据' })
  @ApiOkResponse({ type: SalesReportResponseDto })
  async getReport(
    @CurrentUser() user: AuthenticatedUser,
    @Query() query: SalesReportQueryDto,
    @Res({ passthrough: true }) reply: { raw: ServerResponse },
  ): Promise<SalesReportResponseDto | void> {
    if (query.format === 'csv') {
      // 与 business-analysis B1 修复一致：强制置 export 走套餐门控，
      // 避免无 reportExportEnabled 权限的账号借 format=csv 绕过导出校验。
      query.export = true;
      await runStreamingCsvReply(reply, (raw) =>
        this.salesRecordService.streamReportCsv(raw, user, query),
      );
      return;
    }
    return this.salesRecordService.getReport(user, query);
  }

  @Post('preview')
  @RequirePermissions('sales:create')
  @ApiOperation({ summary: '预览销售记录金额（不落库）' })
  @ApiOkResponse({ type: PreviewSalesRecordResponseDto })
  preview(
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: CreateSalesRecordDto,
  ): Promise<PreviewSalesRecordResponseDto> {
    return this.salesRecordService.preview(user, dto, 'sales:create');
  }

  @Post()
  @RequirePermissions('sales:create')
  @ApiOperation({
    summary: '新增销售记录',
    description:
      '可选携带 Idempotency-Key 头：同一 key 重复提交只会创建一单，' +
      '重复请求按首次结果回放；同一 key 换了内容返回 409。',
  })
  @ApiHeader({
    name: 'Idempotency-Key',
    required: false,
    description: '建单幂等键（建议 UUID，至少 8 个字符）',
  })
  @ApiCreatedResponse({ type: SalesRecordResponseDto })
  create(
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: CreateSalesRecordDto,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
  ): Promise<SalesRecordResponseDto> {
    return this.salesRecordService.create(user, dto, { idempotencyKey });
  }

  @Delete(':id')
  @RequirePermissions('sales:delete')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({ summary: '删除销售记录' })
  @ApiNoContentResponse()
  async remove(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', ParseIntPipe) salesRecordId: number,
  ): Promise<void> {
    await this.salesRecordService.remove(user, salesRecordId);
  }
}

@ApiTags('Sales')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, PermissionsGuard)
@Controller(['sales/orders', 'sales-orders'])
export class SalesOrdersCompatController {
  constructor(private readonly salesRecordService: SalesRecordService) {}

  @Get('products')
  @RequirePermissions('operation-entry:view')
  @ApiOperation({ summary: '获取开始营业商品列表（purelyProfit 前端兼容）' })
  @ApiOkResponse({ type: [SalesProductResponseDto] })
  listProducts(
    @CurrentUser() user: AuthenticatedUser,
    @Query() query: ListSalesProductsQueryDto,
  ): Promise<SalesProductResponseDto[]> {
    return this.salesRecordService.listProducts(user, query);
  }

  @Get()
  @RequirePermissions('sales:view')
  @ApiOperation({ summary: '获取销售记录列表（purelyProfit 前端兼容）' })
  @ApiOkResponse({ type: SalesRecordListResponseDto })
  list(
    @CurrentUser() user: AuthenticatedUser,
    @Query() query: ListSalesRecordsQueryDto,
  ): Promise<SalesRecordListResponseDto> {
    return this.salesRecordService.listFrontendOrders(user, query);
  }

  @Get('report')
  @RequirePermissions('report:view')
  @ApiOperation({
    summary: '获取报表中心销售报表数据（purelyProfit 前端兼容）',
  })
  @ApiOkResponse({ type: SalesReportResponseDto })
  async getReport(
    @CurrentUser() user: AuthenticatedUser,
    @Query() query: SalesReportQueryDto,
    @Res({ passthrough: true }) reply: { raw: ServerResponse },
  ): Promise<SalesReportResponseDto | void> {
    if (query.format === 'csv') {
      // 与 business-analysis B1 修复一致：强制置 export 走套餐门控，
      // 避免无 reportExportEnabled 权限的账号借 format=csv 绕过导出校验。
      query.export = true;
      await runStreamingCsvReply(reply, (raw) =>
        this.salesRecordService.streamReportCsv(raw, user, query),
      );
      return;
    }
    return this.salesRecordService.getReport(user, query);
  }

  @Post('preview')
  @RequirePermissions('operation-entry:create')
  @ApiOperation({
    summary: '预览销售记录金额（不落库，purelyProfit 前端兼容）',
  })
  @ApiOkResponse({ type: PreviewSalesRecordResponseDto })
  preview(
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: CreateSalesRecordDto,
  ): Promise<PreviewSalesRecordResponseDto> {
    return this.salesRecordService.preview(user, dto, 'operation-entry:create');
  }

  @Post()
  @RequirePermissions('operation-entry:create')
  @ApiOperation({
    summary: '新增销售记录（purelyProfit 前端兼容）',
    description:
      '可选携带 Idempotency-Key 头：同一 key 重复提交只会创建一单，' +
      '重复请求按首次结果回放；同一 key 换了内容返回 409。',
  })
  @ApiHeader({
    name: 'Idempotency-Key',
    required: false,
    description: '建单幂等键（建议 UUID，至少 8 个字符）',
  })
  @ApiCreatedResponse({ type: SalesRecordResponseDto })
  create(
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: CreateSalesRecordDto,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
  ): Promise<SalesRecordResponseDto> {
    return this.salesRecordService.create(user, dto, {
      skipAccessCheck: true,
      idempotencyKey,
    });
  }

  @Delete(':id')
  @RequirePermissions('operation-entry:delete')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({ summary: '删除销售记录（purelyProfit 前端兼容）' })
  @ApiNoContentResponse()
  async remove(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', ParseIntPipe) salesRecordId: number,
  ): Promise<void> {
    await this.salesRecordService.remove(user, salesRecordId);
  }
}
