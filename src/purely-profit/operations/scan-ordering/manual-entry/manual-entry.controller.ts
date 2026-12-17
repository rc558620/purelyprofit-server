// 录入订单控制器：菜单聚合、价格预览与建单（purely-profit 商家侧手工补录线下交易）

import {
  Body,
  Controller,
  Get,
  Headers,
  Post,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { RequirePermissions } from '../../../access-control/decorators/require-permissions.decorator';
import { PermissionsGuard } from '../../../access-control/guards/permissions.guard';
import { BusinessModeGuard } from '../../../stores/business-mode.guard';
import { RequireBusinessMode } from '../../../stores/business-mode.decorator';
import { JwtAuthGuard } from '../../../auth/guards/jwt-auth.guard';
import { CurrentUser } from '../../../auth/current-user.decorator';
import type { AuthenticatedUser } from '../../../auth/strategies/jwt.strategy';
import { ManualEntryMenuService } from './manual-entry-menu.service';
import { ManualEntryOrderService } from './manual-entry-order.service';
import { ManualEntryVoucherService } from './manual-entry-voucher.service';
import {
  CreateManualEntryOrderDto,
  ManualEntryPreviewDto,
  ReadManualEntryVoucherDto,
} from './dto/manual-entry.dto';
import type {
  ManualEntryMenuResponse,
  ManualEntryOrderCreatedResponse,
  ManualEntryPreviewResponse,
  ManualEntryVoucherReadResponse,
} from './manual-entry.types';

/** 录入订单控制器（purely-profit）：扫码点餐菜单选品 + 手工补录建单。 */
@ApiTags('PurelyProfit Manual Entry')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, PermissionsGuard, BusinessModeGuard)
@RequireBusinessMode('catering')
@Controller('profit/scan-ordering/manual-entry')
export class ManualEntryController {
  constructor(
    private readonly menuService: ManualEntryMenuService,
    private readonly orderService: ManualEntryOrderService,
    private readonly voucherService: ManualEntryVoucherService,
  ) {}

  @Get('menu')
  @RequirePermissions('scan-ordering:view')
  @ApiOperation({
    summary: '获取录入订单菜单（分类+商品+规格+库存，含售罄态）',
  })
  getMenu(
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<ManualEntryMenuResponse> {
    return this.menuService.listMenu(user);
  }

  @Post('vouchers/read')
  @RequirePermissions('scan-ordering:order-process')
  @ApiOperation({
    summary:
      '纯利宝餐饮团购券只读查券（返回回填授权字段、固定套餐展开明细与券版本，无写入副作用）',
  })
  readVoucher(
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: ReadManualEntryVoucherDto,
  ): Promise<ManualEntryVoucherReadResponse> {
    return this.voucherService.readVoucher(user, dto);
  }

  @Post('preview')
  @RequirePermissions('scan-ordering:order-process')
  @ApiOperation({
    summary:
      '录入订单价格预览（规格组合单价/商品合计/券面抵扣/应付；纯利宝团购券按冻结套餐展开并返回权威报价与报价版本）',
  })
  preview(
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: ManualEntryPreviewDto,
  ): Promise<ManualEntryPreviewResponse> {
    return this.orderService.preview(user, dto);
  }

  @Post('orders')
  @RequirePermissions('scan-ordering:order-process')
  @ApiOperation({
    summary:
      '录入订单建单（幂等，事务内预留库存并创建 ScanOrders，走状态机/出餐时落销售记录）',
  })
  createOrder(
    @CurrentUser() user: AuthenticatedUser,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Body() dto: CreateManualEntryOrderDto,
  ): Promise<ManualEntryOrderCreatedResponse> {
    return this.orderService.create(user, idempotencyKey, dto);
  }
}
