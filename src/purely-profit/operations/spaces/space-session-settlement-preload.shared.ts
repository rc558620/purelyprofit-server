// 空间结算主事务外预读：把原本就在普通 Prisma 客户端（非事务连接）上执行的建单目录/员工读取
// 提前到 $transaction 之前并行发出，避免持有 space_sessions / spaces 行锁期间再借池连接查目录。
import type { AuthenticatedUser } from '../../auth/strategies/jwt.strategy';
import type { PrismaService } from '../../../prisma/prisma.service';
import {
  PRELOADED_OPERATOR_STAFF_SELECT,
  type SpaceSettlementSaleOrderPreload,
} from '../sales-record/sales-record-item-preparation.service';
import {
  buildCatalogProductsFindManyArgs,
  extractNumericProductIds,
  mapCatalogProductRows,
} from '../sales-record/sales-record-item-preparation.mapper';
import type { SettleSpaceSessionParams } from './space-session-settlement.types';

/**
 * 预读建单目录与操作员快照（事务外、并行执行）。
 *
 * 资金安全说明：
 * - 空间结账建单固定 skipInventoryValidationAndDeduction=true + preserveCallerPrices=true，
 *   这两处读取只用于商品名/分类/图片快照与员工姓名/角色展示，价格/利润由会话结算权威值覆盖，
 *   不涉及库存扣减或余额变更（库存扣减仍在加单时原子完成，储值扣减仍在事务内条件 updateMany）；
 * - 读取与旧版一样走非事务 this.prisma（READ COMMITTED 之外），并未把 FOR UPDATE 锁内读改成裸 set，
 *   因此不新增 TOCTOU 超卖窗口；事务内若出现预读未覆盖的新商品 ID 会回退原目录查询。
 */
export async function preloadSettlementSaleOrderData(
  prisma: PrismaService,
  user: AuthenticatedUser,
  params: SettleSpaceSessionParams,
): Promise<SpaceSettlementSaleOrderPreload> {
  const candidateItems = [
    ...params.settlement.orderItems,
    ...params.session.sessionItems,
  ];
  const catalogQueriedIds = new Set(extractNumericProductIds(candidateItems));
  const productQuery = buildCatalogProductsFindManyArgs(
    params.session.storeId,
    candidateItems,
  );
  const operatorStaffId = resolveCandidateOperatorStaffId(user, params);

  const [products, staff] = await Promise.all([
    productQuery ? prisma.product.findMany(productQuery) : Promise.resolve([]),
    operatorStaffId !== null
      ? prisma.staff.findUnique({
          where: { id: operatorStaffId },
          select: PRELOADED_OPERATOR_STAFF_SELECT,
        })
      : Promise.resolve(null),
  ]);

  return {
    catalogProductMap: mapCatalogProductRows(products),
    catalogQueriedIds,
    operatorStaffId,
    operatorName: staff?.name ?? null,
    operatorStaff: staff
      ? { role: staff.role, employeeProfile: staff.employeeProfile }
      : null,
  };
}

/** 与 SalesRecordWriteService.resolveOperatorStaffId + AccessControlService 同口径的预读候选 ID */
const resolveCandidateOperatorStaffId = (
  user: AuthenticatedUser,
  params: SettleSpaceSessionParams,
): number | null => {
  if (params.session.autoCheckout || !user.currentMembership) return null;
  const membership = user.currentMembership;
  if (!membership.isActive || membership.storeId !== params.session.storeId) {
    return null;
  }
  return membership.staffId;
};
