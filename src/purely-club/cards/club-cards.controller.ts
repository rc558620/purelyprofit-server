// 纯利宝会员卡（C 端）控制器：可购卡 / 下单 / 查单 / 测试落账 / 我的卡包 / 卡详情
import {
  BadRequestException,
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
import { CLUB_CARD_ERROR_CODE, clubCardError } from './club-cards.errors';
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
import { ClubCardBusinessModeGuard } from './club-card-business-mode.guard';
import { ClubCardOrderService } from './club-card-order.service';
import { ClubCardQueryService } from './club-card-query.service';
import { parseCardId } from './club-card-code.utils';
import {
  ClubOrderPaymentParamsDto,
  ClubOrderPaymentParamsResponseDto,
} from '../orders/dto/club-order.dto';
import {
  ClubMemberCardDto,
  ClubMemberCardOrderDto,
  ClubMemberCardPageDto,
  ClubMemberCardPlanListDto,
  CreateClubCardOrderDto,
  GetClubCardOrderQueryDto,
  ListClubCardPlansQueryDto,
  ListClubCardsQueryDto,
} from './dto/club-cards.dto';

/**
 * C 端会员卡接口。
 *
 * 路由顺序刻意把 `plans` / `orders/:id` 放在 `:id` 之前：
 * 否则 Nest 会把 `/club/cards/plans` 当成卡详情去解析 ID。
 *
 * 业态门禁：餐饮门店整块不可用（与商家端 member-cards 三个 controller 的
 * `@RequireBusinessMode('general')` 同口径），所有路由统一由
 * `ClubCardBusinessModeGuard` 拦截，不依赖前端隐藏入口。
 */
@ApiTags('Club / Cards')
@ApiBearerAuth()
@UseGuards(ClubJwtAuthGuard, ClubCardBusinessModeGuard)
@UseInterceptors(ClubCurrentContextInterceptor)
@Controller('club/cards')
export class ClubCardsController {
  constructor(
    private readonly clubCardQueryService: ClubCardQueryService,
    private readonly clubCardOrderService: ClubCardOrderService,
  ) {}

  @Get('plans')
  @ApiOperation({
    summary: '查询当前门店可购会员卡',
    description:
      '返回当前门店已上架未删除的卡模板（含售价、有效期文案、适用门店），供 purely-club 购卡页展示档位卡。',
  })
  @ApiOkResponse({ type: ClubMemberCardPlanListDto })
  listPlans(
    @CurrentClubContext() currentContext: ClubCurrentContext,
    @Query() query: ListClubCardPlansQueryDto,
  ): Promise<ClubMemberCardPlanListDto> {
    return this.clubCardQueryService.listPlans(currentContext, {
      kind: query.kind,
      storeId: query.storeId,
    });
  }

  @Get('orders/:id')
  @ApiOperation({
    summary: '查询购卡订单状态',
    description:
      '返回当前用户本人购卡订单的支付状态；verify=true 时先回微信侧核对并补落账，用于支付结果未知时确认是否已扣款。',
  })
  /**
   * verify=true 是**同步回查微信**并可能当场落账的重接口，不能按全局默认
   * 100 次/分钟/IP 放行：前端支付后轮询若因某次网络抖动进入重试风暴，
   * 会把同步 HTTP 与落账事务一起打满。20 次/分钟足够 2~3s 间隔的正常轮询。
   */
  @Throttle({ default: { ttl: 60_000, limit: 20 } })
  @ApiOkResponse({ type: ClubMemberCardOrderDto })
  getOrder(
    @CurrentClubContext() currentContext: ClubCurrentContext,
    @Param('id') id: string,
    @Query() query: GetClubCardOrderQueryDto,
  ): Promise<ClubMemberCardOrderDto> {
    return this.clubCardOrderService.getOrderStatus(currentContext, id, {
      verify: query.verify,
    });
  }

  @Post('orders')
  @ApiOperation({
    summary: '创建购卡订单（微信支付 / 储值余额）',
    description:
      '校验卡模板归属当前门店与每人限购后创建订单（15 分钟窗口）。' +
      'paymentMethod=wechat（默认）返回微信 JSAPI 支付参数，由回调落账；' +
      'paymentMethod=balance 在同一事务内扣减储值余额并直接发卡，响应 status=paid 且不带支付参数。' +
      '支持 Idempotency-Key 幂等。',
  })
  @ApiCreatedResponse({ type: ClubMemberCardOrderDto })
  createOrder(
    @CurrentClubContext() currentContext: ClubCurrentContext,
    @Body() dto: CreateClubCardOrderDto,
    // 可选幂等键：重复提交复用同一笔订单，避免双击产生两笔待支付单
    @Headers('idempotency-key') idempotencyKey?: string,
  ): Promise<ClubMemberCardOrderDto> {
    return this.clubCardOrderService.createOrder(
      currentContext,
      dto,
      idempotencyKey,
    );
  }

  @Post('orders/:id/payment-params')
  // 取参会调用微信 JSAPI 下单，与建单同一口径限流
  @Throttle({ default: { ttl: 60_000, limit: 20 } })
  @ApiOperation({
    summary: '按需获取购卡订单的微信支付参数',
    description:
      '建单传 prepay=false 时使用：只为已创建的待支付订单申请微信预下单参数，' +
      '失败可直接重试且不会重复建单。测试模式或未解析到 openid 时 paymentParams 为 null。',
  })
  @ApiOkResponse({ type: ClubOrderPaymentParamsResponseDto })
  createOrderPaymentParams(
    @CurrentClubContext() currentContext: ClubCurrentContext,
    @Param('id') id: string,
    @Body() dto: ClubOrderPaymentParamsDto,
  ): Promise<ClubOrderPaymentParamsResponseDto> {
    return this.clubCardOrderService.createOrderPaymentParams(
      currentContext,
      id,
      dto.openid,
    );
  }

  @Post('orders/:id/confirm-paid')
  @ApiOperation({
    summary: '确认购卡订单支付成功（开发态兜底）',
    description:
      '仅供开发/联调环境使用；生产环境直接 403。真实落账由微信支付回调驱动（事务内建卡 + purchase 流水），按 orderNo 幂等。',
  })
  @ApiOkResponse({ type: ClubMemberCardOrderDto })
  confirmOrderPaid(
    @CurrentClubContext() currentContext: ClubCurrentContext,
    @Param('id') id: string,
  ): Promise<ClubMemberCardOrderDto> {
    return this.clubCardOrderService.confirmOrderPaid(currentContext, id);
  }

  @Get()
  @ApiOperation({
    summary: '查询我的卡包',
    description:
      '返回当前登录者本人名下（跨门店）的会员卡，支持状态 / 卡类型筛选与游标分页；不含他人及未绑定手机号的无主档案。',
  })
  @ApiOkResponse({ type: ClubMemberCardPageDto })
  listMyCards(
    @CurrentClubContext() currentContext: ClubCurrentContext,
    @Query() query: ListClubCardsQueryDto,
  ): Promise<ClubMemberCardPageDto> {
    return this.clubCardQueryService.listMyCards(currentContext, query);
  }

  @Get(':id')
  @ApiOperation({
    summary: '查询会员卡详情',
    description:
      '返回本人指定会员卡的完整信息与最近使用记录（办卡/核销/释放）。',
  })
  @ApiOkResponse({ type: ClubMemberCardDto })
  getCardDetail(
    @CurrentClubContext() currentContext: ClubCurrentContext,
    @Param('id') id: string,
  ): Promise<ClubMemberCardDto> {
    const cardId = parseCardId(id);
    if (cardId === null) {
      // 非法 ID 按「不存在」处理：不暴露主键类型细节，也避免 500
      throw new BadRequestException(
        clubCardError(
          CLUB_CARD_ERROR_CODE.PARAM_CARD_ID_INVALID,
          '卡 ID 不合法',
        ),
      );
    }
    return this.clubCardQueryService.getCardDetail(currentContext, cardId);
  }
}
