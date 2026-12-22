// 开台请求持久化幂等：同键同参回放原结果，同键异参拒绝
import { ConflictException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import {
  SPACE_SESSION_PACKAGE_ERROR_CODE,
  SPACE_SESSION_PACKAGE_MESSAGES,
  spaceSessionPackageError,
} from './space-session-package.errors';

const idempotencyConflictError = (): ConflictException =>
  new ConflictException(
    spaceSessionPackageError(
      SPACE_SESSION_PACKAGE_ERROR_CODE.RULE_IDEMPOTENCY_CONFLICT,
      SPACE_SESSION_PACKAGE_MESSAGES.IDEMPOTENCY_CONFLICT,
    ),
  );

/** Prisma 唯一约束冲突识别（幂等键 / 一券一会话等数据库兜底撞键时用于回放识别） */
export const isPrismaUniqueConstraintError = (error: unknown): boolean =>
  typeof error === 'object' &&
  error !== null &&
  'code' in error &&
  (error as { code?: unknown }).code === 'P2002';

/**
 * 查询幂等记录：
 * - 未命中返回 null（继续正常开台）
 * - 同键同参返回原结果快照（在空间占用/券已用校验前回放）
 * - 同键异参抛冲突错误
 */
export const findOpenIdempotencyReplay = async (
  db: Pick<Prisma.TransactionClient, 'spaceSessionOpenIdempotency'>,
  params: { storeId: number; idempotencyKey: string; requestHash: string },
): Promise<Record<string, unknown> | null> => {
  const record = await db.spaceSessionOpenIdempotency.findUnique({
    where: {
      storeId_idempotencyKey: {
        storeId: params.storeId,
        idempotencyKey: params.idempotencyKey,
      },
    },
  });
  if (!record) {
    return null;
  }
  if (record.requestHash !== params.requestHash) {
    throw idempotencyConflictError();
  }
  if (record.responseSnapshot && typeof record.responseSnapshot === 'object') {
    return record.responseSnapshot as Record<string, unknown>;
  }
  throw idempotencyConflictError();
};

/** 事务内落幂等结果（与会话/明细/绑定同提交，回滚则记录不落库） */
export const createOpenIdempotencyRecord = async (
  tx: Prisma.TransactionClient,
  params: {
    storeId: number;
    idempotencyKey: string;
    requestHash: string;
    sessionId: number;
    responseSnapshot: Prisma.InputJsonValue;
  },
): Promise<void> => {
  await tx.spaceSessionOpenIdempotency.create({
    data: {
      storeId: params.storeId,
      idempotencyKey: params.idempotencyKey,
      requestHash: params.requestHash,
      sessionId: params.sessionId,
      responseSnapshot: params.responseSnapshot,
    },
  });
};
