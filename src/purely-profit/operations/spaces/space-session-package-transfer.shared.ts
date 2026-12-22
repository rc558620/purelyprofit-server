// 空间套餐换台适用范围：冻结的适用空间类型（空 = 本店全部），目标空间类型必须命中
import {
  SPACE_SESSION_PACKAGE_ERROR_CODE,
  SPACE_SESSION_PACKAGE_MESSAGES,
  spaceSessionPackageBadRequest,
} from './space-session-package.errors';

/** 从券单冻结快照提取适用空间类型 ID；非套餐会话返回 null（不限制） */
export const extractPackageAllowedSpaceTypeIds = (
  order: { spacePackageSpaceTypes: Array<{ spaceTypeId: number }> } | null,
  voucherOrderId: number | null | undefined,
): number[] | null => {
  if (voucherOrderId == null) {
    return null;
  }
  if (!order) {
    throw spaceSessionPackageBadRequest(
      SPACE_SESSION_PACKAGE_ERROR_CODE.RESOURCE_NOT_FOUND,
      SPACE_SESSION_PACKAGE_MESSAGES.ORDER_NOT_FOUND,
    );
  }
  return order.spacePackageSpaceTypes.map((item) => item.spaceTypeId);
};

/** 校验目标空间类型仍在套餐适用范围内（限制类型被删除也不能退化为全部可用） */
export const assertPackageTargetSpaceAllowed = (params: {
  allowedTypeIds: number[] | null;
  targetTypeId: number;
}): void => {
  if (!params.allowedTypeIds || params.allowedTypeIds.length === 0) {
    return;
  }
  if (!params.allowedTypeIds.includes(params.targetTypeId)) {
    throw spaceSessionPackageBadRequest(
      SPACE_SESSION_PACKAGE_ERROR_CODE.RULE_SPACE_NOT_APPLICABLE,
      SPACE_SESSION_PACKAGE_MESSAGES.SPACE_NOT_APPLICABLE,
    );
  }
};
