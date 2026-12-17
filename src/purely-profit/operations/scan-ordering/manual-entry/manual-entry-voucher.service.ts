// 纯利宝餐饮团购券服务：只读查券（回填数据源）、固定套餐展开与含券权威报价
import { Injectable } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { Money } from '../../../../shared/money.utils';
import { PrismaService } from '../../../../prisma/prisma.service';
import { CommerceAccessService } from '../../../commerce/commerce-access.service';
import { StoreBusinessCapabilityService } from '../../../stores/store-business-capability.service';
import {
  getDisplayPhone,
  maskPhone,
  resolveClubGuestDisplayName,
} from '../../../auth/auth.utils';
import type { AuthenticatedUser } from '../../../auth/strategies/jwt.strategy';
import {
  MANUAL_ENTRY_VOUCHER_ERROR_CODE,
  badVoucherRequest,
  voucherNotFound,
} from './manual-entry-voucher.errors';
import {
  MANUAL_ENTRY_VOUCHER_ORDER_SELECT,
  assertFrozenVoucherPackageFeasible,
  assertManualEntryVoucherItemsMatch,
  buildManualEntryVoucherQuoteVersion,
  buildManualEntryVoucherVersion,
  calculateManualEntryVoucherAmounts,
  expandManualEntryVoucherItems,
  isManualEntryVoucherUserVerified,
  isValidManualEntryVoucherCode,
  normalizeManualEntryVoucherCode,
  toManualEntryVoucherPackageItemResponses,
  toManualEntryVoucherPreviewItems,
  type ManualEntryVoucherExpandedItem,
  type ManualEntryVoucherOrderRecord,
} from './manual-entry-voucher.helper';
import type {
  ReadManualEntryVoucherDto,
  ManualEntryPreviewDto,
} from './dto/manual-entry.dto';
import type {
  ManualEntryPreviewResponse,
  ManualEntryVoucherQuoteResponse,
  ManualEntryVoucherReadResponse,
} from './manual-entry.types';

/** 可读券加载结果：券订单与按购买份数展开的冻结套餐明细 */
interface LoadedManualEntryVoucher {
  order: ManualEntryVoucherOrderRecord;
  items: ManualEntryVoucherExpandedItem[];
}

/** 读券查询客户端（主库或事务内客户端，保证核销重验读到同一事务视图） */
export type ManualEntryVoucherQueryClient = Pick<
  Prisma.TransactionClient,
  'clubVoucherOrder' | 'scanOrderingMenuProduct'
>;

