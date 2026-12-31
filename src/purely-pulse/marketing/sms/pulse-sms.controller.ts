import {
  Body,
  Controller,
  Get,
  Param,
  ParseIntPipe,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  ApiBearerAuth,
  ApiCreatedResponse,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
} from '@nestjs/swagger';
import { CurrentUser } from '../../../purely-profit/auth/current-user.decorator';
import { PulseJwtAuthGuard } from '../../../purely-profit/auth/guards/jwt-auth.guard';
import type { AuthenticatedUser } from '../../../purely-profit/auth/strategies/jwt.strategy';
import {
  buildSmsDisabledException,
  isSmsBroadcastEnabled,
} from '../../../purely-profit/marketing/sms/sms.utils';
import {
  GetPulseAdminSmsAccountsQueryDto,
  GetPulseAdminSmsBroadcastsQueryDto,
  GetPulseAdminSmsWalletLogsQueryDto,
  GrantPulseAdminSmsBalanceDto,
  RefundPulseAdminSmsBroadcastDto,
} from './dto/pulse-sms.request.dto';
import {
  PulseAdminSmsAccountDto,
  PulseAdminSmsAccountsResponseDto,
  PulseAdminSmsBroadcastRefundResultDto,
  PulseAdminSmsBroadcastsResponseDto,
  PulseAdminSmsWalletLogsResponseDto,
} from './dto/pulse-sms.response.dto';
import { PulseSmsBroadcastService } from './pulse-sms-broadcast.service';
import { PulseSmsService } from './pulse-sms.service';
import { PulseSmsWalletLogsService } from './pulse-sms-wallet-logs.service';

/**
 * 群发短信管理 - 门店短信账户与平台赠送
 *
 * 【功能开关】`sms.broadcastEnabled=false`（默认，功能已下线）时，
 * 五个路由全部返回 503「功能未开放」：平台端页面已同步下线，
 * 关闭期调额对群发生效无意义，必须拦死避免误操作；
 * 存量未发成功明细由自动退费与对账兜底链路完成退款。
 */
@ApiTags('Pulse / Marketing')
@ApiBearerAuth()
@UseGuards(PulseJwtAuthGuard)
@Controller('pulse/marketing/admin/sms')
export class PulseSmsController {
  constructor(
    private readonly pulseSmsService: PulseSmsService,
    private readonly walletLogsService: PulseSmsWalletLogsService,
    private readonly broadcastService: PulseSmsBroadcastService,
    private readonly configService: ConfigService,
  ) {}

  /** 功能未开放时抛 503：关闭期平台端短信管理一律不可读、不可调额 */
  private assertFeatureEnabled(): void {
    if (!isSmsBroadcastEnabled(this.configService)) {
      throw buildSmsDisabledException();
    }
  }

  @Get('accounts')
  @ApiOperation({ summary: '获取 Pulse 门店短信账户列表' })
  @ApiOkResponse({
    description:
      '返回当前用户可访问门店的短信账户现状（可用余额 / 累计充值 / 累计消费 / 累计发送条数），' +
      '供 purelyPulse 群发短信页面展示。从未发过短信的门店没有账户行，按零余额返回。',
    type: PulseAdminSmsAccountsResponseDto,
  })
  listAdminSmsAccounts(
    @CurrentUser() user: AuthenticatedUser,
    @Query() query: GetPulseAdminSmsAccountsQueryDto,
  ): Promise<PulseAdminSmsAccountsResponseDto> {
    this.assertFeatureEnabled();
    return this.pulseSmsService.listAdminSmsAccounts(user, query);
  }

  @Post('accounts/:storeId/grant')
  @ApiOperation({ summary: 'Pulse 平台赠送 / 回收门店短信余额' })
  @ApiCreatedResponse({
    description:
      '按增量调整目标门店的短信余额（正数赠送 / 负数回收，余额不会低于 0）' +
      '并写入一条钱包流水（grant / admin_adjust）。' +
      '调整后 purelyProfit 短信余额页与下一次群发询价立即按新余额生效。',
    type: PulseAdminSmsAccountDto,
  })
  grantAdminSmsBalance(
    @CurrentUser() user: AuthenticatedUser,
    @Param('storeId', ParseIntPipe) storeId: number,
    @Body() dto: GrantPulseAdminSmsBalanceDto,
  ): Promise<PulseAdminSmsAccountDto> {
    this.assertFeatureEnabled();
    return this.pulseSmsService.grantAdminSmsBalance(user, storeId, dto);
  }

  @Get('accounts/:storeId/wallet-logs')
  @ApiOperation({ summary: '获取 Pulse 门店短信钱包变动记录' })
  @ApiOkResponse({
    description:
      '按 Tab（全部 / 平台调整 / 充值 / 消耗 / 退费）返回单门店短信钱包流水，' +
      'page / pageSize 真分页；stats 与列表同口径聚合，不吃分页。',
    type: PulseAdminSmsWalletLogsResponseDto,
  })
  listAdminSmsWalletLogs(
    @CurrentUser() user: AuthenticatedUser,
    @Param('storeId', ParseIntPipe) storeId: number,
    @Query() query: GetPulseAdminSmsWalletLogsQueryDto,
  ): Promise<PulseAdminSmsWalletLogsResponseDto> {
    this.assertFeatureEnabled();
    return this.walletLogsService.listAdminSmsWalletLogs(user, storeId, query);
  }

  @Get('accounts/:storeId/broadcasts')
  @ApiOperation({
    summary: 'Pulse 门店群发任务列表',
    description:
      '查看门店的历史群发与投递结果（成功 / 失败人数、已退费金额）。' +
      '群发失败不自动退费，运营据此人工核实后调用退费接口。',
  })
  @ApiOkResponse({ type: PulseAdminSmsBroadcastsResponseDto })
  listAdminSmsBroadcasts(
    @CurrentUser() user: AuthenticatedUser,
    @Param('storeId', ParseIntPipe) storeId: number,
    @Query() query: GetPulseAdminSmsBroadcastsQueryDto,
  ): Promise<PulseAdminSmsBroadcastsResponseDto> {
    this.assertFeatureEnabled();
    return this.broadcastService.listAdminSmsBroadcasts(user, storeId, query);
  }

  @Post('accounts/:storeId/broadcasts/:broadcastId/refund')
  @ApiOperation({
    summary: 'Pulse 群发失败退费',
    description:
      '把未送达部分（失败条数 × 单价）退回门店短信余额并写 refund 流水。' +
      '只允许失败 / 部分失败的任务，且每个任务只能退一次。',
  })
  @ApiCreatedResponse({ type: PulseAdminSmsBroadcastRefundResultDto })
  refundAdminSmsBroadcast(
    @CurrentUser() user: AuthenticatedUser,
    @Param('storeId', ParseIntPipe) storeId: number,
    @Param('broadcastId') broadcastId: string,
    @Body() dto: RefundPulseAdminSmsBroadcastDto,
  ): Promise<PulseAdminSmsBroadcastRefundResultDto> {
    this.assertFeatureEnabled();
    return this.broadcastService.refundAdminSmsBroadcast(
      user,
      storeId,
      broadcastId,
      dto,
    );
  }
}
