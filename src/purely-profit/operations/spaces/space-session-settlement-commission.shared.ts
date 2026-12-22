import { Logger } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { formatShanghaiYearMonth } from '../../../shared/shanghai-time.utils';
import { parseAssignmentsJson } from '../commission/commission.utils';
import type { CommissionAssignmentRecord } from '../commission/commission.types';
import type { CommissionCoreService } from '../commission/commission-core.service';
import type { SettleSpaceSessionParams } from './space-session-settlement.types';

const commissionLogger = new Logger('SpaceSessionPackageCommission');

/** 事务内读取的套餐履约行（含服务人员分配）最小形态 */
export interface PackageCommissionItemSource {
  id: number;
  kind: string;
  productNameSnapshot: string;
  commissionServiceId: number | null;
  commissionServiceNameSnapshot: string | null;
  assignments: Array<{
    technicianId: number;
    technicianNameSnapshot: string | null;
    times: number;
  }>;
}

export interface RecomputeCommissionsOptions {
  packageItems?: PackageCommissionItemSource[];
  isPackageSession?: boolean;
}

/**
 * 结账时按配置重算会话提成分配（金额为分），生成 settled 提成记录，
 * 返回最终分配快照用于回写会话；无提成分配时返回 undefined。
 *
 * 套餐会话：以「履约行 + 技师 + 次数」为来源，按技师 + 服务维度聚合次数与金额，
 * 不再读取开台手选 commissionAssignments（与普通手选提成互斥，避免重复计提）。
 */
export async function recomputeAndSettleCommissions(
  commissionCoreService: CommissionCoreService,
  transaction: Prisma.TransactionClient,
  params: SettleSpaceSessionParams,
  options?: RecomputeCommissionsOptions,
): Promise<CommissionAssignmentRecord[] | undefined> {
  const isPackageSession =
    options?.isPackageSession ?? params.session.voucherOrderId != null;
  const finalAssignments = isPackageSession
    ? await buildPackageCommissionAssignments(
        commissionCoreService,
        transaction,
        params.session.storeId,
        params.session.id,
        options?.packageItems ?? [],
      )
    : await buildOrdinaryCommissionAssignments(
        commissionCoreService,
        transaction,
        params,
      );
  if (!finalAssignments || finalAssignments.length === 0) {
    return undefined;
  }

  const settledAt = new Date(params.checkoutAt);
  await commissionCoreService.createSettledRecords(transaction, {
    storeId: params.session.storeId,
    sessionId: params.session.id,
    spaceName: params.session.space.name,
    assignments: finalAssignments,
    settledAt,
    month: formatShanghaiYearMonth(settledAt.getTime()),
  });

  return finalAssignments;
}

async function buildOrdinaryCommissionAssignments(
  commissionCoreService: CommissionCoreService,
  transaction: Prisma.TransactionClient,
  params: SettleSpaceSessionParams,
): Promise<CommissionAssignmentRecord[]> {
  const rawAssignments = parseAssignmentsJson(
    params.session.commissionAssignments,
  );
  if (rawAssignments.length === 0) {
    return [];
  }

  const servicesMap = await commissionCoreService.buildServicesMap(
    transaction,
    params.session.storeId,
  );
  return commissionCoreService.recomputeAssignments(
    servicesMap,
    rawAssignments,
  );
}

interface TechnicianServiceAggregate {
  serviceName: string;
  quantity: number;
  commission: number;
}

interface TechnicianCommissionAggregate {
  technicianName: string;
  services: Map<number, TechnicianServiceAggregate>;
}

/**
 * 套餐服务提成：按「履约行 + 人员 + 次数」计算后按「技师 + 服务」聚合：
 * - 同服务多次分配累计次数与金额（显式写入 serviceQuantities），不重复塞 serviceIds；
 * - 未配置/已停用/已删除的提成规则不再计提，但保留履约行与护理项目（仅告警）；
 * - 无关联提成服务或未分配技师不计提，结账仍可正常完成。
 */
async function buildPackageCommissionAssignments(
  commissionCoreService: CommissionCoreService,
  transaction: Prisma.TransactionClient,
  storeId: number,
  sessionId: number,
  packageItems: PackageCommissionItemSource[],
): Promise<CommissionAssignmentRecord[]> {
  const eligibleItems = packageItems.filter(
    (item) =>
      item.kind === 'service' &&
      item.commissionServiceId != null &&
      item.assignments.length > 0,
  );
  if (eligibleItems.length === 0) {
    return [];
  }

  const servicesMap = await commissionCoreService.buildServicesMap(
    transaction,
    storeId,
  );
  const byTechnician = new Map<number, TechnicianCommissionAggregate>();

  for (const item of eligibleItems) {
    const serviceId = item.commissionServiceId as number;
    if (!servicesMap.openableServiceIds.has(serviceId)) {
      commissionLogger.warn(
        `套餐关联提成服务已停用或已删除，本次不计提 sessionId=${sessionId} serviceId=${serviceId} itemId=${item.id}`,
      );
      continue;
    }
    const serviceName =
      servicesMap.nameByServiceId.get(serviceId) ??
      item.commissionServiceNameSnapshot ??
      item.productNameSnapshot;
    for (const assignment of item.assignments) {
      if (!Number.isSafeInteger(assignment.times) || assignment.times <= 0) {
        continue;
      }
      const unitCommission = commissionCoreService.resolveServiceCommission(
        servicesMap,
        serviceId,
        assignment.technicianId,
      );
      const aggregate = byTechnician.get(assignment.technicianId) ?? {
        technicianName: '',
        services: new Map<number, TechnicianServiceAggregate>(),
      };
      if (
        !aggregate.technicianName &&
        assignment.technicianNameSnapshot?.trim()
      ) {
        aggregate.technicianName = assignment.technicianNameSnapshot.trim();
      }
      const serviceAggregate = aggregate.services.get(serviceId) ?? {
        serviceName,
        quantity: 0,
        commission: 0,
      };
      serviceAggregate.quantity += assignment.times;
      serviceAggregate.commission += unitCommission * assignment.times;
      aggregate.services.set(serviceId, serviceAggregate);
      byTechnician.set(assignment.technicianId, aggregate);
    }
  }

  return Array.from(byTechnician.entries())
    .sort(([left], [right]) => left - right)
    .map(([technicianId, aggregate]): CommissionAssignmentRecord => {
      const services = Array.from(aggregate.services.entries()).sort(
        ([left], [right]) => left - right,
      );
      const serviceIds = services.map(([serviceId]) => serviceId);
      const serviceNames = services.map(([, value]) => value.serviceName);
      const serviceCommissions = services.map(([, value]) => value.commission);
      const serviceQuantities = services.map(([, value]) => value.quantity);
      const commission = serviceCommissions.reduce(
        (sum, value) => sum + value,
        0,
      );
      return {
        technicianId,
        technicianName: aggregate.technicianName,
        serviceIds,
        serviceNames,
        serviceCommissions,
        serviceQuantities,
        commission,
      };
    });
}
