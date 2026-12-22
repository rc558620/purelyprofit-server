import { Money, toTimestampMs } from '../../commerce/commerce.utils';
import { sumSelfOrderDeductionMoney } from './space-session-settlement-system-item.shared';
import { parseAssignmentsJson } from '../commission/commission.utils';
import { parseSpacePackageSpecsSnapshot } from './space-session-package.shared';
import {
  isSpacePackagePolicyValue,
  type SpacePackagePolicyValue,
} from '../../marketing/marketing-space-package.constants';
import {
  buildSpacePackageFeeDescription,
  resolveSpacePackagePolicyLabel,
} from '../../../purely-club/shared/club-space-package.utils';
import type {
  SpaceSessionItemResponseDto,
  SpaceSessionPackageItemResponseDto,
  SpaceSessionPackageResponseDto,
  SpaceSessionRenewRecordResponseDto,
  SpaceSessionResponseDto,
} from './dto/space-session.dto';
import type {
  SpaceSessionItemRecord,
  SpaceSessionItemRow,
  SpaceSessionPackageItemRow,
  SpaceSessionRecord,
  SpaceSessionRenewRecord,
  SpaceSessionRenewRecordRow,
} from './space-sessions.types';
import type {
  SpaceCustomerPaymentMethodValue,
  SpaceSettlementChannelValue,
  SpaceSettlementStatusValue,
  SpaceTimeFeeModeValue,
} from './dto/space-session.constants';

/** 会话套餐字段 → 响应摘要（无套餐字段时返回 null） */
const mapSessionPackage = (
  session: SpaceSessionRecord,
  canViewCommission: boolean,
): SpaceSessionPackageResponseDto | null => {
  if (session.voucherOrderId == null || !session.packageSpacePolicy) {
    return null;
  }
  const policy: SpacePackagePolicyValue = isSpacePackagePolicyValue(
    session.packageSpacePolicy,
  )
    ? session.packageSpacePolicy
    : 'no_fee';
  const items = [...(session.packageItems ?? [])]
    .sort(
      (left, right) => left.sortOrder - right.sortOrder || left.id - right.id,
    )
    .map(
      (
        row: SpaceSessionPackageItemRow,
      ): SpaceSessionPackageItemResponseDto => ({
        id: String(row.id),
        voucherOrderSpaceLineId: row.voucherOrderSpaceLineId,
        kind: row.kind === 'service' ? 'service' : 'goods',
        ...(row.productId !== null ? { productId: String(row.productId) } : {}),
        productName: row.productNameSnapshot,
        ...(row.unitSnapshot ? { unit: row.unitSnapshot } : {}),
        ...(() => {
          const specs = parseSpacePackageSpecsSnapshot(row.specsSnapshot);
          if (specs.length === 0) return {};
          return {
            specs: specs.map((spec) => ({
              specOptionId: String(spec.specOptionId),
              ...(spec.specGroupNameSnapshot
                ? { groupName: spec.specGroupNameSnapshot }
                : {}),
              name: spec.specOptionNameSnapshot,
              extraPriceFen: spec.extraPriceFen,
              sortOrder: spec.sortOrder,
            })),
            specNames: specs.map((spec) => spec.specOptionNameSnapshot),
          };
        })(),
        totalQuantity: row.totalQuantity,
        unitPriceFen: row.unitPriceFen,
        lineAmountFen: row.unitPriceFen * row.totalQuantity,
        ...(row.serviceMinutes !== null
          ? { serviceMinutes: row.serviceMinutes }
          : {}),
        ...(canViewCommission && row.commissionServiceId !== null
          ? { commissionServiceId: row.commissionServiceId }
          : {}),
        ...(canViewCommission && row.commissionServiceNameSnapshot
          ? { commissionServiceName: row.commissionServiceNameSnapshot }
          : {}),
        ...(row.assignments && row.assignments.length > 0
          ? {
              assignments: [...row.assignments]
                .sort((left, right) => left.technicianId - right.technicianId)
                .map((assignment) => ({
                  technicianId: assignment.technicianId,
                  technicianName: assignment.technicianNameSnapshot ?? '',
                  times: assignment.times,
                })),
            }
          : {}),
      }),
    );
  return {
    voucherOrderId: String(session.voucherOrderId),
    packageName: session.packageNameSnapshot ?? '',
    spacePolicy: policy,
    spacePolicyLabel: resolveSpacePackagePolicyLabel(policy),
    feeDescription: buildSpacePackageFeeDescription({
      spacePolicy: policy,
      includedMinutes: session.packageIncludedMinutes,
      hourlyRateFen: session.packageHourlyRateFen,
    }),
    ...(session.packageIncludedMinutes != null
      ? { includedMinutes: session.packageIncludedMinutes }
      : {}),
    ...(session.packageHourlyRateFen != null
      ? { hourlyRateFen: session.packageHourlyRateFen }
      : {}),
    paidAmountFen: session.packagePaidAmountFen ?? 0,
    items,
  };
};

