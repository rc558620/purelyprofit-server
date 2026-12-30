import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  CLUB_SELF_ORDERING_ERROR_CODE,
  clubSelfOrderingError,
} from './club-self-ordering.errors';
import { PrismaService } from '../../prisma/prisma.service';
import type { AuthenticatedUser } from '../../purely-profit/auth/strategies/jwt.strategy';
import { ClubCurrentStoreContextService } from '../stores/club-current-store-context.service';
import { ClubStoreAccessService } from '../stores/club-store-access.service';
import { ResolveSpaceDto } from './dto/resolve-space.dto';
import { assertGeneralStoreForSelfOrdering } from './club-self-ordering.utils';
import { extractSpaceQrToken } from '../shared/space-qr-token.utils';
import { hashSpaceQrToken } from '../../shared/space-qr-token-codec.utils';

/** 自助下单空间解析结果：菜单查询与下单均以此会话为归属基准 */
export interface ResolvedSpace {
  /** 空间当前进行中的会话 ID */
  sessionId: number;
  /** 空间 ID */
  spaceId: number;
  /** 空间展示名（有区域时形如「区域 · 名称」） */
  spaceName: string;
  /** 门店 ID */
  storeId: number;
  /** 门店业态：恒为 general（餐饮门店已在上游被业态门禁拒绝），供前端同步 TabBar */
  businessMode: 'catering' | 'general';
  /** 会员护理档案档位：供前端扫码进店后同步本地档位 */
  memberCareEnabled: boolean;
}

@Injectable()
export class ClubSelfOrderingService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly currentStoreContextService: ClubCurrentStoreContextService,
    private readonly storeAccessService: ClubStoreAccessService,
  ) {}

  /**
   * 解析空间二维码，定位该空间当前进行中的会话
   *
   * 会话是后续菜单查询与下单的归属基准，因此未开台时直接拒绝进入自助下单，
   * 避免产生无归属的订单。
   */
  async resolveSpace(
    user: AuthenticatedUser,
    dto: ResolveSpaceDto,
  ): Promise<ResolvedSpace> {
    const qrCode = await this.resolveActiveSpaceQrCode(dto.spaceToken);
    // 先校验目标门店业态与开台状态，全部通过后才允许切店：
    // 避免跨店扫餐饮店码或未开台房间码时把用户当前门店切走再报错。
    const session = await this.assertTargetSpaceReadyForSelfOrdering(
      qrCode.storeId,
      qrCode.space.id,
    );

    let currentContext =
      await this.currentStoreContextService.requireCurrentContext(user);

    // 空间码进店即入店（条件式）：只在门店不一致时才补会员关系 + 切门店。
    // ensureStoreMembership 必须在 switchCurrentStore 之前：后者按 Member 关系
    // 校验可访问性，会员档案还没建立时会查不到这家店。
    if (currentContext.store.id !== qrCode.storeId) {
      await this.storeAccessService.ensureStoreMembership(user, qrCode.storeId);
      await this.currentStoreContextService.switchCurrentStore(
        user,
        qrCode.storeId,
      );
      currentContext =
        await this.currentStoreContextService.requireCurrentContext(user);
    }

    assertGeneralStoreForSelfOrdering(currentContext.store);
    if (qrCode.storeId !== currentContext.store.id) {
      throw new ForbiddenException(
        clubSelfOrderingError(
          CLUB_SELF_ORDERING_ERROR_CODE.AUTH_QR_STORE_MISMATCH,
          '该二维码不属于当前门店',
        ),
      );
    }

    return {
      sessionId: session.id,
      spaceId: qrCode.space.id,
      spaceName: qrCode.space.zone
        ? `${qrCode.space.zone.name} · ${qrCode.space.name}`
        : qrCode.space.name,
      storeId: currentContext.store.id,
      businessMode: currentContext.store.businessMode,
      // 护理档案档位：扫码进空间后本地 store 据此同步档位，避免沿用上一家门店
      memberCareEnabled: currentContext.store.memberCareEnabled,
    };
  }

  /**
   * 切店前的目标空间预检：先查目标门店（qrCode.storeId）做非餐饮业态门禁，
   * 再查空间当前 active 会话；任一不通过直接抛与原口径一致的异常。
   */
  private async assertTargetSpaceReadyForSelfOrdering(
    storeId: number,
    spaceId: number,
  ): Promise<{ id: number }> {
    const targetStore = await this.prisma.store.findUnique({
      where: { id: storeId },
      select: { id: true, businessMode: true },
    });
    if (!targetStore) {
      throw new NotFoundException(
        clubSelfOrderingError(
          CLUB_SELF_ORDERING_ERROR_CODE.PARAM_QR_TOKEN_INVALID,
          '二维码无效，请扫描空间二维码',
        ),
      );
    }
    assertGeneralStoreForSelfOrdering(targetStore);

    const session = await this.prisma.spaceSession.findFirst({
      where: { spaceId, status: 'active' },
      orderBy: { startTime: 'desc' },
      select: { id: true },
    });
    if (!session) {
      throw new NotFoundException(
        clubSelfOrderingError(
          CLUB_SELF_ORDERING_ERROR_CODE.RESOURCE_SPACE_SESSION_NOT_FOUND,
          '当前空间未开台，请联系工作人员',
        ),
      );
    }
    return session;
  }

  /** 解析并校验空间二维码；码不存在 / 已作废 / 空间已删除时均拒绝 */
  private async resolveActiveSpaceQrCode(spaceToken: string): Promise<{
    storeId: number;
    space: {
      id: number;
      name: string;
      deletedAt: Date | null;
      zone: { name: string } | null;
    };
  }> {
    // 兼容「路径式 / query 式 / 历史自定义协议 / 裸 token」：
    // 任何入口漏掉提取时，服务端仍能解出 token，不会让已印刷物料凭空失效。
    const token = extractSpaceQrToken(spaceToken);
    if (!token) {
      throw new BadRequestException(
        clubSelfOrderingError(
          CLUB_SELF_ORDERING_ERROR_CODE.PARAM_QR_TOKEN_INVALID,
          '二维码无效，请扫描空间二维码',
        ),
      );
    }

    // 只按摘要查表：明文列已删除，库里没有可直接伪造的凭证
    const qrCode = await this.prisma.spaceQrCode.findFirst({
      where: { tokenHash: hashSpaceQrToken(token) },
      select: {
        storeId: true,
        revokedAt: true,
        space: {
          select: {
            id: true,
            name: true,
            deletedAt: true,
            zone: { select: { name: true } },
          },
        },
      },
    });
    if (!qrCode) {
      throw new NotFoundException(
        clubSelfOrderingError(
          CLUB_SELF_ORDERING_ERROR_CODE.PARAM_QR_TOKEN_INVALID,
          '二维码无效，请扫描空间二维码',
        ),
      );
    }
    if (qrCode.revokedAt) {
      throw new BadRequestException(
        clubSelfOrderingError(
          CLUB_SELF_ORDERING_ERROR_CODE.STATUS_QR_REVOKED,
          '该空间二维码已作废，请联系工作人员',
        ),
      );
    }
    if (qrCode.space.deletedAt) {
      throw new NotFoundException(
        clubSelfOrderingError(
          CLUB_SELF_ORDERING_ERROR_CODE.RESOURCE_SPACE_DELETED,
          '该空间已删除，请联系工作人员',
        ),
      );
    }

    return qrCode;
  }
}
