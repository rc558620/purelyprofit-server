import {
  BadRequestException,
  ForbiddenException,
  Injectable,
} from '@nestjs/common';
import type { AuthenticatedUser } from '../../purely-profit/auth/strategies/jwt.strategy';
import type { ApplyWithdrawalResponseDto } from '../../purely-profit/member/withdrawals/dto/withdrawal-response.dto';
import { PrismaService } from '../../prisma/prisma.service';
import { buildCacheRefreshTaskKey } from '../../redis/keys';
import { RefreshableCacheService } from '../../redis/refreshable-cache.service';
import {
  buildPulseGrowthEarningsLogsCacheKey,
  buildPulseGrowthEarningsOverviewCacheKey,
  buildPulseGrowthEarningsVersionKey,
} from '../pulse.cache-keys';
import {
  PULSE_EARNINGS_LOG_DEFAULT_LIMIT,
  type GetPulseEarningsLogsQueryDto,
  type PulseEarningsLogTypeValue,
  type PulseEarningsLogsResponseDto,
  type PulseEarningsOverviewResponseDto,
  type PulseWithdrawalAccountResponseDto,
} from './dto/pulse-growth-earnings.dto';
import type { UpdatePulseWithdrawalAccountDto } from './dto/pulse-growth-withdrawals.dto';
import { PulseGrowthAccessService } from './growth-access.service';
import {
  buildEarningsLogsResponse,
  buildEarningsOverviewResponse,
  buildWithdrawalAccountResponse,
  parseEarningsLogsCursor,
} from './growth-earnings.domain';
import {
  queryEarningsOverviewData,
  queryEarningsPartner,
  queryPartnerBeanLogs,
  queryWithdrawalAccountPartner,
} from './growth-earnings.query';

const PULSE_GROWTH_EARNINGS_CACHE_TTL_SECONDS = 20;
const PULSE_GROWTH_EARNINGS_REFRESH_AFTER_MS = 10_000;
/** 非分页兼容模式下的默认查询上限，防止全量加载 */
const PULSE_EARNINGS_COMPAT_DEFAULT_LIMIT = 200;

