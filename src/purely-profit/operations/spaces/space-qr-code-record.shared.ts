import { randomUUID } from 'node:crypto';
import { Prisma } from '@prisma/client';
import type { ConfigService } from '@nestjs/config';
import type { PrismaService } from '../../../prisma/prisma.service';
import { buildSpaceQrTokenSecrets } from '../../../shared/space-qr-token-codec.utils';
import { readSpaceQrTokenKeyConfig } from './spaces.shared';
import type { SpaceQrCodeCiphertextRow } from './space-qr-code.shared';

/**
 * 空间码密文行的读写层（只碰 `spaceQrCode` 一张表）。
 *
 * 与出图、缓存解耦的原因：出图链路只关心「拿到密文与摘要」，
 * 而这里的重点是「读路径不写库」与「并发补建不重复建码」，
 * 混在 service 里会让这两条最容易出事故的约束被淹没。
 */

/** 读密文行的固定取数列：明文列已删除，摘要用于缓存版本段与出图对账。 */
const CIPHERTEXT_ROW_SELECT = {
  tokenCiphertext: true,
  tokenHash: true,
} as const;

/**
 * 读取空间码密文；缺失时补建一条（token 只进内存，不出现在返回值里）。
 *
 * 读路径不写库：已存在直接返回；不存在才补建（历史空间建码遗漏的兜底）。
 * 旧实现用 upsert(update: {})，行已存在时仍会执行 SELECT + UPDATE
 * （还会推 updated_at），预览/下载这类高频读操作不应产生写放大。
 *
 * 并发补建用 P2002（spaceId 唯一约束）兜底：输掉竞争的一方回读已建行，
 * 不会重复建码，也不会让已印物料失效。
 */
export async function findOrCreateSpaceQrCodeCiphertext(
  db: PrismaService,
  configService: ConfigService,
  space: { id: number; storeId: number },
): Promise<SpaceQrCodeCiphertextRow> {
  const existing = await db.spaceQrCode.findUnique({
    where: { spaceId: space.id },
    select: CIPHERTEXT_ROW_SELECT,
  });

  if (existing) {
    return existing;
  }

  try {
    return await db.spaceQrCode.create({
      data: {
        spaceId: space.id,
        storeId: space.storeId,
        ...buildSpaceQrTokenSecrets(
          randomUUID(),
          readSpaceQrTokenKeyConfig(configService),
        ),
      },
      select: CIPHERTEXT_ROW_SELECT,
    });
  } catch (error) {
    const isDuplicate =
      error instanceof Prisma.PrismaClientKnownRequestError &&
      error.code === 'P2002';
    if (!isDuplicate) {
      throw error;
    }

    const raced = await db.spaceQrCode.findUnique({
      where: { spaceId: space.id },
      select: CIPHERTEXT_ROW_SELECT,
    });
    return raced ?? { tokenCiphertext: null, tokenHash: null };
  }
}
