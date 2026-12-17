// 团购券订单门店访问裁决单测：按门店业态选择权限组合与用途隔离
import { ForbiddenException } from '@nestjs/common';
import { VoucherOrderAccessService } from './voucher-order-access.service';
import type { StoreBusinessCapabilityService } from '../../stores/store-business-capability.service';
import type { AuthenticatedUser } from '../../auth/strategies/jwt.strategy';
import {
  AccessControlService,
  type AuthenticatedMembership,
} from '../../access-control/access-control.service';
import { CommerceAccessService } from '../../commerce/commerce-access.service';
import {
  StaffRole,
  StoreSubAccountRole,
  StoreSubAccountStatus,
} from '@prisma/client';

const user = {} as AuthenticatedUser;

const buildService = (capabilities: {
  businessMode: 'catering' | 'general';
  isCateringStore: boolean;
  isGeneralStore: boolean;
}): {
  service: VoucherOrderAccessService;
  resolveStore: jest.Mock;
} => {
  const resolveStore = jest.fn().mockReturnValue(28);
  const capabilityService = {
    getCapabilities: jest.fn().mockResolvedValue(capabilities),
  } as unknown as StoreBusinessCapabilityService;
  const commerceAccessService = {
    resolveSingleStoreIdWithAllPermissions: resolveStore,
  } as unknown as CommerceAccessService;
  return {
    service: new VoucherOrderAccessService(
      capabilityService,
      commerceAccessService,
    ),
    resolveStore,
  };
};

describe('VoucherOrderAccessService', () => {
  it('餐饮门店列表只要求 scan-ordering:view，并返回 scan_ordering 用途', async () => {
    const { service, resolveStore } = buildService({
      businessMode: 'catering',
      isCateringStore: true,
      isGeneralStore: false,
    });

    const result = await service.resolve(user, 'list');

    expect(result).toEqual({ storeId: 28, usage: 'scan_ordering' });
    expect(resolveStore).toHaveBeenCalledWith(
      user,
      ['scan-ordering:view'],
      '无权查看该门店团购券订单',
      'catering',
    );
  });

  it('非餐饮门店列表保持 space:view，并返回 space 用途', async () => {
    const { service, resolveStore } = buildService({
      businessMode: 'general',
      isCateringStore: false,
      isGeneralStore: true,
    });

    const result = await service.resolve(user, 'list');

    expect(result).toEqual({ storeId: 28, usage: 'space' });
    expect(resolveStore).toHaveBeenCalledWith(
      user,
      ['space:view'],
      '无权查看该门店团购券订单',
      'general',
    );
  });

  it('餐饮确认/拒绝/语音写入需同时满足扫码查看与操作权限', async () => {
    const { service, resolveStore } = buildService({
      businessMode: 'catering',
      isCateringStore: true,
      isGeneralStore: false,
    });

    await service.resolve(user, 'confirm');
    await service.resolve(user, 'reject');
    await service.resolve(user, 'voice-write');

    for (const call of resolveStore.mock.calls) {
      expect(call[1]).toEqual(['scan-ordering:view', 'operation-entry:create']);
      expect(call[3]).toBe('catering');
    }
  });

  it('非餐饮确认/拒绝/语音写入保持 operation-entry:create', async () => {
    const { service, resolveStore } = buildService({
      businessMode: 'general',
      isCateringStore: false,
      isGeneralStore: true,
    });

    await service.resolve(user, 'reject');
    await service.resolve(user, 'voice-write');

    for (const call of resolveStore.mock.calls) {
      expect(call[1]).toEqual(['operation-entry:create']);
    }
  });

  it('业态未知时拒绝访问，不落到任一业态的宽泛权限', async () => {
    const { service, resolveStore } = buildService({
      businessMode: 'general',
      isCateringStore: false,
      isGeneralStore: false,
    });

    await expect(service.resolve(user, 'list')).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    expect(resolveStore).not.toHaveBeenCalled();
  });
});

