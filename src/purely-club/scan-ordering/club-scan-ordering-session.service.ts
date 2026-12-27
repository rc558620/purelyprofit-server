import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import {
  CLUB_SCAN_ORDERING_ERROR_CODE,
  clubScanOrderingError,
} from './club-scan-ordering.errors';
import { ConfigService } from '@nestjs/config';
import { randomBytes, randomUUID } from 'node:crypto';
import type { AuthenticatedUser } from '../../purely-profit/auth/strategies/jwt.strategy';
import { PrismaService } from '../../prisma/prisma.service';
import { ClubStoreAccessService } from '../stores/club-store-access.service';
import { ClubCurrentStoreContextService } from '../stores/club-current-store-context.service';
import { ClubScanOrderingQrTokenService } from './club-scan-ordering-qr-token.service';
import type {
  CreateClubScanSessionDto,
  UpdateClubScanSessionDto,
} from './dto/club-scan-ordering.dto';

import type {
  SessionEntryContext,
  SessionRecord,
  SessionTableSnapshot,
} from './club-scan-ordering-session.types';

/** 会话有效期默认值（4 小时）。可用 `scanOrdering.sessionTtlMs` 覆盖。 */
const DEFAULT_SESSION_TTL_MS = 4 * 60 * 60 * 1000;

/**
 * 扫码点餐桌台会话的生命周期（建立 / 恢复 / 查询 / 更新 / 离桌）。
 *
 * 会话以 (storeId, tableId, clubUserId) 为边界，购物车挂在 sessionId 上，
 * 所以每次拿新凭据进桌台都必须是新会话，不能复用上次未结算的会话。
 */
@Injectable()
export class ClubScanOrderingSessionService {
  private readonly logger = new Logger(ClubScanOrderingSessionService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly qrTokenService: ClubScanOrderingQrTokenService,
    private readonly storeAccessService: ClubStoreAccessService,
    private readonly currentStoreContextService: ClubCurrentStoreContextService,
    private readonly configService: ConfigService,
  ) {}

  /**
   * 会话有效期：决定 expiresAt（继续点餐的边界）与 diningRound 复用窗口。
   * 未配置或配置非法时回落到默认 4 小时，行为与改造前完全一致。
   */
  private get sessionTtlMs(): number {
    const configured = this.configService.get<number>(
      'scanOrdering.sessionTtlMs',
    );
    return configured && Number.isFinite(configured) && configured > 0
      ? configured
      : DEFAULT_SESSION_TTL_MS;
  }

  async createOrRestoreSession(
    user: AuthenticatedUser,
    dto: CreateClubScanSessionDto,
  ): Promise<unknown> {
    const { storeId, table, storeFlags } =
      await this.resolveSessionEntryContext(dto);

    // 到店消费即成为该门店会员：补齐 Member / MarketingCustomer 档案。
    // 缺少这一步会导致商家端看不到该顾客，且以「当前门店」为前提的接口
    // （/club/member/account、余额支付等）返回 404 —— findAccessibleStores
    // 是按 Member.phone 匹配门店的，桌码链路此前完全没建 Member。
    await this.storeAccessService.ensureStoreMembership(user, storeId);

    // 桌码进店即入店：把「当前门店」切到桌台所属门店。
    // 必须在 ensureStoreMembership 之后：切换前会按 Member 关系校验可访问性，
    // 会员关系还没建立时会查不到这家店。
    // 用 ensureCurrentStore 而非 switchCurrentStore：当前门店已是这家店时
    // （多门店用户反复扫同一家的常态）不需要再做一次可访问性查询与 Redis SET。
    await this.currentStoreContextService.ensureCurrentStore(user, storeId);

    const now = new Date();
    const expiresAt = new Date(now.getTime() + this.sessionTtlMs);

    // 每次使用新的扫码凭据进入桌台都创建新的点餐会话。购物车以 sessionId 为边界，
    // 不能复用上次未结算会话，否则新一轮扫码会看到旧购物车条目。
    await this.prisma.scanOrderingSession.updateMany({
      where: {
        clubUserId: user.id,
        tableId: table.id,
        status: 'active',
        deletedAt: null,
      },
      data: { status: 'left', deletedAt: now, endedAt: now },
    });
    const session = await this.upsertSession(
      storeId,
      table.id,
      user.id,
      dto.guestCount,
      expiresAt,
      now,
    );
    const sessionResponse = this.toSessionResponse(session, table);
    // qrToken 直传分支附带门店业态/护理档案档位，前端无需再拉一次 /stores/current
    return storeFlags
      ? { ...sessionResponse, store: storeFlags }
      : sessionResponse;
  }

