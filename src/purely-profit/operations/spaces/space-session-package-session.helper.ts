// 空间套餐开台持久化：会话 + 只读履约行 + 人员分配，事务出库与最终核销绑定编排
import { Prisma } from '@prisma/client';
import { applyInventoryDeductionsInTransaction } from '../../goods/inventory/inventory-stock.write';
import { loadInventoryWriteContext } from '../../goods/inventory/inventory-stock.query';
import { bindSpacePackageVoucherOnOpen } from './space-session-package-bind.helper';
import type {
  LockedSpacePackageOpenContext,
  SpacePackageOpenOperator,
} from './space-session-package-open.helper';
import type { SpacePackageOpenSpaceContext } from './space-session-package-open-validation.helper';
import {
  SPACE_SESSION_PACKAGE_ERROR_CODE,
  spaceSessionPackageBadRequest,
} from './space-session-package.errors';
import {
  buildSpacePackageInventoryNote,
  collectSpacePackageGoodsRequirements,
  type SpacePackageFrozenLine,
} from './space-session-package.shared';
import type { BindVoucherResult } from './space-session-voucher.shared';
import type { SpaceSessionPackageItemRow } from './space-sessions.types';

/** 开台可编辑字段（套餐明细/价格/费率由后端从券单快照重建） */
export interface SpacePackageOpenEditableFields {
  guestName?: string;
  guestPhone?: string;
  guestCount?: number;
  customerId?: number;
  reservationId?: number;
}

/** 事务内创建套餐会话 + 只读履约行 + 人员分配 */
export const createSpacePackageOpenSession = async (
  tx: Prisma.TransactionClient,
  params: {
    space: SpacePackageOpenSpaceContext;
    context: LockedSpacePackageOpenContext;
    payload: SpacePackageOpenEditableFields;
    operator: SpacePackageOpenOperator;
  },
): Promise<{
  session: Record<string, unknown> & {
    id: number;
    packageItems: SpaceSessionPackageItemRow[];
  };
  sessionId: number;
}> => {
  const { space, context, payload, operator } = params;
  const { order, policy, billing, lines, assignments } = context;
  const created = await tx.spaceSession.create({
    data: {
      storeId: space.storeId,
      spaceId: space.id,
      reservationId: payload.reservationId ?? null,
      guestName: payload.guestName ?? null,
      guestPhone: payload.guestPhone ?? null,
      guestCount: payload.guestCount ?? null,
      customerId: payload.customerId ?? null,
      activeCardId: null,
      startTime: new Date(),
      billingMode: billing.billingMode,
      hourlyRate: billing.hourlyRateFen,
      countdownMinutes: null,
      autoCheckout: false,
      prepaidPaymentMethod: null,
      prepaidCustomerPaymentMethod: null,
      prepaidSettlementChannel: null,
      prepaidGrouponCode: null,
      prepaidGrouponPlatform: null,
      prepaidVoucherCode: null,
      prepaidVoucherPlatform: null,
      prepaidNote: null,
      prepaidAmount: null,
      prepaidVoucherFaceAmount: null,
      itemsCost: 0,
      openOperatorStaffId: operator.staffId,
      openOperatorNameSnapshot: operator.name,
      status: 'active',
      voucherOrderId: order.id,
      packageSpacePolicy: policy,
      packageIncludedMinutes: billing.packageIncludedMinutes,
      packageHourlyRateFen: billing.hourlyRateFen,
      packagePaidAmountFen: order.paidAmountFen,
      packageCostFen: order.spacePackageCostFen,
      packageNameSnapshot: (order.packageName ?? order.productName).slice(
        0,
        100,
      ),
    },
    include: {
      space: {
        select: { id: true, name: true, type: { select: { name: true } } },
      },
    },
  });

  const assignmentByLine = new Map(
    assignments.map((group) => [group.lineId, group.assignments]),
  );
  const packageItems: SpaceSessionPackageItemRow[] = [];
  for (const line of lines) {
    const lineAssignments = assignmentByLine.get(line.id) ?? [];
    const item = await tx.spaceSessionPackageItem.create({
      data: {
        sessionId: created.id,
        voucherOrderSpaceLineId: line.id,
        kind: line.kind,
        productId: line.productId,
        productNameSnapshot: line.productNameSnapshot,
        unitSnapshot: line.unitSnapshot,
        specSignature: line.specSignature ?? '',
        ...(line.specs && line.specs.length > 0
          ? {
              specsSnapshot: line.specs as unknown as Prisma.InputJsonValue,
            }
          : {}),
        totalQuantity: line.totalQuantity,
        unitPriceFen: line.unitOriginalPriceFen,
        unitCostFen: line.unitCostFen,
        serviceMinutes: line.serviceMinutes,
        commissionServiceId: line.commissionServiceId,
        commissionServiceNameSnapshot: line.commissionServiceNameSnapshot,
        sortOrder: line.sortOrder,
        ...(lineAssignments.length > 0
          ? {
              assignments: {
                create: lineAssignments.map((assignment) => ({
                  technicianId: assignment.technicianId,
                  technicianNameSnapshot: assignment.technicianName,
                  times: assignment.times,
                })),
              },
            }
          : {}),
      },
      include: {
        assignments: {
          select: {
            technicianId: true,
            technicianNameSnapshot: true,
            times: true,
          },
        },
      },
    });
    packageItems.push(item as unknown as SpaceSessionPackageItemRow);
  }

  return {
    session: {
      ...(created as unknown as Record<string, unknown>),
      id: created.id,
      packageItems,
    } as Record<string, unknown> & {
      id: number;
      packageItems: SpaceSessionPackageItemRow[];
    },
    sessionId: created.id,
  };
};

