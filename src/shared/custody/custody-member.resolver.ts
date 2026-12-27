import type { Prisma } from '@prisma/client';
import type { PrismaService } from '../../prisma/prisma.service';

/** 未绑定真实手机号用户的占位 phone 前缀（不是真实手机号，不能用于无主档案认领） */
const PLACEHOLDER_PHONE_PREFIX = 'club_wechat:';

export interface CustodyMemberIdentity {
  /** 当前登录账号 ID（members.club_user_id 权威锚点） */
  clubUserId: number;
  /** 当前账号手机号，仅用于认领 clubUserId 仍为 null 的历史无主档案 */
  phone?: string | null;
}

/**
 * 定位当前登录用户在某门店的会员档案 ID（C 端客存接口与实时房间共用同一口径）。
 *
 * 严格对齐 club-store-access 的两层身份规则，顺序不能换：
 * 1. `(storeId, clubUserId)` 权威锚点：不受换绑手机号影响，也绝不会命中他人的档案；
 * 2. 锚点落空才按 `(storeId, phone, clubUserId: null)` 认领**无主**档案——
 *    同店可能存在两条相同手机号档案，若不限定 clubUserId 为 null，或只按 phone
 *    无排序 findFirst，会命中别人已绑定的档案，导致串看/代确认/冒领客存。
 *
 * 已删除或已封禁（banned）档案视同不存在，返回 null。
 */
export async function resolveCustodyMemberId(
  prisma: Pick<PrismaService, 'member'>,
  storeId: number,
  identity: CustodyMemberIdentity,
): Promise<number | null> {
  const baseWhere: Prisma.MemberWhereInput = {
    storeId,
    deletedAt: null,
    status: { not: 'banned' },
  };

  const boundMember = await prisma.member.findFirst({
    where: { ...baseWhere, clubUserId: identity.clubUserId },
    select: { id: true },
    orderBy: { id: 'asc' },
  });
  if (boundMember) {
    return boundMember.id;
  }

  const normalizedPhone = (identity.phone ?? '').trim();
  if (
    !normalizedPhone ||
    normalizedPhone.startsWith(PLACEHOLDER_PHONE_PREFIX)
  ) {
    return null;
  }

  const orphanMember = await prisma.member.findFirst({
    where: {
      ...baseWhere,
      phone: normalizedPhone,
      clubUserId: null,
    },
    select: { id: true },
    orderBy: { id: 'asc' },
  });
  return orphanMember?.id ?? null;
}
