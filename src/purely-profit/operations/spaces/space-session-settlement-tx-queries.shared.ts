// 空间结算事务内合并查询：FOR UPDATE 行锁与最新行读取合一、明细/续费/套餐履约/提成配置单条 SQL 合并。
// 所有参数均经 Prisma.sql 参数化；FOR UPDATE 顺序固定为 space_sessions → spaces（与旧版完全一致）。
import type { Prisma } from '@prisma/client';
import { Prisma as PrismaRuntime } from '@prisma/client';
import type {
  SpaceSessionItem,
  SpaceSessionRenewRecord,
  SpaceSessionStatus,
} from '@prisma/client';
import type {
  CommissionServiceConfigRow,
  LoadedPackageItemRow,
} from './space-session-settlement-commission.shared';
import { getReservationStatusRange } from './space-reservations.shared';
import type { SpaceSessionPackageItemRow } from './space-sessions.types';

/** 事务内锁定并读出的最新会话行（结账判定与资产核销的权威字段） */
export interface SettlementLatestSession {
  status: SpaceSessionStatus;
  updatedAt: Date;
  reservationId: number | null;
  guestName: string | null;
  guestPhone: string | null;
  startTime: Date;
  countdownMinutes: number | null;
  spaceId: number;
  customerId: number | null;
  activeCardId: number | null;
  voucherOrderId: number | null;
  packageSpacePolicy: string | null;
  packageIncludedMinutes: number | null;
  packageHourlyRateFen: number | null;
  packagePaidAmountFen: number | null;
  packageCostFen: number | null;
  packageNameSnapshot: string | null;
}

/** 事务内锁定并读出的 space 行快照（含脏房清洁时间与展示名） */
export interface SettlementLatestSpace {
  id: number;
  enableDirtyRoom: boolean;
  name?: string;
  typeName?: string;
  cleanedAt?: Date | null;
}

export interface SettlementSourceBundle {
  txSessionItems: SpaceSessionItem[];
  txRenewRecords: SpaceSessionRenewRecord[];
  txPackageItems: LoadedPackageItemRow[];
  commissionServices: CommissionServiceConfigRow[];
}

/** 结账后空间状态推导的事实输入（单条 SQL 查回后交给 reservationsStateService 判定优先级） */
export interface SpaceBackStatusFacts {
  hasActiveSession: boolean;
  hasPendingReservation: boolean;
  lastSettledEndTime: Date | null;
}

interface RawLatestSessionRow extends Omit<
  SettlementLatestSession,
  'updatedAt' | 'startTime'
> {
  updatedAt: Date | string;
  startTime: Date | string;
}

/** 第 1 把锁：space_sessions FOR UPDATE，并在同一条 SQL 内读出权威字段（替代原 lock + findUnique 两次往返） */
export async function lockAndLoadLatestSession(
  transaction: Prisma.TransactionClient,
  sessionId: number,
): Promise<SettlementLatestSession | null> {
  const rows = await transaction.$queryRaw<RawLatestSessionRow[]>`
    SELECT
      status,
      updated_at AS "updatedAt",
      reservation_id AS "reservationId",
      guest_name AS "guestName",
      guest_phone AS "guestPhone",
      start_time AS "startTime",
      countdown_minutes AS "countdownMinutes",
      space_id AS "spaceId",
      customer_id AS "customerId",
      active_card_id AS "activeCardId",
      voucher_order_id AS "voucherOrderId",
      package_space_policy AS "packageSpacePolicy",
      package_included_minutes AS "packageIncludedMinutes",
      package_hourly_rate_fen AS "packageHourlyRateFen",
      package_paid_amount_fen AS "packagePaidAmountFen",
      package_cost_fen AS "packageCostFen",
      package_name_snapshot AS "packageNameSnapshot"
    FROM space_sessions
    WHERE id = ${sessionId}
    FOR UPDATE
  `;
  const row = rows[0];
  if (!row) return null;
  return {
    ...row,
    updatedAt: new Date(row.updatedAt),
    startTime: new Date(row.startTime),
  };
}

