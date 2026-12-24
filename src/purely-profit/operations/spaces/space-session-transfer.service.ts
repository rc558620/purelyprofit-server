import {
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { SpaceSessionStatus as PrismaSpaceSessionStatus } from '@prisma/client';
import type { AuthenticatedUser } from '../../auth/strategies/jwt.strategy';
import { CommerceAccessService } from '../../commerce/commerce-access.service';
import {
  PrismaService,
  TX_TIMEOUT_SHORT,
} from '../../../prisma/prisma.service';
import { CacheInvalidatorService } from '../../../redis/invalidator';
import type {
  TransferSpaceSessionDto,
  TransferSpaceSessionResponseDto,
} from './dto/space-session.dto';
import { SpaceReservationsStateService } from './space-reservations-state.service';
import { toSpaceSessionResponse } from './space-sessions.mapper';
import type { SpaceStatusValue } from './spaces.constants';
import {
  assertPackageTargetSpaceAllowed,
  extractPackageAllowedSpaceTypeIds,
} from './space-session-package-transfer.shared';
import { SPACE_SESSION_PACKAGE_ITEMS_INCLUDE } from './space-session-package-include.shared';
import { SpaceSessionLivePreviewPublisherService } from './space-session-live-preview-publisher.service';
import type { LivePreviewSessionInput } from './space-session-live-preview.shared';

@Injectable()
export class SpaceSessionTransferService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly commerceAccessService: CommerceAccessService,
    private readonly reservationsStateService: SpaceReservationsStateService,
    private readonly cacheInvalidatorService: CacheInvalidatorService,
    private readonly livePreviewPublisher: SpaceSessionLivePreviewPublisherService,
  ) {}

  async transferSession(
    user: AuthenticatedUser,
    sessionId: number,
    dto: TransferSpaceSessionDto,
  ): Promise<TransferSpaceSessionResponseDto> {
    // BUG-1 fix: 与 checkout / list / detail 的 deletedAt: null 口径一致
    const session = await this.prisma.spaceSession.findFirst({
      where: {
        id: sessionId,
        space: { deletedAt: null },
      },
      include: {
        space: {
          select: {
            id: true,
            name: true,
            storeId: true,
            enableDirtyRoom: true,
            autoCheckout: true,
            type: {
              select: {
                id: true,
                name: true,
              },
            },
          },
        },
        sessionItems: {
          orderBy: { sortOrder: 'asc' },
        },
        sessionRenewRecords: {
          orderBy: { id: 'asc' },
        },
        packageItems: SPACE_SESSION_PACKAGE_ITEMS_INCLUDE,
      },
    });

    if (!session) {
      throw new NotFoundException('空间会话不存在');
    }

    await this.commerceAccessService.ensureCanAccessStore(
      user,
      session.storeId,
      'operation-entry:create',
      '无权在该门店空间换房',
    );

    if (session.status !== PrismaSpaceSessionStatus.active) {
      throw new ConflictException('当前会话已结账，无法换房');
    }

    if (dto.targetSpaceId === session.spaceId) {
      throw new ConflictException('目标空间不能与当前空间相同');
    }

    // Space.status 已移除，改为检查是否有活跃会话
    // B1 fix: 软删除空间不可作为转台目标，与 listSpaces 的 deletedAt: null 口径一致
    // 性能：目标空间查询与目标空间活跃会话检查互不依赖，并行执行省去一次串行往返
    const [targetSpaceActiveSession, targetSpace] = await Promise.all([
      this.prisma.spaceSession.findFirst({
        where: {
          spaceId: dto.targetSpaceId,
          status: PrismaSpaceSessionStatus.active,
        },
        select: { id: true },
      }),
      this.prisma.space.findFirst({
        where: { id: dto.targetSpaceId, deletedAt: null },
        select: {
          id: true,
          storeId: true,
          name: true,
          typeId: true,
          capacity: true,
          enableDirtyRoom: true,
          autoCheckout: true,
        },
      }),
    ]);

    if (!targetSpace) {
      throw new NotFoundException('目标空间不存在');
    }

    const packageOrder =
      session.voucherOrderId != null
        ? await this.prisma.clubVoucherOrder.findUnique({
            where: { id: session.voucherOrderId },
            select: {
              personCount: true,
              spacePackageSpaceTypes: { select: { spaceTypeId: true } },
            },
          })
        : null;
    const packageAllowedTypeIds = extractPackageAllowedSpaceTypeIds(
      packageOrder,
      session.voucherOrderId,
    );
    ensureTransferTargetValid({
      sourceStoreId: session.storeId,
      sourceSpace: session.space,
      sourceSessionAutoCheckout: session.autoCheckout,
      targetSpace,
      hasTargetActiveSession: Boolean(targetSpaceActiveSession),
      packageAllowedTypeIds,
      sessionGuestCount:
        session.guestCount ?? packageOrder?.personCount ?? null,
    });

    const result = await this.prisma.$transaction(
      async (transaction) => {
        // 一次查询同时完成「行锁」与「锁后复检」：
        // FOR UPDATE 返回的就是锁定后的最新行（READ COMMITTED 下会按最新
        // 已提交版本重检），因此无需要再发一条 findUnique 读同一行的标量。
        // 原来的 findUnique 只取 id/storeId/spaceId，其中 storeId 未被使用。
        const lockedRows = await transaction.$queryRaw<
          Array<{ id: number; spaceId: number }>
        >`
        SELECT id, space_id AS "spaceId"
        FROM space_sessions
        WHERE id = ${session.id}
        FOR UPDATE
      `;

        const lockedSession = lockedRows[0];
        if (!lockedSession) {
          throw new NotFoundException('空间会话不存在');
        }

        const lockSpaceIds = Array.from(
          new Set([lockedSession.spaceId, dto.targetSpaceId]),
        ).sort((left, right) => left - right);
        for (const lockSpaceId of lockSpaceIds) {
          await transaction.$queryRaw`
          SELECT id
          FROM spaces
          WHERE id = ${lockSpaceId}
          FOR UPDATE
        `;
        }

        const latestSession = await transaction.spaceSession.findUnique({
          where: { id: session.id },
          include: {
            space: {
              select: {
                id: true,
                name: true,
                storeId: true,
                enableDirtyRoom: true,
                autoCheckout: true,
                type: {
                  select: {
                    id: true,
                    name: true,
                  },
                },
              },
            },
            sessionItems: {
              orderBy: { sortOrder: 'asc' },
            },
            sessionRenewRecords: {
              orderBy: { id: 'asc' },
            },
            packageItems: SPACE_SESSION_PACKAGE_ITEMS_INCLUDE,
          },
        });

        if (!latestSession) {
          throw new NotFoundException('空间会话不存在');
        }
        if (latestSession.status !== PrismaSpaceSessionStatus.active) {
          throw new ConflictException('当前会话已结账，无法换房');
        }

        // Space.status 已移除，改为检查是否有活跃会话
        // 性能：目标空间重查与目标空间活跃会话重查互不依赖，并行执行省去一次串行往返
        const [latestTargetActiveSession, latestTargetSpace] =
          await Promise.all([
            transaction.spaceSession.findFirst({
              where: {
                spaceId: dto.targetSpaceId,
                status: PrismaSpaceSessionStatus.active,
              },
              select: { id: true },
            }),
            transaction.space.findUnique({
              where: { id: dto.targetSpaceId },
              select: {
                id: true,
                storeId: true,
                typeId: true,
                capacity: true,
                enableDirtyRoom: true,
                autoCheckout: true,
                deletedAt: true,
              },
            }),
          ]);

        // 目标空间必须未删除：换房只锁了源空间行，删除目标空间的事务不会被阻塞，
        // 不在锁内复检就会把会话迁进已删除空间。
        if (!latestTargetSpace || latestTargetSpace.deletedAt) {
          throw new NotFoundException('目标空间不存在或已删除');
        }

        const latestPackageOrder =
          latestSession.voucherOrderId != null
            ? await transaction.clubVoucherOrder.findUnique({
                where: { id: latestSession.voucherOrderId },
                select: {
                  personCount: true,
                  spacePackageSpaceTypes: { select: { spaceTypeId: true } },
                },
              })
            : null;
        const latestPackageAllowedTypeIds = extractPackageAllowedSpaceTypeIds(
          latestPackageOrder,
          latestSession.voucherOrderId,
        );
        ensureTransferTargetValid({
          sourceStoreId: latestSession.storeId,
          sourceSpace: latestSession.space,
          sourceSessionAutoCheckout: latestSession.autoCheckout,
          targetSpace: latestTargetSpace,
          hasTargetActiveSession: Boolean(latestTargetActiveSession),
          packageAllowedTypeIds: latestPackageAllowedTypeIds,
          sessionGuestCount:
            latestSession.guestCount ?? latestPackageOrder?.personCount ?? null,
        });

        const updatedSession = await transaction.spaceSession.update({
          where: { id: latestSession.id },
          data: {
            spaceId: latestTargetSpace.id,
            // BUG-2 fix: 转台后清空 reservationId，避免会话关联的预约仍指向旧空间
            // 原预约在开台时已置为 fulfilled，其空间归属审计信息保留在原预约记录中
            reservationId: null,
          },
          include: {
            space: {
              select: {
                id: true,
                name: true,
                type: {
                  select: {
                    name: true,
                  },
                },
              },
            },
            sessionItems: {
              orderBy: { sortOrder: 'asc' },
            },
            sessionRenewRecords: {
              orderBy: { id: 'asc' },
            },
            packageItems: SPACE_SESSION_PACKAGE_ITEMS_INCLUDE,
          },
        });

        // 源空间运行态必须在会话迁出之后再推导：迁移前推导仍能查到这条 active
        // 会话，源空间会被算成 occupied，接口返回的状态与实际房态相反。
        const sourceSpaceStatus =
          await this.reservationsStateService.resolveReservationBackStatus(
            transaction,
            latestSession.spaceId,
            latestSession.space.enableDirtyRoom,
          );

        // Space.status 已移除，不再更新空间状态字段
        // 目标空间状态会自动变为 occupied（因为有活跃会话）

        return {
          updatedSession,
          sourceSpaceStatus,
        };
      },
      { timeout: TX_TIMEOUT_SHORT },
    );

    // 换房同时改变源/目标两个空间的运行态与看板摘要
    await this.cacheInvalidatorService.invalidateSpacesReadCaches(
      session.storeId,
    );
    // 换房事务已提交：复用事务内已读取的完整会话推送最新实时预览（金额可能不变，但空间映射已变化）
    await this.livePreviewPublisher.publishFromSessionRecord(
      result.updatedSession as unknown as LivePreviewSessionInput,
      { force: true },
    );

    return {
      ok: true,
      session: toSpaceSessionResponse(result.updatedSession, {
        canViewCommission:
          await this.commerceAccessService.canAccessStoreWithPermission(
            user,
            session.storeId,
            'commission:view',
          ),
      }),
      sourceSpaceStatus: this.toSpaceStatusValue(result.sourceSpaceStatus),
      targetSpaceStatus: this.toSpaceStatusValue('occupied'),
    };
  }

  private toSpaceStatusValue(status: string): SpaceStatusValue {
    return status as SpaceStatusValue;
  }
}

