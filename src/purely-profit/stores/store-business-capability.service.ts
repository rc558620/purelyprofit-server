import { ForbiddenException, Injectable, Logger } from '@nestjs/common';
import type { StoreBusinessMode } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import type { AuthenticatedUser } from '../auth/strategies/jwt.strategy';

/**
 * 门店业态能力快照。
 * 所有字段都基于门店 businessMode 推导，与角色/权限无关。
 * 最终可访问 = 业态允许 && 原有账号权限允许。
 */
export interface StoreBusinessCapability {
  /** 门店业态 */
  businessMode: 'catering' | 'general';
  /** 是否为餐饮门店 */
  isCateringStore: boolean;
  /** 是否为非餐饮门店 */
  isGeneralStore: boolean;
  /** 是否可使用扫码点餐（仅餐饮） */
  canUseScanOrdering: boolean;
  /** 是否可管理扫码点餐菜单（仅餐饮） */
  canManageScanOrderingMenu: boolean;
  /** 是否可使用空间管理（仅非餐饮） */
  canUseSpaceManagement: boolean;
  /** 是否可使用营销商品上架（餐饮/非餐饮均可，具体商品能力由服务端按业态区分） */
  canUseMarketingProductListing: boolean;
  /** 是否可使用自助下单（仅非餐饮） */
  canUseSelfOrdering: boolean;
  /**
   * 是否可使用会员护理档案。
   *
   * 与业态无关的另一档位：仅注册时选择「SPA/养生/美容」模式的门店为 true。
   * 该模式属于非餐饮业态下的细分类型，因此 `canUseSpaceManagement` 为真不代表本项为真。
   */
  canUseMemberCare: boolean;
}

/**
 * 门店业态统一能力判定服务。
 *
 * 职责：
 * 1. 根据当前认证用户解析所属门店
 * 2. 解析门店 businessMode（优先登录态 membership 快照，缺失回源数据库）
 * 3. 合并业态、角色、权限，统一计算功能能力
 * 4. 提供统一断言方法，避免业务模块重复判断
 *
 * 硬性规则：
 * - 判断依据是门店注册业态，不是当前账号类型
 * - 一个门店的所有账号共享同一业态规则
 * - 原有角色/权限控制仍然保留，与业态规则叠加
 */
@Injectable()
export class StoreBusinessCapabilityService {
  private readonly logger = new Logger(StoreBusinessCapabilityService.name);

  constructor(private readonly prisma: PrismaService) {}

  /**
   * 获取当前用户的门店业态能力快照。
   * 当用户未绑定门店或数据库查询失败时，返回安全默认值（全部为 false）。
   */
  async getCapabilities(
    user: AuthenticatedUser,
  ): Promise<StoreBusinessCapability> {
    const storeId = user.currentMembership?.storeId;

    if (!storeId) {
      return this.buildSafeDefault();
    }

    // 优先复用登录态 membership 携带的门店业态：membership 行解析时已 JOIN
    // stores.business_mode（30s 缓存 + 权限/门店变更主动失效），子账号权限集
    // 本身就按它裁决，与权限解析同源同失效策略。
    // BusinessModeGuard 在每个 @RequireBusinessMode 请求上都会执行一次，
    // 全部回源数据库等于每次请求多付一次 DB 往返。
    // 仅当 membership 未携带业态（异常路径）时才回源，数据库仍是最终事实源。
    // 会员护理档案档位同理：注册时确定、注册后不可切换，故可与业态一起走快照。
    const snapshotBusinessMode = user.currentMembership?.businessMode ?? null;
    const snapshotMemberCareEnabled =
      user.currentMembership?.memberCareEnabled ?? null;

    // 两个档位都命中快照时零查询（常态路径）。
    if (snapshotBusinessMode !== null && snapshotMemberCareEnabled !== null) {
      return this.buildCapabilities(
        snapshotBusinessMode,
        snapshotMemberCareEnabled,
      );
    }

    // 至少一个档位缺失：业态与护理档案档位来自同一行、同一条查询，
    // 必须合并取回——分字段各自回源会跑两次完全相同的 SQL。
    const flags = await this.resolveStoreBusinessFlags(storeId);

    return this.buildCapabilities(
      snapshotBusinessMode ?? flags.businessMode,
      snapshotMemberCareEnabled ?? flags.memberCareEnabled,
    );
  }

  /**
   * 根据 storeId 获取门店业态能力快照。
   */
  async getCapabilitiesByStoreId(
    storeId: number,
  ): Promise<StoreBusinessCapability> {
    const flags = await this.resolveStoreBusinessFlags(storeId);
    return this.buildCapabilities(flags.businessMode, flags.memberCareEnabled);
  }

  /**
   * 断言当前门店为餐饮门店，否则抛出 403。
   */
  async ensureCateringStore(user: AuthenticatedUser): Promise<void> {
    const capabilities = await this.getCapabilities(user);
    if (!capabilities.isCateringStore) {
      throw new ForbiddenException('该功能仅适用于餐饮门店');
    }
  }

