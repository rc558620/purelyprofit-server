// 商家端团购券订单管理服务：当前门店分页列表 / 确认（仅记录不改变状态）/ 拒绝（退款链路 + 广播）
import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import { CommerceAccessService } from '../../commerce/commerce-access.service';
import { VoucherOrderAccessService } from './voucher-order-access.service';
import type { AuthenticatedUser } from '../../auth/strategies/jwt.strategy';
import { ScanOrderingRealtimeService } from '../../../purely-club/scan-ordering/scan-ordering-realtime.service';
import { ClubVoucherOrderRefundService } from '../../../purely-club/voucher-orders/club-voucher-order-refund.service';
import type {
  QueryVoucherOrdersDto,
  VoucherOrderListResponseDto,
} from './dto/voucher-order-management.dto';
import { resolveVoucherOrderOperatorSnapshot } from './voucher-order-operator.helper';
import { buildOverdueVoucherOrderWhere } from '../../../purely-club/voucher-orders/club-voucher-order-expiry.helper';
import {
  buildVoucherOrderCursorWhere,
  buildVoucherOrderListWhere,
  CONFIRMABLE_STATUS,
  encodeVoucherOrderCursor,
  EXPIRE_SCAN_BATCH_SIZE,
  EXPIRE_SCAN_MAX_BATCHES,
  resolveVoucherOrderListPaging,
  toConfirmResult,
  toListItem,
  VOUCHER_ORDER_CONFIRM_SELECT,
  VOUCHER_ORDER_MANAGE_LIST_SELECT,
  VOUCHER_ORDER_MANAGE_ORDER_BY,
} from './voucher-order-management.helper';
import type {
  VoucherOrderConfirmResult,
  VoucherOrderConfirmRow,
  VoucherOrderListPaging,
  VoucherOrderManageListRow,
  VoucherOrderRejectResult,
} from './voucher-order-management.helper';
import {
  needsSpacePackageLineSummary,
  type VoucherOrderSpacePackageLineRow,
} from './voucher-order-space-package.summary';

// 结果类型继续从 service 导出，保持 controller 的既有引用不变
export type {
  VoucherOrderConfirmResult,
  VoucherOrderRejectResult,
} from './voucher-order-management.helper';

@Injectable()
export class VoucherOrdersService {
  private readonly logger = new Logger(VoucherOrdersService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly commerceAccessService: CommerceAccessService,
    private readonly voucherOrderAccessService: VoucherOrderAccessService,
    private readonly realtimeService: ScanOrderingRealtimeService,
    private readonly refundService: ClubVoucherOrderRefundService,
  ) {}

  /** 当前门店团购券订单分页列表（游标优先，offset 兼容；按 createdAt desc, id desc） */
  async listVoucherOrders(
    user: AuthenticatedUser,
    query: QueryVoucherOrdersDto,
  ): Promise<VoucherOrderListResponseDto> {
    const { storeId, usage } = await this.voucherOrderAccessService.resolve(
      user,
      'list',
    );
    // 先把入参校验完再动库：cursor / date 非法时不必白跑一次过期翻转写操作
    const paging = resolveVoucherOrderListPaging(query);
    // 列表与 count 共用同一份筛选（不含游标），保证 total 始终是全量口径；
    // usage 与门店业态绑定，餐饮只看餐饮券、非餐饮只看空间券
    const baseWhere = buildVoucherOrderListWhere(storeId, query, usage);

    // 惰性过期放在查询之前且覆盖整个门店：只翻当前页会让「已过期」Tab 系统性漏单，
    // 并且 count 与结果集状态口径不一致。游标路径不依赖行位置，翻转不会造成跳读。
    await this.expireOverdueStoreOrders(storeId);

    const [rows, total] = await Promise.all([
      this.prisma.clubVoucherOrder.findMany({
        where: paging.cursor
          ? { AND: [baseWhere, buildVoucherOrderCursorWhere(paging.cursor)] }
          : baseWhere,
        orderBy: VOUCHER_ORDER_MANAGE_ORDER_BY,
        // 游标路径不需要 skip：where 已排除游标之前的行；offset 路径保留旧语义
        ...(paging.cursor ? {} : { skip: paging.offset }),
        // 游标路径多取一行做「是否还有下一页」探测，省掉一次额外查询
        take: paging.cursor ? paging.limit + 1 : paging.limit,
        // 字段裁剪 + 商品图（取营销商品当前图，商品被删后为 null，前端占位展示）
        select: VOUCHER_ORDER_MANAGE_LIST_SELECT,
      }),
      this.prisma.clubVoucherOrder.count({ where: baseWhere }),
    ]);
    const packageLinesByOrderId =
      await this.loadSpacePackageLineSummaryMap(rows);
    return this.toListResponse(rows, total, paging, packageLinesByOrderId);
  }