/**
 * Step 8.1: 从 space_session_items 行类型映射为业务记录
 * 替代旧版 parseSpaceSessionItems(JSON)
 */
export const mapSessionItemRows = (
  rows: SpaceSessionItemRow[] | undefined | null,
): SpaceSessionItemRecord[] =>
  (rows ?? [])
    .sort((a, b) => a.sortOrder - b.sortOrder)
    .map((row) => {
      const salePriceYuan = Money.fromDbCents(row.salePrice).toOutputYuan();
      const quantity = row.quantity;
      const specNames = parseSpecNames(row.specNames);
      return {
        productId: row.productId,
        productName: row.productName,
        categoryName: row.categoryName,
        // DB 存储为分（Int），转为元
        salePrice: salePriceYuan,
        profit: Money.fromDbCents(row.profit).toOutputYuan(),
        quantity,
        // 行合计金额 = salePrice × quantity，全程 Money 运算
        lineTotal: Money.fromDbCents(row.salePrice)
          .multiply(quantity)
          .toOutputYuan(),
        // 行来源（自助下单等）：结算层据此识别已在线支付商品并生成抵扣行
        sourceType: row.sourceType ?? null,
        // 行来源支付渠道（balance/wechat）：明细展示已在线支付方式
        sourceChannel: row.sourceChannel ?? null,
        sourceOrderNo: row.sourceOrderNo ?? null,
        sourceOrderItemId: row.sourceOrderItemId ?? null,
        // 规格维度：无规格时不下发字段，保持旧版响应结构
        ...(row.specSignature ? { specSignature: row.specSignature } : {}),
        ...(specNames ? { specNames } : {}),
        // 行创建时间：明细 / 结账展示「下单时间」（自助下单 / 手动点单）
        createdAt: toTimestampMs(row.createdAt),
      };
    });

/** 规格名快照 JSON → string[]；非数组或空数组视为无规格 */
const parseSpecNames = (value: unknown): string[] | null => {
  if (!Array.isArray(value)) return null;
  const names = value.filter(
    (item): item is string => typeof item === 'string',
  );
  return names.length > 0 ? names : null;
};

/**
 * Step 8.1: 从 space_session_renew_records 行类型映射为业务记录
 * 替代旧版 parseSpaceSessionRenewRecords(JSON)
 */
export const mapRenewRecordRows = (
  rows: SpaceSessionRenewRecordRow[] | undefined | null,
): SpaceSessionRenewRecord[] =>
  (rows ?? []).map((row) => ({
    id: row.recordId, // 业务 ID 暴露给前端
    // DB 存储为分（Int），转为元
    amount: Money.fromDbCents(row.amount).toOutputYuan(),
    addedMinutes: row.addedMinutes,
    paymentMethod: row.paymentMethod,
    ...(row.grouponCode !== null ? { grouponCode: row.grouponCode } : {}),
    ...(row.grouponPlatform !== null
      ? { grouponPlatform: row.grouponPlatform }
      : {}),
    ...(row.voucherFaceAmount != null
      ? {
          voucherFaceAmount: Money.fromDbCents(
            row.voucherFaceAmount,
          ).toOutputYuan(),
        }
      : {}),
    ...(row.note !== null ? { note: row.note } : {}),
    renewedAt: Number(row.renewedAt),
  }));