  /**
   * 断言当前门店为非餐饮门店，否则抛出 403。
   */
  async ensureGeneralStore(user: AuthenticatedUser): Promise<void> {
    const capabilities = await this.getCapabilities(user);
    if (!capabilities.isGeneralStore) {
      throw new ForbiddenException('该功能仅适用于非餐饮门店');
    }
  }

  /**
   * 断言当前门店可使用扫码点餐，否则抛出 403。
   */
  async ensureScanOrderingAccess(user: AuthenticatedUser): Promise<void> {
    const capabilities = await this.getCapabilities(user);
    if (!capabilities.canUseScanOrdering) {
      throw new ForbiddenException('扫码点餐功能仅适用于餐饮门店');
    }
  }

  /**
   * 断言当前门店可使用空间管理，否则抛出 403。
   */
  async ensureSpaceManagementAccess(user: AuthenticatedUser): Promise<void> {
    const capabilities = await this.getCapabilities(user);
    if (!capabilities.canUseSpaceManagement) {
      throw new ForbiddenException('空间管理功能仅适用于非餐饮门店');
    }
  }

  /**
   * 断言当前门店可使用会员护理档案，否则抛出 403。
   *
   * 会员护理档案仅对注册时选择「SPA/养生/美容」模式的门店开放；
   * 其余门店后端整体不运行该功能（入口隐藏 + 接口拒绝 + 结账不建档）。
   */
  async ensureMemberCareAccess(user: AuthenticatedUser): Promise<void> {
    const capabilities = await this.getCapabilities(user);
    if (!capabilities.canUseMemberCare) {
      throw new ForbiddenException(
        '会员护理档案仅适用于「SPA/养生/美容」模式的门店',
      );
    }
  }

  /**
   * 断言当前门店可使用营销商品上架，否则抛出 403。
   */
  async ensureMarketingProductListingAccess(
    user: AuthenticatedUser,
  ): Promise<void> {
    const capabilities = await this.getCapabilities(user);
    if (!capabilities.canUseMarketingProductListing) {
      throw new ForbiddenException('当前门店业态暂不支持营销商品上架');
    }
  }

  /**
   * 从数据库读取门店业态 + 会员护理档案档位（回源路径，一次查询取全）。
   * 数据库是最终事实源；查询失败或门店不存在时返回 null 走安全默认值。
   */
  private async resolveStoreBusinessFlags(storeId: number): Promise<{
    businessMode: StoreBusinessMode | null;
    memberCareEnabled: boolean | null;
  }> {
    try {
      const store = await this.prisma.store.findUnique({
        where: { id: storeId },
        select: { businessMode: true, memberCareEnabled: true },
      });

      if (!store) {
        this.logger.warn(`门店 ${storeId} 不存在，业态能力回退到安全默认值`);
        return { businessMode: null, memberCareEnabled: null };
      }

      return {
        businessMode: store.businessMode,
        memberCareEnabled: store.memberCareEnabled,
      };
    } catch (error: unknown) {
      this.logger.error(
        `读取门店 ${storeId} 业态失败，回退到安全默认值: ${error instanceof Error ? error.message : String(error)}`,
      );
      return { businessMode: null, memberCareEnabled: null };
    }
  }

  /**
   * 根据业态与门店档位构建能力快照。
   * 未知状态（null）时所有受限制功能全部为 false（最小权限原则）。
   */
  private buildCapabilities(
    businessMode: StoreBusinessMode | null,
    memberCareEnabled: boolean | null,
  ): StoreBusinessCapability {
    // 数据库查询失败或门店不存在时，所有受业态限制的能力全部返回 false
    const isBusinessModeKnown = businessMode !== null;
    const isCatering = businessMode === 'catering';
    const isGeneral = isBusinessModeKnown && !isCatering;

    return {
      businessMode: businessMode ?? 'general',
      isCateringStore: isCatering,
      isGeneralStore: isGeneral,
      canUseScanOrdering: isCatering,
      canManageScanOrderingMenu: isCatering,
      canUseSpaceManagement: isGeneral,
      canUseMarketingProductListing: isBusinessModeKnown,
      // 自助下单面向非餐饮业态（空间场景）
      canUseSelfOrdering: isGeneral,
      // 会员护理档案：仅注册时选择「SPA/养生/美容」模式的门店可用
      canUseMemberCare: isGeneral && memberCareEnabled === true,
    };
  }

  /**
   * 安全默认值：能力未知时，所有功能全部不开放（最小权限原则）。
   */
  private buildSafeDefault(): StoreBusinessCapability {
    return {
      businessMode: 'general',
      isCateringStore: false,
      isGeneralStore: false,
      canUseScanOrdering: false,
      canManageScanOrderingMenu: false,
      canUseSpaceManagement: false,
      canUseMarketingProductListing: false,
      canUseSelfOrdering: false,
      canUseMemberCare: false,
    };
  }
}
