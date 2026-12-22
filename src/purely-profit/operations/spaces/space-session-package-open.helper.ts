// 空间套餐开台：券单识别、锁行二次校验与技师分配解析（事务内调用）
import { NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { resolveVoucherOrderPackageKind } from '../../../purely-club/voucher-orders/club-voucher-order-space-package.helper';
import {
  SPACE_PACKAGE_ORDER_INCLUDE,
  resolveSpacePackageOrderBilling,
  type SpacePackageOrderRecord,
} from './space-session-package-order.shared';
import {
  assertSpacePackageQuoteVersion,
  assertSpacePackageSpaceApplicable,
  type SpacePackageOpenSpaceContext,
} from './space-session-package-open-validation.helper';
import {
  SPACE_SESSION_PACKAGE_ERROR_CODE,
  SPACE_SESSION_PACKAGE_MESSAGES,
  spaceSessionPackageBadRequest,
  spaceSessionPackageError,
} from './space-session-package.errors';
import {
  validateSpacePackageAssignments,
  type SpacePackageAssignmentGroup,
  type SpacePackageFrozenLine,
  type SpacePackageLockedBilling,
} from './space-session-package.shared';
import type { SpacePackagePolicyValue } from '../../marketing/marketing-space-package.constants';

/** 开台事务内操作员快照 */
export interface SpacePackageOpenOperator {
  staffId: number | null;
  name: string | null;
  role: 'owner' | 'manager' | 'staff' | null;
}

/** 开台请求中与套餐判定相关的标识 */
export interface SpacePackageOpenIdentifyInput {
  voucherOrderId?: number;
  voucherCode?: string;
}

const orderNotFoundError = (): NotFoundException =>
  new NotFoundException(
    spaceSessionPackageError(
      SPACE_SESSION_PACKAGE_ERROR_CODE.RESOURCE_NOT_FOUND,
      SPACE_SESSION_PACKAGE_MESSAGES.ORDER_NOT_FOUND,
    ),
  );

/** 按券单 ID / 券码识别真实券单；仅返回空间套餐券单，普通券/手工券返回 null 走原链路 */
export const resolveSpacePackageOpenOrder = async (
  db: Pick<Prisma.TransactionClient, 'clubVoucherOrder'>,
  storeId: number,
  identify: SpacePackageOpenIdentifyInput,
): Promise<SpacePackageOrderRecord | null> => {
  if (identify.voucherOrderId !== undefined) {
    const order = await db.clubVoucherOrder.findFirst({
      where: { id: identify.voucherOrderId, storeId },
      include: SPACE_PACKAGE_ORDER_INCLUDE,
    });
    if (!order) {
      throw orderNotFoundError();
    }
    if (identify.voucherCode && order.voucherCode !== identify.voucherCode) {
      throw spaceSessionPackageBadRequest(
        SPACE_SESSION_PACKAGE_ERROR_CODE.PARAM_INVALID,
        SPACE_SESSION_PACKAGE_MESSAGES.CODE_MISMATCH,
      );
    }
    if (resolveVoucherOrderPackageKind(order) !== 'space_fixed') {
      throw spaceSessionPackageBadRequest(
        SPACE_SESSION_PACKAGE_ERROR_CODE.PARAM_INVALID,
        SPACE_SESSION_PACKAGE_MESSAGES.NOT_SPACE_PACKAGE,
      );
    }
    return order;
  }
  if (!identify.voucherCode) {
    return null;
  }
  const order = await db.clubVoucherOrder.findFirst({
    where: { voucherCode: identify.voucherCode, storeId },
    include: SPACE_PACKAGE_ORDER_INCLUDE,
  });
  if (!order || resolveVoucherOrderPackageKind(order) !== 'space_fixed') {
    return null;
  }
  return order;
};

/** 开台事务内：锁券行、按数据库时钟校验状态/有效期、重算凭证并返回套餐上下文 */
export interface LockedSpacePackageOpenContext {
  order: SpacePackageOrderRecord;
  policy: SpacePackagePolicyValue;
  billing: SpacePackageLockedBilling;
  lines: SpacePackageFrozenLine[];
  assignments: ResolvedPackageAssignmentGroup[];
}

/** 解析后的分配组（含姓名快照） */
export interface ResolvedPackageAssignmentGroup {
  lineId: number;
  assignments: Array<{
    technicianId: number;
    times: number;
    technicianName: string;
  }>;
}

interface LockedOrderIdRow {
  id: number;
}

interface ExpiryClockRow {
  notExpired: boolean;
}

export const lockAndValidateSpacePackageOrder = async (
  tx: Prisma.TransactionClient,
  params: {
    orderId: number;
    storeId: number;
    space: SpacePackageOpenSpaceContext;
    flags: {
      guestCount?: number;
      openQuoteVersion?: string;
      packageServiceAssignments?: Array<{
        lineId: number;
        technicianId: number;
        times: number;
      }>;
    };
  },
): Promise<LockedSpacePackageOpenContext> => {
  const locked = await tx.$queryRaw<LockedOrderIdRow[]>`
    SELECT id FROM club_voucher_orders
    WHERE id = ${params.orderId} AND store_id = ${params.storeId}
    FOR UPDATE
  `;
  if (locked.length === 0) {
    throw orderNotFoundError();
  }
  const order = await tx.clubVoucherOrder.findUnique({
    where: { id: params.orderId },
    include: SPACE_PACKAGE_ORDER_INCLUDE,
  });
  if (!order || order.storeId !== params.storeId) {
    throw orderNotFoundError();
  }
  assertLatestSpacePackageRowBindable(order);
  await assertLatestSpacePackageExpiry(tx, order.id);
  if (resolveVoucherOrderPackageKind(order) !== 'space_fixed') {
    throw spaceSessionPackageBadRequest(
      SPACE_SESSION_PACKAGE_ERROR_CODE.PARAM_INVALID,
      SPACE_SESSION_PACKAGE_MESSAGES.NOT_SPACE_PACKAGE,
    );
  }
  const { policy, billing, lines } = resolveSpacePackageOrderBilling(order);
  assertSpacePackageSpaceApplicable({
    order,
    space: params.space,
    guestCount: params.flags.guestCount,
    orderPersonCount: order.personCount,
  });
  assertSpacePackageQuoteVersion(
    order,
    params.space.id,
    params.flags.openQuoteVersion,
  );
  const groups = validateSpacePackageAssignments(
    lines,
    params.flags.packageServiceAssignments,
  );
  const assignments = await resolvePackageAssignmentTechnicians(
    tx,
    params.storeId,
    groups,
  );
  return { order, policy, billing, lines, assignments };
};

/** 锁行后按最新券单状态给出准确拒绝原因（有效期与条件更新由最终 UPDATE 再兜底） */
const assertLatestSpacePackageRowBindable = (
  order: SpacePackageOrderRecord,
): void => {
  if (order.usage === 'scan_ordering') {
    throw spaceSessionPackageBadRequest(
      SPACE_SESSION_PACKAGE_ERROR_CODE.RULE_SNAPSHOT_INVALID,
      SPACE_SESSION_PACKAGE_MESSAGES.CATERING_SCAN_ONLY,
    );
  }
  if (order.status === 'refunded') {
    throw spaceSessionPackageBadRequest(
      SPACE_SESSION_PACKAGE_ERROR_CODE.STATUS_REFUNDED,
      SPACE_SESSION_PACKAGE_MESSAGES.REFUNDED,
    );
  }
  if (order.refundNo !== null) {
    throw spaceSessionPackageBadRequest(
      SPACE_SESSION_PACKAGE_ERROR_CODE.STATUS_REFUNDING,
      SPACE_SESSION_PACKAGE_MESSAGES.REFUNDING,
    );
  }
  if (order.status === 'expired') {
    throw spaceSessionPackageBadRequest(
      SPACE_SESSION_PACKAGE_ERROR_CODE.STATUS_EXPIRED,
      SPACE_SESSION_PACKAGE_MESSAGES.EXPIRED,
    );
  }
  if (
    order.status === 'used' &&
    (order.usedSessionId !== null ||
      order.usedScanOrderId !== null ||
      order.usedAt !== null ||
      order.verifyAt === null)
  ) {
    throw spaceSessionPackageBadRequest(
      SPACE_SESSION_PACKAGE_ERROR_CODE.STATUS_ALREADY_USED,
      SPACE_SESSION_PACKAGE_MESSAGES.ALREADY_USED,
    );
  }
  if (order.status !== 'pending' && order.status !== 'used') {
    throw orderNotFoundError();
  }
};

const assertLatestSpacePackageExpiry = async (
  tx: Prisma.TransactionClient,
  orderId: number,
): Promise<void> => {
  const rows = await tx.$queryRaw<ExpiryClockRow[]>`
    SELECT (
      expires_at IS NULL
      OR expires_at > (clock_timestamp() AT TIME ZONE 'UTC')
    ) AS "notExpired"
    FROM club_voucher_orders
    WHERE id = ${orderId}
  `;
  if (rows[0]?.notExpired !== true) {
    throw spaceSessionPackageBadRequest(
      SPACE_SESSION_PACKAGE_ERROR_CODE.STATUS_EXPIRED,
      SPACE_SESSION_PACKAGE_MESSAGES.EXPIRED,
    );
  }
};

/** 校验分配技师为本店在职且参与提成的有效员工，并补齐姓名快照 */
const resolvePackageAssignmentTechnicians = async (
  tx: Prisma.TransactionClient,
  storeId: number,
  groups: readonly SpacePackageAssignmentGroup[],
): Promise<ResolvedPackageAssignmentGroup[]> => {
  const technicianIds = Array.from(
    new Set(
      groups.flatMap((group) =>
        group.assignments.map((assignment) => assignment.technicianId),
      ),
    ),
  );
  if (technicianIds.length === 0) {
    return [];
  }
  const employees = await tx.employee.findMany({
    where: {
      id: { in: technicianIds },
      storeId,
      status: 'active',
      deletedAt: null,
      isTechnician: true,
    },
    select: { id: true, name: true },
  });
  const nameById = new Map(
    employees.map((employee) => [employee.id, employee.name]),
  );
  const missing = technicianIds.filter((id) => !nameById.has(id));
  if (missing.length > 0) {
    throw spaceSessionPackageBadRequest(
      SPACE_SESSION_PACKAGE_ERROR_CODE.RULE_ASSIGNMENT_INVALID,
      '所选技师不存在、已停用或不属于当前门店',
    );
  }
  return groups.map((group) => ({
    lineId: group.lineId,
    assignments: group.assignments.map((assignment) => ({
      technicianId: assignment.technicianId,
      times: assignment.times,
      technicianName: nameById.get(assignment.technicianId) ?? '',
    })),
  }));
};
