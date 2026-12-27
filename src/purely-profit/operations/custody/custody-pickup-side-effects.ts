// 核销事务提交后的副作用收口：缓存失效、审计留痕、会员/门店实时知情。
// 这些动作失败只记错误日志，绝不反向把「已经落库的取出成功」包装成接口失败。
import { Logger } from '@nestjs/common';
import type { CustodyOrder } from '@prisma/client';
import type { AuditLogService } from '../../../shared/audit-log.service';
import type { CustodyCodeService } from '../../../shared/custody/custody-code.service';
import type { AuthenticatedUser } from '../../auth/strategies/jwt.strategy';
import type { CustodyStatusValue } from './custody.domain';
import type { CustodyRealtimePublisher } from './custody-realtime.publisher';

export interface CustodyPickupSideEffectDeps {
  custodyCodeService: Pick<CustodyCodeService, 'invalidateAfterWrite'>;
  auditLogService: Pick<AuditLogService, 'record'>;
  realtimePublisher: Pick<CustodyRealtimePublisher, 'publishPicked'>;
  logger: Logger;
}

export interface CustodyPickupSideEffectParams {
  storeId: number;
  order: CustodyOrder;
  pickupCode: string;
  qty: number;
  actualRemaining: number;
  actualStatus: CustodyStatusValue;
  user: AuthenticatedUser;
  identityChecked: boolean;
  phoneVerifyReason: string | null;
  now: Date;
}

export async function runCustodyPickupPostCommitSideEffects(
  deps: CustodyPickupSideEffectDeps,
  params: CustodyPickupSideEffectParams,
): Promise<void> {
  const { logger } = deps;
  const { storeId, order, qty, actualRemaining, actualStatus, user } = params;
  try {
    await deps.custodyCodeService.invalidateAfterWrite({
      storeId,
      memberId: order.memberId,
      pickupCode: params.pickupCode,
    });
  } catch (error) {
    logger.error(
      `[custody] 核销后缓存失效失败 storeId=${storeId} orderId=${order.id}: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
  logger.log(
    `[custody] 取出 storeId=${storeId} orderId=${order.id} qty=${qty} 剩余=${actualRemaining}`,
  );
  deps.auditLogService.record({
    userId: user.id,
    action: 'custody.pickup',
    resourceType: 'custody_order',
    resourceId: String(order.id),
    metadata: {
      orderNo: order.orderNo,
      before: { remainingQty: actualRemaining + qty, status: order.status },
      after: { remainingQty: actualRemaining, status: actualStatus },
      qty,
      identityChecked: params.identityChecked,
      phoneVerifyReason: params.phoneVerifyReason,
    },
  });
  try {
    await deps.realtimePublisher.publishPicked(
      storeId,
      order,
      qty,
      actualRemaining,
      user.name ?? '',
      params.now,
    );
  } catch (error) {
    logger.error(
      `[custody] 核销后实时推送失败 storeId=${storeId} orderId=${order.id}: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
}
