import {
  InternalServerErrorException,
  ServiceUnavailableException,
} from '@nestjs/common';
import * as QRCode from 'qrcode';
import {
  decryptSpaceQrToken,
  hashSpaceQrToken,
  resolveSpaceQrTokenKeys,
  type SpaceQrTokenKeyConfig,
} from '../../../shared/space-qr-token-codec.utils';
import {
  buildSpaceQrPayload,
  hasUsableScanQrBaseUrl,
} from '../scan-qr-payload.utils';
import {
  QR_DOWNLOAD_MARGIN,
  QR_DOWNLOAD_WIDTH,
  QR_ERROR_CORRECTION_LEVEL,
  QR_PREVIEW_MARGIN,
  QR_PREVIEW_WIDTH,
} from './space-qr-code.constants';

/**
 * 空间二维码纯函数层：载荷拼装、密文还原、图片渲染、文件名清洗。
 *
 * 全部无 Nest DI 依赖：配置值由调用方从 ConfigService 读取后传入，
 * 出图产物只由「token + 尺寸 + 静区」决定，因此这一层可以脱离请求上下文复用与单测。
 */

/** 出图目标：spaceId 定位缓存命名空间，tokenHash 作缓存版本段（轮换即换键）。 */
export interface SpaceQrImageTarget {
  spaceId: number;
  tokenHash: string | null;
}

/** 出图规格：尺寸 + 静区，与缓存键一一对应，不同规格不可共用产物。 */
export interface SpaceQrImageVariant {
  width: number;
  margin: number;
}

/** 密文行（库里只存摘要 + 密文，明文列已删除）。 */
export interface SpaceQrCodeCiphertextRow {
  tokenCiphertext: string | null;
  tokenHash: string | null;
}

/**
 * 构建二维码内容。
 *
 * 稳定 URL 优先（微信不识别非 http/https 的自定义协议）。非生产环境未配置
 * SCAN_QR_BASE_URL 时回退历史 purelyclub:// 格式供联调；生产环境（forbidLegacyFallback=true）
 * 禁止静默回退——外部微信扫一扫无法唤起小程序，出图印出即报废物料。
 * 空载荷说明 token 形态非法：必须拦住，否则会出一张扫不出来的图。
 */
export function buildSpaceQrContent(
  token: string,
  scanQrBaseUrl: string | undefined,
  forbidLegacyFallback = false,
): string {
  if (forbidLegacyFallback && !hasUsableScanQrBaseUrl(scanQrBaseUrl)) {
    throw new ServiceUnavailableException(
      '扫码域名 SCAN_QR_BASE_URL 未配置或非法，已阻止生成外部不可扫的空间码',
    );
  }
  const payload = buildSpaceQrPayload(token, { baseUrl: scanQrBaseUrl });
  if (!payload) {
    throw new InternalServerErrorException(
      '空间码内容生成失败，请重新轮换空间码',
    );
  }
  return payload;
}

/**
 * 从密文还原明文 token —— 库里已无明文列，密文是唯一来源。
 *
 * 解不开必须显式报错而不是出图：密钥轮换后静默出一张空/错内容的图，
 * 商家端显示成功、印出来才扫不出来，那是最难排查的一类事故。
 *
 * 解出来的 token 还要和 `tokenHash` 对账：摘要才是扫码查表的键。两者错位时
 * 图能扫、但会落到别的空间，比出不了图更严重，同样必须拦住。
 * `tokenHash` 为空的行是「摘要列上线前」的历史数据，没有可比对目标，放行。
 */
export function restoreSpaceQrToken(
  tokenCiphertext: string | null,
  tokenHash: string | null,
  keyConfig: SpaceQrTokenKeyConfig,
): string {
  if (!tokenCiphertext) {
    throw new InternalServerErrorException(
      '空间码密文缺失，无法重新出图，请轮换空间码后重新下载',
    );
  }

  const token = decryptSpaceQrToken(
    tokenCiphertext,
    resolveSpaceQrTokenKeys(keyConfig),
  );
  if (!token) {
    throw new InternalServerErrorException(
      '空间码密文无法解密：密钥可能已轮换，请检查 ' +
        'SPACE_QR_TOKEN_ENCRYPTION_KEY / SPACE_QR_TOKEN_ENCRYPTION_KEY_PREVIOUS ' +
        '配置，或轮换空间码后重新下载',
    );
  }

  if (tokenHash && hashSpaceQrToken(token) !== tokenHash) {
    throw new InternalServerErrorException(
      '空间码密文与摘要不一致：出图会指向错误空间，请轮换空间码后重新下载',
    );
  }

  return token;
}

/** 弹窗预览图：海报合成用，不带静区（静区由海报白卡提供）。 */
export function renderSpaceQrPreviewDataUrl(content: string): Promise<string> {
  return QRCode.toDataURL(content, {
    errorCorrectionLevel: QR_ERROR_CORRECTION_LEVEL,
    margin: QR_PREVIEW_MARGIN,
    width: QR_PREVIEW_WIDTH,
  });
}

/**
 * 下载图：独立物料，自带静区。
 *
 * 返回 base64 而非 Buffer：缓存层走 JSON 序列化，Buffer 落成 `{type:'Buffer',data:[...]}`
 * 会把 40~80KB 的图膨胀成数百 KB 的数字数组。
 */
export async function renderSpaceQrDownloadPngBase64(
  content: string,
): Promise<string> {
  const png = await QRCode.toBuffer(content, {
    errorCorrectionLevel: QR_ERROR_CORRECTION_LEVEL,
    margin: QR_DOWNLOAD_MARGIN,
    width: QR_DOWNLOAD_WIDTH,
    type: 'png',
  });
  return png.toString('base64');
}

/** 清洗下载文件名中的非法字符（路径分隔符 / 通配符 / 换行），空值兜底为「空间」。 */
export function sanitizeSpaceQrFilename(value: string): string {
  const normalized = value.replace(/[\\/:*?"<>|\r\n]+/g, '-').trim();
  return normalized.slice(0, 80) || '空间';
}
