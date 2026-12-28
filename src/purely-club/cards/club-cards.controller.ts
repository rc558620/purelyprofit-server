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
import { CurrentUser } from '../../purely-profit/auth/current-user.decorator';
import type { AuthenticatedUser } from '../../purely-profit/auth/strategies/jwt.strategy';
import { ClubCurrentContextInterceptor } from '../stores/club-current-context.interceptor';
import type { ClubCurrentContext } from '../stores/club-stores.types';
import { CurrentClubContext } from '../stores/current-club-context.decorator';
import { ClubCardBusinessModeGuard } from './club-card-business-mode.guard';
import {
  SkipClubCardBusinessMode,
  SkipClubCardCurrentStoreContext,
} from './club-card-asset-access.decorator';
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
 * 业态门禁：购卡相关路由（plans / 建单 / 取参 / 确认支付）依赖当前门店，当前店为餐饮时
 * 由 `ClubCardBusinessModeGuard` 统一 403，不依赖前端隐藏入口。
 * 「我的卡包 / 卡详情 / 购卡订单状态」是本人跨店资产与单据：均只依赖登录人身份（`@CurrentUser()`），
 * 未选店也可查，并跳过业态门禁与当前门店上下文解析（详见 `@SkipClubCardBusinessMode`）。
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
  // 本人购卡单据按 clubUserId 查归属：既不受当前店业态限制，也不要求已选当前门店
  @SkipClubCardBusinessMode()
  @SkipClubCardCurrentStoreContext()
  @ApiOperation({
    summary: '查询购卡订单状态',
    description:
      '返回当前用户本人购卡订单的支付状态（跨门店，不受当前店业态或未选店限制）；verify=true 时先回微信侧核对并补落账，用于支付结果未知时确认是否已扣款。',
  })
  /**
   * verify=true 会触发后端回源微信核对：后端已按基准订单做 3s 整单节流并限制并发，
   * 这里只需兜底防重放风暴。限额 60 次/分钟/IP 兼容前端 500ms 高频落账轮询
   * （旧版前端单次支付窗口约 12 次请求，20 次/分钟会导致第二次查询即 429 中断等待）。
   */
  @Throttle({ default: { ttl: 60_000, limit: 60 } })
  @ApiOkResponse({ type: ClubMemberCardOrderDto })
  getOrder(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id') id: string,
    @Query() query: GetClubCardOrderQueryDto,
  ): Promise<ClubMemberCardOrderDto> {
    return this.clubCardOrderService.getOrderStatus({ user }, id, {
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
  @SkipClubCardBusinessMode()
  @SkipClubCardCurrentStoreContext()
  @ApiOperation({
    summary: '查询我的卡包',
    description:
      '返回当前登录者本人名下（跨门店，不受当前店业态或未选店限制）的会员卡，支持状态 / 卡类型筛选与游标分页；不含他人及未绑定手机号的无主档案。',
  })
  @ApiOkResponse({ type: ClubMemberCardPageDto })
  listMyCards(
    @CurrentUser() user: AuthenticatedUser,
    @Query() query: ListClubCardsQueryDto,
  ): Promise<ClubMemberCardPageDto> {
    return this.clubCardQueryService.listMyCards({ user }, query);
  }

  @Get(':id')
  @SkipClubCardBusinessMode()
  @SkipClubCardCurrentStoreContext()
  @ApiOperation({
    summary: '查询会员卡详情',
    description:
      '返回本人指定会员卡（跨门店，不受当前店业态或未选店限制）的完整信息与最近使用记录（办卡/核销/释放）。',
  })
  @ApiOkResponse({ type: ClubMemberCardDto })
  getCardDetail(
    @CurrentUser() user: AuthenticatedUser,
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
    return this.clubCardQueryService.getCardDetail({ user }, cardId);
  }
}