/**
 * 换房目标空间校验的唯一权威实现。
 *
 * 换房存在「事务外预检 + 事务内锁后复检」两处调用，历史上是两段几乎逐行重复的
 * 校验代码，改一处容易漏另一处。此处收敛为单一函数保证两条路径口径完全一致：
 * - sourceSpace 为源空间（会话当前所在），targetSpace 为目标空间；
 * - 校验顺序保持与原实现一致：门店 → 目标可用性 → 同类型 → 套餐适用类型 →
 *   容量 → 脏房模式 → 空间级 autoCheckout → 会话级 autoCheckout。
 */
function ensureTransferTargetValid(params: {
  sourceStoreId: number;
  sourceSpace: {
    type: { id: number };
    enableDirtyRoom: boolean;
    autoCheckout: boolean;
  };
  sourceSessionAutoCheckout: boolean | null;
  targetSpace: {
    storeId: number;
    typeId: number;
    capacity?: number | null;
    enableDirtyRoom: boolean;
    autoCheckout: boolean;
  };
  hasTargetActiveSession: boolean;
  /** 空间套餐冻结适用类型 ID 列表；null 表示非套餐会话不限制 */
  packageAllowedTypeIds?: number[] | null;
  /** 会话当前实际人数（空间套餐优先实际人数，缺省回落券单购买人数） */
  sessionGuestCount?: number | null;
}): void {
  if (params.targetSpace.storeId !== params.sourceStoreId) {
    throw new ConflictException('目标空间不属于当前门店，无法换房');
  }

  // Space.status 已移除，改为检查是否有活跃会话
  if (params.hasTargetActiveSession) {
    throw new ConflictException('目标空间当前不可换入');
  }

  if (params.targetSpace.typeId !== params.sourceSpace.type.id) {
    throw new ConflictException('只能换到同类型空间');
  }

  assertPackageTargetSpaceAllowed({
    allowedTypeIds: params.packageAllowedTypeIds ?? null,
    targetTypeId: params.targetSpace.typeId,
  });

  const targetCapacity = params.targetSpace.capacity;
  const guestCount = params.sessionGuestCount;
  if (
    targetCapacity !== null &&
    targetCapacity !== undefined &&
    guestCount !== null &&
    guestCount !== undefined &&
    guestCount > targetCapacity
  ) {
    throw new ConflictException(
      `目标空间容量不足，当前人数 ${guestCount} 人超过目标空间容量 ${targetCapacity} 人，无法换房`,
    );
  }

  if (
    params.targetSpace.enableDirtyRoom !== params.sourceSpace.enableDirtyRoom
  ) {
    throw new ConflictException('目标空间与当前空间的脏房模式不一致，无法换房');
  }

  // 空间级校验：两个空间的默认自动结账配置必须一致
  if (params.targetSpace.autoCheckout !== params.sourceSpace.autoCheckout) {
    throw new ConflictException(
      '目标空间与当前空间的自动结账设置不一致，无法换房',
    );
  }

  // 会话级校验：当前会话的实际 autoCheckout 值必须与目标空间配置一致，
  // 防止会话级 autoCheckout 与空间级配置漂移导致换房后行为异常
  if (
    Boolean(params.sourceSessionAutoCheckout) !==
    params.targetSpace.autoCheckout
  ) {
    throw new ConflictException(
      '当前会话自动结账状态与目标空间设置不一致，无法换房',
    );
  }
}