describe('VoucherOrderAccessService 角色矩阵（真实权限集）', () => {
  const buildUser = (
    subAccountRole: StoreSubAccountRole | null,
  ): AuthenticatedUser => {
    const membership: AuthenticatedMembership = {
      staffId: 1,
      storeId: 5,
      role: subAccountRole ? StaffRole.staff : StaffRole.owner,
      permissions: [],
      isActive: true,
      subjectType: subAccountRole ? 'sub_account' : 'owner',
      linkedEmployeeId: null,
      subAccountId: subAccountRole ? 2 : null,
      subAccountRole,
      subAccountStatus: subAccountRole ? StoreSubAccountStatus.active : null,
      subAccountAssigned: !!subAccountRole,
      canAccessHome: true,
      canUseHandover: true,
    };
    return { currentMembership: membership } as AuthenticatedUser;
  };

  const buildRealService = (businessMode: 'catering' | 'general') => {
    const accessControlService = new AccessControlService();
    const commerceAccessService = new CommerceAccessService(
      accessControlService,
    );
    const capabilityService = {
      getCapabilities: jest.fn().mockResolvedValue({
        businessMode,
        isCateringStore: businessMode === 'catering',
        isGeneralStore: businessMode === 'general',
      }),
    } as unknown as StoreBusinessCapabilityService;
    return {
      service: new VoucherOrderAccessService(
        capabilityService,
        commerceAccessService,
      ),
      accessControlService,
    };
  };

  it('餐饮店长/收银员（scan-ordering:view + operation-entry:create）可查看并确认拒绝，无需 space:view', async () => {
    const { service, accessControlService } = buildRealService('catering');
    const manager = buildUser(StoreSubAccountRole.manager);
    // 餐饮店长真实权限集不含 space:view，列表/确认拒绝仍按扫码点餐权限放行
    expect(
      accessControlService.hasPermission(
        accessControlService.getEffectivePermissions(
          manager.currentMembership!,
          'catering',
        ),
        'space:view',
      ),
    ).toBe(false);
    for (const role of [
      StoreSubAccountRole.manager,
      StoreSubAccountRole.cashier,
    ]) {
      const user = buildUser(role);
      expect(await service.resolve(user, 'list')).toEqual({
        storeId: 5,
        usage: 'scan_ordering',
      });
      expect(await service.resolve(user, 'reject')).toEqual({
        storeId: 5,
        usage: 'scan_ordering',
      });
    }
  });

  it('餐饮财务无权查看/确认/拒绝团购券订单', async () => {
    const { service } = buildRealService('catering');
    const user = buildUser(StoreSubAccountRole.finance);
    await expect(service.resolve(user, 'list')).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    await expect(service.resolve(user, 'confirm')).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    await expect(service.resolve(user, 'reject')).rejects.toBeInstanceOf(
      ForbiddenException,
    );
  });

  it('餐饮门店不会用 space:view 或 scan-ordering:order-process 替代 scan-ordering:view', async () => {
    const { service } = buildRealService('catering');
    const user = {
      currentMembership: {
        staffId: 1,
        storeId: 5,
        role: StaffRole.staff,
        // 普通员工默认含 space:view，再追加 order-process 仍缺 scan-ordering:view
        permissions: ['scan-ordering:order-process'],
        isActive: true,
        subjectType: 'staff',
        linkedEmployeeId: null,
        subAccountId: null,
        subAccountRole: null,
        subAccountStatus: null,
        subAccountAssigned: false,
        canAccessHome: true,
        canUseHandover: true,
      } as AuthenticatedMembership,
    } as AuthenticatedUser;

    await expect(service.resolve(user, 'list')).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    await expect(service.resolve(user, 'confirm')).rejects.toBeInstanceOf(
      ForbiddenException,
    );
  });

  it('非餐饮店长具备 space:view + operation-entry:create 可查看并确认拒绝', async () => {
    const { service } = buildRealService('general');
    const user = buildUser(StoreSubAccountRole.manager);
    expect(await service.resolve(user, 'list')).toEqual({
      storeId: 5,
      usage: 'space',
    });
    expect(await service.resolve(user, 'reject')).toEqual({
      storeId: 5,
      usage: 'space',
    });
  });

  it('主账号（通配权限）在两种业态下均可执行全部动作', async () => {
    for (const mode of ['catering', 'general'] as const) {
      const { service } = buildRealService(mode);
      const user = buildUser(null);
      for (const action of [
        'list',
        'voice-read',
        'confirm',
        'reject',
        'voice-write',
      ] as const) {
        await expect(service.resolve(user, action)).resolves.toEqual({
          storeId: 5,
          usage: mode === 'catering' ? 'scan_ordering' : 'space',
        });
      }
    }
  });
});
