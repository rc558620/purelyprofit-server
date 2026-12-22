// 空间套餐开台/读券共享纯逻辑：计费锁定、凭证版本、请求哈希、库存聚合、技师分配校验
// 不依赖数据库，便于单测覆盖边界并供读券、开台、幂等复用。
import { createHash } from 'node:crypto';
import {
  SPACE_SESSION_PACKAGE_ERROR_CODE,
  SPACE_SESSION_PACKAGE_MESSAGES,
  spaceSessionPackageError,
} from './space-session-package.errors';
import { BadRequestException } from '@nestjs/common';

const isPositiveInt = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0;

const packageError = (
  code: (typeof SPACE_SESSION_PACKAGE_ERROR_CODE)[keyof typeof SPACE_SESSION_PACKAGE_ERROR_CODE],
  message: string,
): BadRequestException =>
  new BadRequestException(spaceSessionPackageError(code, message));

/** 购券冻结的空间套餐行最小读模型 */
export interface SpacePackageFrozenLine {
  id: number;
  kind: string;
  productId: number | null;
  productNameSnapshot: string;
  unitSnapshot: string | null;
  categoryNameSnapshot: string | null;
  imageUrlSnapshot: string | null;
  specSignature?: string;
  quantityPerPack: number;
  purchaseQuantity: number;
  totalQuantity: number;
  basePriceFen?: number;
  specExtraAmountFen?: number;
  unitOriginalPriceFen: number;
  unitCostFen: number | null;
  lineOriginalAmountFen: number;
  serviceMinutes: number | null;
  commissionServiceId: number | null;
  commissionServiceNameSnapshot: string | null;
  sortOrder: number;
  specs?: Array<{
    specOptionId: number;
    specGroupNameSnapshot: string | null;
    specOptionNameSnapshot: string;
    extraPriceFen: number;
    sortOrder: number;
  }>;
}

/** 会话履约行冻结规格快照项 */
export interface SpacePackageSpecSnapshot {
  specOptionId: number;
  specGroupNameSnapshot: string | null;
  specOptionNameSnapshot: string;
  extraPriceFen: number;
  sortOrder: number;
}

/** 安全解析会话履约行 JSON 规格快照（旧数据/非法结构返回空数组） */
export const parseSpacePackageSpecsSnapshot = (
  value: unknown,
): SpacePackageSpecSnapshot[] => {
  if (!Array.isArray(value)) return [];
  const result: SpacePackageSpecSnapshot[] = [];
  for (const raw of value) {
    if (!raw || typeof raw !== 'object') continue;
    const item = raw as Record<string, unknown>;
    const specOptionId = Number(item.specOptionId);
    const optionName =
      typeof item.specOptionNameSnapshot === 'string'
        ? item.specOptionNameSnapshot
        : '';
    if (!Number.isInteger(specOptionId) || specOptionId < 1 || !optionName) {
      continue;
    }
    result.push({
      specOptionId,
      specGroupNameSnapshot:
        typeof item.specGroupNameSnapshot === 'string'
          ? item.specGroupNameSnapshot
          : null,
      specOptionNameSnapshot: optionName,
      extraPriceFen: Number.isInteger(item.extraPriceFen)
        ? (item.extraPriceFen as number)
        : 0,
      sortOrder: Number.isInteger(item.sortOrder)
        ? (item.sortOrder as number)
        : result.length,
    });
  }
  return result.sort((left, right) => left.sortOrder - right.sortOrder);
};

/** 冻结的适用空间类型 */
export interface SpacePackageFrozenSpaceType {
  spaceTypeId: number;
  spaceTypeNameSnapshot: string;
}

/** 开台提交的套餐服务人员分配输入 */
export interface SpacePackageAssignmentInput {
  lineId: number;
  technicianId: number;
  times: number;
}

/** 规范化后的分配行（按履约行分组） */
export interface SpacePackageAssignmentGroup {
  lineId: number;
  assignments: Array<{ technicianId: number; times: number }>;
}

export { resolveSpacePackagePolicyBilling } from './space-session-package-policy.shared';
export type { SpacePackageLockedBilling } from './space-session-package-policy.shared';

