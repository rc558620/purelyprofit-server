import {
  Body,
  Controller,
  Get,
  Headers,
  Param,
  Post,
  Query,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import {
  ApiBearerAuth,
  ApiCreatedResponse,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
} from '@nestjs/swagger';
import { ClubJwtAuthGuard } from '../../purely-profit/auth/guards/jwt-auth.guard';
import { ClubCurrentContextInterceptor } from '../stores/club-current-context.interceptor';
import type { ClubCurrentContext } from '../stores/club-stores.types';
import { CurrentClubContext } from '../stores/current-club-context.decorator';
import { ClubOrdersService } from './club-orders.service';
import {
  ClubOrderPaymentParamsDto,
  ClubOrderPaymentParamsResponseDto,
  ClubOrderStatusQueryDto,
  ClubOrderStatusResponseDto,
  ClubServiceOrderPreviewResponseDto,
  ClubServiceOrderResponseDto,
  CreateClubServiceOrderDto,
  PreviewClubServiceOrderDto,
} from './dto/club-order.dto';

@ApiTags('Club / Orders')
@ApiBearerAuth()
@UseGuards(ClubJwtAuthGuard)
@UseInterceptors(ClubCurrentContextInterceptor)
@Controller('club/orders')
export class ClubOrdersController {
  constructor(private readonly clubOrdersService: ClubOrdersService) {}

  @Post('service/preview')
  // 算价含活动/会员/积分多路查询，无限制时会被反复调用放大 DB 压力
  @Throttle({ default: { ttl: 60_000, limit: 60 } })
  @ApiOperation({
    summary: '预计算 purely-club 服务订单价格',
    description:
      '基于当前用户的会员等级、活动优惠和积分，预计算指定服务商品的完整价格拆解，不创建订单。前端 serviceDetail 页面可直接使用此结果展示价格。',
  })
  @ApiOkResponse({ type: ClubServiceOrderPreviewResponseDto })
  previewServiceOrder(
    @CurrentClubContext() currentContext: ClubCurrentContext,
    @Body() dto: PreviewClubServiceOrderDto,
  ): Promise<ClubServiceOrderPreviewResponseDto> {
    return this.clubOrdersService.previewServiceOrder(currentContext, dto);
  }

  @Post('service')
  // 下单会调用微信 JSAPI 预支付，与充值下单同一口径（60s/20 次）
  @Throttle({ default: { ttl: 60_000, limit: 20 } })
  @ApiOperation({
    summary: '创建 purely-club 服务购买订单',
    description:
      '基于当前 purely-club 用户的当前门店和服务商品，创建一笔待支付的服务购买订单草稿，并返回微信支付参数。',
  })
  @ApiCreatedResponse({ type: ClubServiceOrderResponseDto })
  createServiceOrder(
    @CurrentClubContext() currentContext: ClubCurrentContext,
    @Body() dto: CreateClubServiceOrderDto,
    // 可选幂等键：带上则重复提交返回同一笔订单，不带则保持旧行为
    @Headers('idempotency-key') idempotencyKey?: string,
  ): Promise<ClubServiceOrderResponseDto> {
    return this.clubOrdersService.createServiceOrder(
      currentContext,
      dto,
      idempotencyKey,
    );
  }

  @Post('service/:id/payment-params')
  // 取参会调用微信 JSAPI 下单，与建单同一口径限流
  @Throttle({ default: { ttl: 60_000, limit: 20 } })
  @ApiOperation({
    summary: '按需获取 purely-club 服务订单的微信支付参数',
    description:
      '建单传 prepay=false 时使用：只为已创建的待支付订单申请微信预下单参数，' +
      '失败可直接重试且不会重复建单。测试模式或未解析到 openid 时 paymentParams 为 null。',
  })
  @ApiOkResponse({ type: ClubOrderPaymentParamsResponseDto })
  createServiceOrderPaymentParams(
    @CurrentClubContext() currentContext: ClubCurrentContext,
    @Param('id') orderId: string,
    @Body() dto: ClubOrderPaymentParamsDto,
  ): Promise<ClubOrderPaymentParamsResponseDto> {
    return this.clubOrdersService.createServiceOrderPaymentParams(
      currentContext,
      orderId,
      dto.openid,
    );
  }

  @Get(':id')
  @ApiOperation({
    summary: '查询 purely-club 服务订单状态',
    description:
      '返回当前 purely-club 用户指定服务订单的状态，并补充支付流水号、回调接收时间、确认来源与状态说明，供前端仅靠查单完成支付联调收口。',
  })
  @ApiOkResponse({ type: ClubOrderStatusResponseDto })
  getOrderStatus(
    @CurrentClubContext() currentContext: ClubCurrentContext,
    @Param('id') orderId: string,
    @Query() query: ClubOrderStatusQueryDto,
  ): Promise<ClubOrderStatusResponseDto> {
    return this.clubOrdersService.getOrderStatus(
      currentContext,
      orderId,
      query,
    );
  }

  @Post(':id/confirm-paid')
  @ApiOperation({
    summary: '确认 purely-club 服务订单支付成功并真实落账（开发态兜底）',
    description:
      '仅在开发态作为联调兜底保留；生产链路应由微信支付回调驱动真实落账，前端默认不再调用该接口。',
  })
  @ApiOkResponse({ type: ClubServiceOrderResponseDto })
  confirmOrderPaid(
    @CurrentClubContext() currentContext: ClubCurrentContext,
    @Param('id') orderId: string,
  ): Promise<ClubServiceOrderResponseDto> {
    return this.clubOrdersService.confirmOrderPaid(currentContext, orderId);
  }

  @Post(':id/pay-by-balance')
  @ApiOperation({
    summary: '使用储值余额支付服务订单',
    description:
      '仅对下单时显式选择 balance 的订单放行：校验并在同一事务内扣减储值余额、扣库存、发积分。' +
      '微信支付订单必须通过微信回调落账，不能走本接口。',
  })
  @ApiOkResponse({ type: ClubServiceOrderResponseDto })
  payOrderByBalance(
    @CurrentClubContext() currentContext: ClubCurrentContext,
    @Param('id') orderId: string,
  ): Promise<ClubServiceOrderResponseDto> {
    return this.clubOrdersService.payOrderByBalance(currentContext, orderId);
  }
}
