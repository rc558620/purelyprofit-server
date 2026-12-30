import { Prisma } from '@prisma/client';
import type { Logger } from '@nestjs/common';
import type { PrismaService } from '../../prisma/prisma.service';

export interface WechatProfileInput {
  nickname?: string;
  avatar?: string;
  unionid?: string;
}

export interface WechatProfileCurrentRecord {
  name: string | null;
  avatar: string | null;
  wechatUnionid: string | null;
  wechatNickname: string | null;
  wechatAvatar: string | null;
}

/**
 * 构造微信资料增量更新数据：仅写入与库内不同的字段，通用 name / avatar 只在为空时回填。
 * 全部无变化时返回空对象，由调用方跳过 update 与缓存失效。
 */
export const buildWechatProfileUpdateData = (
  currentUser: WechatProfileCurrentRecord,
  params: WechatProfileInput,
): Prisma.UserUpdateInput => {
  const nicknameChanged =
    params.nickname != null && params.nickname !== currentUser.wechatNickname;
  const avatarChanged =
    params.avatar != null && params.avatar !== currentUser.wechatAvatar;
  const unionidChanged =
    params.unionid != null && params.unionid !== currentUser.wechatUnionid;

  return {
    ...(nicknameChanged && {
      wechatNickname: params.nickname,
      ...(!currentUser.name ? { name: params.nickname } : {}),
    }),
    ...(avatarChanged && {
      wechatAvatar: params.avatar,
      ...(!currentUser.avatar ? { avatar: params.avatar } : {}),
    }),
    ...(unionidChanged && { wechatUnionid: params.unionid }),
  };
};

/**
 * 执行资料更新；unionid 被其他账号占用（换 AppID / 历史脏数据）时去掉 unionid 降级重试，
 * 绝不让一个非登录主键的附加字段把登录打成 500。返回是否实际写库。
 */
export const applyWechatProfileUpdate = async (
  prisma: PrismaService,
  logger: Logger,
  userId: number,
  data: Prisma.UserUpdateInput,
): Promise<boolean> => {
  try {
    await prisma.user.update({ where: { id: userId }, data });
    return true;
  } catch (error) {
    if (!('wechatUnionid' in data) || !isUniqueConstraintError(error)) {
      throw error;
    }
    const fallbackData: Prisma.UserUpdateInput = { ...data };
    delete fallbackData.wechatUnionid;
    logger.warn(
      `updateWechatProfile 用户 ${userId} unionid 冲突，已跳过 unionid 写入`,
    );
    if (Object.keys(fallbackData).length === 0) return false;
    await prisma.user.update({
      where: { id: userId },
      data: fallbackData,
    });
    return true;
  }
};

const isUniqueConstraintError = (error: unknown): boolean =>
  error instanceof Prisma.PrismaClientKnownRequestError &&
  error.code === 'P2002';