/** 校验冻结明细行是否完整（至少 1 行、类型/数量/金额自洽） */
export const assertSpacePackageFrozenLinesValid = (
  lines: ReadonlyArray<SpacePackageFrozenLine>,
): void => {
  if (lines.length === 0) {
    throw packageError(
      SPACE_SESSION_PACKAGE_ERROR_CODE.RULE_SNAPSHOT_INVALID,
      SPACE_SESSION_PACKAGE_MESSAGES.SNAPSHOT_INVALID,
    );
  }
  for (const line of lines) {
    if (line.kind !== 'goods' && line.kind !== 'service') {
      throw packageError(
        SPACE_SESSION_PACKAGE_ERROR_CODE.RULE_SNAPSHOT_INVALID,
        SPACE_SESSION_PACKAGE_MESSAGES.SNAPSHOT_INVALID,
      );
    }
    if (line.kind === 'goods' && line.productId === null) {
      throw packageError(
        SPACE_SESSION_PACKAGE_ERROR_CODE.RULE_SNAPSHOT_INVALID,
        SPACE_SESSION_PACKAGE_MESSAGES.SNAPSHOT_INVALID,
      );
    }
    if (line.kind === 'service' && line.productId !== null) {
      throw packageError(
        SPACE_SESSION_PACKAGE_ERROR_CODE.RULE_SNAPSHOT_INVALID,
        SPACE_SESSION_PACKAGE_MESSAGES.SNAPSHOT_INVALID,
      );
    }
    if (
      !isPositiveInt(line.quantityPerPack) ||
      !isPositiveInt(line.purchaseQuantity) ||
      !isPositiveInt(line.totalQuantity) ||
      line.totalQuantity !== line.quantityPerPack * line.purchaseQuantity ||
      !Number.isSafeInteger(line.unitOriginalPriceFen) ||
      !Number.isSafeInteger(line.lineOriginalAmountFen) ||
      line.lineOriginalAmountFen !==
        line.unitOriginalPriceFen * line.totalQuantity
    ) {
      throw packageError(
        SPACE_SESSION_PACKAGE_ERROR_CODE.RULE_SNAPSHOT_INVALID,
        SPACE_SESSION_PACKAGE_MESSAGES.SNAPSHOT_INVALID,
      );
    }
  }
};

/** 开台凭证版本：绑定门店、券单、套餐版本与目标空间，后端可无状态重算校验 */
export interface SpacePackageOpenQuoteBindInput {
  storeId: number;
  voucherOrderId: number;
  packageVersionId: number | null;
  packageVersion: number | null;
  spaceId: number;
}

export const buildSpacePackageOpenQuoteVersion = (
  input: SpacePackageOpenQuoteBindInput,
): string => {
  const versionBind = input.packageVersionId ?? input.packageVersion ?? 0;
  const raw = `spq1:${input.storeId}:${input.voucherOrderId}:${versionBind}:${input.spaceId}`;
  return `spq1_${createHash('sha256').update(raw).digest('hex').slice(0, 32)}`;
};

/** 按商品聚合套餐实物需求（同商品多行合并，按 productId 升序稳定排序） */
export interface SpacePackageGoodsRequirement {
  productId: number;
  productName: string;
  requiredQuantity: number;
}

export const collectSpacePackageGoodsRequirements = (
  lines: ReadonlyArray<SpacePackageFrozenLine>,
): SpacePackageGoodsRequirement[] => {
  const map = new Map<number, SpacePackageGoodsRequirement>();
  for (const line of lines) {
    if (line.kind !== 'goods' || line.productId === null) {
      continue;
    }
    const requiredQuantity = line.quantityPerPack * line.purchaseQuantity;
    if (!isPositiveInt(requiredQuantity)) {
      throw packageError(
        SPACE_SESSION_PACKAGE_ERROR_CODE.RULE_SNAPSHOT_INVALID,
        SPACE_SESSION_PACKAGE_MESSAGES.SNAPSHOT_INVALID,
      );
    }
    const existing = map.get(line.productId);
    if (existing) {
      existing.requiredQuantity += requiredQuantity;
    } else {
      map.set(line.productId, {
        productId: line.productId,
        productName: line.productNameSnapshot,
        requiredQuantity,
      });
    }
  }
  return Array.from(map.values()).sort(
    (left, right) => left.productId - right.productId,
  );
};

/** 校验服务分配：只允许服务行、同履约行同技师一次、次数为正整数且合计不超过购买次数 */
export const validateSpacePackageAssignments = (
  lines: ReadonlyArray<SpacePackageFrozenLine>,
  inputs: ReadonlyArray<SpacePackageAssignmentInput> | undefined,
): SpacePackageAssignmentGroup[] => {
  if (!inputs || inputs.length === 0) {
    return [];
  }
  const lineMap = new Map(lines.map((line) => [line.id, line]));
  const grouped = new Map<
    number,
    Map<number, { technicianId: number; times: number }>
  >();
  for (const input of inputs) {
    const line = lineMap.get(input.lineId);
    if (!line || line.kind !== 'service') {
      throw packageError(
        SPACE_SESSION_PACKAGE_ERROR_CODE.RULE_ASSIGNMENT_INVALID,
        '服务人员分配对应的套餐服务项目不存在',
      );
    }
    if (!isPositiveInt(input.technicianId) || !isPositiveInt(input.times)) {
      throw packageError(
        SPACE_SESSION_PACKAGE_ERROR_CODE.RULE_ASSIGNMENT_INVALID,
        '服务人员分配次数必须是大于 0 的整数',
      );
    }
    const techMap = grouped.get(line.id) ?? new Map();
    if (techMap.has(input.technicianId)) {
      throw packageError(
        SPACE_SESSION_PACKAGE_ERROR_CODE.RULE_ASSIGNMENT_INVALID,
        `服务项目「${line.productNameSnapshot}」同一服务人员不能重复分配`,
      );
    }
    techMap.set(input.technicianId, {
      technicianId: input.technicianId,
      times: input.times,
    });
    grouped.set(line.id, techMap);
  }

  const result: SpacePackageAssignmentGroup[] = [];
  for (const line of lines) {
    const techMap = grouped.get(line.id);
    if (!techMap) continue;
    const assignments = Array.from(techMap.values()).sort(
      (left, right) => left.technicianId - right.technicianId,
    );
    const totalTimes = assignments.reduce((sum, item) => sum + item.times, 0);
    if (totalTimes > line.totalQuantity) {
      throw packageError(
        SPACE_SESSION_PACKAGE_ERROR_CODE.RULE_ASSIGNMENT_INVALID,
        `服务项目「${line.productNameSnapshot}」分配次数合计 ${totalTimes} 超过购买次数 ${line.totalQuantity}`,
      );
    }
    result.push({ lineId: line.id, assignments });
  }
  return result.sort((left, right) => left.lineId - right.lineId);
};

