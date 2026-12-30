import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Param,
  ParseIntPipe,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
} from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { CurrentUser } from '../../purely-profit/auth/current-user.decorator';
import { ClubJwtAuthGuard } from '../../purely-profit/auth/guards/jwt-auth.guard';
import type { AuthenticatedUser } from '../../purely-profit/auth/strategies/jwt.strategy';
import { ClubSelfOrderingService } from './club-self-ordering.service';
import { ClubSelfOrderingOrderService } from './club-self-ordering-order.service';
import { ClubSelfOrderingPaymentService } from './club-self-ordering-payment.service';
import { ClubSelfOrderingMenuService } from './club-self-ordering-menu.service';
import { ClubSelfOrderStatusQueryDto } from './dto/club-self-order-status-query.dto';
import { CreateSelfOrderDto } from './dto/create-self-order.dto';
import { CreateSelfOrderWechatPaymentDto } from './dto/create-self-order-payment.dto';
import { ListMySelfOrdersQueryDto } from './dto/list-my-self-orders.dto';
import { QuoteSelfOrderResponseDto } from './dto/quote-self-order.dto';
import { ResolveSpaceDto } from './dto/resolve-space.dto';
import { SelfOrderingMenuQueryDto } from './dto/self-ordering-menu-query.dto';

@ApiTags('PurelyClub Self Ordering')
@ApiBearerAuth()
@UseGuards(ClubJwtAuthGuard)
@Controller('club/self-ordering')
export class ClubSelfOrderingController {
  constructor(
    private readonly service: ClubSelfOrderingService,
    private readonly orderService: ClubSelfOrderingOrderService,
    private readonly paymentService: ClubSelfOrderingPaymentService,
    private readonly menuService: ClubSelfOrderingMenuService,
  ) {}

  @Post('resolve-space')
  @ApiOperation({ summary: '扫描空间二维码，定位当前进行中的空间会话' })
  resolveSpace(
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: ResolveSpaceDto,
  ) {
    return this.service.resolveSpace(user, dto);
  }

  @Get('menu')
  @ApiOperation({
    summary: '自助下单菜单（非餐饮门店商品库，需先扫码定位会话）',
  })
  getMenu(
    @CurrentUser() user: AuthenticatedUser,
    @Query() dto: SelfOrderingMenuQueryDto,
  ) {
    return this.menuService.getMenu(user, dto.sessionId);
  }

  @Post('cart/quote')
  @HttpCode(HttpStatus.OK)
  // 计价是前端 120ms/200ms 防抖联动的只读高频接口，且门店 Wi-Fi 常共享公网出口 IP；
  // 放宽单路由上限到 300 次/60s/IP 防正常点按与 NAT 连坐 429，同时保留上限防脚本刷 DB。
  @Throttle({ default: { ttl: 60_000, limit: 300 } })
  @ApiOperation({ summary: '自助下单本地购物车服务端计价（只算价，不落单）' })
  @ApiOkResponse({ type: QuoteSelfOrderResponseDto })
  quoteCart(
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: CreateSelfOrderDto,
  ): Promise<QuoteSelfOrderResponseDto> {
    return this.orderService.quoteCart(user, dto);
  }

  @Post('orders')
  @ApiOperation({
    summary: '创建自助下单订单（需携带 Idempotency-Key 请求头）',
  })
  createOrder(
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: CreateSelfOrderDto,
    @Headers('idempotency-key') idempotencyKey?: string,
  ) {
    return this.orderService.create(user, dto, idempotencyKey);
  }

  @Get('my-orders')
  @ApiOperation({
    summary: '分页查询当前用户在本店已入账的自助订单（跨空间会话，只读）',
  })
  listMyOrders(
    @CurrentUser() user: AuthenticatedUser,
    @Query() query: ListMySelfOrdersQueryDto,
  ) {
    return this.orderService.listMyOrders(user, query);
  }

  @Get('orders/:orderId')
  @ApiOperation({ summary: '查询自助下单订单详情（供支付结果轮询）' })
  getOrder(
    @CurrentUser() user: AuthenticatedUser,
    @Param('orderId', ParseIntPipe) orderId: number,
    @Query() query: ClubSelfOrderStatusQueryDto,
  ) {
    return this.orderService.findOwnedOrder(user, orderId, query);
  }

  @Post('orders/:orderId/payments/balance')
  @ApiOperation({ summary: '储值余额支付自助下单订单' })
  createBalancePayment(
    @CurrentUser() user: AuthenticatedUser,
    @Param('orderId', ParseIntPipe) orderId: number,
  ) {
    return this.paymentService.createBalancePayment(user, orderId);
  }

  @Post('orders/:orderId/payments/wechat-jsapi')
  @ApiOperation({
    summary: '微信支付自助下单订单',
    description:
      'openid 缺省时不调起真实微信支付，paymentParams 返回空，供开发态兜底',
  })
  createWechatPayment(
    @CurrentUser() user: AuthenticatedUser,
    @Param('orderId', ParseIntPipe) orderId: number,
    @Body() dto: CreateSelfOrderWechatPaymentDto,
  ) {
    return this.paymentService.createWechatPayment(user, orderId, dto.openid);
  }

  @Post('orders/:orderId/confirm-paid')
  @ApiOperation({ summary: '开发环境确认自助下单支付（生产环境不可用）' })
  confirmPaidForDevelopment(
    @CurrentUser() user: AuthenticatedUser,
    @Param('orderId', ParseIntPipe) orderId: number,
  ) {
    return this.paymentService.confirmPaidForDevelopment(user, orderId);
  }
}
