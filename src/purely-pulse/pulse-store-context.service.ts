import {
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import type { AuthenticatedUser } from '../purely-profit/auth/strategies/jwt.strategy';
import { PulseDevModeAccessService } from './dev-mode/pulse-dev-mode-access.service';
import { PrismaService } from '../prisma/prisma.service';
import { RedisService } from '../redis/redis.service';
import type {
  PulseResolvedTargetStore,
  PulseResolveTargetStoreOptions,
  PulseTargetStoreSummary,
} from './pulse-store-context.types';
import { PULSE_TARGET_STORE_SELECT } from './pulse-store-context.types';
import {
  buildPulseSelectedStoreKey,
  buildPulseStoreSummaryKey,
  mapPulseStoreSummary,
} from './pulse-store-context.utils';

/** Pulse 用户选中门店缓存 TTL：24 小时 */
const PULSE_SELECTED_STORE_TTL_SECONDS = 24 * 3600;

/**
 * 门店摘要缓存 TTL（秒）。
 *
 * 只缓存展示字段（名称 / 地址 / 电话 / owner 名），门店改名最多 60s 后生效，
 * 换取每个 Pulse 接口少一次 `store.findUnique`。
 */
const PULSE_STORE_SUMMARY_TTL_SECONDS = 60;

@Injectable()
export class PulseStoreContextService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly redisService: RedisService,
  ) {}

  async switchTargetStore(
    user: AuthenticatedUser,
    storeId: number,
  ): Promise<PulseTargetStoreSummary> {
    const store = await this.findAccessibleStoreById(user, storeId);

    if (!store) {
      throw new ForbiddenException('无权查看该门店，或门店不存在');
    }

    await this.persistSelectedStoreId(user.id, store.id);
    return store;
  }

  async resolveTargetStore(
    user: AuthenticatedUser,
    options?: PulseResolveTargetStoreOptions,
  ): Promise<PulseResolvedTargetStore> {
    const requestedStoreId = options?.requestedStoreId;
    if (requestedStoreId !== undefined) {
      const requestedStore = await this.findAccessibleStoreById(
        user,
        requestedStoreId,
      );
      if (!requestedStore) {
        throw new ForbiddenException('无权查看该门店，或门店不存在');
      }

      if (options?.persistResolvedSelection) {
        await this.persistSelectedStoreId(user.id, requestedStore.id);
      }

      return { store: requestedStore, source: 'requested' };
    }

    const selectedStoreId = await this.readSelectedStoreId(user.id);
    if (selectedStoreId !== null) {
      const selectedStore = await this.findAccessibleStoreById(
        user,
        selectedStoreId,
      );
      if (selectedStore) {
        return { store: selectedStore, source: 'selected' };
      }

      await this.clearSelectedStoreId(user.id);
    }

    return { store: null, source: null };
  }

  async resolveTargetStoreOrThrow(
    user: AuthenticatedUser,
    options?: PulseResolveTargetStoreOptions,
  ): Promise<PulseTargetStoreSummary> {
    const resolved = await this.resolveTargetStore(user, options);
    if (!resolved.store) {
      throw new NotFoundException(
        options?.notFoundMessage ?? '请先选择目标门店',
      );
    }

    return resolved.store;
  }

  async clearSelection(userId: number): Promise<void> {
    await this.clearSelectedStoreId(userId);
  }

  private isDeveloper(user: AuthenticatedUser): boolean {
    return PulseDevModeAccessService.isDeveloper(user);
  }

  private async findAccessibleStoreById(
    user: AuthenticatedUser,
    storeId: number,
  ): Promise<PulseTargetStoreSummary | null> {
    if (this.isDeveloper(user)) {
      return this.findStoreById(storeId);
    }

    if (user.currentMembership?.storeId === storeId) {
      return this.findStoreById(storeId);
    }

    return null;
  }

  /**
   * 读取门店摘要。
   *
   * 先读按 storeId 的短 TTL 缓存：目标门店一旦确定，后续业务缓存命中也就不必
   * 再为「门店名 / owner 名」回表。缓存只含展示字段，不参与权限判定。
   */
  private async findStoreById(
    storeId: number,
  ): Promise<PulseTargetStoreSummary | null> {
    const cacheKey = buildPulseStoreSummaryKey(storeId);
    const cached =
      await this.redisService.getJson<PulseTargetStoreSummary>(cacheKey);
    if (cached) {
      return cached;
    }

    const store = await this.prisma.store.findUnique({
      where: { id: storeId },
      select: PULSE_TARGET_STORE_SELECT,
    });
    if (!store) {
      return null;
    }

    const summary = mapPulseStoreSummary(store);
    await this.redisService.setJson(
      cacheKey,
      summary,
      PULSE_STORE_SUMMARY_TTL_SECONDS,
    );
    return summary;
  }

  private async readSelectedStoreId(userId: number): Promise<number | null> {
    const rawStoreId = await this.redisService.get(
      buildPulseSelectedStoreKey(userId),
    );
    const parsedStoreId = Number.parseInt(rawStoreId ?? '', 10);
    return Number.isNaN(parsedStoreId) ? null : parsedStoreId;
  }

  private async persistSelectedStoreId(
    userId: number,
    storeId: number,
  ): Promise<void> {
    await this.redisService.set(
      buildPulseSelectedStoreKey(userId),
      String(storeId),
      PULSE_SELECTED_STORE_TTL_SECONDS,
    );
  }

  private async clearSelectedStoreId(userId: number): Promise<void> {
    await this.redisService.del(buildPulseSelectedStoreKey(userId));
  }
}
