// 开台事务体内编排（普通券/无券链路与空间套餐链路共用同一事务边界）
import { ConflictException, NotFoundException } from '@nestjs/common';
import {
  SpaceReservationStatus as PrismaSpaceReservationStatus,
  SpaceSessionStatus as PrismaSpaceSessionStatus,
  type Prisma,
} from '@prisma/client';
import { CommissionCoreService } from '../commission/commission-core.service';
import type { CommissionAssignmentRecord } from '../commission/commission.types';
import {
  assertOrdinaryVoucherBillingConfirmed,
  bindVoucherOnOpen,
  type BindVoucherResult,
} from './space-session-voucher.shared';
import { reserveMemberCardTimes } from './space-session-card.shared';
import { toSpaceSessionResponse } from './space-sessions.mapper';
import type { SpaceSessionResponseDto } from './dto/space-session.dto';
import { buildOpenSessionCreateData } from './space-session-open-create.shared';
import { resolveOpenSessionMemberCardSnapshot } from './space-session-open-card.shared';
import {
  createSpacePackageOpenSession,
  deductPackageInventoryAndBind,
} from './space-session-package-session.helper';
import {
  lockAndValidateSpacePackageOrder,
  type SpacePackageOpenOperator,
} from './space-session-package-open.helper';
import { createOpenIdempotencyRecord } from './space-session-open-idempotency.helper';
import type { SpacePackageOrderRecord } from './space-session-package-order.shared';
import type { OpenSessionSpaceContext } from './space-session-open-create.shared';
import type {
  NormalizedOpenSessionPayload,
  SpaceSessionRecord,
} from './space-sessions.types';

export interface ExecuteOpenSessionTransactionInput {
  space: OpenSessionSpaceContext & { typeId: number };
  payload: NormalizedOpenSessionPayload;
  packageOrder: SpacePackageOrderRecord | null;
  operator: SpacePackageOpenOperator;
  canViewCommission: boolean;
  requestHash: string;
  commissionCoreService: CommissionCoreService;
}

export interface ExecuteOpenSessionTransactionOutput {
  sessionId: number;
  responseDto: SpaceSessionResponseDto;
  bindResult: BindVoucherResult;
  /** 事务内创建的完整会话记录（供事务提交后复用计算实时预览，避免二次回查） */
  sessionRecord: SpaceSessionRecord;
}

