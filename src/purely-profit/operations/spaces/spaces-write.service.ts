import { ConflictException, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  Prisma,
  SpaceReservationStatus as PrismaSpaceReservationStatus,
  SpaceSessionStatus as PrismaSpaceSessionStatus,
} from '@prisma/client';
import type { AuthenticatedUser } from '../../auth/strategies/jwt.strategy';
import { CommerceAccessService } from '../../commerce/commerce-access.service';
import { PlatformMembershipAccessService } from '../../member/platform-membership/platform-membership-access.service';
import {
  PrismaService,
  TX_TIMEOUT_SHORT,
} from '../../../prisma/prisma.service';
import type {
  CreateSpaceDto,
  SpaceResponseDto,
  UpdateSpaceDto,
} from './dto/space.dto';
import { SpaceReservationsService } from './space-reservations.service';
import { SpacesRefResolverService } from './spaces-ref-resolver.service';
import { SpacesStatusService } from './spaces-status.service';
import { toSpaceResponse } from './spaces.mapper';
import { randomUUID } from 'node:crypto';
import {
  closeSortOrderGapAfterRemove,
  ensureSpaceNameUnique,
  findManagedSpaceOrThrow,
  findSpaceRemovalCandidateOrThrow,
  normalizeTargetSortOrder,
  resolveManagedSpaceSortOrder,
  shiftSortOrdersForInsert,
  SPACE_WITH_RELATIONS_INCLUDE,
} from './spaces.query';
import type { ManagedSpaceRecord, SpaceRemovalCandidate } from './spaces.types';
import { getReservationStatusRange } from './space-reservations.shared';
import { buildSpaceQrTokenSecrets } from '../../../shared/space-qr-token-codec.utils';
import { CacheInvalidatorService } from '../../../redis/invalidator';
import {
  ensurePrimaryAccountOnly,
  readSpaceQrTokenKeyConfig,
} from './spaces.shared';

/**
 * 空间创建的 advisory lock 命名空间。
 *
 * 与库内其它 advisory lock 通过第一个 int4 key 隔离，第二个 key 用 storeId，
 * 保证「同门店空间新增串行、跨门店并行」，避免并发请求同时通过空间额度校验。
 */
const SPACE_WRITE_LOCK_NAMESPACE = 1023;

