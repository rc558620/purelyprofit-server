// 空间会话-纯利宝团购券读取服务：商家输入券码读取顾客信息与券面金额（开台回填数据源）；
// 空间套餐券从券单冻结快照回填锁定计费与凭证，不复用普通券的现售模板计费推导。
import { BadRequestException, Injectable } from '@nestjs/common';
import { PrismaService } from '../../../prisma/prisma.service';
import { CommerceAccessService } from '../../commerce/commerce-access.service';
import { resolveClubGuestDisplayName } from '../../auth/auth.utils';
import type { AuthenticatedUser } from '../../auth/strategies/jwt.strategy';
import { resolveVoucherOrderPackageKind } from '../../../purely-club/voucher-orders/club-voucher-order-space-package.helper';
import {
  SPACE_PACKAGE_ORDER_INCLUDE,
  resolveSpacePackageOrderBilling,
} from './space-session-package-order.shared';
import {
  SPACE_SESSION_PACKAGE_ERROR_CODE,
  SPACE_SESSION_PACKAGE_MESSAGES,
  spaceSessionPackageError,
} from './space-session-package.errors';
import {
  assertVoucherReadable,
  type ReadVoucherResult,
} from './space-session-voucher.shared';
import { buildSpacePackageReadParts } from './space-session-voucher-read-package.helper';