/** 开台事务体：行锁 → 复检 → 预约履约 → 建会话/履约行/出库/绑券 → 幂等落库 */
export const executeOpenSessionTransaction = async (
  transaction: Prisma.TransactionClient,
  input: ExecuteOpenSessionTransactionInput,
): Promise<ExecuteOpenSessionTransactionOutput> => {
  const { space, payload } = input;
  await transaction.$queryRaw`
    SELECT id FROM spaces WHERE id = ${space.id} FOR UPDATE
  `;
  const lockedSpace = await transaction.space.findUnique({
    where: { id: space.id },
    select: { deletedAt: true },
  });
  if (!lockedSpace || lockedSpace.deletedAt) {
    throw new NotFoundException('空间不存在或已删除');
  }
  const activeSession = await transaction.spaceSession.findFirst({
    where: {
      spaceId: space.id,
      status: PrismaSpaceSessionStatus.active,
    },
    select: { id: true },
  });
  if (activeSession) {
    throw new ConflictException('空间当前使用中，无法重复开台');
  }
  if (payload.reservationId !== undefined) {
    await fulfilOpenSessionReservation(transaction, {
      reservationId: payload.reservationId,
      storeId: space.storeId,
      spaceId: space.id,
    });
  }

  let sessionRecord: SpaceSessionRecord;
  let bindResult: BindVoucherResult = { bound: false };
  if (input.packageOrder) {
    const packageSpace = {
      id: space.id,
      storeId: space.storeId,
      typeId: space.typeId,
      capacity: space.capacity ?? null,
    };
    const context = await lockAndValidateSpacePackageOrder(transaction, {
      orderId: input.packageOrder.id,
      storeId: space.storeId,
      space: packageSpace,
      flags: {
        guestCount: payload.guestCount,
        openQuoteVersion: payload.openQuoteVersion,
        packageServiceAssignments: payload.packageServiceAssignments,
      },
    });
    const created = await createSpacePackageOpenSession(transaction, {
      space: packageSpace,
      context,
      payload: {
        guestName: payload.guestName,
        guestPhone: payload.guestPhone,
        guestCount: payload.guestCount,
        customerId: payload.customerId,
        reservationId: payload.reservationId,
      },
      operator: input.operator,
    });
    bindResult = await deductPackageInventoryAndBind(transaction, {
      space: packageSpace,
      context,
      sessionId: created.sessionId,
      operator: input.operator,
    });
    sessionRecord = created.session as unknown as SpaceSessionRecord;
  } else {
    await assertOrdinaryVoucherBillingConfirmed(transaction, {
      storeId: space.storeId,
      voucherCode: payload.prepaidVoucherCode,
      billingConfigConfirmed: payload.billingConfigConfirmed,
    });
    const commissionAssignments = await resolveOrdinaryAssignmentsSnapshot(
      transaction,
      input.commissionCoreService,
      space.storeId,
      payload.commissionAssignments,
    );
    const cardSnapshot = await resolveOpenSessionMemberCardSnapshot(
      transaction,
      space,
      payload,
    );
    const created = await transaction.spaceSession.create({
      data: buildOpenSessionCreateData({
        space,
        payload,
        openOperatorStaffId: input.operator.staffId,
        openOperatorNameSnapshot: input.operator.name,
        commissionAssignments,
      }),
      include: {
        space: {
          select: {
            id: true,
            name: true,
            type: { select: { name: true } },
          },
        },
        sessionItems: { orderBy: { sortOrder: 'asc' } },
        sessionRenewRecords: { orderBy: { id: 'asc' } },
      },
    });
    if (cardSnapshot) {
      await reserveMemberCardTimes(transaction, {
        snapshot: cardSnapshot,
        sessionId: created.id,
        storeId: space.storeId,
        spaceNameSnapshot: space.name,
        operatorStaffId: input.operator.staffId,
        operatorNameSnapshot: input.operator.name,
      });
    }
    if (payload.prepaidVoucherCode) {
      bindResult = await bindVoucherOnOpen(transaction, {
        voucherCode: payload.prepaidVoucherCode,
        voucherPlatform: payload.prepaidVoucherPlatform ?? '',
        storeId: space.storeId,
        sessionId: created.id,
      });
    }
    sessionRecord = created as unknown as SpaceSessionRecord;
  }

  const responseDto = toSpaceSessionResponse(sessionRecord, {
    canViewCommission: input.canViewCommission,
  });
  if (payload.idempotencyKey) {
    await createOpenIdempotencyRecord(transaction, {
      storeId: space.storeId,
      idempotencyKey: payload.idempotencyKey,
      requestHash: input.requestHash,
      sessionId: Number(sessionRecord.id),
      responseSnapshot: responseDto as unknown as Prisma.InputJsonValue,
    });
  }
  return {
    sessionId: Number(sessionRecord.id),
    responseDto,
    bindResult,
    sessionRecord,
  };
};

const fulfilOpenSessionReservation = async (
  transaction: Prisma.TransactionClient,
  params: { reservationId: number; storeId: number; spaceId: number },
): Promise<void> => {
  const latestReservation = await transaction.spaceReservation.findUnique({
    where: { id: params.reservationId },
    select: { id: true, storeId: true, spaceId: true, status: true },
  });
  if (!latestReservation) {
    throw new NotFoundException('预约不存在');
  }
  if (
    latestReservation.storeId !== params.storeId ||
    latestReservation.spaceId !== params.spaceId
  ) {
    throw new ConflictException('该预约不属于当前空间，无法履约开台');
  }
  if (latestReservation.status !== PrismaSpaceReservationStatus.pending) {
    throw new ConflictException('当前预约已处理，无法再次履约开台');
  }
  const fulfilledReservation = await transaction.spaceReservation.updateMany({
    where: {
      id: params.reservationId,
      status: PrismaSpaceReservationStatus.pending,
    },
    data: { status: PrismaSpaceReservationStatus.fulfilled },
  });
  if (fulfilledReservation.count !== 1) {
    throw new ConflictException('当前预约已处理，无法再次履约开台');
  }
};

const resolveOrdinaryAssignmentsSnapshot = async (
  transaction: Prisma.TransactionClient,
  commissionCoreService: CommissionCoreService,
  storeId: number,
  inputs: NormalizedOpenSessionPayload['commissionAssignments'],
): Promise<CommissionAssignmentRecord[] | undefined> => {
  if (!inputs || inputs.length === 0) {
    return undefined;
  }
  const [servicesMap, nameById] = await Promise.all([
    commissionCoreService.buildServicesMap(transaction, storeId),
    commissionCoreService.resolveTechnicianNames(
      transaction,
      storeId,
      inputs.map((input) => input.technicianId),
    ),
  ]);
  return commissionCoreService.normalizeAssignments(
    servicesMap,
    nameById,
    inputs,
  );
};