@Injectable()
export class SpacesWriteService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly commerceAccessService: CommerceAccessService,
    private readonly spacesRefResolverService: SpacesRefResolverService,
    private readonly spaceReservationsService: SpaceReservationsService,
    private readonly platformMembershipAccessService: PlatformMembershipAccessService,
    private readonly spacesStatusService: SpacesStatusService,
    private readonly configService: ConfigService,
    private readonly cacheInvalidatorService: CacheInvalidatorService,
  ) {}

  async createSpace(
    user: AuthenticatedUser,
    dto: CreateSpaceDto,
  ): Promise<SpaceResponseDto> {
    // 空间配置（新增 / 编辑 / 删除 / 状态重置）仅允许主账号（门店 Owner/Staff）操作。
    // 任何子账号身份（收银员 / 店长 / 财务）均被拒绝，与前端编辑模式区域的隐藏逻辑保持一致。
    ensurePrimaryAccountOnly(user, '空间');
    const storeId = await this.commerceAccessService.resolveSingleStoreId(
      user,
      dto.storeId,
      'space:create',
      '无权操作该门店空间',
    );
    const name = dto.name.trim();

    await ensureSpaceNameUnique(this.prisma, { storeId, name });

    const refs = await this.spacesRefResolverService.resolveCreateSpaceRefs(
      storeId,
      dto,
    );

    let created;
    try {
      created = await this.prisma.$transaction(
        async (transaction) => {
          // 同门店空间新增串行：额度校验与插入在同一事务与 advisory lock 内，
          // 避免并发请求同时通过额度检查后突破上限
          await transaction.$executeRaw`SELECT pg_advisory_xact_lock(${SPACE_WRITE_LOCK_NAMESPACE}, ${storeId})`;
          await this.platformMembershipAccessService.ensureSpaceQuotaAvailable(
            storeId,
            transaction,
          );
          // SPACE-MGMT-003 fix: FOR UPDATE 锁定同门店空间行，防止并发创建产生重复 sortOrder
          await transaction.$queryRaw`
            SELECT id
            FROM spaces
            WHERE store_id = ${storeId} AND deleted_at IS NULL
            FOR UPDATE
          `;

          const existingCount = await transaction.space.count({
            where: { storeId, deletedAt: null },
          });
          const targetSortOrder = normalizeTargetSortOrder(
            dto.sortOrder,
            existingCount + 1,
          );

          await shiftSortOrdersForInsert(transaction, storeId, targetSortOrder);

          const space = await transaction.space.create({
            data: {
              storeId,
              typeId: refs.typeId,
              zoneId: refs.zoneId,
              name,
              capacity: dto.capacity,
              enableDirtyRoom: dto.enableDirtyRoom,
              autoCheckout: dto.autoCheckout,
              sortOrder: targetSortOrder,
            },
            include: SPACE_WITH_RELATIONS_INCLUDE,
          });

          // 空间码只落摘要 + 密文：明文列已删除，库里不再存可伪造的凭证
          const qrToken = randomUUID();
          await transaction.spaceQrCode.create({
            data: {
              spaceId: space.id,
              storeId,
              ...buildSpaceQrTokenSecrets(
                qrToken,
                readSpaceQrTokenKeyConfig(this.configService),
              ),
            },
          });

          return space;
        },
        { timeout: TX_TIMEOUT_SHORT },
      );
    } catch (err) {
      // SPACE-MGMT-001 fix: 并发创建同名空间触发 partial unique index 冲突，
      // 将 Prisma P2002 归一化为业务友好的 409 ConflictException
      if (
        err instanceof Prisma.PrismaClientKnownRequestError &&
        err.code === 'P2002'
      ) {
        throw new ConflictException('空间名称已存在');
      }
      throw err;
    }

    // 新建空间不可能有活跃会话 / 待处理预约 / 历史结账记录，
    // 权威推导函数 deriveSpaceStatusFromCounts 在该输入下必然得到 idle
    //（cleaning 分支要求存在最近结账时间），因此无需再回表跑 4 条 SQL。
    await this.cacheInvalidatorService.invalidateSpacesReadCaches(storeId);
    return toSpaceResponse({ ...created, status: 'idle' });
  }

  async updateSpace(
    user: AuthenticatedUser,
    spaceId: number,
    dto: UpdateSpaceDto,
  ): Promise<SpaceResponseDto> {
    // 空间配置写操作仅允许主账号，子账号均被拒绝（同 createSpace）。
    ensurePrimaryAccountOnly(user, '空间');
    const space = await this.requireUpdatableSpace(user, spaceId);
    const nextName = dto.name?.trim();

    // 前置校验：空间存在活跃会话时禁止编辑，与 removeSpace 预检口径一致
    const activeSessionCount = await this.prisma.spaceSession.count({
      where: { spaceId: space.id, status: PrismaSpaceSessionStatus.active },
    });
    if (activeSessionCount > 0) {
      throw new ConflictException('空间当前使用中，无法进行编辑操作');
    }

    if (nextName && nextName !== space.name) {
      await ensureSpaceNameUnique(this.prisma, {
        storeId: space.storeId,
        name: nextName,
        excludeSpaceId: space.id,
      });
    }

    const refs = await this.spacesRefResolverService.resolveUpdateSpaceRefs(
      space.storeId,
      dto,
    );

    const updated = await this.prisma.$transaction(
      async (transaction) => {
        // B2 fix: 事务内 FOR UPDATE 后重新校验，消除 TOCTOU 竞态窗口
        await transaction.$queryRaw`
          SELECT id
          FROM spaces
          WHERE id = ${space.id}
          FOR UPDATE
        `;

        const activeSessions = await transaction.spaceSession.count({
          where: {
            spaceId: space.id,
            status: PrismaSpaceSessionStatus.active,
          },
        });
        if (activeSessions > 0) {
          throw new ConflictException('空间当前使用中，无法进行编辑操作');
        }

        const targetSortOrder = await resolveManagedSpaceSortOrder(
          transaction,
          space,
          dto.sortOrder,
        );

        return transaction.space.update({
          where: { id: space.id },
          data: {
            ...(nextName ? { name: nextName } : {}),
            ...(refs.typeId !== undefined ? { typeId: refs.typeId } : {}),
            ...(refs.zoneId !== undefined ? { zoneId: refs.zoneId } : {}),
            ...(dto.capacity !== undefined ? { capacity: dto.capacity } : {}),
            ...(dto.enableDirtyRoom !== undefined
              ? { enableDirtyRoom: dto.enableDirtyRoom }
              : {}),
            ...(dto.autoCheckout !== undefined
              ? { autoCheckout: dto.autoCheckout }
              : {}),
            ...(targetSortOrder !== undefined
              ? { sortOrder: targetSortOrder }
              : {}),
          },
          include: SPACE_WITH_RELATIONS_INCLUDE,
        });
      },
      { timeout: TX_TIMEOUT_SHORT },
    );

    // 编辑空间配置后重新推导运行态状态。
    // 性能：事务内已 FOR UPDATE 并校验过 activeSessions = 0，updated 又是整行
    // 返回（带 enableDirtyRoom / cleanedAt），三项事实无需再次回表，
    // 推导只剩「今日 pending 预约数」与「最近结账时间」两条查询。
    const derivedStatus = await this.spacesStatusService.deriveSpaceStatus(
      updated.id,
      {
        activeSessions: 0,
        enableDirtyRoom: updated.enableDirtyRoom,
        cleanedAt: updated.cleanedAt,
      },
    );
    await this.cacheInvalidatorService.invalidateSpacesReadCaches(
      space.storeId,
    );
    return toSpaceResponse({ ...updated, status: derivedStatus });
  }

  async removeSpace(user: AuthenticatedUser, spaceId: number): Promise<void> {
    // 空间配置写操作仅允许主账号，子账号均被拒绝（同 createSpace）。
    ensurePrimaryAccountOnly(user, '空间');
    const space = await this.requireRemovableSpace(user, spaceId);

    // 有活跃会话（occupied），无法删除
    if (space._count.sessions > 0) {
      throw new ConflictException('空间使用中，无法删除');
    }

    if (space._count.reservations > 0) {
      throw new ConflictException('该空间存在待处理预约，请先取消预约后再删除');
    }

    await this.prisma.$transaction(
      async (transaction) => {
        // B2 fix: 事务内 FOR UPDATE 后重新校验，消除 TOCTOU 竞态窗口
        await transaction.$queryRaw`
          SELECT id
          FROM spaces
          WHERE id = ${space.id}
          FOR UPDATE
        `;

        const activeSessions = await transaction.spaceSession.count({
          where: { spaceId: space.id, status: PrismaSpaceSessionStatus.active },
        });
        if (activeSessions > 0) {
          throw new ConflictException('空间使用中，无法删除');
        }

        const pendingReservations = await transaction.spaceReservation.count({
          where: {
            spaceId: space.id,
            status: PrismaSpaceReservationStatus.pending,
            // B-3 fix: 事务内重查与外层预检口径一致，加 reservedAt 范围
            reservedAt: {
              gte: getReservationStatusRange().start,
              lte: getReservationStatusRange().end,
            },
          },
        });
        if (pendingReservations > 0) {
          throw new ConflictException(
            '该空间存在待处理预约，请先取消预约后再删除',
          );
        }

        // 软删除：更新 deletedAt 字段而非物理删除
        await transaction.space.update({
          where: { id: space.id },
          data: { deletedAt: new Date() },
        });

        await closeSortOrderGapAfterRemove(
          transaction,
          space.storeId,
          space.sortOrder,
        );
      },
      { timeout: TX_TIMEOUT_SHORT },
    );

    // 删除空间后列表/看板不再展示该空间
    await this.cacheInvalidatorService.invalidateSpacesReadCaches(
      space.storeId,
    );
    // 二维码图片产物按空间维度单独清理：软删除后 old key 不会再命中，
    // 但 PNG base64 体积较大，是否清理由写路径主动承担，不能只等 TTL。
    await this.cacheInvalidatorService.invalidateSpaceQrImageCache(space.id);
  }

  async markSpaceReady(
    user: AuthenticatedUser,
    spaceId: number,
  ): Promise<SpaceResponseDto> {
    return this.spacesStatusService.markSpaceReady(user, spaceId);
  }

  private async requireUpdatableSpace(
    user: AuthenticatedUser,
    spaceId: number,
  ): Promise<ManagedSpaceRecord> {
    const space = await findManagedSpaceOrThrow(this.prisma, spaceId);

    await this.commerceAccessService.ensureCanAccessStore(
      user,
      space.storeId,
      'space:update',
      '无权操作该门店空间',
    );

    return space;
  }

  private async requireRemovableSpace(
    user: AuthenticatedUser,
    spaceId: number,
  ): Promise<SpaceRemovalCandidate> {
    const space = await findSpaceRemovalCandidateOrThrow(this.prisma, spaceId);

    await this.commerceAccessService.ensureCanAccessStore(
      user,
      space.storeId,
      'space:delete',
      '无权删除该门店空间',
    );

    return space;
  }
}
