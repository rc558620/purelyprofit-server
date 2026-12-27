import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  CLUB_SCAN_ORDERING_ERROR_CODE,
  clubScanOrderingError,
} from './club-scan-ordering.errors';
import { createHash, randomBytes } from 'node:crypto';
import { PrismaService } from '../../prisma/prisma.service';
import { RedisService } from '../../redis/redis.service';
import { extractTableQrToken } from '../shared/table-qr-token.utils';

const SCAN_TOKEN_PREFIX = 'club:scan-ordering:token:';
const SCAN_TOKEN_TTL_SECONDS = 5 * 60;

/** 一次性扫码凭据解析出的进店上下文。 */
export interface ResolvedScanToken {
  /** 门店 ID。 */
  storeId: number;
  /** 桌台 ID。 */
  tableId: number;
}

/** 桌码权威校验通过后的桌台与门店上下文（供两步解析或一步建会话共用）。 */
export interface VerifiedTableQrContext {
  storeId: number;
  tableId: number;
  store: {
    id: number;
    businessMode: string;
    memberCareEnabled: boolean;
  };
  table: {
    id: number;
    tableCode: string;
    name: string;
    capacity: number;
    status: string;
    area: { name: string } | null;
  };
}

/**
 * 桌码解析与一次性扫码凭据（scan token）的签发 / 消费。
 *
 * scan token 是「解析桌码」与「建立会话」之间的一次性桥梁：解析阶段只做门店与
 * 桌台的合法性校验，真正的建会话必须拿凭据换，避免客户端绕过校验直接指定桌台。
 */
@Injectable()
export class ClubScanOrderingQrTokenService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly redisService: RedisService,
  ) {}

  /**
   * 解析桌码：校验业态与桌台状态后签发一次性 scan token。
   *
   * 返回体带上业态：桌码已强制 catering（见下方校验），前端据此同步 TabBar 等
   * 业态消费方，无需再为拿业态多发一次 /stores/current。
   */
  async resolveQrToken(qrToken: string): Promise<unknown> {
    const verified = await this.resolveVerifiedTableContext(qrToken);
    const scanToken = await this.issueScanToken({
      storeId: verified.storeId,
      tableId: verified.tableId,
    });
    return {
      store: verified.store,
      table: {
        id: verified.table.id,
        tableCode: verified.table.tableCode,
        name: verified.table.name,
        areaName: verified.table.area?.name ?? null,
        capacity: verified.table.capacity,
        status: verified.table.status,
        canOrder: true,
      },
      scanToken,
      expiresAt: new Date(
        Date.now() + SCAN_TOKEN_TTL_SECONDS * 1000,
      ).toISOString(),
    };
  }

  /**
   * 校验桌码、门店业态与桌台状态并返回权威上下文，但不签发 Redis 一次性凭据。
   * 供已登录态下的「一步建会话」复用：省去 scanToken 签发/消费两次 Redis 往返与二次查桌台。
   */
  async resolveVerifiedTableContext(
    qrToken: string,
  ): Promise<VerifiedTableQrContext> {
    const normalizedToken = extractTableQrToken(qrToken);
    const qrCode = await this.prisma.scanOrderingTableQrCode.findFirst({
      where: {
        tokenHash: this.hash(normalizedToken),
        status: 'active',
        OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }],
        table: { isActive: true, deletedAt: null },
      },
      select: {
        storeId: true,
        tableId: true,
        table: {
          select: {
            tableCode: true,
            name: true,
            capacity: true,
            status: true,
            area: { select: { name: true } },
          },
        },
      },
    });
    if (!qrCode)
      throw new NotFoundException(
        clubScanOrderingError(
          CLUB_SCAN_ORDERING_ERROR_CODE.PARAM_QR_TOKEN_INVALID,
          '桌码无效，请重新扫码',
        ),
      );

    const store = await this.prisma.store.findUnique({
      where: { id: qrCode.storeId },
      select: { businessMode: true, memberCareEnabled: true },
    });
    this.assertStoreAndTableOrderable(store, qrCode.table.status);

    return {
      storeId: qrCode.storeId,
      tableId: qrCode.tableId,
      store: {
        id: qrCode.storeId,
        businessMode: store.businessMode,
        // 护理档案档位随门店一起下发：扫码进店后本地 store 要同步该档位，
        // 否则「我的」页会沿用上一家门店的档位错误显示入口
        memberCareEnabled: store.memberCareEnabled,
      },
      table: { id: qrCode.tableId, ...qrCode.table },
    };
  }

  /** C 端扫码必须校验餐饮业态与桌台可用状态，防止历史脏数据/旧码越权点餐 */
  private assertStoreAndTableOrderable(
    store: { businessMode: string; memberCareEnabled: boolean } | null,
    tableStatus: string,
  ): asserts store is { businessMode: string; memberCareEnabled: boolean } {
    if (!store || store.businessMode !== 'catering') {
      throw new NotFoundException(
        clubScanOrderingError(
          CLUB_SCAN_ORDERING_ERROR_CODE.PARAM_QR_TOKEN_INVALID,
          '桌码无效或门店不支持扫码点餐，请重新扫码',
        ),
      );
    }
    if (tableStatus === 'disabled' || tableStatus === 'clearing') {
      throw new ConflictException(
        clubScanOrderingError(
          CLUB_SCAN_ORDERING_ERROR_CODE.STATUS_TABLE_UNAVAILABLE,
          '当前桌台暂不可点餐',
        ),
      );
    }
  }

  /**
   * 消费一次性 scan token：换取进店上下文后立即作废。
   *
   * 不删除会让同一凭据被重复用于建会话，等于把一次扫码变成可重放的入场券。
   */
  async consumeScanToken(scanToken: string): Promise<ResolvedScanToken> {
    const key = `${SCAN_TOKEN_PREFIX}${this.hash(scanToken)}`;
    // GETDEL 单条原子命令：把「读 + 删」从 2 次 RTT 压到 1 次，
    // 同时消除并发下「都读到、都放行」的 TOCTOU 窗口。
    const value =
      await this.redisService.getJsonAndDelete<ResolvedScanToken>(key);
    if (!value)
      throw new BadRequestException(
        clubScanOrderingError(
          CLUB_SCAN_ORDERING_ERROR_CODE.PARAM_QR_CREDENTIAL_INVALID,
          '扫码凭据无效或已过期，请重新扫码',
        ),
      );
    return value;
  }

  /** 签发一次性凭据：Redis 只存 hash，凭据出现在日志 / 快照里也不能被反用。 */
  private async issueScanToken(context: ResolvedScanToken): Promise<string> {
    const scanToken = randomBytes(32).toString('base64url');
    await this.redisService.set(
      `${SCAN_TOKEN_PREFIX}${this.hash(scanToken)}`,
      JSON.stringify(context),
      SCAN_TOKEN_TTL_SECONDS,
    );
    return scanToken;
  }

  private hash(value: string): string {
    return createHash('sha256').update(value).digest('hex');
  }
}