@Injectable()
export class PulseGrowthEarningsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly refreshableCache: RefreshableCacheService,
    private readonly accessService: PulseGrowthAccessService,
  ) {}

  async getEarningsOverview(
    user: AuthenticatedUser,
  ): Promise<PulseEarningsOverviewResponseDto> {
    const store = await this.accessService.resolveTargetStoreForGrowth(user);
    const cacheKey = buildPulseGrowthEarningsOverviewCacheKey(store.id);

    return this.refreshableCache.getOrLoadRefreshableJson<PulseEarningsOverviewResponseDto>(
      {
        cacheKey,
        taskKey: buildCacheRefreshTaskKey(cacheKey),
        versionKey: buildPulseGrowthEarningsVersionKey(store.id),
        ttlSeconds: PULSE_GROWTH_EARNINGS_CACHE_TTL_SECONDS,
        refreshAfterMs: PULSE_GROWTH_EARNINGS_REFRESH_AFTER_MS,
        loadValue: async () => {
          const overviewData = await queryEarningsOverviewData(
            this.prisma,
            store.id,
          );
          return buildEarningsOverviewResponse(overviewData);
        },
      },
    );
  }

  async getEarningsLogs(
    user: AuthenticatedUser,
    query: GetPulseEarningsLogsQueryDto = {},
  ): Promise<PulseEarningsLogsResponseDto> {
    const store = await this.accessService.resolveTargetStoreForGrowth(user);
    const typeFilter = query.type ?? 'all';
    const cursorPagination = this.resolveLogsCursorPagination(query);
    if (!cursorPagination.enabled) {
      return this.getCachedEarningsLogs(store.id, store.ownerName, typeFilter);
    }

    // 流水分页只需要合伙人快照：不带游标的兼容路径走缓存，
    // 带游标时逐页查询，两者都没必要把整店推广记录拉回来。
    const [partner, logs] = await Promise.all([
      queryEarningsPartner(this.prisma, store.id),
      queryPartnerBeanLogs(this.prisma, {
        storeId: store.id,
        typeFilter,
        cursor: cursorPagination.cursor,
        limit: cursorPagination.limit,
      }),
    ]);

    return buildEarningsLogsResponse({
      partner,
      logs,
      ownerName: store.ownerName,
      limit: cursorPagination.limit,
    });
  }

  private async getCachedEarningsLogs(
    storeId: number,
    ownerName: string | null,
    typeFilter: PulseEarningsLogTypeValue,
  ): Promise<PulseEarningsLogsResponseDto> {
    const cacheKey = buildPulseGrowthEarningsLogsCacheKey(storeId, typeFilter);

    return this.refreshableCache.getOrLoadRefreshableJson<PulseEarningsLogsResponseDto>(
      {
        cacheKey,
        taskKey: buildCacheRefreshTaskKey(cacheKey),
        versionKey: buildPulseGrowthEarningsVersionKey(storeId),
        ttlSeconds: PULSE_GROWTH_EARNINGS_CACHE_TTL_SECONDS,
        refreshAfterMs: PULSE_GROWTH_EARNINGS_REFRESH_AFTER_MS,
        loadValue: async () => {
          const [partner, logs] = await Promise.all([
            queryEarningsPartner(this.prisma, storeId),
            queryPartnerBeanLogs(this.prisma, {
              storeId,
              typeFilter,
              limit: PULSE_EARNINGS_COMPAT_DEFAULT_LIMIT,
            }),
          ]);
          return buildEarningsLogsResponse({
            partner,
            logs,
            ownerName,
            limit: PULSE_EARNINGS_COMPAT_DEFAULT_LIMIT,
          });
        },
      },
    );
  }

  private resolveLogsCursorPagination(query: GetPulseEarningsLogsQueryDto): {
    enabled: boolean;
    cursor?: { createdAt: Date; id: number };
    limit?: number;
  } {
    if (query.cursor === undefined && query.limit === undefined) {
      return { enabled: false };
    }

    if (query.cursor === undefined) {
      return {
        enabled: true,
        limit: query.limit ?? PULSE_EARNINGS_LOG_DEFAULT_LIMIT,
      };
    }

    const cursor = parseEarningsLogsCursor(query.cursor);
    if (!cursor) {
      throw new BadRequestException('cursor 格式不合法');
    }

    return {
      enabled: true,
      cursor,
      limit: query.limit ?? PULSE_EARNINGS_LOG_DEFAULT_LIMIT,
    };
  }

  async getWithdrawalAccount(
    user: AuthenticatedUser,
  ): Promise<PulseWithdrawalAccountResponseDto> {
    const store = await this.accessService.resolveTargetStoreForGrowth(user);
    const partner = await queryWithdrawalAccountPartner(this.prisma, store.id);

    return buildWithdrawalAccountResponse(partner);
  }

  async updateWithdrawalAccount(
    user: AuthenticatedUser,
    dto: UpdatePulseWithdrawalAccountDto,
  ): Promise<PulseWithdrawalAccountResponseDto> {
    void dto;
    await this.accessService.resolveTargetStoreForGrowth(user, {
      notFoundMessage: '当前未选中目标商家门店，暂无法操作提现账户',
    });
    throw new ForbiddenException(
      'Pulse 当前按开发者观察态运行，暂不支持代目标商家修改提现账户',
    );
  }

  async applyWithdrawal(
    user: AuthenticatedUser,
    beanAmount: number,
    partnerId?: string,
  ): Promise<ApplyWithdrawalResponseDto> {
    void beanAmount;
    void partnerId;
    await this.accessService.resolveTargetStoreForGrowth(user, {
      notFoundMessage: '当前未选中目标商家门店，暂无法发起提现申请',
    });
    throw new ForbiddenException(
      'Pulse 当前按开发者观察态运行，暂不支持代目标商家发起提现申请',
    );
  }
}