@Injectable()
export class SpaceSessionVoucherReadService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly commerceAccessService: CommerceAccessService,
  ) {}

  /**
   * 读取纯利宝团购券：校验门店权限 + 券可读性，返回开台表单回填所需信息。
   * used-已开台的券抛出"该团购券已使用"。
   *
   * 门店口径：以【当前登录会员的门店作用域】为准，不接受前端传入的 storeId。
   * 前端 storeInfo 是持久化缓存，换号/切店后可能残留上一门店 ID；若据此做越权判定，
   * 会把「本店」误判成跨门店 → 403「无权在该门店读取团购券」（券码本身没问题的假失败）。
   * 空间管理页其余数据（空间列表 / 会话 / 预约）同样由服务端按当前会员门店解析，口径保持一致。
   */
  async readVoucher(
    user: AuthenticatedUser,
    voucherCode: string,
    spaceId?: number,
  ): Promise<ReadVoucherResult> {
    const storeId = await this.commerceAccessService.resolveSingleStoreId(
      user,
      undefined,
      'operation-entry:create',
      '无权在该门店读取团购券',
    );

    const order = await assertVoucherReadable(
      this.prisma,
      voucherCode.trim(),
      storeId,
    );
    if (resolveVoucherOrderPackageKind(order) === 'space_fixed') {
      return this.readSpacePackageVoucher(user, order.id, storeId, spaceId);
    }

    // 顾客储值余额与券对应营销产品互不依赖，并行读取省去一次串行往返
    // - 在途余额：读取该顾客在购买门店的储值余额（无顾客档案时按 0 处理）
    // - 开台计费预配置：读取券对应营销产品（仅团购券商品提供，供开台快速回填）
    const [customer, product] = await Promise.all([
      order.customerId !== null
        ? this.prisma.marketingCustomer.findUnique({
            where: { id: order.customerId },
            select: { balance: true },
          })
        : Promise.resolve(null),
      this.prisma.marketingProduct.findUnique({
        where: { id: order.productId },
        select: {
          type: true,
          usage: true,
          packageVersion: true,
          billingMode: true,
          hourlyRate: true,
          countdownMinutes: true,
          countdownPrice: true,
          autoCheckout: true,
        },
      }),
    ]);

    const balanceFen = customer?.balance ?? 0;
    const snapshotBilling =
      order.billingModeSnapshot !== null &&
      order.billingModeSnapshot !== undefined
        ? {
            billingMode: order.billingModeSnapshot,
            hourlyRateFen: order.hourlyRateSnapshot,
            countdownMinutes: order.countdownMinutesSnapshot,
            countdownPriceFen: order.countdownPriceSnapshot,
            autoCheckout: order.autoCheckoutSnapshot === true,
          }
        : undefined;
    const isConvertedSpacePackage =
      product !== null &&
      product.usage === 'space' &&
      (product.packageVersion ?? 0) > 0;
    const fallbackBilling =
      product !== null && product.type === 'voucher' && !isConvertedSpacePackage
        ? {
            billingMode: product.billingMode,
            hourlyRateFen: product.hourlyRate,
            countdownMinutes: product.countdownMinutes,
            countdownPriceFen: product.countdownPrice,
            autoCheckout: product.autoCheckout,
          }
        : undefined;
    const missingHistoricalBilling =
      snapshotBilling === undefined && isConvertedSpacePackage;
    const billing = snapshotBilling ?? fallbackBilling;

    return {
      platform: order.platform,
      voucherCode: order.voucherCode ?? voucherCode.trim(),
      // 历史订单姓名快照可能为空（静默微信注册无昵称）：按快照手机号兜底派生展示名
      guestName: resolveClubGuestDisplayName(order.guestName, order.guestPhone),
      guestPhone: order.guestPhone,
      personCount: order.personCount,
      guestType: order.guestType,
      faceAmountFen: order.paidAmountFen,
      balanceFen,
      productName: order.productName,
      quantity: order.quantity,
      status: order.status,
      packageKind: 'none',
      billing,
      ...(missingHistoricalBilling ? { billingMissing: true } : {}),
    };
  }

  /** 空间套餐券：仅按券单冻结快照回填，快照缺失直接报错不退化普通券 */
  private async readSpacePackageVoucher(
    user: AuthenticatedUser,
    voucherOrderId: number,
    storeId: number,
    spaceId?: number,
  ): Promise<ReadVoucherResult> {
    const snapshot = await this.prisma.clubVoucherOrder.findUnique({
      where: { id: voucherOrderId },
      include: SPACE_PACKAGE_ORDER_INCLUDE,
    });
    if (
      !snapshot ||
      resolveVoucherOrderPackageKind(snapshot) !== 'space_fixed'
    ) {
      throw new BadRequestException(
        spaceSessionPackageError(
          SPACE_SESSION_PACKAGE_ERROR_CODE.RULE_SNAPSHOT_INVALID,
          SPACE_SESSION_PACKAGE_MESSAGES.SNAPSHOT_INVALID,
        ),
      );
    }
    resolveSpacePackageOrderBilling(snapshot);
    const [customer, canViewCommission] = await Promise.all([
      snapshot.customerId !== null
        ? this.prisma.marketingCustomer.findUnique({
            where: { id: snapshot.customerId },
            select: { balance: true },
          })
        : Promise.resolve(null),
      this.commerceAccessService.canAccessStoreWithPermission(
        user,
        storeId,
        'commission:view',
      ),
    ]);
    const parts = await buildSpacePackageReadParts(this.prisma, {
      order: snapshot,
      spaceId,
      canViewCommission,
    });
    return {
      platform: snapshot.platform,
      voucherCode: snapshot.voucherCode ?? '',
      guestName: resolveClubGuestDisplayName(
        snapshot.guestName,
        snapshot.guestPhone,
      ),
      guestPhone: snapshot.guestPhone,
      personCount: snapshot.personCount,
      guestType: snapshot.guestType,
      faceAmountFen: snapshot.paidAmountFen,
      balanceFen: customer?.balance ?? 0,
      productName: snapshot.productName,
      quantity: snapshot.quantity,
      status: snapshot.status,
      packageKind: 'space_fixed',
      voucherOrderId: snapshot.id,
      orderNo: snapshot.orderNo,
      spacePackage: parts.spacePackage,
      openQuoteVersion: parts.openQuoteVersion,
      applicability: parts.applicability,
      feasibility: parts.feasibility,
      billing: parts.billing,
      billingLocked: true,
    };
  }
}