  /** 批量加载空间套餐冻结明细摘要（仅 space_fixed 行；一次查询避免逐行 N+1） */
  private async loadSpacePackageLineSummaryMap(
    rows: VoucherOrderManageListRow[],
  ): Promise<Map<number, VoucherOrderSpacePackageLineRow[]>> {
    const orderIds = rows
      .filter((row) => needsSpacePackageLineSummary(row))
      .map((row) => row.id);
    if (orderIds.length === 0) {
      return new Map();
    }
    const lineRows =
      await this.prisma.clubVoucherOrderSpacePackageLine.findMany({
        where: { voucherOrderId: { in: orderIds } },
        orderBy: [
          { voucherOrderId: 'asc' },
          { sortOrder: 'asc' },
          { id: 'asc' },
        ],
        select: {
          voucherOrderId: true,
          kind: true,
          productNameSnapshot: true,
          unitSnapshot: true,
          quantityPerPack: true,
          purchaseQuantity: true,
          totalQuantity: true,
          serviceMinutes: true,
          specs: {
            orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }],
            select: { specOptionNameSnapshot: true },
          },
        },
      });
    const map = new Map<number, VoucherOrderSpacePackageLineRow[]>();
    for (const line of lineRows) {
      const list = map.get(line.voucherOrderId) ?? [];
      list.push(line);
      map.set(line.voucherOrderId, list);
    }
    return map;
  }

  /**
   * 列表响应组装。
   *
   * 到底判定分两条路径：游标路径靠 `take = limit + 1` 的探测行；offset 路径没有
   * 探测行，只能用 `offset + 已取条数 < total` 推导。两条路径都产出 `nextCursor`，
   * 前端可以逐步从 offset 切到游标而不必等待后端改造。
   */
  private toListResponse(
    rows: VoucherOrderManageListRow[],
    total: number,
    paging: VoucherOrderListPaging,
    packageLinesByOrderId: Map<
      number,
      VoucherOrderSpacePackageLineRow[]
    > = new Map(),
  ): VoucherOrderListResponseDto {
    const hasMore = paging.cursor
      ? rows.length > paging.limit
      : paging.offset + rows.length < total;
    const pageRows = paging.cursor ? rows.slice(0, paging.limit) : rows;
    const lastRow = pageRows.at(-1);
    return {
      items: pageRows.map((row) =>
        toListItem(row, packageLinesByOrderId.get(row.id) ?? []),
      ),
      total,
      hasMore,
      nextCursor: hasMore && lastRow ? encodeVoucherOrderCursor(lastRow) : null,
    };
  }

  /** 确认订单：仅记录 confirmedAt + confirmedByStaffName，订单状态不变（幂等：已确认直接返回） */
  async confirmVoucherOrder(
    user: AuthenticatedUser,
    orderNo: string,
  ): Promise<VoucherOrderConfirmResult> {
    const { storeId, usage } = await this.voucherOrderAccessService.resolve(
      user,
      'confirm',
    );
    const order = await this.prisma.clubVoucherOrder.findFirst({
      where: { orderNo, storeId, usage },
      select: VOUCHER_ORDER_CONFIRM_SELECT,
    });
    if (!order) {
      throw new NotFoundException('团购券订单不存在');
    }
    this.assertPendingStatus(order, '确认');

    // 幂等：已确认过直接返回当前确认信息，不重复写入
    if (order.confirmedAt !== null) {
      return toConfirmResult(order, order.confirmedAt);
    }

    const operatorSnapshot = await resolveVoucherOrderOperatorSnapshot(
      this.prisma,
      this.commerceAccessService,
      user,
      storeId,
    );
    const confirmedAt = new Date();

    // 带前置状态条件的原子更新：并发双击只有一笔能落库，避免裸 read-modify-write；
    // refundNo=null 保证与退款占位互斥（退款中不能再写入确认信息）
    const updated = await this.prisma.clubVoucherOrder.updateMany({
      where: {
        id: order.id,
        storeId,
        usage,
        status: 'pending',
        confirmedAt: null,
        refundNo: null,
      },
      data: {
        confirmedAt,
        confirmedByStaffName: operatorSnapshot.name,
        confirmedByStaffRole: operatorSnapshot.role,
      },
    });
    if (updated.count !== 1) {
      // 被并发抢占：按幂等语义回读最新确认信息，重复提交仍返回成功而非 4xx
      const latest = await this.prisma.clubVoucherOrder.findFirst({
        where: { orderNo, storeId, usage },
        select: VOUCHER_ORDER_CONFIRM_SELECT,
      });
      if (!latest?.confirmedAt) {
        throw new ConflictException('团购券订单确认状态已变更，请刷新后重试');
      }
      return toConfirmResult(latest, latest.confirmedAt);
    }

    this.logger.log(
      `商家确认团购券订单: orderNo=${order.orderNo}, confirmedBy=${operatorSnapshot.name}, 状态保持 pending`,
    );
    // 广播确认事件，供其他商家端打开查看订单页时刷新
    this.realtimeService.publishVoucherOrderConfirmed({
      storeId,
      orderNo: order.orderNo,
      confirmedAt: confirmedAt.toISOString(),
      confirmedByStaffName: operatorSnapshot.name ?? '',
    });

    return {
      orderNo: order.orderNo,
      confirmedAt: confirmedAt.toISOString(),
      confirmedByStaffName: operatorSnapshot.name,
      confirmedByStaffRole: operatorSnapshot.role,
      status: 'pending',
    };
  }

  /** 拒绝订单：仅 pending（已确认也可拒）→ 退款链路 + 记录拒绝信息 + 广播 status_changed(refunded) */
  async rejectVoucherOrder(
    user: AuthenticatedUser,
    orderNo: string,
  ): Promise<VoucherOrderRejectResult> {
    const { storeId, usage } = await this.voucherOrderAccessService.resolve(
      user,
      'reject',
    );
    const operatorSnapshot = await resolveVoucherOrderOperatorSnapshot(
      this.prisma,
      this.commerceAccessService,
      user,
      storeId,
    );
    const rejectedByStaffName = operatorSnapshot.name;

    // 退款占位守卫：顾客已发起退款但渠道还没回终态时，商家「拒绝」会重复走退款链路，
    // 既可能重复出款核对，也会把「用户已退款」误记成商家拒单。
    const rejecting = await this.prisma.clubVoucherOrder.findFirst({
      where: { orderNo, storeId, usage },
      select: { refundNo: true, status: true },
    });
    if (!rejecting) {
      throw new NotFoundException('团购券订单不存在');
    }
    // 已退款订单会永久保留 refund_no（退款终态凭据），不能拿它判定「处理中」：
    // 首次退款成功后响应丢失、商家重试时会被这里误拦成 400，
    // 而下游 rejectVoucherOrderByMerchant 本身是幂等的（已退款直接回结果）。
    if (rejecting.status !== 'refunded' && rejecting.refundNo !== null) {
      throw new BadRequestException('该订单退款处理中，请稍后刷新');
    }

    // 复用退款核心链路：微信原路退回 + 积分返还 + 库存回补 + 写拒绝信息（幂等）
    const result = await this.refundService.rejectVoucherOrderByMerchant({
      storeId,
      orderNo,
      rejectedByStaffName,
      rejectedByStaffRole: operatorSnapshot.role,
    });

    this.logger.log(
      `商家拒绝团购券订单完成: orderNo=${orderNo}, rejectedBy=${result.rejectedByStaffName ?? rejectedByStaffName}`,
    );
    // 广播退款事件：store 房间（商家端列表刷新）+ voucher-order 房间与 native 订阅者（purelyClub 详情自动变已退款）。
    // 归因一律用数据库落库值：顾客已自行退款的单走到这里时，本次操作人并没有拒绝过该单。
    this.realtimeService.publishVoucherOrderStatusChanged({
      storeId,
      orderNo: result.orderNo,
      voucherCode: result.voucherCode,
      status: 'refunded',
      refundAt: result.refundAt,
      // 无拒单记录时不带 rejectedAt 字段，前端据此展示「用户已退款」而不是「商家拒单」
      ...(result.rejectedAt ? { rejectedAt: result.rejectedAt } : {}),
      rejectedByStaffName: result.rejectedByStaffName,
    });

    return {
      orderNo: result.orderNo,
      status: 'refunded',
      refundAt: result.refundAt,
      rejectedAt: result.rejectedAt,
      rejectedByStaffName: result.rejectedByStaffName,
      // 无拒单记录（顾客自行退款）时不带角色，避免把当前操作人拼成经办人
      rejectedByStaffRole:
        result.rejectedByStaffName === null ? null : operatorSnapshot.role,
    };
  }

  private assertPendingStatus(
    order: Pick<VoucherOrderConfirmRow, 'status' | 'expiresAt' | 'refundNo'>,
    action: '确认' | '拒绝',
  ): void {
    if (
      !CONFIRMABLE_STATUS.includes(
        order.status as (typeof CONFIRMABLE_STATUS)[number],
      )
    ) {
      throw new BadRequestException(`该订单当前状态不可${action}`);
    }
    // 退款占位优先于状态判断：状态还没翻成 refunded，但钱已在退回途中，
    // 此时确认/拒绝都会和退款抢同一张券（历史上出现过「确认后 30 秒被退款」）。
    if (order.refundNo !== null) {
      throw new BadRequestException('该订单退款处理中，请稍后刷新');
    }
    // 列表惰性翻转尚未跑过时 DB 状态仍是 pending，按有效期兜底拦截已失效券
    if (order.expiresAt !== null && order.expiresAt < new Date()) {
      throw new BadRequestException(`团购券已过有效期，不可${action}`);
    }
  }

  /**
   * 惰性过期（门店维度、分批）：把本门店所有待履约且已过有效期的订单翻转
   * （pending 到期，或 used 且仅顾客确认未履约到期），必须在列表查询之前执行，
   * 让 where / count / findMany 共用同一份稳定状态。
   *
   * 与旧实现的差异：旧实现每次请求无条件发一条 updateMany，0 命中也产生写事务、
   * WAL 与行锁竞争；这里先按 (store_id,status,expires_at) partial index 探测 id，
   * 无命中直接返回（纯索引范围读），命中才按批翻转并限制单请求批次数，避免门店
   * 长期未访问后首次请求一次性大批量 UPDATE 拉长持锁时间。
   * 条件更新带前置状态与未履约条件，并发重复执行天然幂等。
   */
  private async expireOverdueStoreOrders(storeId: number): Promise<void> {
    const now = new Date();
    const overdueWhere = buildOverdueVoucherOrderWhere(now);
    const where: Prisma.ClubVoucherOrderWhereInput = {
      storeId,
      ...overdueWhere,
    };
    for (let batch = 0; batch < EXPIRE_SCAN_MAX_BATCHES; batch += 1) {
      const overdue = await this.prisma.clubVoucherOrder.findMany({
        where,
        select: { id: true },
        take: EXPIRE_SCAN_BATCH_SIZE,
      });
      if (overdue.length === 0) return;
      await this.prisma.clubVoucherOrder.updateMany({
        where: {
          id: { in: overdue.map((row) => row.id) },
          ...overdueWhere,
        },
        data: { status: 'expired' },
      });
      if (overdue.length < EXPIRE_SCAN_BATCH_SIZE) return;
    }
    this.logger.warn(
      `团购券订单惰性过期达到单请求批次上限: storeId=${storeId}, 上限=${EXPIRE_SCAN_BATCH_SIZE * EXPIRE_SCAN_MAX_BATCHES}行，剩余留待下次请求`,
    );
  }
}
