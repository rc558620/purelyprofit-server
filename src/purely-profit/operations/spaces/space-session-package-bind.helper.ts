// 空间套餐最终核销绑定：锁券行 → 数据库时钟校验 → statement_timestamp 条件 UPDATE
import { BadRequestException, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type { SpacePackageOpenOperator } from './space-session-package-open.helper';
import {
  SPACE_SESSION_PACKAGE_ERROR_CODE,
  SPACE_SESSION_PACKAGE_MESSAGES,
  spaceSessionPackageBadRequest,
  spaceSessionPackageError,
} from './space-session-package.errors';
import type { BindVoucherResult } from './space-session-voucher.shared';

interface LockedBindRow {
  id: number;
  status: string;
  usage: string;
  storeId: number;
  refundNo: string | null;
  usedSessionId: number | null;
  usedScanOrderId: number | null;
  verifyAt: Date | string | null;
  usedAt: Date | string | null;
  voucherCode: string | null;
  orderNo: string;
}

interface ExpiryClockRow {
  notExpired: boolean;
}

interface BindFailureRow {
  status: string;
  refundNo: string | null;
}

const toDateOrNull = (value: Date | string | null | undefined): Date | null => {
  if (value === null || value === undefined) return null;
  return value instanceof Date ? value : new Date(value);
};

const orderNotFoundError = (): NotFoundException =>
  new NotFoundException(
    spaceSessionPackageError(
      SPACE_SESSION_PACKAGE_ERROR_CODE.RESOURCE_NOT_FOUND,
      SPACE_SESSION_PACKAGE_MESSAGES.ORDER_NOT_FOUND,
    ),
  );

/** 最终核销绑定：影响行数必须为 1；有效期/usedAt 统一使用 statement_timestamp */
export const bindSpacePackageVoucherOnOpen = async (
  tx: Prisma.TransactionClient,
  params: {
    orderId: number;
    storeId: number;
    sessionId: number;
    operator: SpacePackageOpenOperator;
  },
): Promise<BindVoucherResult> => {
  const locked = await tx.$queryRaw<LockedBindRow[]>`
    SELECT id,
           status::text AS status,
           usage::text AS usage,
           store_id AS "storeId",
           refund_no AS "refundNo",
           used_session_id AS "usedSessionId",
           used_scan_order_id AS "usedScanOrderId",
           verify_at AS "verifyAt",
           used_at AS "usedAt",
           voucher_code AS "voucherCode",
           order_no AS "orderNo"
    FROM club_voucher_orders
    WHERE id = ${params.orderId} AND store_id = ${params.storeId}
    FOR UPDATE
  `;
  const row = locked[0];
  if (!row) {
    throw orderNotFoundError();
  }
  assertLockedBindRow(row, params.storeId);
  const clock = await tx.$queryRaw<ExpiryClockRow[]>`
    SELECT (
      expires_at IS NULL
      OR expires_at > (statement_timestamp() AT TIME ZONE 'UTC')
    ) AS "notExpired"
    FROM club_voucher_orders
    WHERE id = ${params.orderId}
  `;
  if (clock[0]?.notExpired !== true) {
    throw spaceSessionPackageBadRequest(
      SPACE_SESSION_PACKAGE_ERROR_CODE.STATUS_EXPIRED,
      SPACE_SESSION_PACKAGE_MESSAGES.EXPIRED,
    );
  }

  const updated = await tx.$queryRaw<Array<{ usedAt: Date | string }>>`
    UPDATE club_voucher_orders
    SET status = 'used',
        used_at = (statement_timestamp() AT TIME ZONE 'UTC'),
        used_store_id = ${params.storeId},
        used_session_id = ${params.sessionId},
        used_by_staff_id = ${params.operator.staffId},
        used_by_staff_name = ${params.operator.name},
        used_by_staff_role = ${params.operator.role},
        updated_at = (statement_timestamp() AT TIME ZONE 'UTC')
    WHERE id = ${params.orderId}
      AND store_id = ${params.storeId}
      AND usage = 'space'
      AND refund_no IS NULL
      AND used_session_id IS NULL
      AND used_scan_order_id IS NULL
      AND (
        (package_version_id IS NOT NULL AND package_version_id > 0)
        OR COALESCE(package_version, 0) > 0
      )
      AND (
        status = 'pending'
        OR (
          status = 'used'
          AND verify_at IS NOT NULL
          AND used_at IS NULL
        )
      )
      AND (
        expires_at IS NULL
        OR expires_at > (statement_timestamp() AT TIME ZONE 'UTC')
      )
    RETURNING used_at AS "usedAt"
  `;
  if (updated.length !== 1) {
    throw await buildSpacePackageBindFailure(tx, params.orderId);
  }
  const usedAt = toDateOrNull(updated[0]?.usedAt) ?? new Date();
  return {
    bound: true,
    orderNo: row.orderNo,
    voucherCode: row.voucherCode ?? undefined,
    usedAt: usedAt.toISOString(),
  };
};

const assertLockedBindRow = (row: LockedBindRow, storeId: number): void => {
  if (row.usage === 'scan_ordering') {
    throw spaceSessionPackageBadRequest(
      SPACE_SESSION_PACKAGE_ERROR_CODE.RULE_SNAPSHOT_INVALID,
      SPACE_SESSION_PACKAGE_MESSAGES.CATERING_SCAN_ONLY,
    );
  }
  if (row.storeId !== storeId || row.usage !== 'space') {
    throw orderNotFoundError();
  }
  if (row.status === 'refunded') {
    throw spaceSessionPackageBadRequest(
      SPACE_SESSION_PACKAGE_ERROR_CODE.STATUS_REFUNDED,
      SPACE_SESSION_PACKAGE_MESSAGES.REFUNDED,
    );
  }
  if (row.refundNo !== null) {
    throw spaceSessionPackageBadRequest(
      SPACE_SESSION_PACKAGE_ERROR_CODE.STATUS_REFUNDING,
      SPACE_SESSION_PACKAGE_MESSAGES.REFUNDING,
    );
  }
  if (row.status === 'expired') {
    throw spaceSessionPackageBadRequest(
      SPACE_SESSION_PACKAGE_ERROR_CODE.STATUS_EXPIRED,
      SPACE_SESSION_PACKAGE_MESSAGES.EXPIRED,
    );
  }
  if (
    row.status === 'used' &&
    (row.usedSessionId !== null ||
      row.usedScanOrderId !== null ||
      row.usedAt !== null ||
      row.verifyAt === null)
  ) {
    throw spaceSessionPackageBadRequest(
      SPACE_SESSION_PACKAGE_ERROR_CODE.STATUS_ALREADY_USED,
      SPACE_SESSION_PACKAGE_MESSAGES.ALREADY_USED,
    );
  }
  if (row.status !== 'pending' && row.status !== 'used') {
    throw orderNotFoundError();
  }
};

const buildSpacePackageBindFailure = async (
  tx: Prisma.TransactionClient,
  orderId: number,
): Promise<BadRequestException> => {
  const latestRows = await tx.$queryRaw<BindFailureRow[]>`
    SELECT status::text AS status, refund_no AS "refundNo"
    FROM club_voucher_orders
    WHERE id = ${orderId}
  `;
  const latest = latestRows[0];
  if (latest?.status === 'refunded') {
    return spaceSessionPackageBadRequest(
      SPACE_SESSION_PACKAGE_ERROR_CODE.STATUS_REFUNDED,
      SPACE_SESSION_PACKAGE_MESSAGES.REFUNDED,
    );
  }
  if (latest?.refundNo !== null && latest?.refundNo !== undefined) {
    return spaceSessionPackageBadRequest(
      SPACE_SESSION_PACKAGE_ERROR_CODE.STATUS_REFUNDING,
      SPACE_SESSION_PACKAGE_MESSAGES.REFUNDING,
    );
  }
  const expiredRows = await tx.$queryRaw<Array<{ expired: boolean }>>`
    SELECT (
      expires_at IS NOT NULL
      AND expires_at <= (statement_timestamp() AT TIME ZONE 'UTC')
    ) AS expired
    FROM club_voucher_orders
    WHERE id = ${orderId}
  `;
  if (expiredRows[0]?.expired === true) {
    return spaceSessionPackageBadRequest(
      SPACE_SESSION_PACKAGE_ERROR_CODE.STATUS_EXPIRED,
      SPACE_SESSION_PACKAGE_MESSAGES.EXPIRED,
    );
  }
  return spaceSessionPackageBadRequest(
    SPACE_SESSION_PACKAGE_ERROR_CODE.STATUS_ALREADY_USED,
    SPACE_SESSION_PACKAGE_MESSAGES.ALREADY_USED,
  );
};