/** 第 2 把锁：spaces FOR UPDATE（FOR UPDATE OF s 保证只锁 spaces、不锁关联的 space_types） */
export async function lockAndLoadLatestSpace(
  transaction: Prisma.TransactionClient,
  spaceId: number,
): Promise<SettlementLatestSpace | null> {
  const rows = await transaction.$queryRaw<
    Array<{
      id: number;
      name: string;
      enableDirtyRoom: boolean;
      cleanedAt: Date | string | null;
      typeName: string | null;
    }>
  >`
    SELECT
      s.id,
      s.name,
      s.enable_dirty_room AS "enableDirtyRoom",
      s.cleaned_at AS "cleanedAt",
      st.name AS "typeName"
    FROM spaces s
    LEFT JOIN space_types st ON st.id = s.type_id
    WHERE s.id = ${spaceId}
    FOR UPDATE OF s
  `;
  const row = rows[0];
  if (!row) return null;
  return {
    id: row.id,
    enableDirtyRoom: row.enableDirtyRoom,
    name: row.name,
    typeName: row.typeName ?? undefined,
    cleanedAt: row.cleanedAt ? new Date(row.cleanedAt) : null,
  };
}

/** 套餐履约行 + 技师分配 JSON 子查询（仅套餐会话执行子查询，普通会话直接空数组） */
const buildPackageItemsJsonSql = (
  sessionId: number,
  isPackageSession: boolean,
) => {
  if (!isPackageSession) {
    return PrismaRuntime.sql`'[]'::jsonb`;
  }
  return PrismaRuntime.sql`(SELECT COALESCE(
    jsonb_agg(to_jsonb(pkg) ORDER BY pkg."sortOrder", pkg.id),
    '[]'::jsonb
  ) FROM (
    SELECT
      pi.id,
      pi.session_id AS "sessionId",
      pi.voucher_order_space_line_id AS "voucherOrderSpaceLineId",
      pi.kind,
      pi.product_id AS "productId",
      pi.product_name_snapshot AS "productNameSnapshot",
      pi.unit_snapshot AS "unitSnapshot",
      pi.spec_signature AS "specSignature",
      pi.specs_snapshot AS "specsSnapshot",
      pi.total_quantity AS "totalQuantity",
      pi.unit_price_fen AS "unitPriceFen",
      pi.unit_cost_fen AS "unitCostFen",
      pi.service_minutes AS "serviceMinutes",
      pi.commission_service_id AS "commissionServiceId",
      pi.commission_service_name_snapshot AS "commissionServiceNameSnapshot",
      pi.sort_order AS "sortOrder",
      (
        SELECT COALESCE(
          jsonb_agg(to_jsonb(a) ORDER BY a."technicianId"),
          '[]'::jsonb
        )
        FROM (
          SELECT
            technician_id AS "technicianId",
            technician_name_snapshot AS "technicianNameSnapshot",
            times
          FROM space_session_package_service_assignments
          WHERE package_item_id = pi.id
        ) a
      ) AS "assignments"
    FROM space_session_package_items pi
    WHERE pi.session_id = ${sessionId}
  ) pkg)`;
};

interface RawSourceBundleRow {
  txSessionItems: Array<
    Omit<SpaceSessionItem, 'createdAt'> & { createdAt: string | Date }
  >;
  txRenewRecords: Array<
    Omit<SpaceSessionRenewRecord, 'createdAt' | 'renewedAt'> & {
      createdAt: string | Date;
      renewedAt: string | number | bigint;
    }
  >;
  txPackageItems: SpaceSessionPackageItemRow[] | null;
  commissionServices: CommissionServiceConfigRow[] | null;
}

/**
 * 单条 SQL 一次读回 sessionItems + renewRecords + packageItems(含 assignments) + commissionServices。
 * 全部是无 FOR UPDATE 的普通读（与旧版一致，不加新行锁、不改变锁顺序），
 * 放在会话/空间锁与状态复核之后，供纯内存权威重建与资产规划使用。
 */
const buildSessionItemsJsonSql = (sessionId: number) => PrismaRuntime.sql`(
  SELECT COALESCE(jsonb_agg(to_jsonb(i) ORDER BY i."sortOrder"), '[]'::jsonb)
  FROM (
    SELECT
      id, session_id AS "sessionId", product_id AS "productId",
      product_name AS "productName", category_name AS "categoryName",
      sale_price AS "salePrice", profit, quantity, sort_order AS "sortOrder",
      source_type AS "sourceType", source_channel AS "sourceChannel",
      source_order_no AS "sourceOrderNo", source_order_item_id AS "sourceOrderItemId",
      spec_signature AS "specSignature", spec_names AS "specNames",
      created_at AS "createdAt"
    FROM space_session_items
    WHERE session_id = ${sessionId}
  ) i
)`;

