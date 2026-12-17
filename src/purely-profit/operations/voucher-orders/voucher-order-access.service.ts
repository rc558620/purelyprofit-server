// 商家端团购券订单访问裁决：按门店真实业态选择权限集并解析门店范围（餐饮扫码券 / 非餐饮空间券隔离）
import { ForbiddenException, Injectable } from '@nestjs/common';
import type { PermissionCode } from '../../access-control/access-control.constants';
import { CommerceAccessService } from '../../commerce/commerce-access.service';
import { StoreBusinessCapabilityService } from '../../stores/store-business-capability.service';
import type { AuthenticatedUser } from '../../auth/strategies/jwt.strategy';

/** 团购券订单访问动作：列表/语音读取只读，确认/拒绝/语音写入属于操作类。 */
export type VoucherOrderAccessAction =
  | 'list'
  | 'voice-read'
  | 'confirm'
  | 'reject'
  | 'voice-write';

/** 解析结果：当前门店 ID + 当前业态对应的券用途（列表与写入均按用途隔离）。 */
export interface VoucherOrderAccessContext {
  storeId: number;
  usage: 'space' | 'scan_ordering';
}

const resolveRequiredPermissions = (
  action: VoucherOrderAccessAction,
  isCateringStore: boolean,
): readonly PermissionCode[] => {
  const isReadAction = action === 'list' || action === 'voice-read';
  if (isReadAction) {
    // 非餐饮沿用空间查看权限；餐饮基于扫码点餐查看权限
    return isCateringStore ? ['scan-ordering:view'] : ['space:view'];
  }
  // 确认/拒绝退款/语音写入：餐饮需同时具备扫码查看与既有操作权限，避免仅查看或仅录单扩大退款权限
  return isCateringStore
    ? ['scan-ordering:view', 'operation-entry:create']
    : ['operation-entry:create'];
};

const resolveForbiddenMessage = (action: VoucherOrderAccessAction): string => {
  switch (action) {
    case 'list':
      return '无权查看该门店团购券订单';
    case 'voice-read':
      return '无权查看团购券订单门店配置';
    case 'voice-write':
      return '无权修改团购券订单门店配置';
    case 'confirm':
      return '无权确认该门店团购券订单';
    case 'reject':
      return '无权拒绝该门店团购券订单';
  }
};

/**
 * 团购券订单门店访问统一入口。
 *
 * 根据门店真实业态（餐饮 catering / 非餐饮 general）选择权限码组合并校验，
 * 返回门店 ID 与对应券用途，供列表过滤、确认、拒绝与语音设置读写复用。
 */
@Injectable()
export class VoucherOrderAccessService {
  constructor(
    private readonly capabilityService: StoreBusinessCapabilityService,
    private readonly commerceAccessService: CommerceAccessService,
  ) {}

  async resolve(
    user: AuthenticatedUser,
    action: VoucherOrderAccessAction,
  ): Promise<VoucherOrderAccessContext> {
    const capabilities = await this.capabilityService.getCapabilities(user);
    if (!capabilities.isCateringStore && !capabilities.isGeneralStore) {
      throw new ForbiddenException('当前门店业态未知，暂不可访问团购券订单');
    }
    const isCateringStore = capabilities.isCateringStore;
    const requiredPermissions = resolveRequiredPermissions(
      action,
      isCateringStore,
    );
    const storeId =
      this.commerceAccessService.resolveSingleStoreIdWithAllPermissions(
        user,
        requiredPermissions,
        resolveForbiddenMessage(action),
        capabilities.businessMode,
      );
    return {
      storeId,
      usage: isCateringStore ? 'scan_ordering' : 'space',
    };
  }
}
