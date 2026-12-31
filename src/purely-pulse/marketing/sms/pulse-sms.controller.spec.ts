import { ServiceUnavailableException } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import type { AuthenticatedUser } from '../../../purely-profit/auth/strategies/jwt.strategy';
import type { PulseSmsBroadcastService } from './pulse-sms-broadcast.service';
import type { PulseSmsService } from './pulse-sms.service';
import type { PulseSmsWalletLogsService } from './pulse-sms-wallet-logs.service';
import { PulseSmsController } from './pulse-sms.controller';

describe('PulseSmsController 群发短信功能开关', () => {
  const user = { id: 1 } as AuthenticatedUser;
  const pulseSmsService = {
    listAdminSmsAccounts: jest.fn().mockResolvedValue({ items: [] }),
    grantAdminSmsBalance: jest.fn().mockResolvedValue({ storeId: 1 }),
  };
  const walletLogsService = {
    listAdminSmsWalletLogs: jest.fn().mockResolvedValue({ items: [] }),
  };
  const broadcastService = {
    listAdminSmsBroadcasts: jest.fn().mockResolvedValue({ items: [] }),
    refundAdminSmsBroadcast: jest.fn().mockResolvedValue({ refundedFen: 0 }),
  };

  const buildController = (enabled: boolean): PulseSmsController => {
    const configService = {
      get: jest.fn((key: string) =>
        key === 'sms.broadcastEnabled' ? enabled : undefined,
      ),
    } as unknown as ConfigService;
    return new PulseSmsController(
      pulseSmsService as unknown as PulseSmsService,
      walletLogsService as unknown as PulseSmsWalletLogsService,
      broadcastService as unknown as PulseSmsBroadcastService,
      configService,
    );
  };

  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('sms.broadcastEnabled=false 时五个路由全部抛 503 且不调用 service', () => {
    const controller = buildController(false);

    expect(() => controller.listAdminSmsAccounts(user, {} as never)).toThrow(
      ServiceUnavailableException,
    );
    expect(() =>
      controller.grantAdminSmsBalance(user, 1, {
        amountFen: 100,
        reason: '补偿',
      } as never),
    ).toThrow(ServiceUnavailableException);
    expect(() =>
      controller.listAdminSmsWalletLogs(user, 1, {} as never),
    ).toThrow(ServiceUnavailableException);
    expect(() =>
      controller.listAdminSmsBroadcasts(user, 1, {} as never),
    ).toThrow(ServiceUnavailableException);
    expect(() =>
      controller.refundAdminSmsBroadcast(user, 1, 'bc_1', {} as never),
    ).toThrow(ServiceUnavailableException);

    expect(pulseSmsService.listAdminSmsAccounts).not.toHaveBeenCalled();
    expect(pulseSmsService.grantAdminSmsBalance).not.toHaveBeenCalled();
    expect(walletLogsService.listAdminSmsWalletLogs).not.toHaveBeenCalled();
    expect(broadcastService.listAdminSmsBroadcasts).not.toHaveBeenCalled();
    expect(broadcastService.refundAdminSmsBroadcast).not.toHaveBeenCalled();
  });

  it('sms.broadcastEnabled=true 时正常委托给 service', () => {
    const controller = buildController(true);

    void controller.listAdminSmsAccounts(user, {} as never);
    void controller.grantAdminSmsBalance(user, 1, {
      amountFen: 100,
      reason: '补偿',
    } as never);
    void controller.listAdminSmsWalletLogs(user, 1, {} as never);
    void controller.listAdminSmsBroadcasts(user, 1, {} as never);
    void controller.refundAdminSmsBroadcast(user, 1, 'bc_1', {} as never);

    expect(pulseSmsService.listAdminSmsAccounts).toHaveBeenCalledTimes(1);
    expect(pulseSmsService.grantAdminSmsBalance).toHaveBeenCalledTimes(1);
    expect(walletLogsService.listAdminSmsWalletLogs).toHaveBeenCalledTimes(1);
    expect(broadcastService.listAdminSmsBroadcasts).toHaveBeenCalledTimes(1);
    expect(broadcastService.refundAdminSmsBroadcast).toHaveBeenCalledTimes(1);
  });
});