const buildRenewRecordsJsonSql = (sessionId: number) => PrismaRuntime.sql`(
  SELECT COALESCE(jsonb_agg(to_jsonb(r) ORDER BY r.id), '[]'::jsonb)
  FROM (
    SELECT
      id, session_id AS "sessionId", record_id AS "recordId", amount,
      added_minutes AS "addedMinutes", payment_method AS "paymentMethod",
      groupon_code AS "grouponCode", groupon_platform AS "grouponPlatform",
      voucher_face_amount AS "voucherFaceAmount", note,
      renewed_at AS "renewedAt", created_at AS "createdAt"
    FROM space_session_renew_records
    WHERE session_id = ${sessionId}
  ) r
)`;

const buildCommissionServicesJsonSql = (storeId: number) => PrismaRuntime.sql`(
  SELECT COALESCE(
    jsonb_agg(to_jsonb(c) ORDER BY c.enabled DESC, c."sortOrder" ASC, c.id ASC),
    '[]'::jsonb
  )
  FROM (
    SELECT
      id, name, default_commission AS "defaultCommission", enabled,
      sort_order AS "sortOrder", overrides, deleted_at AS "deletedAt"
    FROM commission_services
    WHERE store_id = ${storeId}
  ) c
)`;

export async function loadSettlementSourceBundle(
  transaction: Prisma.TransactionClient,
  input: { sessionId: number; storeId: number; isPackageSession: boolean },
): Promise<SettlementSourceBundle> {
  const packageItemsSql = buildPackageItemsJsonSql(
    input.sessionId,
    input.isPackageSession,
  );
  const rows = await transaction.$queryRaw<RawSourceBundleRow[]>`
    SELECT
      ${buildSessionItemsJsonSql(input.sessionId)} AS "txSessionItems",
      ${buildRenewRecordsJsonSql(input.sessionId)} AS "txRenewRecords",
      ${packageItemsSql} AS "txPackageItems",
      ${buildCommissionServicesJsonSql(input.storeId)} AS "commissionServices"
  `;
  return mapSourceBundleRow(rows[0]);
}

const mapSourceBundleRow = (
  row: RawSourceBundleRow | undefined,
): SettlementSourceBundle => ({
  txSessionItems: (row?.txSessionItems ?? []).map((item) => ({
    ...item,
    createdAt: new Date(item.createdAt),
  })),
  txRenewRecords: (row?.txRenewRecords ?? []).map((item) => ({
    ...item,
    renewedAt: BigInt(item.renewedAt),
    createdAt: new Date(item.createdAt),
  })),
  txPackageItems: (row?.txPackageItems ?? []).map((item) => ({
    ...item,
    assignments: item.assignments ?? [],
  })),
  commissionServices: row?.commissionServices ?? [],
});

/** 会话回写为 settled 之后调用：1 条 SQL 查回空间回退状态所需的全部事实，不再串行查 2~4 次 */
export async function loadSpaceBackStatusFacts(
  transaction: Prisma.TransactionClient,
  spaceId: number,
): Promise<SpaceBackStatusFacts> {
  const statusRange = getReservationStatusRange();
  const rows = await transaction.$queryRaw<
    Array<{
      hasActiveSession: boolean;
      hasPendingReservation: boolean;
      lastSettledEndTime: Date | string | null;
    }>
  >`
    SELECT
      EXISTS(
        SELECT 1 FROM space_sessions
        WHERE space_id = ${spaceId} AND status = 'active'
      ) AS "hasActiveSession",
      EXISTS(
        SELECT 1 FROM space_reservations
        WHERE space_id = ${spaceId}
          AND status = 'pending'
          AND reserved_at >= ${statusRange.start}
          AND reserved_at <= ${statusRange.end}
      ) AS "hasPendingReservation",
      (
        SELECT end_time FROM space_sessions
        WHERE space_id = ${spaceId} AND status = 'settled' AND end_time IS NOT NULL
        ORDER BY end_time DESC LIMIT 1
      ) AS "lastSettledEndTime"
  `;
  const row = rows[0];
  return {
    hasActiveSession: Boolean(row?.hasActiveSession),
    hasPendingReservation: Boolean(row?.hasPendingReservation),
    lastSettledEndTime: row?.lastSettledEndTime
      ? new Date(row.lastSettledEndTime)
      : null,
  };
}
