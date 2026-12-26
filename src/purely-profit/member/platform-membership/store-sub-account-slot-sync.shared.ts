import { StoreSubAccountRole, StoreSubAccountStatus } from '@prisma/client';
import type { Prisma } from '@prisma/client';

interface SyncSubAccountSlotsParams {
  tx: Prisma.TransactionClient;
  storeId: number;
  previousQuota: number;
  quota: number;
  revokeEmployeeLoginAccounts: (
    storeId: number,
    employeeIds: number[],
    tx: Prisma.TransactionClient,
  ) => Promise<number[]>;
}

/**
 * 按额度变化同步子账号槽位。
 *
 * - 只创建缺失槽位；只重新启用「原额度外、本次新纳入」的槽位，
 *   原额度内已有槽位保留机主自定义的启停与首页访问设置；
 * - 额度收缩时关闭超出额度的槽位并吊销已分配员工的登录凭证。
 */
export async function syncSubAccountSlotsToQuota(
  params: SyncSubAccountSlotsParams,
): Promise<void> {
  const { tx, storeId, previousQuota, quota, revokeEmployeeLoginAccounts } =
    params;
  const existingSlots = await tx.storeSubAccount.findMany({
    where: { storeId },
    select: {
      slotIndex: true,
      employeeId: true,
      role: true,
    },
    orderBy: [{ slotIndex: 'asc' }],
  });
  const existingSlotIndexes = new Set(
    existingSlots.map((slot) => slot.slotIndex),
  );

  const slotIndexesToCreate: number[] = [];
  const reopenSlots: { slotIndex: number; role: StoreSubAccountRole }[] = [];
  for (let slotIndex = 1; slotIndex <= quota; slotIndex += 1) {
    if (!existingSlotIndexes.has(slotIndex)) {
      slotIndexesToCreate.push(slotIndex);
    } else if (slotIndex > previousQuota) {
      const existingSlot = existingSlots.find(
        (slot) => slot.slotIndex === slotIndex,
      );
      reopenSlots.push({
        slotIndex,
        role: existingSlot?.role ?? StoreSubAccountRole.cashier,
      });
    }
  }

  const generalReopenIndexes = reopenSlots
    .filter((slot) => slot.role !== StoreSubAccountRole.finance)
    .map((slot) => slot.slotIndex);
  const financeReopenIndexes = reopenSlots
    .filter((slot) => slot.role === StoreSubAccountRole.finance)
    .map((slot) => slot.slotIndex);

  if (generalReopenIndexes.length > 0) {
    await tx.storeSubAccount.updateMany({
      where: {
        storeId,
        slotIndex: { in: generalReopenIndexes },
      },
      data: {
        status: StoreSubAccountStatus.active,
        canAccessHome: true,
        canUseHandover: true,
      },
    });
  }

  if (financeReopenIndexes.length > 0) {
    // 财务视角永不参与交班，扩容重新启用时也必须保持 false
    await tx.storeSubAccount.updateMany({
      where: {
        storeId,
        slotIndex: { in: financeReopenIndexes },
      },
      data: {
        status: StoreSubAccountStatus.active,
        canAccessHome: true,
        canUseHandover: false,
      },
    });
  }

  if (slotIndexesToCreate.length > 0) {
    await tx.storeSubAccount.createMany({
      data: slotIndexesToCreate.map((slotIndex) => ({
        storeId,
        slotIndex,
        role: StoreSubAccountRole.cashier,
        status: StoreSubAccountStatus.active,
        isAssigned: false,
        canAccessHome: true,
        canUseHandover: true,
      })),
    });
  }

  const slotsToClose = existingSlots.filter((slot) => slot.slotIndex > quota);
  if (slotsToClose.length === 0) {
    return;
  }

  const closedEmployeeIds = [
    ...new Set(
      slotsToClose
        .map((slot) => slot.employeeId)
        .filter((id): id is number => id != null),
    ),
  ];

  await tx.storeSubAccount.updateMany({
    where: {
      storeId,
      slotIndex: { gt: quota },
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

  if (closedEmployeeIds.length > 0) {
    await revokeEmployeeLoginAccounts(storeId, closedEmployeeIds, tx);
  }
}
