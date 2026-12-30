import { randomUUID } from 'node:crypto';
import {
  Injectable,
  Logger,
  NotFoundException,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { AuthenticatedUser } from '../../auth/strategies/jwt.strategy';
import { CommerceAccessService } from '../../commerce/commerce-access.service';
import { PrismaService } from '../../../prisma/prisma.service';
import { reportScanQrBaseUrlStatus } from '../../../shared/scan-qr-base-url-status.utils';
import { isProductionEnvironment } from '../../../shared/qr-public-url.utils';
import { buildSpaceQrTokenSecrets } from '../../../shared/space-qr-token-codec.utils';
import {
  buildCacheRefreshTaskKey,
  buildSpaceQrImageCacheKey,
} from '../../../redis/cache-keys';
import { RefreshableCacheService } from '../../../redis/refreshable-cache.service';
import { readSpaceQrTokenKeyConfig } from './spaces.shared';
import {
  QR_DOWNLOAD_MARGIN,
  QR_DOWNLOAD_WIDTH,
  QR_PREVIEW_MARGIN,
  QR_PREVIEW_WIDTH,
  SPACE_QR_IMAGE_CACHE_REFRESH_AFTER_MS,
  SPACE_QR_IMAGE_CACHE_TTL_SECONDS,
  SPACE_QR_KEY_AUDIT_REFRESH_MS,
} from './space-qr-code.constants';
import {
  auditSpaceQrStoredCiphertexts,
  reportSpaceQrEncryptionKeyStatus,
} from './space-qr-code-key-audit.shared';
import { findOrCreateSpaceQrCodeCiphertext } from './space-qr-code-record.shared';
import {
  buildSpaceQrContent,
  renderSpaceQrDownloadPngBase64,
  renderSpaceQrPreviewDataUrl,
  restoreSpaceQrToken,
  sanitizeSpaceQrFilename,
  type SpaceQrImageTarget,
  type SpaceQrImageVariant,
} from './space-qr-code.shared';

export interface SpaceQrCodePreview {
  spaceId: number;
  spaceName: string;
  content: string;
  imageDataUrl: string;
}

export interface SpaceQrCodeDownload {
  filename: string;
  png: Buffer;
}

/** 有权访问的空间（含出图所需的门店名） */
interface AccessibleSpace {
  id: number;
  name: string;
  storeId: number;
  store: { name: string };
}

/** 可出图的空间码记录：明文 token 只存在于本次请求的内存里 */
interface AccessibleSpaceQrCode {
  token: string;
  /** 图片缓存版本段：tokenHash 变化即换键，保证轮换后不会复用旧图 */
  tokenHash: string | null;
  space: { id: number; name: string; store: { name: string } };
}

/**
 * 空间二维码：预览 / 轮换 / 下载。
 *
 * 载荷拼装、密文还原、PNG 渲染与文件名清洗在 `space-qr-code.shared`，
 * 启动期配置告警与历史密文自检在 `space-qr-code-key-audit.shared`；
 * 本类只保留「取空间 → 取 token → 出图（带缓存）」的主线。
 */
@Injectable()
export class SpaceQrCodeService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(SpaceQrCodeService.name);
  private auditTimer: NodeJS.Timeout | null = null;
  private auditInFlight = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly commerceAccessService: CommerceAccessService,
    private readonly configService: ConfigService,
    private readonly refreshableCache: RefreshableCacheService,
  ) {}

  /**
   * 启动期把「已印刷空间码」相关的配置风险显式暴露出来。
   *
   * 只告警不阻断启动：非生产环境域名缺省回退历史 `purelyclub://` 格式供联调；
   * 生产环境缺省/非法时出码直接报错（503），但启动播报仍需让配置问题尽早可见。
   *
   * 与桌码共用 `reportScanQrBaseUrlStatus`（同一份 `SCAN_QR_BASE_URL`），
   * 按域名取值去重，两处 service 只播报一次。
   */
  async onModuleInit(): Promise<void> {
    reportScanQrBaseUrlStatus(
      this.logger,
      this.configService.get<string>('club.scanQrBaseUrl'),
    );
    reportSpaceQrEncryptionKeyStatus(this.configService, this.logger);
    await this.auditStoredCiphertexts();
    this.scheduleAuditRefresh();
  }

  onModuleDestroy(): void {
    if (this.auditTimer) {
      clearInterval(this.auditTimer);
      this.auditTimer = null;
    }
  }

  async getPreview(
    user: AuthenticatedUser,
    spaceId: number,
  ): Promise<SpaceQrCodePreview> {
    const record = await this.getAccessibleQrCode(user, spaceId);
    const content = this.buildQrContent(record.token);

    return {
      spaceId: record.space.id,
      spaceName: record.space.name,
      content,
      imageDataUrl: await this.loadPreviewImage(
        { spaceId: record.space.id, tokenHash: record.tokenHash },
        content,
      ),
    };
  }

  async rotate(
    user: AuthenticatedUser,
    spaceId: number,
  ): Promise<SpaceQrCodePreview> {
    const space = await this.getAccessibleSpace(user, spaceId);
    const token = randomUUID();
    const secrets = buildSpaceQrTokenSecrets(
      token,
      readSpaceQrTokenKeyConfig(this.configService),
    );
    // 先拼装并校验载荷再 upsert：生产域名未配/非法时直接抛错，
    // 不能把库里唯一的空间码 token 覆盖掉才让商家拿到失败响应（旧码随之作废）。
    const content = this.buildQrContent(token);
    // 轮换后 tokenHash 必然变化 → 图片缓存键随之变化：
    // 这里不需要显式失效，旧键已不可能再被读到，随 TTL 自然回收。
    const rotated = await this.prisma.spaceQrCode.upsert({
      where: { spaceId: space.id },
      create: {
        spaceId: space.id,
        storeId: space.storeId,
        ...secrets,
        rotatedAt: new Date(),
      },
      update: {
        ...secrets,
        revokedAt: null,
        rotatedAt: new Date(),
      },
      select: { tokenHash: true },
    });
    // 明文只在本次轮换的内存里：出图直接用它，不再回读（库里没有明文列）
    return {
      spaceId: space.id,
      spaceName: space.name,
      content,
      imageDataUrl: await this.loadPreviewImage(
        { spaceId: space.id, tokenHash: rotated.tokenHash },
        content,
      ),
    };
  }

  async download(
    user: AuthenticatedUser,
    spaceId: number,
  ): Promise<SpaceQrCodeDownload> {
    const record = await this.getAccessibleQrCode(user, spaceId);

    return {
      filename: `${sanitizeSpaceQrFilename(record.space.store.name)}-${sanitizeSpaceQrFilename(record.space.name)}-二维码.png`,
      png: await this.loadDownloadPng(
        { spaceId: record.space.id, tokenHash: record.tokenHash },
        this.buildQrContent(record.token),
      ),
    };
  }

  /** 周期复检：让运营修复密钥 / 数据后，不需要重启即可恢复绿色。 */
  private scheduleAuditRefresh(): void {
    if (this.auditTimer) {
      return;
    }
    this.auditTimer = setInterval(() => {
      void this.auditStoredCiphertexts();
    }, SPACE_QR_KEY_AUDIT_REFRESH_MS);
    // 不阻止进程退出（测试 / 缩容时无副作用）
    this.auditTimer.unref();
  }

  /** 周期任务与手动触发可能重叠，只保留一次在途扫描。 */
  private async auditStoredCiphertexts(): Promise<void> {
    if (this.auditInFlight) {
      return;
    }
    this.auditInFlight = true;
    try {
      await auditSpaceQrStoredCiphertexts(
        this.prisma,
        this.configService,
        this.logger,
      );
    } finally {
      this.auditInFlight = false;
    }
  }

  /**
   * 出图缓存统一入口（弹窗图与下载图共用）。
   *
   * 安全边界：
   * - 缓存的**值与键都不含明文 token**：键的版本段是 tokenHash（sha256 摘要），
   *   值是 base64 图片产物；
   * - tokenHash 缺失（该字段上线前的历史行）时**不缓存**，直接渲染 ——
   *   宁可多花一次 CPU，也不能用可能不变的键把图片缓存住导致轮换后出旧图；
   * - 后台刷新闭包会持有本次请求的明文 token（渲染入参），只存活在进程内存的
   *   定时任务里，不写 Redis、不写日志。
   */
  private async loadQrImage(
    target: SpaceQrImageTarget,
    variant: SpaceQrImageVariant,
    render: () => Promise<string>,
  ): Promise<string> {
    if (!target.tokenHash) {
      return render();
    }

    const cacheKey = buildSpaceQrImageCacheKey(target.spaceId, {
      version: target.tokenHash,
      width: variant.width,
      margin: variant.margin,
    });

    return this.refreshableCache.getOrLoadRefreshableJson({
      cacheKey,
      taskKey: buildCacheRefreshTaskKey(cacheKey),
      ttlSeconds: SPACE_QR_IMAGE_CACHE_TTL_SECONDS,
      refreshAfterMs: SPACE_QR_IMAGE_CACHE_REFRESH_AFTER_MS,
      loadValue: render,
    });
  }

  /** 弹窗预览图：海报合成用，不带静区（静区由海报白卡提供） */
  private async loadPreviewImage(
    target: SpaceQrImageTarget,
    content: string,
  ): Promise<string> {
    return this.loadQrImage(
      target,
      { width: QR_PREVIEW_WIDTH, margin: QR_PREVIEW_MARGIN },
      () => renderSpaceQrPreviewDataUrl(content),
    );
  }

  /** 下载图：独立物料，自带静区；缓存 base64 而非 Buffer，避免 JSON 序列化膨胀 */
  private async loadDownloadPng(
    target: SpaceQrImageTarget,
    content: string,
  ): Promise<Buffer> {
    const base64 = await this.loadQrImage(
      target,
      { width: QR_DOWNLOAD_WIDTH, margin: QR_DOWNLOAD_MARGIN },
      () => renderSpaceQrDownloadPngBase64(content),
    );

    return Buffer.from(base64, 'base64');
  }

  private async getAccessibleQrCode(
    user: AuthenticatedUser,
    spaceId: number,
  ): Promise<AccessibleSpaceQrCode> {
    const space = await this.getAccessibleSpace(user, spaceId);

    const qrCode = await findOrCreateSpaceQrCodeCiphertext(
      this.prisma,
      this.configService,
      space,
    );

    return {
      token: restoreSpaceQrToken(
        qrCode.tokenCiphertext,
        qrCode.tokenHash,
        readSpaceQrTokenKeyConfig(this.configService),
      ),
      tokenHash: qrCode.tokenHash,
      space,
    };
  }

  private async getAccessibleSpace(
    user: AuthenticatedUser,
    spaceId: number,
  ): Promise<AccessibleSpace> {
    const space = await this.prisma.space.findFirst({
      where: { id: spaceId, deletedAt: null },
      select: {
        id: true,
        name: true,
        storeId: true,
        store: { select: { name: true } },
      },
    });
    if (!space) {
      throw new NotFoundException('空间不存在或已删除');
    }

    await this.commerceAccessService.ensureCanAccessStore(
      user,
      space.storeId,
      'space:view',
      '无权查看该门店空间二维码',
    );

    return space;
  }

  /** 出图内容：域名由配置读取后交给纯函数拼装（缺省回退历史协议）。 */
  private buildQrContent(token: string): string {
    return buildSpaceQrContent(
      token,
      this.configService.get<string>('club.scanQrBaseUrl'),
      isProductionEnvironment(),
    );
  }
}
