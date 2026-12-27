import { Logger } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { formatShanghaiYearMonth } from '../../../shared/shanghai-time.utils';
import {
  parseAssignmentsJson,
  parseOverridesJson,
} from '../commission/commission.utils';
import type { CommissionAssignmentRecord } from '../commission/commission.types';
import type {
  CommissionCoreService,
  CommissionServicesMap,
} from '../commission/commission-core.service';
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

/** 合并 SQL 读出的完整套餐履约行：同时满足提成来源与前端 packageItems 快照（assignments 恒为数组） */
export type LoadedPackageItemRow =
  import('./space-sessions.types').SpaceSessionPackageItemRow &
    PackageCommissionItemSource;

/** 合并查询读出的提成服务配置行（只需组装 servicesMap 的字段） */
export interface CommissionServiceConfigRow {
  id: number;
  name: string;
  defaultCommission: number;
  enabled: boolean;
  sortOrder?: number;
  overrides: Prisma.JsonValue;
  deletedAt: unknown;
}

/** 与 CommissionCoreService.buildServicesMap 同一映射口径（纯内存，供合并 SQL 已读出的配置行复用） */
export function buildCommissionServicesMapFromRows(
  services: CommissionServiceConfigRow[],
): CommissionServicesMap {
  const defaultByServiceId = new Map<number, number>();
  const overridesByServiceId = new Map<number, Map<number, number>>();
  const nameByServiceId = new Map<number, string>();
  const openableServiceIds = new Set<number>();
  for (const service of services) {
    defaultByServiceId.set(service.id, service.defaultCommission);
    nameByServiceId.set(service.id, service.name);
    if (service.enabled && service.deletedAt === null) {
      openableServiceIds.add(service.id);
    }
    const overrideMap = new Map<number, number>();
    for (const override of parseOverridesJson(service.overrides)) {
      overrideMap.set(override.technicianId, override.commission);
    }
    overridesByServiceId.set(service.id, overrideMap);
  }
  return {
    defaultByServiceId,
    overridesByServiceId,
    nameByServiceId,
    openableServiceIds,
  };
}

export interface RecomputeCommissionsOptions {
  packageItems?: PackageCommissionItemSource[];
  isPackageSession?: boolean;
  /** 已由合并 SQL 读出的门店提成配置映射；缺省时回退原 buildServicesMap 查询 */
  servicesMap?: CommissionServicesMap;
}

