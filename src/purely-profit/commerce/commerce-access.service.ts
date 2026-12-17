import { ForbiddenException, Injectable } from '@nestjs/common';
import { AccessControlService } from '../access-control/access-control.service';
import type { PermissionCode } from '../access-control/access-control.constants';
import type { AuthenticatedUser } from '../auth/strategies/jwt.strategy';

@Injectable()
export class CommerceAccessService {
  constructor(private readonly accessControlService: AccessControlService) {}

  getManageableStoreId(
    user: AuthenticatedUser,
    requiredPermission: PermissionCode,
  ): Promise<number | null> {
    return Promise.resolve(
      this.accessControlService.resolveCurrentStoreIdByPermission(
        user,
        requiredPermission,
      ),
    );
  }

  async resolveViewStoreId(
    user: AuthenticatedUser,
    requestedStoreId: number | undefined,
    requiredPermission: PermissionCode,
    forbiddenMessage: string,
  ): Promise<number | null> {
    const manageableStoreId = await this.getManageableStoreId(
      user,
      requiredPermission,
    );

    if (manageableStoreId === null) {
      if (requestedStoreId !== undefined) {
        throw new ForbiddenException(forbiddenMessage);
      }
      return null;
    }

    if (
      requestedStoreId !== undefined &&
      manageableStoreId !== requestedStoreId
    ) {
      throw new ForbiddenException(forbiddenMessage);
    }

    return requestedStoreId ?? manageableStoreId;
  }

  /**
   * 解析当前登录态所属门店并校验同时具备全部指定权限（AND 语义）。
   *
   * 用于按业态动态决定权限组合的场景（例如餐饮团购订单写操作需同时满足查看与操作权限）。
   */
  resolveSingleStoreIdWithAllPermissions(
    user: AuthenticatedUser,
    requiredPermissions: readonly PermissionCode[],
    forbiddenMessage: string,
    businessMode?: 'catering' | 'general',
  ): number {
    const currentMembership = user.currentMembership;
    if (!currentMembership?.isActive) {
      throw new ForbiddenException(forbiddenMessage);
    }
    const effectivePermissions =
      this.accessControlService.getEffectivePermissions(
        currentMembership,
        businessMode ?? currentMembership.businessMode,
      );
    const allowed = requiredPermissions.every((permission) =>
      this.accessControlService.hasPermission(effectivePermissions, permission),
    );
    if (!allowed) {
      throw new ForbiddenException(forbiddenMessage);
    }
    return currentMembership.storeId;
  }

  async resolveSingleStoreId(
    user: AuthenticatedUser,
    requestedStoreId: number | undefined,
    requiredPermission: PermissionCode,
    forbiddenMessage: string,
  ): Promise<number> {
    const storeId = await this.resolveViewStoreId(
      user,
      requestedStoreId,
      requiredPermission,
      forbiddenMessage,
    );

    if (storeId === null) {
      throw new ForbiddenException(forbiddenMessage);
    }

    return storeId;
  }

  /**
   * 判断当前身份在目标门店上是否持有指定权限。
   * 用于按权限裁剪响应字段（如会话里的提成金额），避免只在前端隐藏而接口仍然下发。
   */
  async canAccessStoreWithPermission(
    user: AuthenticatedUser,
    storeId: number,
    requiredPermission: PermissionCode,
  ): Promise<boolean> {
    return (
      (await this.getManageableStoreId(user, requiredPermission)) === storeId
    );
  }

  async ensureCanAccessStore(
    user: AuthenticatedUser,
    storeId: number,
    requiredPermission: PermissionCode,
    forbiddenMessage: string,
  ): Promise<void> {
    await this.ensureCanAccessStoreWithAnyPermission(
      user,
      storeId,
      [requiredPermission],
      forbiddenMessage,
    );
  }

  async ensureCanAccessStoreWithAnyPermission(
    user: AuthenticatedUser,
    storeId: number,
    requiredPermissions: readonly PermissionCode[],
    forbiddenMessage: string,
  ): Promise<void> {
    const accessibleStoreIds = await Promise.all(
      requiredPermissions.map((permission) =>
        this.getManageableStoreId(user, permission),
      ),
    );
    if (!accessibleStoreIds.includes(storeId)) {
      throw new ForbiddenException(forbiddenMessage);
    }
  }

  findOperatorStaffIdForStore(
    user: AuthenticatedUser,
    storeId: number,
  ): Promise<number | null> {
    return Promise.resolve(
      this.accessControlService.resolveCurrentStaffIdForStore(user, storeId),
    );
  }
}
