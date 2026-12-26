import { StoreSubAccountRole, StoreSubAccountStatus } from '@prisma/client';
import { syncSubAccountSlotsToQuota } from './store-sub-account-slot-sync.shared';

describe('syncSubAccountSlotsToQuota', () => {
  it('扩容重开槽位时财务角色保持不可交班，普通角色允许交班', async () => {
    const tx = {
      storeSubAccount: {
        findMany: jest.fn().mockResolvedValue([
          { slotIndex: 1, employeeId: null, role: StoreSubAccountRole.cashier },
          { slotIndex: 2, employeeId: null, role: StoreSubAccountRole.finance },
        ]),
        updateMany: jest.fn().mockResolvedValue(undefined),
        createMany: jest.fn().mockResolvedValue(undefined),
      },
    };
    const revoke = jest.fn().mockResolvedValue([]);

    await syncSubAccountSlotsToQuota({
      tx: tx as never,
      storeId: 37,
      previousQuota: 1,
      quota: 3,
      revokeEmployeeLoginAccounts: revoke,
    });

    expect(tx.storeSubAccount.updateMany).toHaveBeenCalledWith({
      where: { storeId: 37, slotIndex: { in: [2] } },
      data: {
        status: StoreSubAccountStatus.active,
        canAccessHome: true,
        canUseHandover: false,
      },
    });
    expect(tx.storeSubAccount.createMany).toHaveBeenCalledWith({
      data: [
        {
          storeId: 37,
          slotIndex: 3,
          role: StoreSubAccountRole.cashier,
          status: StoreSubAccountStatus.active,
          isAssigned: false,
          canAccessHome: true,
          canUseHandover: true,
        },
      ],
    });
  });
});
