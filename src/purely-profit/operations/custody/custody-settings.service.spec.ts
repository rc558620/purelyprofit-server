// 客存配置权限单测：getSettings 允许 custody:manage 或 custody:create，updateSettings 仍仅限 manage
import { ForbiddenException } from '@nestjs/common';
import type { AuthenticatedUser } from '../../auth/strategies/jwt.strategy';
import { CustodySettingsService } from './custody-settings.service';

const USER = { id: 9 } as AuthenticatedUser;
const DEFAULT_SETTINGS = {
  enabled: true,
  stockMode: 'sold',
  defaultExpireDays: null,
};

const createService = (permissions: {
  manageStoreId: number | null;
  createStoreId: number | null;
}) => {
  const getManageableStoreId = jest
    .fn()
    .mockImplementation((_user: unknown, permission: string) =>
      Promise.resolve(
        permission === 'custody:manage'
          ? permissions.manageStoreId
          : permissions.createStoreId,
      ),
    );
  const resolveSingleStoreId = jest.fn().mockImplementation(() => {
    if (permissions.manageStoreId === null) {
      return Promise.reject(
        new ForbiddenException('无权管理当前门店的客存配置'),
      );
    }
    return Promise.resolve(permissions.manageStoreId);
  });
  const custodyReadService = {
    getSettings: jest.fn().mockResolvedValue(DEFAULT_SETTINGS),
  };
  const service = new CustodySettingsService(
    {} as never,
    {
      getManageableStoreId,
      resolveSingleStoreId,
    } as never,
    custodyReadService as never,
    {} as never,
    {} as never,
  );
  return {
    service,
    getManageableStoreId,
    custodyReadService,
    resolveSingleStoreId,
  };
};

describe('CustodySettingsService 权限口径', () => {
  it('custody:manage 持有者正常读取配置', async () => {
    const { service } = createService({
      manageStoreId: 21,
      createStoreId: null,
    });
    await expect(service.getSettings(USER)).resolves.toEqual(DEFAULT_SETTINGS);
  });

  it('只有 custody:create 的收银员子账号也能读取配置（修复 Controller 放行但 Service 强制 manage）', async () => {
    const { service, custodyReadService } = createService({
      manageStoreId: null,
      createStoreId: 21,
    });

    await expect(service.getSettings(USER)).resolves.toEqual(DEFAULT_SETTINGS);
    expect(custodyReadService.getSettings).toHaveBeenCalledWith(21);
  });

  it('既无 custody:manage 也无 custody:create 时拒绝读取', async () => {
    const { service, custodyReadService } = createService({
      manageStoreId: null,
      createStoreId: null,
    });

    await expect(service.getSettings(USER)).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    expect(custodyReadService.getSettings).not.toHaveBeenCalled();
  });

  it('updateSettings 仍强制 custody:manage，收银员不可借读取放开而修改配置', async () => {
    const { service, resolveSingleStoreId } = createService({
      manageStoreId: null,
      createStoreId: 21,
    });

    await expect(service.updateSettings(USER, {})).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    expect(resolveSingleStoreId).toHaveBeenCalledWith(
      USER,
      undefined,
      'custody:manage',
      expect.any(String),
    );
  });
});
