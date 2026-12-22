// 空间套餐履约行（含服务人员分配）标准 include：所有会话读取/写入响应统一复用
import type { Prisma } from '@prisma/client';

const PACKAGE_ITEM_ORDER_BY: Prisma.SpaceSessionPackageItemOrderByWithRelationInput[] =
  [{ sortOrder: 'asc' }, { id: 'asc' }];
const PACKAGE_ASSIGNMENT_ORDER_BY: Prisma.SpaceSessionPackageServiceAssignmentOrderByWithRelationInput[] =
  [{ technicianId: 'asc' }];

export const SPACE_SESSION_PACKAGE_ITEMS_INCLUDE = {
  orderBy: PACKAGE_ITEM_ORDER_BY,
  include: {
    assignments: {
      select: {
        technicianId: true,
        technicianNameSnapshot: true,
        times: true,
      } as const,
      orderBy: PACKAGE_ASSIGNMENT_ORDER_BY,
    },
  },
} satisfies Prisma.SpaceSessionPackageItemFindManyArgs;
