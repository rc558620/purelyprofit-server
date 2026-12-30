import { Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { randomBytes, randomUUID } from 'node:crypto';
import type { PrismaService } from '../../prisma/prisma.service';
import type {
  SessionCreateInput,
  SessionRecord,
} from './club-scan-ordering-session.types';

const logger = new Logger('ClubScanOrderingSessionCreate');

/**
 * 串行化创建新会话：事务级咨询锁把同一用户同一桌的「关旧 + 建新」放进临界区，
 * 避免并发请求（重试 / 双击 / 多端同扫）交错关旧建新，后到的把先返回给前端的会话作废。
 */
export const createScanSessionSerialized = async (
  prisma: PrismaService,
  sessionTtlMs: number,
  input: SessionCreateInput,
): Promise<SessionRecord & { diningRoundId: string }> => {
  try {
    return await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`
        SELECT pg_advisory_xact_lock(${input.clubUserId}, ${input.tableId})
      `;
      await tx.scanOrderingSession.updateMany({
        where: {
          clubUserId: input.clubUserId,
          tableId: input.tableId,
          status: 'active',
          deletedAt: null,
        },
        data: {
          status: 'left',
          deletedAt: input.now,
          endedAt: input.now,
        },
      });
      return createSessionRow(tx, sessionTtlMs, input);
    });
  } catch (error) {
    if (!isUniqueConstraintViolation(error)) {
      throw error;
    }
    // P2002 唯一索引兜底仍命中（例如与未走锁的旧版本实例并发）：
    // 绝不清理并发方刚建好的 active 会话（旧逻辑在 catch 里 updateMany 杀掉它，
    // 导致前端响应乱序时拿到已作废会话、进菜单页即 403），直接读回有效会话幂等返回。
    // 注意：Prisma 交互式事务抛错即整体回滚，事务内的 updateMany 不会落库。
    logger.warn(
      `会话创建命中唯一约束 P2002，读回已存在的有效会话幂等返回 ` +
        `(user_id=${input.clubUserId}, table_id=${input.tableId})`,
    );
    const existing = await prisma.scanOrderingSession.findFirst({
      where: {
        clubUserId: input.clubUserId,
        tableId: input.tableId,
        status: 'active',
        deletedAt: null,
      },
      orderBy: { lastActiveAt: 'desc' },
    });
    if (existing) return existing;
    throw error;
  }
};

/** 在事务内按复用窗口确定 diningRoundId 并写入新会话。 */
const createSessionRow = async (
  tx: Prisma.TransactionClient,
  sessionTtlMs: number,
  input: SessionCreateInput,
): Promise<SessionRecord & { diningRoundId: string }> => {
  const existingRound = await tx.scanOrderingSession.findFirst({
    where: {
      storeId: input.storeId,
      tableId: input.tableId,
      clubUserId: input.clubUserId,
      status: { in: ['active', 'left'] },
      // 只允许复用最近一个会话有效期内的 diningRound，防止跨天/跨轮次复用
      // 导致旧会话的退款订单出现在新订单详情中——清桌后的旧会话不应再与当前用餐关联
      lastActiveAt: {
        gte: new Date(input.now.getTime() - sessionTtlMs),
      },
    },
    orderBy: { lastActiveAt: 'desc' },
    select: { diningRoundId: true },
  });
  return tx.scanOrderingSession.create({
    data: {
      storeId: input.storeId,
      tableId: input.tableId,
      clubUserId: input.clubUserId,
      diningRoundId: existingRound?.diningRoundId ?? randomUUID(),
      session: randomBytes(24).toString('base64url'),
      guestCount: input.guestCount ?? 1,
      expiresAt: input.expiresAt,
      lastActiveAt: input.now,
    },
  });
};

const isUniqueConstraintViolation = (error: unknown): boolean =>
  error instanceof Prisma.PrismaClientKnownRequestError &&
  error.code === 'P2002';