@Injectable()
export class ManualEntryVoucherService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly commerceAccessService: CommerceAccessService,
    private readonly capabilityService: StoreBusinessCapabilityService,
  ) {}

  /** 只读查券：餐饮门店 + 录入权限校验后返回回填所需授权字段、套餐展开明细与券版本（无任何写操作） */
  async readVoucher(
    user: AuthenticatedUser,
    dto: ReadManualEntryVoucherDto,
  ): Promise<ManualEntryVoucherReadResponse> {
    const storeId = await this.resolveStoreId(user);
    const { order, items } = await this.loadReadableVoucher(
      storeId,
      dto.grouponCode,
    );
    const [store, canSeeFullPhone] = await Promise.all([
      this.prisma.store.findUnique({
        where: { id: storeId },
        select: { name: true },
      }),
      this.commerceAccessService.canAccessStoreWithPermission(
        user,
        storeId,
        'members:view',
      ),
    ]);
    return this.toReadResponse(
      order,
      items,
      store?.name ?? '',
      canSeeFullPhone,
    );
  }

  /** 解析录入门店：必须是已确认的餐饮门店且具备录入操作权限 */
  async resolveStoreId(user: AuthenticatedUser): Promise<number> {
    await this.capabilityService.ensureCateringStore(user);
    return this.commerceAccessService.resolveSingleStoreId(
      user,
      undefined,
      'scan-ordering:order-process',
      '无权操作录入订单',
    );
  }

  /** 含券预览：校验渠道组合与明细核对后，按冻结快照自行展开并生成权威报价与报价版本 */
  async previewVoucher(
    storeId: number,
    dto: ManualEntryPreviewDto,
  ): Promise<ManualEntryPreviewResponse> {
    this.assertVoucherPreviewChannel(dto);
    this.assertNoManualVoucherOverrides(dto);
    const rawCode = (dto.grouponCode ?? '').trim();
    if (rawCode === '') {
      throw badVoucherRequest(
        MANUAL_ENTRY_VOUCHER_ERROR_CODE.CODE_FORMAT_INVALID,
        '请输入纯利宝团购券码',
      );
    }
    const { order, items } = await this.loadReadableVoucher(storeId, rawCode);
    assertManualEntryVoucherItemsMatch(dto.items, items);
    const amounts = calculateManualEntryVoucherAmounts(order, items);
    const voucherVersion = buildManualEntryVoucherVersion(order);
    const quoteVersion = buildManualEntryVoucherQuoteVersion({
      storeId,
      order,
      items,
      amounts,
    });
    const voucherQuote: ManualEntryVoucherQuoteResponse = {
      usage: 'scan_ordering',
      voucherCode: order.voucherCode ?? '',
      orderNo: order.orderNo,
      packageName: order.packageName ?? '',
      purchaseQuantity: order.quantity,
      voucherVersion,
      quoteVersion,
      ...amounts,
    };
    return {
      items: toManualEntryVoucherPreviewItems(items),
      itemsTotal: Money.fromDbCents(amounts.itemsTotalFen).toOutputYuan(),
      discountAmount: Money.fromDbCents(
        amounts.discountAmountFen,
      ).toOutputYuan(),
      payableAmount: Money.fromDbCents(
        amounts.inStoreReceivableFen,
      ).toOutputYuan(),
      voucherQuote,
    };
  }

  /** 加载并校验可核销的餐饮套餐券（读券、含券报价与核销重验共用；只读） */
  async loadReadableVoucher(
    storeId: number,
    rawCode: string,
    client: ManualEntryVoucherQueryClient = this.prisma,
  ): Promise<LoadedManualEntryVoucher> {
    const code = normalizeManualEntryVoucherCode(rawCode);
    if (!isValidManualEntryVoucherCode(code)) {
      throw badVoucherRequest(
        MANUAL_ENTRY_VOUCHER_ERROR_CODE.CODE_FORMAT_INVALID,
        '团购券码须为 12 位数字',
      );
    }
    const order = await client.clubVoucherOrder.findFirst({
      where: { voucherCode: code },
      select: MANUAL_ENTRY_VOUCHER_ORDER_SELECT,
    });
    if (!order) {
      throw voucherNotFound('团购券不存在，请核对券码');
    }
    this.assertVoucherUsable(order, storeId);
    const items = this.assertVoucherPackageSnapshot(order);
    await assertFrozenVoucherPackageFeasible(client, storeId, items);
    return { order, items };
  }

  /** 校验券的平台、归属门店、用途与状态（跨店不返回他店任何其他信息） */
  private assertVoucherUsable(
    order: ManualEntryVoucherOrderRecord,
    storeId: number,
  ): void {
    if (order.storeId !== storeId) {
      throw badVoucherRequest(
        MANUAL_ENTRY_VOUCHER_ERROR_CODE.STORE_MISMATCH,
        '该团购券不属于当前门店，无法使用',
      );
    }
    if (order.platform !== 'chunlibao') {
      throw badVoucherRequest(
        MANUAL_ENTRY_VOUCHER_ERROR_CODE.PLATFORM_UNSUPPORTED,
        '该团购券平台不受支持',
      );
    }
    if (order.usage !== 'scan_ordering') {
      throw badVoucherRequest(
        MANUAL_ENTRY_VOUCHER_ERROR_CODE.USAGE_MISMATCH,
        '该团购券不是餐饮点餐套餐券，请到对应场景使用',
      );
    }
    this.assertVoucherStatus(order);
  }

  /** 校验支付与券状态：区分未支付/已退款/退款中/已使用/已过期 */
  private assertVoucherStatus(order: ManualEntryVoucherOrderRecord): void {
    const now = Date.now();
    if (order.status === 'unpaid') {
      throw badVoucherRequest(
        MANUAL_ENTRY_VOUCHER_ERROR_CODE.UNPAID,
        '该团购券尚未支付成功，无法使用',
      );
    }
    if (order.status === 'refunded') {
      throw badVoucherRequest(
        MANUAL_ENTRY_VOUCHER_ERROR_CODE.REFUNDED,
        '该团购券已退款，无法使用',
      );
    }
    if (order.refundNo !== null) {
      throw badVoucherRequest(
        MANUAL_ENTRY_VOUCHER_ERROR_CODE.REFUNDING,
        '该团购券退款处理中，暂时无法使用',
      );
    }
    if (
      order.usedScanOrderId !== null ||
      order.usedSessionId !== null ||
      (order.status === 'used' && !isManualEntryVoucherUserVerified(order))
    ) {
      throw badVoucherRequest(
        MANUAL_ENTRY_VOUCHER_ERROR_CODE.USED,
        '该团购券已使用，无法重复核销',
      );
    }
    if (
      order.status === 'expired' ||
      (order.expiresAt !== null && order.expiresAt.getTime() <= now)
    ) {
      throw badVoucherRequest(
        MANUAL_ENTRY_VOUCHER_ERROR_CODE.EXPIRED,
        '该团购券已过期，无法使用',
      );
    }
    if (
      order.status !== 'pending' &&
      !isManualEntryVoucherUserVerified(order)
    ) {
      throw badVoucherRequest(
        MANUAL_ENTRY_VOUCHER_ERROR_CODE.STATUS_UNAVAILABLE,
        '该团购券当前状态不可使用',
      );
    }
  }

  /** 校验套餐快照完整性并展开明细（历史空间券/缺快照按不可履约拒绝） */
  private assertVoucherPackageSnapshot(
    order: ManualEntryVoucherOrderRecord,
  ): ManualEntryVoucherExpandedItem[] {
    if (
      order.packageVersionId === null ||
      order.packageVersion === null ||
      !order.packageName ||
      order.packageItems.length === 0
    ) {
      throw badVoucherRequest(
        MANUAL_ENTRY_VOUCHER_ERROR_CODE.PACKAGE_MISSING,
        '该团购券套餐信息不完整，无法核销，请联系门店管理员',
      );
    }
    return expandManualEntryVoucherItems(order);
  }

  /** 校验纯利宝预览必须使用组合渠道：堂食/团购到店 + 平台结算 */
  private assertVoucherPreviewChannel(dto: ManualEntryPreviewDto): void {
    if (dto.diningMode !== 'dineIn' || dto.paymentMethod !== 'platform') {
      throw badVoucherRequest(
        MANUAL_ENTRY_VOUCHER_ERROR_CODE.CHANNEL_INVALID,
        '纯利宝团购券仅支持堂食/团购到店并使用平台结算',
      );
    }
  }

  /** 纯利宝券不接受手填券面金额或平台单号覆盖事实 */
  private assertNoManualVoucherOverrides(dto: ManualEntryPreviewDto): void {
    if (dto.voucherAmount !== undefined) {
      throw badVoucherRequest(
        MANUAL_ENTRY_VOUCHER_ERROR_CODE.FIELD_OVERRIDE_NOT_ALLOWED,
        '纯利宝团购券金额由系统自动核算，不能手动填写券面金额',
      );
    }
    if (
      dto.externalOrderNo !== undefined &&
      dto.externalOrderNo.trim() !== ''
    ) {
      throw badVoucherRequest(
        MANUAL_ENTRY_VOUCHER_ERROR_CODE.FIELD_OVERRIDE_NOT_ALLOWED,
        '纯利宝团购券不接受手动填写平台单号',
      );
    }
  }

  /** 组装只读查券响应：手机号按权限决定是否回填完整号码，无权限仅返回脱敏展示值 */
  private toReadResponse(
    order: ManualEntryVoucherOrderRecord,
    items: ManualEntryVoucherExpandedItem[],
    storeName: string,
    canSeeFullPhone: boolean,
  ): ManualEntryVoucherReadResponse {
    const amounts = calculateManualEntryVoucherAmounts(order, items);
    const rawPhone = getDisplayPhone(order.guestPhone ?? '') || null;
    const phoneAccess: 'full' | 'masked' = canSeeFullPhone ? 'full' : 'masked';
    return {
      usage: 'scan_ordering',
      platform: 'chunlibao',
      voucherCode: order.voucherCode ?? '',
      orderNo: order.orderNo,
      status: 'pending',
      voucherVersion: buildManualEntryVoucherVersion(order),
      guestName: resolveClubGuestDisplayName(order.guestName, order.guestPhone),
      guestPhone: canSeeFullPhone ? rawPhone : null,
      guestPhoneMasked:
        rawPhone !== null && rawPhone.length > 0 ? maskPhone(rawPhone) : null,
      phoneAccess,
      personCount: order.personCount,
      remark: order.remark,
      storeName,
      expiresAt: order.expiresAt?.toISOString() ?? null,
      packageVersionId: order.packageVersionId ?? 0,
      packageVersion: order.packageVersion ?? 0,
      packageName: order.packageName ?? '',
      rightsDescription: order.rightsDescription,
      validDaysSnapshot: order.validDaysSnapshot,
      purchaseQuantity: order.quantity,
      packageOriginalAmountFen: amounts.itemsTotalFen,
      packageDiscountAmountFen: amounts.discountAmountFen,
      paidAmountFen: amounts.paidAmountFen,
      inStoreReceivableFen: amounts.inStoreReceivableFen,
      packageItems: toManualEntryVoucherPackageItemResponses(items),
    };
  }
}