  /** 解析建会话上下文：qrToken 一步直传（免 Redis 凭据往返），scanToken 保持原两步链路兼容 */
  private async resolveSessionEntryContext(
    dto: CreateClubScanSessionDto,
  ): Promise<SessionEntryContext> {
    if (dto.qrToken) {
      const verified = await this.qrTokenService.resolveVerifiedTableContext(
        dto.qrToken,
      );
      return {
        storeId: verified.storeId,
        table: verified.table,
        storeFlags: verified.store,
      };
    }

    if (!dto.scanToken) {
      throw new BadRequestException(
        clubScanOrderingError(
          CLUB_SCAN_ORDERING_ERROR_CODE.PARAM_QR_CREDENTIAL_INVALID,
          '扫码凭据不能为空',
        ),
      );
    }
    const scanContext = await this.qrTokenService.consumeScanToken(
      dto.scanToken,
    );
    const table = await this.prisma.scanOrderingTable.findFirst({
      where: {
        id: scanContext.tableId,
        storeId: scanContext.storeId,
        isActive: true,
        deletedAt: null,
      },
      select: {
        id: true,
        tableCode: true,
        name: true,
        capacity: true,
        status: true,
        area: { select: { name: true } },
      },
    });
    if (!table || table.status === 'disabled' || table.status === 'clearing') {
      throw new ConflictException(
        clubScanOrderingError(
          CLUB_SCAN_ORDERING_ERROR_CODE.STATUS_TABLE_UNAVAILABLE,
          '当前桌台暂不可点餐',
        ),
      );
    }
    return { storeId: scanContext.storeId, table };
  }

  async getCurrentSession(
    user: AuthenticatedUser,
    tableId?: number,
  ): Promise<unknown> {
    const session = await this.prisma.scanOrderingSession.findFirst({
      where: {
        clubUserId: user.id,
        status: 'active',
        deletedAt: null,
        // 指定桌台时只看该桌台的会话：默认口径（用户最近活跃的会话）在用户同时开着
        // 多桌台会话时（例如先在 A01 下单，再回到 A02）会把 A02 的有效会话判成失效。
        ...(tableId ? { tableId } : {}),
        OR: [
          { expiresAt: { gt: new Date() } },
          {
            orders: {
              some: {
                deletedAt: null,
                status: {
                  in: [
                    'pending_payment',
                    'pending_acceptance',
                    'preparing',
                    'served',
                  ],
                },
              },
            },
          },
        ],
      },
      orderBy: { lastActiveAt: 'desc' },
      include: {
        table: {
          include: {
            area: { select: { name: true } },
            type: { select: { name: true } },
          },
        },
      },
    });
    if (!session?.table)
      throw new NotFoundException(
        clubScanOrderingError(
          CLUB_SCAN_ORDERING_ERROR_CODE.RESOURCE_SESSION_NOT_FOUND,
          '不存在有效点餐会话',
        ),
      );
    return this.toSessionResponse(session, session.table);
  }

  async updateCurrentSession(
    user: AuthenticatedUser,
    dto: UpdateClubScanSessionDto,
    tableId?: number,
  ): Promise<unknown> {
    const session = await this.prisma.scanOrderingSession.findFirst({
      where: {
        clubUserId: user.id,
        status: 'active',
        expiresAt: { gt: new Date() },
        deletedAt: null,
        // 与 getCurrentSession 同口径：指定桌台时只改该桌台的会话。
        // 用户可能同时持有多个桌台会话（先在 A01 下单、再扫 A02），
        // 不限定桌台会把人数改到另一桌的会话上。
        ...(tableId ? { tableId } : {}),
      },
      // findFirst 无 orderBy 时返回顺序不确定，多会话下会随机命中一个
      orderBy: { lastActiveAt: 'desc' },
      // 这里只需要会话 ID 用于 update 定位：原先 include 整行桌台（额外一次关系查询
      // + 整行回传）没有任何消费方，改后写路径少一次关系查询。
      select: { id: true },
    });
    if (!session)
      throw new ConflictException(
        clubScanOrderingError(
          CLUB_SCAN_ORDERING_ERROR_CODE.RESOURCE_SESSION_NOT_FOUND,
          '不存在有效点餐会话',
        ),
      );
    const updated = await this.prisma.scanOrderingSession.update({
      where: { id: session.id },
      data: { guestCount: dto.guestCount, lastActiveAt: new Date() },
      include: {
        table: {
          include: {
            area: { select: { name: true } },
            type: { select: { name: true } },
          },
        },
      },
    });
    if (!updated.table)
      throw new NotFoundException(
        clubScanOrderingError(
          CLUB_SCAN_ORDERING_ERROR_CODE.RESOURCE_SESSION_NOT_FOUND,
          '桌台不存在',
        ),
      );
    return this.toSessionResponse(updated, updated.table);
  }