/** 事务内出库 + 最终核销绑定（任一步失败整笔回滚） */
export const deductPackageInventoryAndBind = async (
  tx: Prisma.TransactionClient,
  params: {
    space: SpacePackageOpenSpaceContext;
    context: LockedSpacePackageOpenContext;
    sessionId: number;
    operator: SpacePackageOpenOperator;
  },
): Promise<BindVoucherResult> => {
  const { space, context, sessionId, operator } = params;
  await deductSpacePackageGoodsInventory(tx, {
    storeId: space.storeId,
    lines: context.lines,
    order: context.order,
    sessionId,
    operatorStaffId: operator.staffId,
  });
  return bindSpacePackageVoucherOnOpen(tx, {
    orderId: context.order.id,
    storeId: space.storeId,
    sessionId,
    operator,
  });
};

const deductSpacePackageGoodsInventory = async (
  tx: Prisma.TransactionClient,
  params: {
    storeId: number;
    lines: SpacePackageFrozenLine[];
    order: LockedSpacePackageOpenContext['order'];
    sessionId: number;
    operatorStaffId: number | null;
  },
): Promise<void> => {
  const requirements = collectSpacePackageGoodsRequirements(params.lines);
  if (requirements.length === 0) {
    return;
  }
  const productIds = requirements.map((item) => item.productId);
  const context = await loadInventoryWriteContext(
    tx,
    params.storeId,
    productIds,
    { lockRows: true },
  );
  const activeRows = await tx.product.findMany({
    where: {
      id: { in: productIds },
      storeId: params.storeId,
      deletedAt: null,
    },
    select: { id: true, isActive: true },
  });
  const activeMap = new Map(activeRows.map((row) => [row.id, row.isActive]));
  for (const requirement of requirements) {
    const product = context.products.get(requirement.productId);
    if (!product || activeMap.get(requirement.productId) !== true) {
      throw spaceSessionPackageBadRequest(
        SPACE_SESSION_PACKAGE_ERROR_CODE.RULE_GOODS_UNAVAILABLE,
        `商品【${requirement.productName}】不存在或已停用，无法核销开台`,
      );
    }
    const frozenQty = context.frozenQty.get(requirement.productId) ?? 0;
    const reservedQty = context.reservedQty.get(requirement.productId) ?? 0;
    const availableStock = Math.max(0, product.stock - frozenQty - reservedQty);
    if (availableStock < requirement.requiredQuantity) {
      throw spaceSessionPackageBadRequest(
        SPACE_SESSION_PACKAGE_ERROR_CODE.RULE_STOCK_NOT_ENOUGH,
        `商品【${product.name}】库存不足：需要 ${requirement.requiredQuantity}，当前可用 ${availableStock}`,
      );
    }
  }
  await applyInventoryDeductionsInTransaction({
    transaction: tx,
    storeId: params.storeId,
    items: requirements.map((item) => ({
      productId: item.productId,
      quantity: item.requiredQuantity,
      productName: item.productName,
    })),
    operatorStaffId: params.operatorStaffId,
    adjustType: 'sale',
    note: buildSpacePackageInventoryNote({
      voucherOrderId: params.order.id,
      orderNo: params.order.orderNo,
      sessionId: params.sessionId,
    }),
    relatedSpaceSessionId: params.sessionId,
  });
};
