// 自助订单空间位置标签批量查询（避免列表逐单 N+1 查 space / zone / type）
import type { PrismaService } from '../../prisma/prisma.service';
import type { Prisma } from '@prisma/client';

type SpaceLabelDb = Pick<PrismaService, 'space'> | Prisma.TransactionClient;

type SpaceNameSource = {
  name: string;
  zone?: { name: string } | null;
  type?: { name: string } | null;
} | null;

/** 位置标签：区域 · 类型 · 空间名（空段省略），无空间记录时返回空串 */
export const formatSelfOrderSpaceLabel = (space: SpaceNameSource): string => {
  if (!space) return '';
  const parts = [space.zone?.name, space.type?.name, space.name].filter(
    (part): part is string => Boolean(part),
  );
  return parts.join(' · ') || space.name;
};

/** 按 spaceId 批量读取空间位置标签（区域 · 类型 · 名称），返回 spaceId → 标签映射 */
export const loadSelfOrderSpaceLabels = async (
  db: SpaceLabelDb,
  spaceIds: readonly number[],
): Promise<Map<number, string>> => {
  const uniqueIds = [...new Set(spaceIds.filter((id) => id > 0))];
  if (uniqueIds.length === 0) return new Map();
  const spaces = await db.space.findMany({
    where: { id: { in: uniqueIds } },
    select: {
      id: true,
      name: true,
      zone: { select: { name: true } },
      type: { select: { name: true } },
    },
  });
  return new Map(
    spaces.map((space) => [
      space.id,
      formatSelfOrderSpaceLabel(space) || space.name,
    ]),
  );
};