  async leaveCurrentSession(
    user: AuthenticatedUser,
    tableId?: number,
  ): Promise<void> {
    const session = await this.prisma.scanOrderingSession.findFirst({
      where: {
        clubUserId: user.id,
        status: 'active',
        expiresAt: { gt: new Date() },
        deletedAt: null,
        // 同 updateCurrentSession：不限定桌台会误退到另一桌的会话
        ...(tableId ? { tableId } : {}),
      },
      orderBy: { lastActiveAt: 'desc' },
    });
    if (!session)
      throw new ConflictException(
        clubScanOrderingError(
          CLUB_SCAN_ORDERING_ERROR_CODE.RESOURCE_SESSION_NOT_FOUND,
          '不存在有效点餐会话',
        ),
      );
    await this.prisma.scanOrderingSession.update({
      where: { id: session.id },
      data: { status: 'left', deletedAt: new Date() },
    });
  }

  /**
   * 通过 upsert 创建或恢复会话，避免并发场景下的唯一键冲突。
   */
  private async upsertSession(
    storeId: number,
    tableId: number,
    clubUserId: number,
    guestCount: number | undefined,
    expiresAt: Date,
    now: Date,
  ): Promise<SessionRecord & { diningRoundId: string }> {
    const existingRound = await this.prisma.scanOrderingSession.findFirst({
      where: {
        storeId,
        tableId,
        clubUserId,
        status: { in: ['active', 'left'] },
        // 只允许复用最近一个会话有效期内的 diningRound，防止跨天/跨轮次复用
        // 导致旧会话的退款订单出现在新订单详情中——清桌后的旧会话不应再与当前用餐关联
        lastActiveAt: { gte: new Date(now.getTime() - this.sessionTtlMs) },
      },
      orderBy: { lastActiveAt: 'desc' },
      select: { diningRoundId: true },
    });
    const diningRoundId = existingRound?.diningRoundId ?? randomUUID();
    const data = {
      storeId,
      tableId,
      clubUserId,
      diningRoundId,
      session: randomBytes(24).toString('base64url'),
      guestCount: guestCount ?? 1,
      expiresAt,
      lastActiveAt: now,
    };
    try {
      return await this.prisma.scanOrderingSession.create({ data });
    } catch (error) {
      // 如果是因为唯一键冲突，说明有竞态条件，先清理可能存在的冲突记录
      if (
        error instanceof Error &&
        (error.message.includes('Unique constraint') ||
          error.message.includes('unique violation'))
      ) {
        this.logger.warn(
          '检测到会话创建的竞态条件，尝试清理后重新创建，user_id=%d, table_id=%d',
          clubUserId,
          tableId,
        );

        // 查找并标记可能冲突的会话为 left 状态
        await this.prisma.scanOrderingSession.updateMany({
          where: {
            clubUserId,
            tableId,
            status: 'active',
            deletedAt: null,
          },
          data: {
            status: 'left',
            deletedAt: now,
          },
        });

        // 重试创建新会话
        return await this.prisma.scanOrderingSession.create({
          data: {
            ...data,
            session: randomBytes(24).toString('base64url'),
          },
        });
      }
      throw error;
    }
  }

  private toSessionResponse(
    session: SessionRecord,
    table: SessionTableSnapshot,
  ) {
    return {
      id: session.id,
      guestCount: session.guestCount,
      status: session.status,
      expiresAt: session.expiresAt.toISOString(),
      table: {
        id: table.id,
        tableCode: table.tableCode,
        name: table.name,
        areaName: table.area?.name ?? null,
        typeName: table.type?.name ?? null,
        capacity: table.capacity,
        status: table.status,
      },
    };
  }
}
