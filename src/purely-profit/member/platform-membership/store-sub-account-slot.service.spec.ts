import { BadRequestException, NotFoundException } from '@nestjs/common';
import { StoreSubAccountRole, StoreSubAccountStatus } from '@prisma/client';
import { Test, TestingModule } from '@nestjs/testing';
import { PrismaService } from '../../../prisma/prisma.service';
import { PlatformMembershipAccessService } from './platform-membership-access.service';
import { StoreSubAccountLoginService } from './store-sub-account-login.service';
import { StoreSubAccountReadService } from './store-sub-account-read.service';
import { StoreSubAccountSlotService } from './store-sub-account-slot.service';

describe('StoreSubAccountSlotService', () => {
  let service: StoreSubAccountSlotService;
  let prismaService: {
    employee: {
      findFirst: jest.Mock;
    };
    storeSubAccount: {
      upsert: jest.Mock;
      findUnique: jest.Mock;
      findFirst: jest.Mock;
    };
    $transaction: jest.Mock;
  };
  let membershipAccessService: {
    getSubAccountBenefitSnapshot: jest.Mock;
    ensureSubAccountConfigurable: jest.Mock;
  };
  let storeSubAccountLoginService: {
    ensureEmployeeHasLoginAccount: jest.Mock;
    revokeEmployeeLoginAccounts: jest.Mock;
  };
  let storeSubAccountReadService: {
    getStoreSubAccountSummary: jest.Mock;
  };

  beforeEach(async () => {
    const mockPrismaService = {
      employee: {
        findFirst: jest.fn(),
      },
      storeSubAccount: {
        upsert: jest.fn(),
        findUnique: jest.fn(),
        findFirst: jest.fn(),
      },
      $transaction: jest.fn(),
    };

    const mockMembershipAccessService = {
      getSubAccountBenefitSnapshot: jest.fn(),
      ensureSubAccountConfigurable: jest.fn(),
    };

    const mockStoreSubAccountLoginService = {
      ensureEmployeeHasLoginAccount: jest.fn(),
      revokeEmployeeLoginAccounts: jest.fn().mockResolvedValue([]),
    };

    const mockStoreSubAccountReadService = {
      getStoreSubAccountSummary: jest.fn(),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        StoreSubAccountSlotService,
        {
          provide: PrismaService,
          useValue: mockPrismaService,
        },
        {
          provide: PlatformMembershipAccessService,
          useValue: mockMembershipAccessService,
        },
        {
          provide: StoreSubAccountLoginService,
          useValue: mockStoreSubAccountLoginService,
        },
        {
          provide: StoreSubAccountReadService,
          useValue: mockStoreSubAccountReadService,
        },
      ],
    }).compile();

    service = module.get<StoreSubAccountSlotService>(
      StoreSubAccountSlotService,
    );
    prismaService = module.get(PrismaService);
    membershipAccessService = module.get(PlatformMembershipAccessService);
    storeSubAccountLoginService = module.get(StoreSubAccountLoginService);
    storeSubAccountReadService = module.get(StoreSubAccountReadService);
  });

  describe('updateQuota', () => {
    it('应同步 quota、槽位和审计记录', async () => {
      const tx = {
        storeMembershipProfile: {
          upsert: jest.fn().mockResolvedValue(undefined),
        },
        storeSubAccount: {
          findMany: jest.fn().mockResolvedValue([
            { slotIndex: 1, employeeId: 100 },
            { slotIndex: 4, employeeId: 200 },
            { slotIndex: 5, employeeId: 300 },
          ]),
          update: jest.fn().mockResolvedValue(undefined),
          create: jest.fn().mockResolvedValue(undefined),
          createMany: jest.fn().mockResolvedValue(undefined),
          updateMany: jest.fn().mockResolvedValue(undefined),
        },
        storeSubAccountQuotaAudit: {
          create: jest.fn().mockResolvedValue(undefined),
        },
        $executeRaw: jest.fn().mockResolvedValue(undefined),
      };
      const summary = {
        quota: 2,
        usedCount: 1,
        availableCount: 1,
        roleSummary: [],
        slots: [],
      };
      membershipAccessService.ensureSubAccountConfigurable.mockResolvedValue(
        undefined,
      );
      membershipAccessService.getSubAccountBenefitSnapshot.mockResolvedValue({
        rawQuota: 5,
      });
      prismaService.$transaction.mockImplementation((callback) => callback(tx));
      storeSubAccountReadService.getStoreSubAccountSummary.mockResolvedValue(
        summary,
      );

      await expect(service.updateQuota(1, 2, 99, ' trim me ')).resolves.toEqual(
        summary,
      );
      expect(
        membershipAccessService.ensureSubAccountConfigurable,
      ).toHaveBeenCalledWith(1, 2);
      expect(tx.storeMembershipProfile.upsert).toHaveBeenCalledWith({
        where: { storeId: 1 },
        create: {
          storeId: 1,
          // pulseSubAccountQuota 才是「平台侧配置的子账号额度」事实源，
          // 由 buildSubAccountBenefitSnapshot 读取；subAccountQuota 是席位上限（另一条链路）
          pulseSubAccountQuota: 2,
          totalPoints: 0,
          availablePoints: 0,
        },
        update: {
          pulseSubAccountQuota: 2,
        },
      });
      // 原额度内已有槽位保持原状态，不能被强制重置为 active / canAccessHome
      expect(tx.storeSubAccount.updateMany).toHaveBeenCalledTimes(1);
      expect(tx.storeSubAccount.updateMany).not.toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            slotIndex: { in: [1] },
          }),
        }),
      );
      expect(tx.storeSubAccount.createMany).toHaveBeenCalledTimes(1);
      expect(tx.storeSubAccount.createMany).toHaveBeenCalledWith({
        data: [
          {
            storeId: 1,
            slotIndex: 2,
            role: StoreSubAccountRole.cashier,
            status: StoreSubAccountStatus.active,
            isAssigned: false,
            canAccessHome: true,
            canUseHandover: true,
          },
        ],
      });
      expect(tx.storeSubAccount.updateMany).toHaveBeenCalledWith({
        where: {
          storeId: 1,
          slotIndex: { gt: 2 },
        },
        data: {
          status: StoreSubAccountStatus.disabled,
          employeeId: null,
          isAssigned: false,
          assignedAt: null,
          canAccessHome: false,
          canUseHandover: false,
        },
      });
      expect(tx.storeSubAccountQuotaAudit.create).toHaveBeenCalledWith({
        data: {
          storeId: 1,
          oldQuota: 5,
          newQuota: 2,
          operatorUserId: 99,
          reason: 'trim me',
        },
      });
      expect(
        storeSubAccountReadService.getStoreSubAccountSummary,
      ).toHaveBeenCalledWith(1);
    });

    it('关闭额度归零时应吊销全部子账号登录凭证', async () => {
      const tx = {
        storeMembershipProfile: {
          upsert: jest.fn().mockResolvedValue(undefined),
        },
        storeSubAccount: {
          findMany: jest.fn().mockResolvedValue([
            { slotIndex: 1, employeeId: 100 },
            { slotIndex: 2, employeeId: 200 },
          ]),
          updateMany: jest.fn().mockResolvedValue(undefined),
          createMany: jest.fn().mockResolvedValue(undefined),
        },
        storeSubAccountQuotaAudit: {
          create: jest.fn().mockResolvedValue(undefined),
        },
        $executeRaw: jest.fn().mockResolvedValue(undefined),
      };
      membershipAccessService.ensureSubAccountConfigurable.mockResolvedValue(
        undefined,
      );
      membershipAccessService.getSubAccountBenefitSnapshot.mockResolvedValue({
        rawQuota: 2,
      });
      prismaService.$transaction.mockImplementation((callback) => callback(tx));
      storeSubAccountReadService.getStoreSubAccountSummary.mockResolvedValue({
        quota: 0,
        usedCount: 0,
        availableCount: 0,
        roleSummary: [],
        slots: [],
      });

      await service.updateQuota(1, 0, 99);

      expect(tx.storeSubAccount.updateMany).toHaveBeenCalledWith({
        where: { storeId: 1, slotIndex: { gt: 0 } },
        data: {
          status: StoreSubAccountStatus.disabled,
          employeeId: null,
          isAssigned: false,
          assignedAt: null,
          canAccessHome: false,
          canUseHandover: false,
        },
      });
      expect(tx.storeSubAccount.createMany).not.toHaveBeenCalled();
      expect(
        storeSubAccountLoginService.revokeEmployeeLoginAccounts,
      ).toHaveBeenCalledWith(1, [100, 200], tx);
    });

    it('关闭未分配员工的槽位时不需要吊销凭证', async () => {
      const tx = {
        storeMembershipProfile: {
          upsert: jest.fn().mockResolvedValue(undefined),
        },
        storeSubAccount: {
          findMany: jest
            .fn()
            .mockResolvedValue([{ slotIndex: 1, employeeId: null }]),
          updateMany: jest.fn().mockResolvedValue(undefined),
        },
        storeSubAccountQuotaAudit: {
          create: jest.fn().mockResolvedValue(undefined),
        },
        $executeRaw: jest.fn().mockResolvedValue(undefined),
      };
      membershipAccessService.ensureSubAccountConfigurable.mockResolvedValue(
        undefined,
      );
      membershipAccessService.getSubAccountBenefitSnapshot.mockResolvedValue({
        rawQuota: 1,
      });
      prismaService.$transaction.mockImplementation((callback) => callback(tx));
      storeSubAccountReadService.getStoreSubAccountSummary.mockResolvedValue({
        quota: 0,
        usedCount: 0,
        availableCount: 0,
        roleSummary: [],
        slots: [],
      });

      await service.updateQuota(1, 0, 99);

      expect(
        storeSubAccountLoginService.revokeEmployeeLoginAccounts,
      ).not.toHaveBeenCalled();
    });

    it('配额未变化时不做任何槽位写入与审计', async () => {
      const tx = {
        storeMembershipProfile: { upsert: jest.fn() },
        storeSubAccount: {
          findMany: jest.fn(),
          createMany: jest.fn(),
          updateMany: jest.fn(),
        },
        storeSubAccountQuotaAudit: { create: jest.fn() },
        $executeRaw: jest.fn().mockResolvedValue(undefined),
      };
      membershipAccessService.ensureSubAccountConfigurable.mockResolvedValue(
        undefined,
      );
      membershipAccessService.getSubAccountBenefitSnapshot.mockResolvedValue({
        rawQuota: 5,
      });
      prismaService.$transaction.mockImplementation((callback) => callback(tx));
      storeSubAccountReadService.getStoreSubAccountSummary.mockResolvedValue({
        quota: 5,
        usedCount: 0,
        availableCount: 5,
        roleSummary: [],
        slots: [],
      });

      await service.updateQuota(1, 5, 99);

      expect(tx.storeMembershipProfile.upsert).not.toHaveBeenCalled();
      expect(tx.storeSubAccount.findMany).not.toHaveBeenCalled();
      expect(tx.storeSubAccountQuotaAudit.create).not.toHaveBeenCalled();
    });

    it('配额扩张只重启新增额度范围的槽位，不重置原额度内槽位', async () => {
      const tx = {
        storeMembershipProfile: {
          upsert: jest.fn().mockResolvedValue(undefined),
        },
        storeSubAccount: {
          findMany: jest.fn().mockResolvedValue([
            { slotIndex: 1, employeeId: 100 },
            { slotIndex: 2, employeeId: null },
            { slotIndex: 3, employeeId: null },
          ]),
          createMany: jest.fn().mockResolvedValue(undefined),
          updateMany: jest.fn().mockResolvedValue(undefined),
        },
        storeSubAccountQuotaAudit: {
          create: jest.fn().mockResolvedValue(undefined),
        },
        $executeRaw: jest.fn().mockResolvedValue(undefined),
      };
      membershipAccessService.ensureSubAccountConfigurable.mockResolvedValue(
        undefined,
      );
      membershipAccessService.getSubAccountBenefitSnapshot.mockResolvedValue({
        rawQuota: 2,
      });
      prismaService.$transaction.mockImplementation((callback) => callback(tx));
      storeSubAccountReadService.getStoreSubAccountSummary.mockResolvedValue({
        quota: 3,
        usedCount: 1,
        availableCount: 2,
        roleSummary: [],
        slots: [],
      });

      await service.updateQuota(1, 3, 99);

      expect(tx.storeSubAccount.createMany).not.toHaveBeenCalled();
      expect(tx.storeSubAccount.updateMany).toHaveBeenCalledTimes(1);
      expect(tx.storeSubAccount.updateMany).toHaveBeenCalledWith({
        where: { storeId: 1, slotIndex: { in: [3] } },
        data: {
          status: StoreSubAccountStatus.active,
          canAccessHome: true,
          canUseHandover: true,
        },
      });
    });
  });

  describe('updateSlot', () => {
    const storeId = 1;
    const summary = {
      quota: 2,
      usedCount: 1,
      availableCount: 1,
      roleSummary: [],
      slots: [],
    };

    beforeEach(() => {
      membershipAccessService.getSubAccountBenefitSnapshot.mockResolvedValue({
        level: 'yearly',
        eligible: true,
        quota: 2,
        quotaMax: 10,
        enabled: true,
        rawQuota: 2,
      });
      prismaService.storeSubAccount.upsert.mockResolvedValue(undefined);
      prismaService.storeSubAccount.findUnique.mockResolvedValue(null);
      prismaService.storeSubAccount.findFirst.mockResolvedValue(null);
      storeSubAccountReadService.getStoreSubAccountSummary.mockResolvedValue(
        summary,
      );
      // updateSlot 在事务内执行，tx 委托到同一批 mock，便于断言原始调用
      prismaService.$transaction.mockImplementation((callback) =>
        callback({
          employee: {
            findFirst: (...args: unknown[]) =>
              prismaService.employee.findFirst(...args),
          },
          storeSubAccount: {
            upsert: (...args: unknown[]) =>
              prismaService.storeSubAccount.upsert(...args),
            findUnique: (...args: unknown[]) =>
              prismaService.storeSubAccount.findUnique(...args),
            findFirst: (...args: unknown[]) =>
              prismaService.storeSubAccount.findFirst(...args),
          },
          $executeRaw: jest.fn().mockResolvedValue(undefined),
        }),
      );
    });

    it('分配员工并设置登录信息时应创建或更新登录账号', async () => {
      prismaService.employee.findFirst.mockResolvedValue({ id: 100 });

      await expect(
        service.updateSlot(storeId, {
          slotIndex: 1,
          role: StoreSubAccountRole.cashier,
          employeeId: 100,
          initialPassword: 'test123456',
        }),
      ).resolves.toEqual(summary);
      expect(
        storeSubAccountLoginService.ensureEmployeeHasLoginAccount,
      ).toHaveBeenCalledWith(
        storeId,
        100,
        {
          password: 'test123456',
          loginAccount: undefined,
          // 第 4 个参数为事务客户端：凭证创建必须与槽位写入同事务
        },
        expect.anything(),
      );
      expect(prismaService.storeSubAccount.upsert).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            storeId_slotIndex: {
              storeId,
              slotIndex: 1,
            },
          },
          create: expect.objectContaining({
            employeeId: 100,
            isAssigned: true,
            canAccessHome: true,
            canUseHandover: true,
          }),
          update: expect.objectContaining({
            employeeId: 100,
            isAssigned: true,
            canAccessHome: true,
            canUseHandover: true,
          }),
        }),
      );
    });

    it('未分配员工时不能配置登录信息', async () => {
      await expect(
        service.updateSlot(storeId, {
          slotIndex: 1,
          role: StoreSubAccountRole.cashier,
          loginAccount: 'cashier_01',
        }),
      ).rejects.toThrow(
        new BadRequestException('未分配员工时不能配置子账号登录信息'),
      );
    });

    it('目标员工不存在时应抛出异常', async () => {
      prismaService.employee.findFirst.mockResolvedValue(null);

      await expect(
        service.updateSlot(storeId, {
          slotIndex: 1,
          role: StoreSubAccountRole.cashier,
          employeeId: 100,
        }),
      ).rejects.toThrow(
        new NotFoundException('目标员工不存在或未处于在职状态'),
      );
    });

    it('未启用额度时不能配置槽位', async () => {
      membershipAccessService.getSubAccountBenefitSnapshot.mockResolvedValue({
        quota: 0,
        enabled: false,
      });

      await expect(
        service.updateSlot(storeId, {
          slotIndex: 1,
          role: StoreSubAccountRole.cashier,
        }),
      ).rejects.toThrow(
        new BadRequestException('当前门店未启用子账号额度，无法配置子账号槽位'),
      );
    });

    it('超出当前额度的槽位应直接拒绝', async () => {
      await expect(
        service.updateSlot(storeId, {
          slotIndex: 3,
          role: StoreSubAccountRole.cashier,
        }),
      ).rejects.toThrow(
        new BadRequestException('子账号槽位超出当前已配置额度'),
      );
    });
    it('槽位换人时吊销原员工登录凭证', async () => {
      prismaService.storeSubAccount.findUnique.mockResolvedValue({
        employeeId: 200,
      });
      prismaService.employee.findFirst.mockResolvedValue({ id: 100 });

      await service.updateSlot(storeId, {
        slotIndex: 1,
        role: StoreSubAccountRole.cashier,
        employeeId: 100,
      });

      expect(
        storeSubAccountLoginService.revokeEmployeeLoginAccounts,
      ).toHaveBeenCalledWith(storeId, [200], expect.anything());
    });

    it('同一员工不能同时占用两个槽位', async () => {
      prismaService.storeSubAccount.findFirst.mockResolvedValue({
        slotIndex: 2,
      });
      prismaService.employee.findFirst.mockResolvedValue({ id: 100 });

      await expect(
        service.updateSlot(storeId, {
          slotIndex: 1,
          role: StoreSubAccountRole.cashier,
          employeeId: 100,
        }),
      ).rejects.toThrow(new BadRequestException('该员工已分配至子账号槽位 2'));
      expect(prismaService.storeSubAccount.upsert).not.toHaveBeenCalled();
    });
  });
});