/** 会话响应映射选项：按调用方权限决定是否下发提成金额。 */
export interface SpaceSessionMapOptions {
  /** 调用方是否持有 commission:view；false 时裁掉 commissionAssignments[].commission。 */
  canViewCommission?: boolean;
}

export const toSpaceSessionResponse = (
  session: SpaceSessionRecord,
  options: SpaceSessionMapOptions = {},
): SpaceSessionResponseDto => {
  const canViewCommission = options.canViewCommission ?? true;
  const items = mapSessionItemRows(session.sessionItems);
  const renewRecords = mapRenewRecordRows(session.sessionRenewRecords);
  const sessionPackage = mapSessionPackage(session, canViewCommission);

  return {
    id: String(session.id),
    spaceId: String(session.spaceId),
    spaceName: session.space.name,
    spaceType: session.space.type.name,
    ...(session.guestName ? { guestName: session.guestName } : {}),
    ...(session.guestPhone ? { guestPhone: session.guestPhone } : {}),
    ...(session.guestCount !== null ? { guestCount: session.guestCount } : {}),
    startTime: toTimestampMs(session.startTime),
    ...(session.endTime ? { endTime: toTimestampMs(session.endTime) } : {}),
    billingMode: session.billingMode,
    ...(session.hourlyRate !== null
      ? { hourlyRate: Money.fromDbCents(session.hourlyRate).toOutputYuan() }
      : {}),
    ...(session.timeCost !== null
      ? { timeCost: Money.fromDbCents(session.timeCost).toOutputYuan() }
      : {}),
    ...(session.countdownMinutes !== null
      ? { countdownMinutes: session.countdownMinutes }
      : {}),
    ...(session.autoCheckout !== null
      ? { autoCheckout: session.autoCheckout }
      : {}),
    ...(session.prepaidPaymentMethod
      ? { prepaidPaymentMethod: session.prepaidPaymentMethod }
      : {}),
    ...(session.prepaidCustomerPaymentMethod
      ? {
          prepaidCustomerPaymentMethod:
            session.prepaidCustomerPaymentMethod as SpaceCustomerPaymentMethodValue,
        }
      : {}),
    ...(session.prepaidSettlementChannel
      ? {
          prepaidSettlementChannel:
            session.prepaidSettlementChannel as SpaceSettlementChannelValue,
        }
      : {}),
    ...(session.prepaidGrouponCode
      ? { prepaidGrouponCode: session.prepaidGrouponCode }
      : {}),
    ...(session.prepaidGrouponPlatform
      ? { prepaidGrouponPlatform: session.prepaidGrouponPlatform }
      : {}),
    ...(session.prepaidVoucherCode
      ? { prepaidVoucherCode: session.prepaidVoucherCode }
      : {}),
    ...(session.prepaidVoucherPlatform
      ? { prepaidVoucherPlatform: session.prepaidVoucherPlatform }
      : {}),
    ...(session.prepaidNote ? { prepaidNote: session.prepaidNote } : {}),
    ...(session.prepaidAmount !== null
      ? {
          prepaidAmount: Money.fromDbCents(
            session.prepaidAmount,
          ).toOutputYuan(),
        }
      : {}),
    ...(session.prepaidVoucherFaceAmount !== null
      ? {
          prepaidVoucherFaceAmount: Money.fromDbCents(
            session.prepaidVoucherFaceAmount,
          ).toOutputYuan(),
        }
      : {}),
    // ① 修复：平台结算字段输出映射
    ...(session.settlementStatus
      ? {
          settlementStatus:
            session.settlementStatus as SpaceSettlementStatusValue,
        }
      : {}),
    ...(session.platformReceivable != null
      ? {
          platformReceivable: Money.fromDbCents(
            session.platformReceivable,
          ).toOutputYuan(),
        }
      : {}),
    ...(session.platformSettledAmount != null
      ? {
          platformSettledAmount: Money.fromDbCents(
            session.platformSettledAmount,
          ).toOutputYuan(),
        }
      : {}),
    ...(session.platformFee != null
      ? {
          platformFee: Money.fromDbCents(session.platformFee).toOutputYuan(),
        }
      : {}),
    // ⑤ 修复：台位费口径审计字段
    ...(session.timeFeeMode
      ? { timeFeeMode: session.timeFeeMode as SpaceTimeFeeModeValue }
      : {}),
    items: items.map((item): SpaceSessionItemResponseDto => ({ ...item })),
    // DB 存储为分（Int），转为元
    itemsCost: Money.fromDbCents(session.itemsCost).toOutputYuan(),
    // 自助下单已支付商品抵扣（元）：与结账预览共用同一结算口径，前端只读展示
    selfOrderDeduction: sumSelfOrderDeductionMoney(items).toOutputYuan(),
    renewRecords: renewRecords.map(
      (record): SpaceSessionRenewRecordResponseDto => ({ ...record }),
    ),
    // 服务人员提成分配：DB JSON 金额为分，转为元输出
    // 无 commission:view 的身份只返回分配关系，不下发金额
    ...(session.commissionAssignments
      ? {
          commissionAssignments: parseAssignmentsJson(
            session.commissionAssignments,
          ).map((assignment) => ({
            technicianId: assignment.technicianId,
            technicianName: assignment.technicianName,
            serviceIds: assignment.serviceIds,
            serviceNames: assignment.serviceNames,
            ...(assignment.serviceQuantities &&
            assignment.serviceQuantities.length > 0
              ? { serviceQuantities: assignment.serviceQuantities }
              : {}),
            ...(canViewCommission
              ? {
                  commission: Money.fromDbCents(
                    assignment.commission,
                  ).toOutputYuan(),
                }
              : {}),
          })),
        }
      : {}),
    ...(sessionPackage
      ? {
          packageKind: 'space_fixed' as const,
          voucherOrderId: String(session.voucherOrderId),
          package: sessionPackage,
        }
      : {}),
    status: session.status,
    ...(session.saleOrderId !== null
      ? { orderId: String(session.saleOrderId) }
      : {}),
    createdAt: toTimestampMs(session.createdAt),
  };
};

/**
 * 裁掉会话响应中的提成金额（用于共享缓存命中后的按权限输出）。
 * 返回新对象，避免改动缓存里的原始数据。
 */
export const maskSpaceSessionCommission = (
  response: SpaceSessionResponseDto,
): SpaceSessionResponseDto => {
  if (!response.commissionAssignments && !response.package) {
    return response;
  }
  const maskedPackage = response.package
    ? {
        ...response.package,
        items: response.package.items.map((item) => {
          const maskedItem = { ...item };
          delete maskedItem.commissionServiceId;
          delete maskedItem.commissionServiceName;
          return maskedItem;
        }),
      }
    : undefined;
  return {
    ...response,
    ...(maskedPackage ? { package: maskedPackage } : {}),
    ...(response.commissionAssignments
      ? {
          commissionAssignments: response.commissionAssignments.map(
            (assignment) => ({
              technicianId: assignment.technicianId,
              technicianName: assignment.technicianName,
              serviceIds: assignment.serviceIds,
              serviceNames: assignment.serviceNames,
              ...(assignment.serviceQuantities
                ? { serviceQuantities: assignment.serviceQuantities }
                : {}),
            }),
          ),
        }
      : {}),
  };
};
