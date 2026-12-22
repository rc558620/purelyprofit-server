import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseIntPipe,
  Patch,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiCreatedResponse,
  ApiNoContentResponse,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
} from '@nestjs/swagger';
import {
  AllowLegacyOwnerAccess,
  RequirePermissions,
} from '../access-control/decorators/require-permissions.decorator';
import { PermissionsGuard } from '../access-control/guards/permissions.guard';
import { BusinessModeGuard } from '../stores/business-mode.guard';
import { RequireBusinessMode } from '../stores/business-mode.decorator';
import { CurrentUser } from '../auth/current-user.decorator';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import type { AuthenticatedUser } from '../auth/strategies/jwt.strategy';
import {
  CalculateTimingPriceResponseDto,
  MarketingProductDto,
  MarketingProductsResponseDto,
  type CalculateTimingPriceDto,
} from './dto/marketing-product.response.dto';
import type {
  CreateMarketingProductDto,
  UpdateMarketingProductDto,
} from './dto/marketing-product.dto';
import { ListMarketingProductsQueryDto } from './dto/marketing-product-query.dto';
import type { ToggleMarketingProductDto } from './dto/marketing-product-toggle.dto';
import { MarketingProductsFacadeService } from './marketing.service';
import { MarketingProductSpacePackageInputDto } from './dto/marketing-product-space-package.dto';
import {
  SpacePackageOptionsQueryDto,
  type SpacePackageOptionsResponseDto,
  type SpacePackageQuoteResponseDto,
} from './dto/marketing-product-space-package.dto';

@ApiTags('营销中心')
@ApiBearerAuth()
@AllowLegacyOwnerAccess()
@UseGuards(JwtAuthGuard, PermissionsGuard, BusinessModeGuard)
@RequireBusinessMode('any')
@Controller('marketing/products')
export class MarketingProductsController {
  constructor(
    private readonly marketingProductsFacadeService: MarketingProductsFacadeService,
  ) {}

  @Get()
  @RequirePermissions('marketing:view')
  @ApiOperation({ summary: '产品列表' })
  @ApiOkResponse({ type: MarketingProductsResponseDto })
  listProducts(
    @CurrentUser() user: AuthenticatedUser,
    @Query() query: ListMarketingProductsQueryDto,
  ): Promise<MarketingProductsResponseDto> {
    return this.marketingProductsFacadeService.listProducts(user, query);
  }

  @Post()
  @RequirePermissions('marketing:manage')
  @ApiOperation({ summary: '新增产品' })
  @ApiCreatedResponse({ type: MarketingProductDto })
  createProduct(
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: CreateMarketingProductDto,
    @Query('storeId', ParseIntPipe) storeId: number,
  ): Promise<MarketingProductDto> {
    return this.marketingProductsFacadeService.createProduct(
      user,
      storeId,
      dto,
    );
  }

  @Post('calculate-timing-price')
  @RequireBusinessMode('general')
  @RequirePermissions('marketing:view')
  @ApiOperation({
    summary: '自动计算计时单价',
    description:
      '根据售价（元）与服务时长（分钟）计算计时单价（元/小时），金额计算权在后端',
  })
  @ApiOkResponse({ type: CalculateTimingPriceResponseDto })
  calculateTimingPrice(
    @Body() dto: CalculateTimingPriceDto,
  ): CalculateTimingPriceResponseDto {
    return this.marketingProductsFacadeService.calculateTimingPrice(dto);
  }

  @Get('space-package/options')
  @RequirePermissions('marketing:view')
  @ApiOperation({
    summary: '空间套餐配置可选项（商品/提成服务/空间类型/可用空间）',
  })
  @ApiOkResponse({ type: Object })
  getSpacePackageOptions(
    @CurrentUser() user: AuthenticatedUser,
    @Query() query: SpacePackageOptionsQueryDto,
  ): Promise<SpacePackageOptionsResponseDto> {
    return this.marketingProductsFacadeService.getSpacePackageOptions(
      user,
      query.storeId ?? undefined,
      query,
    );
  }

  @Post('space-package/quote')
  @RequireBusinessMode('general')
  @RequirePermissions('marketing:view')
  @ApiOperation({
    summary: '空间套餐只读报价',
    description:
      '校验空间套餐入参并按当前门店商品/服务/空间数据返回每份参考原价合计（单位：分）',
  })
  @ApiOkResponse({ type: Object })
  quoteSpacePackage(
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: MarketingProductSpacePackageInputDto,
    @Query('storeId', new ParseIntPipe({ optional: true })) storeId?: number,
  ): Promise<SpacePackageQuoteResponseDto> {
    return this.marketingProductsFacadeService.quoteSpacePackage(
      user,
      storeId,
      dto,
    );
  }

  @Patch(':id')
  @RequirePermissions('marketing:manage')
  @ApiOperation({ summary: '编辑产品' })
  @ApiOkResponse({ type: MarketingProductDto })
  updateProduct(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: UpdateMarketingProductDto,
  ): Promise<MarketingProductDto> {
    return this.marketingProductsFacadeService.updateProduct(user, id, dto);
  }

  @Patch(':id/toggle')
  @RequirePermissions('marketing:manage')
  @ApiOperation({ summary: '上架/下架产品' })
  @ApiOkResponse({ type: MarketingProductDto })
  toggleProduct(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: ToggleMarketingProductDto,
  ): Promise<MarketingProductDto> {
    return this.marketingProductsFacadeService.toggleProduct(user, id, dto);
  }

  @Delete(':id')
  @RequirePermissions('marketing:manage')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({ summary: '删除产品' })
  @ApiNoContentResponse()
  deleteProduct(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', ParseIntPipe) id: number,
  ): Promise<void> {
    return this.marketingProductsFacadeService.deleteProduct(user, id);
  }
}
