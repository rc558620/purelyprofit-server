// 团购券经办人快照解析：按员工行与门店 owner 判定主账号/店长/收银员角色
import type { PrismaService } from '../../../prisma/prisma.service';
import type { CommerceAccessService } from '../../commerce/commerce-access.service';
import type { AuthenticatedUser } from '../../auth/strategies/jwt.strategy';

/** 团购券经办人快照（商家确认/拒绝与餐饮核销共用） */
export interface VoucherOrderOperatorSnapshot {
  staffId: number | null;
  name: string | null;
  role: 'owner' | 'manager' | 'staff' | null;
}

type VoucherOperatorPrismaClient = Pick<PrismaService, 'staff' | 'store'>;

export const resolveVoucherOperatorRole = (
  user: AuthenticatedUser,
  storeOwnerId: number | null,
  staff: {
    role: string;
    employeeProfile: { subAccounts: { role: string } | null } | null;
  } | null,
): VoucherOrderOperatorSnapshot['role'] => {
  // 当前登录用户即门店 owner → 主账号（store.ownerId 是权威主账号依据）
  if (storeOwnerId === user.id) return 'owner';
  // staff 行自身为 owner（老板员工行）→ 主账号
  if (staff?.role === 'owner') return 'owner';
  // 关联激活子账号角色为 manager → 店长
  if (staff?.employeeProfile?.subAccounts?.role === 'manager') {
    return 'manager';
  }
  // 其余（manager/staff/无子账号关联）→ 收银员默认色
  return 'staff';
};

/**
 * 解析当前操作员姓名与角色快照（职位判定：门店 owner=主账号 → 子账号店长 → 默认收银员）。
 * 与交班管理 resolveOperatorRole 语义对齐，并额外识别「门店 owner 即主账号」：
 * 部分历史门店 staff.role 可能未同步为 owner，但 store.ownerId 始终是权威主账号依据。
 */
export const resolveVoucherOrderOperatorSnapshot = async (
  prisma: VoucherOperatorPrismaClient,
  commerceAccessService: Pick<
    CommerceAccessService,
    'findOperatorStaffIdForStore'
  >,
  user: AuthenticatedUser,
  storeId: number,
): Promise<VoucherOrderOperatorSnapshot> => {
  const staffId = await commerceAccessService.findOperatorStaffIdForStore(
    user,
    storeId,
  );
  if (staffId == null) return { staffId: null, name: null, role: null };

  // 员工行与门店 owner 两处读取互不依赖，并行发出省一次串行往返
  const [staff, store] = await Promise.all([
    prisma.staff.findUnique({
      where: { id: staffId },
      select: {
        name: true,
        role: true,
        employeeProfile: {
          select: {
            subAccounts: {
              select: { role: true },
            },
          },
        },
      },
    }),
    prisma.store.findUnique({
      where: { id: storeId },
      select: { ownerId: true },
    }),
  ]);
  return {
    staffId,
    name: staff?.name ?? null,
    role: resolveVoucherOperatorRole(user, store?.ownerId ?? null, staff),
  };
};
