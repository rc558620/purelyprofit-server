import {
  Injectable,
  InternalServerErrorException,
  Logger,
  NotFoundException,
  OnModuleDestroy,
  OnModuleInit,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import QRCode from 'qrcode';
import { randomBytes } from 'node:crypto';
import { recordHealthCheck } from '../../../observability';
import { reportScanQrBaseUrlStatus } from '../../../shared/scan-qr-base-url-status.utils';
import { isProductionEnvironment } from '../../../shared/qr-public-url.utils';
import { CommerceAccessService } from '../../commerce/commerce-access.service';
import type { AuthenticatedUser } from '../../auth/strategies/jwt.strategy';
import {
  buildScanOrderingTableQrPayload,
  hasUsableScanQrBaseUrl,
} from '../scan-qr-payload.utils';
import type {
  ScanOrderingQrCodeExportItem,
  ScanOrderingQrCodeListItem,
  ScanOrderingQrCodeResponse,
} from './scan-ordering-qr.types';
import { ScanOrderingQrTokenService } from './scan-ordering-qr-token.service';
import { ScanOrderingQrStore } from './scan-ordering-qr.store';

/** 桌台二维码服务常量。 */
const SCAN_ORDERING_QR_CODE_SIZE = 240;

/** 桌码管理所需的权限点：轮换 / 作废 / 导出共用。 */
const QR_CODE_MANAGE_PERMISSION = 'scan-ordering:table-manage';

/**
 * 启动自检最多扫描的密文条数。
 *
 * 密钥轮换事故总是「旧密文先坏」，按 id 升序取最旧的一批命中率最高；
 * 500 次 AES-GCM 解密是毫秒级，不会拖慢启动。
 */
const SCAN_QR_KEY_AUDIT_SCAN_LIMIT = 500;

/**
 * 自检项标识：/healthz、/metrics 与告警规则按此名匹配，发布后不要改名。
 * `error` 表示「密钥与历史桌码不匹配」，需要人工介入（找回旧密钥或轮换桌码）。
 */
const SCAN_ORDERING_QR_KEY_HEALTH_CHECK = 'scan-ordering-qr-encryption-key';

/**
 * 自检复检间隔。
 *
 * 启动自检只是快照：运营在商家端轮换、或执行 `scan:qr:keys --reencrypt` 之后，
 * 状态不该等到下次重启才变绿（否则告警会长期停留在错误结论上）。
 * 500 条上限的扫描是毫秒级，5 分钟一次对数据库没有压力。
 */
const SCAN_QR_KEY_AUDIT_REFRESH_MS = 300_000;

/**
 * 扫码点餐桌码管理服务：编排「权限校验 → 存取 → 出图」。
 *
 * 存取细节在 `ScanOrderingQrStore`，加解密与密钥配置在
 * `ScanOrderingQrTokenService`，本类只保留跨步骤的业务编排。
 */
@Injectable()
export class ScanOrderingQrService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(ScanOrderingQrService.name);
  private auditTimer: NodeJS.Timeout | null = null;
  private auditInFlight = false;

  constructor(
    private readonly commerceAccessService: CommerceAccessService,
    private readonly configService: ConfigService,
    private readonly qrTokenService: ScanOrderingQrTokenService,
    private readonly qrStore: ScanOrderingQrStore,
  ) {}

  /**
   * 启动期把「二维码长期有效性」相关的配置风险显式暴露出来。
   *
   * 只告警不阻断启动：这些配置目前允许缺省（缺省即回退历史行为），
   * 但它们一旦出错，后果是**已印刷物料不可逆失效**，必须能被看见。
   */
  async onModuleInit(): Promise<void> {
    this.reportQrBaseUrlStatus();
    this.qrTokenService.reportEncryptionKeyStatus();
    await this.auditStoredCiphertexts();
    this.scheduleAuditRefresh();
  }

  onModuleDestroy(): void {
    if (this.auditTimer) {
      clearInterval(this.auditTimer);
      this.auditTimer = null;
    }
  }

  /** 周期复检：让运营修复数据后，不需要重启即可恢复绿色。 */
  private scheduleAuditRefresh(): void {
    if (this.auditTimer) {
      return;
    }
    this.auditTimer = setInterval(() => {
      void this.auditStoredCiphertexts();
    }, SCAN_QR_KEY_AUDIT_REFRESH_MS);
    // 不阻止进程退出（测试 / 缩容时无副作用）
    this.auditTimer.unref();
  }

  /**
   * 启动期密文自检：扫最旧的一批密文，把「密钥换过、旧桌码解不开」从
   * 「商家点重新下载才 500」提前到启动即可见。
   *
   * 结论同时登记到 /healthz、/metrics 的自检项，供告警规则消费；
   * 数据库异常不应阻断启动（扫码走摘要，不受影响）。
   */
  private async auditStoredCiphertexts(): Promise<void> {
    // 周期任务与手动触发可能重叠，只保留一次在途扫描
    if (this.auditInFlight) {
      return;
    }
    this.auditInFlight = true;
    try {
      await this.reportCiphertextHealth();
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      recordHealthCheck({
        name: SCAN_ORDERING_QR_KEY_HEALTH_CHECK,
        status: 'unknown',
        details: `audit failed: ${message}`,
      });
      this.logger.warn(`桌码密文自检未执行（不影响启动）：${message}`);
    } finally {
      this.auditInFlight = false;
    }
  }

  private async reportCiphertextHealth(): Promise<void> {
    if (!this.qrTokenService.hasAvailableKeys()) {
      recordHealthCheck({
        name: SCAN_ORDERING_QR_KEY_HEALTH_CHECK,
        status: 'unknown',
        details: 'no encryption key configured',
      });
      return;
    }

    const rows = await this.qrStore.findCiphertextRows(
      SCAN_QR_KEY_AUDIT_SCAN_LIMIT,
    );
    const undecryptableTableIds: number[] = [];
    const hashMismatchTableIds: number[] = [];
    for (const row of rows) {
      if (!row.tokenCiphertext) {
        continue;
      }
      const verdict = this.qrTokenService.verifyStoredToken(
        row.tokenCiphertext,
        row.tokenHash,
      );
      if (verdict === 'undecryptable') {
        undecryptableTableIds.push(row.tableId);
      } else if (verdict === 'hash-mismatch') {
        hashMismatchTableIds.push(row.tableId);
      }
    }

    const failedCount =
      undecryptableTableIds.length + hashMismatchTableIds.length;
    if (failedCount === 0) {
      recordHealthCheck({
        name: SCAN_ORDERING_QR_KEY_HEALTH_CHECK,
        status: 'ok',
        details: `scanned=${rows.length} undecryptable=0 hashMismatch=0`,
      });
      return;
    }

    const affectedTableIds = [
      ...new Set([...undecryptableTableIds, ...hashMismatchTableIds]),
    ];
    recordHealthCheck({
      name: SCAN_ORDERING_QR_KEY_HEALTH_CHECK,
      status: 'error',
      details:
        `scanned=${rows.length} undecryptable=${undecryptableTableIds.length} ` +
        `hashMismatch=${hashMismatchTableIds.length} ` +
        `tableIds=${affectedTableIds.slice(0, 10).join(',')}` +
        `${affectedTableIds.length > 10 ? ',...' : ''}`,
    });
    this.logger.error(
      `桌码密钥自检失败：抽查 ${rows.length} 条有效桌码密文，` +
        `解不开 ${undecryptableTableIds.length} 条、密文与摘要错位 ${hashMismatchTableIds.length} 条，` +
        `tableId: ${affectedTableIds.slice(0, 10).join(', ')}` +
        `${affectedTableIds.length > 10 ? ' ...' : ''}。` +
        '修复：旧密钥仍可用时填 SCAN_ORDERING_QR_TOKEN_ENCRYPTION_KEY_PREVIOUS 后执行 ' +
        'pnpm scan:qr:keys --reencrypt --apply；密钥已丢失则只能在商家端「轮换二维码」重生',
    );
  }

  async rotateQrCode(
    user: AuthenticatedUser,
    tableId: number,
  ): Promise<ScanOrderingQrCodeResponse> {
    const storeId = await this.requireTableStoreId(user, tableId);
    return this.createQrCode(storeId, tableId, true);
  }

  async getCurrentQrCode(
    user: AuthenticatedUser,
    tableId: number,
  ): Promise<ScanOrderingQrCodeResponse> {
    const storeId = await this.requireTableStoreId(user, tableId);
    const qrCode = await this.qrStore.findActiveQrCode(storeId, tableId);
    if (!qrCode) {
      throw new NotFoundException('当前桌台没有有效二维码');
    }
    if (!qrCode.tokenCiphertext) {
      throw new NotFoundException(
        '当前桌码为历史版本，无法重新下载，请明确轮换后使用新桌码',
      );
    }

    const token = this.qrTokenService.decryptToken(qrCode.tokenCiphertext, {
      tableId,
      qrCodeId: qrCode.id,
      tokenHash: qrCode.tokenHash,
    });
    const payload = this.resolveTableQrPayload(token);
    return this.toQrCodeResponse({
      id: qrCode.id,
      tableId,
      version: qrCode.version,
      token,
      payload,
    });
  }

  async listQrCodes(
    user: AuthenticatedUser,
    tableId: number,
  ): Promise<ScanOrderingQrCodeListItem[]> {
    const storeId = await this.requireTableStoreId(user, tableId);
    return this.qrStore.listQrCodes(storeId, tableId);
  }

  async revokeQrCode(
    user: AuthenticatedUser,
    tableId: number,
    qrCodeId: number,
  ): Promise<void> {
    const storeId = await this.requireTableStoreId(user, tableId);
    const revoked = await this.qrStore.revokeQrCode(storeId, tableId, qrCodeId);
    if (!revoked) throw new NotFoundException('有效桌码不存在');
    await this.qrStore.invalidateListCache(storeId, tableId);
  }

  async exportQrCodes(
    user: AuthenticatedUser,
  ): Promise<ScanOrderingQrCodeExportItem[]> {
    const storeId = await this.commerceAccessService.resolveSingleStoreId(
      user,
      undefined,
      QR_CODE_MANAGE_PERMISSION,
      '无权导出扫码点餐桌码',
    );
    return this.qrStore.listExportItems(storeId);
  }

  async createInitialQrCode(
    storeId: number,
    tableId: number,
  ): Promise<ScanOrderingQrCodeResponse> {
    return this.createQrCode(storeId, tableId, false);
  }

  /**
   * 桌码 / 空间码共用的扫码域名状态。
   *
   * ⚠️ 域名一旦写进已印刷物料就是永久资产：换域名 / 备案注销 / 微信
   * 「扫普通链接二维码」规则被删，都会让全部已印桌码与空间码同时失效，且服务端
   * 无法补救（改不了纸上印的内容；微信按 URL 文本前缀匹配规则，也不会去
   * fetch 旧域名做跳转）。因此「配了但被判定非法」这种静默回退要显式告警。
   *
   * 逻辑抽到 `reportScanQrBaseUrlStatus`：空间码（`SpaceQrCodeService`）复用
   * 同一份实现，且按域名取值去重，两个 service 只播报一次。
   */
  private reportQrBaseUrlStatus(): void {
    reportScanQrBaseUrlStatus(
      this.logger,
      this.configService.get<string>('club.scanQrBaseUrl'),
    );
  }

  /** 校验操作者对桌台所属门店的管理权限，并确认桌台存在。 */
  private async requireTableStoreId(
    user: AuthenticatedUser,
    tableId: number,
  ): Promise<number> {
    const storeId = await this.commerceAccessService.resolveSingleStoreId(
      user,
      undefined,
      QR_CODE_MANAGE_PERMISSION,
      '无权管理扫码点餐桌码',
    );
    const exists = await this.qrStore.existsTable(storeId, tableId);
    if (!exists) throw new NotFoundException('扫码点餐桌台不存在');
    return storeId;
  }

  private async createQrCode(
    storeId: number,
    tableId: number,
    revokeCurrentCode: boolean,
  ): Promise<ScanOrderingQrCodeResponse> {
    const token = randomBytes(32).toString('base64url');
    const secrets = this.qrTokenService.buildTokenSecrets(token);
    // 先解析并校验载荷再落库：生产环境缺域名直接拒绝出码，
    // 绝不能先把当前有效桌码作废了才抛错让商家拿不到新图。
    const payload = this.resolveTableQrPayload(token);

    const qrCode = await this.qrStore.createNextVersion({
      storeId,
      tableId,
      secrets,
      revokeCurrentCode,
    });

    await this.qrStore.invalidateListCache(storeId, tableId);
    return this.toQrCodeResponse({
      id: qrCode.id,
      tableId,
      version: qrCode.version,
      token,
      payload,
    });
  }

  /**
   * 解析桌码载荷：优先 `{baseUrl}/t/{token}` 稳定 URL（「扫普通链接二维码」要求 http/https URL）。
   *
   * 生产环境 `SCAN_QR_BASE_URL` 未配置或被 sanitize 拒绝时直接抛错，不再静默回退裸 token ——
   * 裸 token 外部微信扫一扫无法唤起小程序，商家看到成功出图印出来就是报废物料。
   * 非生产环境保留裸 token 回退供本机联调。
   */
  private resolveTableQrPayload(token: string): string {
    const baseUrl = this.configService.get<string>('club.scanQrBaseUrl');
    if (isProductionEnvironment() && !hasUsableScanQrBaseUrl(baseUrl)) {
      throw new ServiceUnavailableException(
        '扫码域名 SCAN_QR_BASE_URL 未配置或非法，已阻止生成外部不可扫的裸 token 桌码',
      );
    }
    const payload = buildScanOrderingTableQrPayload(token, { baseUrl });
    // 空载荷说明 token 形态非法（正常由本服务生成，出现即内部错误），同样必须拦住。
    if (!payload) {
      throw new InternalServerErrorException(
        '桌码内容生成失败，请重新轮换桌码',
      );
    }
    return payload;
  }

  private async toQrCodeResponse(input: {
    id: number;
    tableId: number;
    version: number;
    token: string;
    payload: string;
  }): Promise<ScanOrderingQrCodeResponse> {
    const qrCodeImageUrl = await QRCode.toDataURL(input.payload, {
      width: SCAN_ORDERING_QR_CODE_SIZE,
      margin: 0,
      type: 'image/png',
    });
    return {
      id: input.id,
      tableId: input.tableId,
      version: input.version,
      token: input.token,
      qrCodeImageUrl,
    };
  }
}
