import { Logger } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import { recordHealthCheck } from '../../../observability';
import type { PrismaService } from '../../../prisma/prisma.service';
import { isProductionEnvironment } from '../../../shared/qr-public-url.utils';
import {
  decryptSpaceQrToken,
  resolveSpaceQrTokenKeys,
} from '../../../shared/space-qr-token-codec.utils';
import { readSpaceQrTokenKeyConfig } from './spaces.shared';
import {
  SPACE_QR_KEY_AUDIT_SCAN_LIMIT,
  SPACE_QR_KEY_HEALTH_CHECK,
} from './space-qr-code.constants';

/**
 * 空间码启动期诊断：配置告警 + 历史密文自检。
 *
 * 从 `SpaceQrCodeService` 抽出的原因：这两件事只在启动与定时复检时执行，
 * 失败也不阻断启动，与「预览 / 轮换 / 下载」主链路没有交集。留在 service 里
 * 会让出图逻辑被上百行诊断代码淹没，也让密钥事故的修复指引难以定位。
 */

/**
 * 空间码加密密钥状态。
 *
 * 未显式配置 `SPACE_QR_TOKEN_ENCRYPTION_KEY` 时密钥由 JWT_SECRET 派生，
 * JWT_SECRET 轮换会让历史空间码的密文全部解不开 —— 扫码不受影响（走摘要），
 * 但明文列已删除，商家端「预览 / 下载」只能靠轮换空间码恢复（已印物料作废）。
 */
export function reportSpaceQrEncryptionKeyStatus(
  configService: ConfigService,
  logger: Logger,
): void {
  if (configService.get<string>('space.qrTokenEncryptionKey')) {
    return;
  }

  const message =
    '未配置 SPACE_QR_TOKEN_ENCRYPTION_KEY，空间码加密密钥由 JWT_SECRET 派生：' +
    'JWT_SECRET 轮换后历史空间码将无法解密，商家端重新出图会失败且只能轮换空间码。' +
    '请显式配置 32 字节 Base64 密钥（轮换期间可用 ' +
    'SPACE_QR_TOKEN_ENCRYPTION_KEY_PREVIOUS 保留旧密钥）';

  if (isProductionEnvironment()) {
    logger.error(message);
    return;
  }
  logger.warn(message);
}

/**
 * 启动期密文自检：把「密钥换过、旧密文解不开」从线上事故降级为启动告警。
 *
 * 该故障的隐蔽性在于：扫码走 `tokenHash` 完全正常，只有商家点「预览 / 下载」
 * 才会 500 —— 往往要等到有人在店里重新打印时才暴露。这里在启动时主动验一遍。
 *
 * 只告警、不阻断启动：扫码链路不依赖本密钥，让服务起不来比少一张图更糟。
 */
export async function auditSpaceQrStoredCiphertexts(
  prisma: PrismaService,
  configService: ConfigService,
  logger: Logger,
): Promise<void> {
  try {
    await reportUndecryptableCiphertexts(prisma, configService, logger);
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    // 「检查没跑完」既不能当成正常也不能当成异常结论，单独登记为 unknown 供告警区分
    recordHealthCheck({
      name: SPACE_QR_KEY_HEALTH_CHECK,
      status: 'unknown',
      details: `audit failed: ${message}`,
    });
    logger.warn(`空间码密文自检未执行（不影响启动）：${message}`);
  }
}

async function reportUndecryptableCiphertexts(
  prisma: PrismaService,
  configService: ConfigService,
  logger: Logger,
): Promise<void> {
  const keys = resolveSpaceQrTokenKeys(
    readSpaceQrTokenKeyConfig(configService),
  );
  if (keys.length === 0) {
    recordHealthCheck({
      name: SPACE_QR_KEY_HEALTH_CHECK,
      status: 'unknown',
      details: 'no encryption key configured',
    });
    return;
  }

  const rows = await prisma.spaceQrCode.findMany({
    where: { tokenCiphertext: { not: null } },
    select: { spaceId: true, tokenCiphertext: true },
    orderBy: { id: 'asc' },
    take: SPACE_QR_KEY_AUDIT_SCAN_LIMIT,
  });

  const undecryptableSpaceIds = rows
    .filter(
      (row) =>
        row.tokenCiphertext !== null &&
        decryptSpaceQrToken(row.tokenCiphertext, keys) === null,
    )
    .map((row) => row.spaceId);
  if (undecryptableSpaceIds.length === 0) {
    recordHealthCheck({
      name: SPACE_QR_KEY_HEALTH_CHECK,
      status: 'ok',
      details: `scanned=${rows.length} undecryptable=0`,
    });
    return;
  }

  recordHealthCheck({
    name: SPACE_QR_KEY_HEALTH_CHECK,
    status: 'error',
    details:
      `scanned=${rows.length} undecryptable=${undecryptableSpaceIds.length} ` +
      `spaceIds=${undecryptableSpaceIds.slice(0, 10).join(',')}` +
      `${undecryptableSpaceIds.length > 10 ? ',...' : ''}`,
  });
  logger.error(
    `空间码密钥自检失败：抽查 ${rows.length} 条历史密文，` +
      `${undecryptableSpaceIds.length} 条无法用当前密钥解密` +
      `（SPACE_QR_TOKEN_ENCRYPTION_KEY / _PREVIOUS / JWT_SECRET 派生均失败），` +
      `spaceId: ${undecryptableSpaceIds.slice(0, 10).join(', ')}` +
      `${undecryptableSpaceIds.length > 10 ? ' ...' : ''}。` +
      '修复：找回旧密钥填入 SPACE_QR_TOKEN_ENCRYPTION_KEY_PREVIOUS（无需轮换，已印物料保持有效），' +
      '或执行 pnpm space:qr:keys --rotate-broken --apply 重新生成（已印二维码立即失效）',
  );
}
