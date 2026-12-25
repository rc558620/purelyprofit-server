import { CurrentUser } from '../../auth/current-user.decorator';
import {
  Body,
  Controller,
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
import { Throttle } from '@nestjs/throttler';
import {
  ApiBearerAuth,
  ApiCreatedResponse,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
} from '@nestjs/swagger';
import { BlockSubAccount } from '../../access-control/decorators/block-sub-account.decorator';
import { RequirePermissions } from '../../access-control/decorators/require-permissions.decorator';
import { PermissionsGuard } from '../../access-control/guards/permissions.guard';
import { SubAccountBlockGuard } from '../../access-control/guards/sub-account-block.guard';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import type { AuthenticatedUser } from '../../auth/strategies/jwt.strategy';
import {
  ApplyPlatformPartnerDto,
  CreatePlatformPartnerFollowUpNoteDto,
  PreviewPlatformMembershipOrderDto,
  PurchasePlatformMembershipOrderDto,
  RejectPlatformPartnerApplicationDto,
} from './dto/platform-membership-query.dto';
import { PaginationQueryDto } from '../../stores/dto/store-response.dto';
import {
  PlatformMembershipBeanLogsResponseDto,
  PlatformMembershipCenterResponseDto,
  PlatformMembershipOrdersResponseDto,
  PlatformMembershipPartnerProfileResponseDto,
  PlatformMembershipPlanResponseDto,
  PlatformMembershipPlanRulesResponseDto,
  PlatformMembershipPointsLogsResponseDto,
  PlatformMembershipPricingVersionResponseDto,
  PlatformMembershipProfileResponseDto,
  PlatformMembershipPromoCenterResponseDto,
  PreviewPlatformMembershipOrderResponseDto,
} from './dto/platform-membership-response.dto';
import {
  PlatformPaymentStatusDto,
  PurchaseMembershipResultDto,
} from './dto/platform-membership-orders.response.dto';
import { PlatformMembershipService } from './platform-membership.service';

@ApiTags('PlatformMembership')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, PermissionsGuard, SubAccountBlockGuard)
@BlockSubAccount('子账号无权访问平台会员中心')
@Controller('platform-membership')
export class PlatformMembershipController {
  constructor(
    private readonly platformMembershipService: PlatformMembershipService,
  ) {}