/** 开台幂等请求哈希：固定字段顺序 + 分配排序，保证同键同参稳定复现 */
export interface SpacePackageOpenHashSource {
  spaceId: number;
  idempotencyKey?: string;
  voucherOrderId?: number;
  openQuoteVersion?: string;
  guestName?: string;
  guestPhone?: string;
  guestCount?: number;
  customerId?: number;
  activeCardId?: number;
  reservationId?: number;
  billingMode: string;
  hourlyRate?: number;
  countdownMinutes?: number;
  autoCheckout?: boolean;
  prepaidPaymentMethod?: string;
  prepaidCustomerPaymentMethod?: string;
  prepaidSettlementChannel?: string;
  prepaidGrouponCode?: string;
  prepaidGrouponPlatform?: string;
  prepaidVoucherCode?: string;
  prepaidVoucherPlatform?: string;
  prepaidNote?: string;
  prepaidAmount?: number;
  prepaidVoucherFaceAmount?: number;
  commissionAssignments?: ReadonlyArray<{
    technicianId: number;
    serviceIds: number[];
    commission?: number;
  }>;
  packageServiceAssignments?: ReadonlyArray<SpacePackageAssignmentInput>;
}

export const buildSpacePackageOpenRequestHash = (
  source: SpacePackageOpenHashSource,
): string => {
  const packageAssignments = [...(source.packageServiceAssignments ?? [])].sort(
    (left, right) =>
      left.lineId - right.lineId ||
      left.technicianId - right.technicianId ||
      left.times - right.times,
  );
  const commissionAssignments = [...(source.commissionAssignments ?? [])]
    .map((assignment) => ({
      technicianId: assignment.technicianId,
      serviceIds: [...assignment.serviceIds].sort((a, b) => a - b),
      ...(assignment.commission !== undefined
        ? { commission: assignment.commission }
        : {}),
    }))
    .sort(
      (left, right) =>
        left.technicianId - right.technicianId ||
        left.serviceIds.join(',').localeCompare(right.serviceIds.join(',')),
    );
  const canonical = {
    spaceId: source.spaceId,
    idempotencyKey: source.idempotencyKey ?? null,
    voucherOrderId: source.voucherOrderId ?? null,
    openQuoteVersion: source.openQuoteVersion ?? null,
    guestName: source.guestName ?? null,
    guestPhone: source.guestPhone ?? null,
    guestCount: source.guestCount ?? null,
    customerId: source.customerId ?? null,
    activeCardId: source.activeCardId ?? null,
    reservationId: source.reservationId ?? null,
    billingMode: source.billingMode,
    hourlyRate: source.hourlyRate ?? null,
    countdownMinutes: source.countdownMinutes ?? null,
    autoCheckout: source.autoCheckout ?? null,
    prepaidPaymentMethod: source.prepaidPaymentMethod ?? null,
    prepaidCustomerPaymentMethod: source.prepaidCustomerPaymentMethod ?? null,
    prepaidSettlementChannel: source.prepaidSettlementChannel ?? null,
    prepaidGrouponCode: source.prepaidGrouponCode ?? null,
    prepaidGrouponPlatform: source.prepaidGrouponPlatform ?? null,
    prepaidVoucherCode: source.prepaidVoucherCode ?? null,
    prepaidVoucherPlatform: source.prepaidVoucherPlatform ?? null,
    prepaidNote: source.prepaidNote ?? null,
    prepaidAmount: source.prepaidAmount ?? null,
    prepaidVoucherFaceAmount: source.prepaidVoucherFaceAmount ?? null,
    commissionAssignments,
    packageServiceAssignments: packageAssignments,
  };
  return createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
};

/** 套餐开台扣库存流水备注（关联券单号与会话，人读可追溯；结账回填走 relatedSpaceSessionId） */
export const buildSpacePackageInventoryNote = (params: {
  voucherOrderId: number;
  orderNo: string;
  sessionId: number;
}): string =>
  `空间套餐开台核销（券单#${params.voucherOrderId}/${params.orderNo}，会话#${params.sessionId}）`;