interface ResolveCommissionAssignmentsInput {
  commissionCoreService: CommissionCoreService;
  transaction: Prisma.TransactionClient;
  params: SettleSpaceSessionParams;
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
  options: RecomputeCommissionsOptions = {},
): Promise<CommissionAssignmentRecord[] | undefined> {
  const isPackageSession =
    options.isPackageSession ?? params.session.voucherOrderId != null;
  const finalAssignments = isPackageSession
    ? await buildPackageCommissionAssignments({
        commissionCoreService,
        transaction,
        storeId: params.session.storeId,
        sessionId: params.session.id,
        packageItems: options.packageItems ?? [],
        servicesMap: options.servicesMap,
      })
    : await buildOrdinaryCommissionAssignments({
        commissionCoreService,
        transaction,
        params,
        servicesMap: options.servicesMap,
      });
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

interface ResolveMapInput {
  commissionCoreService: CommissionCoreService;
  transaction: Prisma.TransactionClient;
  storeId: number;
  servicesMap?: CommissionServicesMap;
}

const resolveServicesMap = (
  input: ResolveMapInput,
): Promise<CommissionServicesMap> =>
  input.servicesMap
    ? Promise.resolve(input.servicesMap)
    : input.commissionCoreService.buildServicesMap(
        input.transaction,
        input.storeId,
      );

async function buildOrdinaryCommissionAssignments(
  input: ResolveCommissionAssignmentsInput & {
    servicesMap?: CommissionServicesMap;
  },
): Promise<CommissionAssignmentRecord[]> {
  const { commissionCoreService, transaction, params, servicesMap } = input;
  const rawAssignments = parseAssignmentsJson(
    params.session.commissionAssignments,
  );
  if (rawAssignments.length === 0) {
    return [];
  }

  const resolvedMap =
    servicesMap ??
    (await commissionCoreService.buildServicesMap(
      transaction,
      params.session.storeId,
    ));
  return commissionCoreService.recomputeAssignments(
    resolvedMap,
    rawAssignments,
  );
}

interface PackageCommissionAssignmentsInput {
  commissionCoreService: CommissionCoreService;
  transaction: Prisma.TransactionClient;
  storeId: number;
  sessionId: number;
  packageItems: PackageCommissionItemSource[];
  servicesMap?: CommissionServicesMap;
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
  input: PackageCommissionAssignmentsInput,
): Promise<CommissionAssignmentRecord[]> {
  const { packageItems, commissionCoreService } = input;
  const eligibleItems = packageItems.filter(
    (item) =>
      item.kind === 'service' &&
      item.commissionServiceId != null &&
      item.assignments.length > 0,
  );
  if (eligibleItems.length === 0) {
    return [];
  }

  const servicesMap = await resolveServicesMap({
    commissionCoreService: input.commissionCoreService,
    transaction: input.transaction,
    storeId: input.storeId,
    servicesMap: input.servicesMap,
  });
  const byTechnician = new Map<number, TechnicianCommissionAggregate>();

  for (const item of eligibleItems) {
    const serviceId = item.commissionServiceId as number;
    if (!servicesMap.openableServiceIds.has(serviceId)) {
      commissionLogger.warn(
        `套餐关联提成服务已停用或已删除，本次不计提 sessionId=${input.sessionId} serviceId=${serviceId} itemId=${item.id}`,
      );
      continue;
    }
    const serviceName =
      servicesMap.nameByServiceId.get(serviceId) ??
      item.commissionServiceNameSnapshot ??
      item.productNameSnapshot;
    accumulateItemAssignments({
      item,
      serviceId,
      serviceName,
      servicesMap,
      commissionCoreService,
      byTechnician,
    });
  }

  return toSortedCommissionRecords(byTechnician);
}

const toSortedCommissionRecords = (
  byTechnician: Map<number, TechnicianCommissionAggregate>,
): CommissionAssignmentRecord[] =>
  Array.from(byTechnician.entries())
    .sort(([left], [right]) => left - right)
    .map(([technicianId, aggregate]): CommissionAssignmentRecord => {
      const services = Array.from(aggregate.services.entries()).sort(
        ([left], [right]) => left - right,
      );
      const serviceCommissions = services.map(([, value]) => value.commission);
      return {
        technicianId,
        technicianName: aggregate.technicianName,
        serviceIds: services.map(([serviceId]) => serviceId),
        serviceNames: services.map(([, value]) => value.serviceName),
        serviceCommissions,
        serviceQuantities: services.map(([, value]) => value.quantity),
        commission: serviceCommissions.reduce((sum, value) => sum + value, 0),
      };
    });

interface AccumulateItemInput {
  item: PackageCommissionItemSource;
  serviceId: number;
  serviceName: string;
  servicesMap: CommissionServicesMap;
  commissionCoreService: CommissionCoreService;
  byTechnician: Map<number, TechnicianCommissionAggregate>;
}

/** 单行套餐服务行的技师分配累加（保持原金额与次数累计顺序完全一致） */
const accumulateItemAssignments = (input: AccumulateItemInput): void => {
  const { item, serviceId, serviceName, servicesMap } = input;
  for (const assignment of item.assignments) {
    if (!Number.isSafeInteger(assignment.times) || assignment.times <= 0) {
      continue;
    }
    const unitCommission = input.commissionCoreService.resolveServiceCommission(
      servicesMap,
      serviceId,
      assignment.technicianId,
    );
    const aggregate = input.byTechnician.get(assignment.technicianId) ?? {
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
    input.byTechnician.set(assignment.technicianId, aggregate);
  }
};