  @Get('center')
  @ApiOperation({ summary: '获取会员中心首页聚合数据' })
  @ApiOkResponse({
    description:
      '返回 memberCenter 页面所需的会员状态、权益统计、合伙人状态和纯利豆摘要',
    type: PlatformMembershipCenterResponseDto,
  })
  getCenter(
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<PlatformMembershipCenterResponseDto> {
    return this.platformMembershipService.getCenter(user);
  }

  @Get('profile')
  @ApiOperation({ summary: '获取会员中心头部信息' })
  @ApiOkResponse({
    description: '返回会员状态、邀请码、积分和当前可用纯利豆摘要',
    type: PlatformMembershipProfileResponseDto,
  })
  getProfile(
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<PlatformMembershipProfileResponseDto> {
    return this.platformMembershipService.getProfile(user);
  }

  @Get('pricing-version')
  @ApiOperation({ summary: '获取当前门店会员价格版本号' })
  @ApiOkResponse({
    description:
      '供商家端校验套餐缓存是否过期：与上次拉取时记录的版本号不一致，' +
      '说明平台配置价、本门店的续费价覆盖、或套餐展示口径（主推位 / 角标规则等' +
      '不下库的代码配置）发生了变化，应弃用本地缓存重新拉取套餐与会员中心数据。',
    type: PlatformMembershipPricingVersionResponseDto,
  })
  getPricingVersion(
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<PlatformMembershipPricingVersionResponseDto> {
    return this.platformMembershipService.getPricingVersion(user);
  }

  @Get('plans')
  @ApiOperation({ summary: '获取当前门店可续费套餐列表' })
  @ApiOkResponse({
    description:
      '返回前端 memberPlans 页面所需的套餐列表：已开通子账号功能的门店只返回当前档位，' +
      '命中首购锁定价的档位返回锁定价（lockedPrice=true）；' +
      '已开通子账号功能的门店不下发划线原价（原价是不含子账号的旧价），' +
      '改下发 subAccountIncludedCount，前端在价格位展示「包含 x 个子账号」',
    type: [PlatformMembershipPlanResponseDto],
  })
  listPlans(
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<PlatformMembershipPlanResponseDto[]> {
    return this.platformMembershipService.listRenewalPlans(user);
  }

  @Get('plan-catalog')
  @ApiOperation({ summary: '获取平台标准套餐目录' })
  @ApiOkResponse({
    description:
      '返回平台统一套餐目录（价格取 purelyPulse 配置的 membership_plan_settings，未配置时回落默认值）。' +
      '不含门店议定价 / 子账号裁剪，供推广奖励说明等规则类展示使用',
    type: [PlatformMembershipPlanResponseDto],
  })
  listPlanCatalog(): Promise<PlatformMembershipPlanResponseDto[]> {
    return this.platformMembershipService.listPlans();
  }

  @Get('rules')
  @ApiOperation({ summary: '获取会员套餐对比规则' })
  @ApiOkResponse({
    description: '返回前端 memberPlans 页面所需的套餐对比规则表',
    type: PlatformMembershipPlanRulesResponseDto,
  })
  listPlanRules(): PlatformMembershipPlanRulesResponseDto {
    return this.platformMembershipService.listPlanRules();
  }

  @Get('orders/preview')
  @ApiOperation({ summary: '预览订单支付金额（不创建订单）' })
  @ApiOkResponse({
    description: '返回积分/纯利豆抵扣计算结果，前端仅做展示',
    type: PreviewPlatformMembershipOrderResponseDto,
  })
  previewOrder(
    @CurrentUser() user: AuthenticatedUser,
    @Query() dto: PreviewPlatformMembershipOrderDto,
  ): Promise<PreviewPlatformMembershipOrderResponseDto> {
    return this.platformMembershipService.previewOrder(user, dto);
  }

  @Get('orders')
  @ApiOperation({ summary: '获取充值记录列表与汇总（分页）' })
  @ApiOkResponse({
    description: '返回 memberOrders 页面所需的订单列表、汇总信息和分页元数据',
    type: PlatformMembershipOrdersResponseDto,
  })
  listOrders(
    @CurrentUser() user: AuthenticatedUser,
    @Query() query: PaginationQueryDto,
  ): Promise<PlatformMembershipOrdersResponseDto> {
    return this.platformMembershipService.listOrders(
      user,
      query.page,
      query.pageSize,
    );
  }

  @Post('orders')
  // 每次下单都会真实调用微信 Native 接口，必须限频：
  // 否则重复点击或脚本会把微信下单接口刷穿，并留下一堆永不关闭的 pending 单。
  // 口径与新客额度充值下单一致（20 次 / 分钟）。
  @Throttle({ default: { ttl: 60_000, limit: 20 } })
  @ApiOperation({
    summary: '开通或续费会员',
    description:
      '测试模式直接生效并返回最新会员信息；真实模式返回微信支付二维码，需按 orderNo 轮询支付状态。',
  })
  @ApiCreatedResponse({
    description: '购买结果：按 mode 分支消费',
    type: PurchaseMembershipResultDto,
  })
  async purchaseOrder(
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: PurchasePlatformMembershipOrderDto,
  ): Promise<PurchaseMembershipResultDto> {
    return this.platformMembershipService.purchaseOrder(user, dto);
  }

  @Get('payment-orders/:orderNo')
  // 前端每 2 秒轮询一次，单店单笔就有约 30 次/分钟；全局默认按 IP 只给 100 次/分钟，
  // 连锁门店共用出口 IP 时会被正常轮询打成 429，这里单独放宽（与额度充值轮询同口径）
  @Throttle({ default: { ttl: 60_000, limit: 600 } })
  @ApiOperation({
    summary: '查询会员支付单状态',
    description:
      '真实模式扫码支付后前端轮询该接口；超时未付会被惰性置为 closed。',
  })
  @ApiOkResponse({ type: PlatformPaymentStatusDto })
  async getPaymentStatus(
    @CurrentUser() user: AuthenticatedUser,
    @Param('orderNo') orderNo: string,
  ): Promise<PlatformPaymentStatusDto> {
    const status =
      await this.platformMembershipService.getMembershipPaymentStatus(
        user,
        orderNo,
      );
    return {
      status: status.status,
      paidAt: status.paidAt?.toISOString() ?? null,
    };
  }

  @Post('payment-orders/:orderNo/close')
  // 用户关闭支付弹窗时调用：主动关微信单，避免二维码在有效期内被事后扫码付款（误扣）
  @HttpCode(HttpStatus.OK)
  @Throttle({ default: { ttl: 60_000, limit: 120 } })
  @ApiOperation({
    summary: '关闭会员支付单',
    description:
      '用户放弃支付时调用：先关微信侧订单，再关本地单；微信侧已支付则保持原状态并返回 paid。',
  })
  @ApiOkResponse({ type: PlatformPaymentStatusDto })
  async closePaymentOrder(
    @CurrentUser() user: AuthenticatedUser,
    @Param('orderNo') orderNo: string,
  ): Promise<PlatformPaymentStatusDto> {
    const status =
      await this.platformMembershipService.closeMembershipPaymentOrder(
        user,
        orderNo,
      );
    return {
      status: status.status,
      paidAt: status.paidAt?.toISOString() ?? null,
    };
  }

  @Get('points/logs')
  @ApiOperation({ summary: '获取平台会员积分明细' })
  @ApiOkResponse({
    description: '返回 pointsCenter 页面所需的积分汇总和明细列表',
    type: PlatformMembershipPointsLogsResponseDto,
  })
  listPointsLogs(
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<PlatformMembershipPointsLogsResponseDto> {
    return this.platformMembershipService.listPointsLogs(user);
  }

  @Get('beans/logs')
  @RequirePermissions('partner:view')
  @ApiOperation({ summary: '获取平台会员纯利豆明细' })
  @ApiOkResponse({
    description: '返回 beanCenter 页面所需的纯利豆汇总和明细列表',
    type: PlatformMembershipBeanLogsResponseDto,
  })
  listBeanLogs(
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<PlatformMembershipBeanLogsResponseDto> {
    return this.platformMembershipService.listBeanLogs(user);
  }

  @Get('promo')
  @ApiOperation({ summary: '获取推广中心数据' })
  @ApiOkResponse({
    description:
      '返回 promotionCenter 页面所需的推广码、等级摘要、统计和记录列表',
    type: PlatformMembershipPromoCenterResponseDto,
  })
  getPromoCenter(
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<PlatformMembershipPromoCenterResponseDto> {
    return this.platformMembershipService.getPromoCenter(user);
  }

  @Get('partner/profile')
  @RequirePermissions('partner:view')
  @ApiOperation({ summary: '获取合伙人计划数据' })
  @ApiOkResponse({
    description:
      '返回 partnerManagement 和 partnerLevel 页面所需的申请、合伙人摘要和等级数据',
    type: PlatformMembershipPartnerProfileResponseDto,
  })
  getPartnerProfile(
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<PlatformMembershipPartnerProfileResponseDto> {
    return this.platformMembershipService.getPartnerProfile(user);
  }

  @Post('partner/apply')
  @ApiOperation({ summary: '提交合伙人申请' })
  @ApiCreatedResponse({
    description: '提交成功后返回最新的合伙人申请与等级摘要',
    type: PlatformMembershipPartnerProfileResponseDto,
  })
  applyPartner(
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: ApplyPlatformPartnerDto,
  ): Promise<PlatformMembershipPartnerProfileResponseDto> {
    return this.platformMembershipService.applyPartner(user, dto);
  }

  @Patch('partner/applications/:id/reviewing')
  @RequirePermissions('partner:review')
  @ApiOperation({ summary: '将合伙人申请标记为审核中' })
  @ApiOkResponse({
    description: '更新申请状态后返回最新的合伙人档案与申请历史',
    type: PlatformMembershipPartnerProfileResponseDto,
  })
  markPartnerApplicationReviewing(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', ParseIntPipe) applicationId: number,
  ): Promise<PlatformMembershipPartnerProfileResponseDto> {
    return this.platformMembershipService.markPartnerApplicationReviewing(
      user,
      applicationId,
    );
  }

  @Patch('partner/applications/:id/approve')
  @RequirePermissions('partner:review')
  @ApiOperation({ summary: '审核通过合伙人申请' })
  @ApiOkResponse({
    description: '审核通过后返回最新的合伙人档案与申请历史',
    type: PlatformMembershipPartnerProfileResponseDto,
  })
  approvePartnerApplication(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', ParseIntPipe) applicationId: number,
  ): Promise<PlatformMembershipPartnerProfileResponseDto> {
    return this.platformMembershipService.approvePartnerApplication(
      user,
      applicationId,
    );
  }

  @Patch('partner/applications/:id/reject')
  @RequirePermissions('partner:review')
  @ApiOperation({ summary: '驳回合伙人申请' })
  @ApiOkResponse({
    description: '驳回后返回最新的合伙人档案与申请历史',
    type: PlatformMembershipPartnerProfileResponseDto,
  })
  rejectPartnerApplication(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', ParseIntPipe) applicationId: number,
    @Body() dto: RejectPlatformPartnerApplicationDto,
  ): Promise<PlatformMembershipPartnerProfileResponseDto> {
    return this.platformMembershipService.rejectPartnerApplication(
      user,
      applicationId,
      dto,
    );
  }

  @Patch('partner/applications/:id/cancel')
  @ApiOperation({ summary: '取消合伙人申请' })
  @ApiOkResponse({
    description: '取消后返回最新的合伙人档案与申请历史',
    type: PlatformMembershipPartnerProfileResponseDto,
  })
  cancelPartnerApplication(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', ParseIntPipe) applicationId: number,
  ): Promise<PlatformMembershipPartnerProfileResponseDto> {
    return this.platformMembershipService.cancelPartnerApplication(
      user,
      applicationId,
    );
  }

  @Post('partner/applications/:id/follow-up-notes')
  @RequirePermissions('partner:review')
  @ApiOperation({ summary: '新增合伙人申请跟进备注' })
  @ApiCreatedResponse({
    description: '新增备注后返回最新的合伙人档案与申请历史',
    type: PlatformMembershipPartnerProfileResponseDto,
  })
  addPartnerFollowUpNote(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', ParseIntPipe) applicationId: number,
    @Body() dto: CreatePlatformPartnerFollowUpNoteDto,
  ): Promise<PlatformMembershipPartnerProfileResponseDto> {
    return this.platformMembershipService.addPartnerFollowUpNote(
      user,
      applicationId,
      dto,
    );
  }
}
