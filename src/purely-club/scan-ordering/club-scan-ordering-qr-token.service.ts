import {
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  CLUB_SCAN_ORDERING_ERROR_CODE,
  clubScanOrderingError,
} from './club-scan-ordering.errors';
import { createHash } from 'node:crypto';
import { PrismaService } from '../../prisma/prisma.service';
import { extractTableQrToken } from '../shared/table-qr-token.utils';

/** 桌码权威校验通过的桌台与门店上下文。 */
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
 * 桌码权威校验服务。
 *
 * 唯一入口为已登录态下的建会话（`POST /club/scan-ordering/sessions` 直传 `qrToken`）：
 * 在此一次性完成「桌码有效性 → 门店餐饮业态 → 桌台可用状态」校验，避免两步解析
 * 凭据过期、重放烧掉凭据以及额外 Redis 往返。早期免鉴权的 `/scan/resolve` 与
 * 一次性 `scanToken` 两步链路已下线（项目未上线，无历史客户端兼容负担）。
 */
@Injectable()
export class ClubScanOrderingQrTokenService {
  constructor(private readonly prisma: PrismaService) {}

  /** 校验桌码、门店业态与桌台状态并返回权威上下文。 */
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

  private hash(value: string): string {
    return createHash('sha256').update(value).digest('hex');
  }
}
