import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../../../prisma/prisma.service';
import {
  BLOCKING_MANUAL_ENTRY_STATUSES,
  FULFILLING_ORDER_STATUSES,
  resolveArchiveIdleDecision,
  resolveArchiveIdlePolicy,
  type ArchiveIdlePolicy,
} from './scan-ordering-archive-policy';

/** 仍占用桌台的会话内订单状态（与桌台列表 activeSession 口径一致）。 */
const OCCUPYING_ORDER_STATUSES = [
  ...FULFILLING_ORDER_STATUSES,
  'served',
] as const;

/**
 * 纯手工录入轮次的自动归档服务。
 *
 * 手工录入单不挂扫码会话（sessionId=null），`ScanOrderingSessionArchiveService`
 * 只扫描 session，无法覆盖「无扫码会话、纯录入单」的桌台轮次；已出餐（served）
 * 录入单会长期把桌台卡在「用餐中」。这里按同一套日间 / 夜间空闲策略，
 * 在没有有效扫码会话与未出餐录入单时闭环 served 录入单并释放桌台。
 */
@Injectable()
export class ScanOrderingManualRoundArchiveService {
  private readonly logger = new Logger(
    ScanOrderingManualRoundArchiveService.name,
  );

  constructor(
    private readonly prisma: PrismaService,
    private readonly configService: ConfigService,
  ) {}

  async archiveEligibleManualRounds(now = new Date()): Promise<number> {
    const policy = resolveArchiveIdlePolicy(this.configService);
    const groups = await this.prisma.scanOrders.groupBy({
      by: ['storeId', 'tableId'],
      where: {
        manualEntry: true,
        deletedAt: null,
        status: 'served',
        tableId: { not: null },
      },
    });
    let archived = 0;
    for (const group of groups) {
      if (group.tableId === null) continue;
      const done = await this.archiveManualRoundIfEligible(
        group.storeId,
        group.tableId,
        policy,
        now,
      );
      if (done) archived += 1;
    }
    if (archived > 0) {
      this.logger.log(`已自动归档 ${archived} 个手工录入桌台轮次`);
    }
    return archived;
  }

  private async archiveManualRoundIfEligible(
    storeId: number,
    tableId: number,
    policy: ArchiveIdlePolicy,
    now: Date,
  ): Promise<boolean> {
    return this.prisma.$transaction(async (tx) => {
      const blockingManualCount = await tx.scanOrders.count({
        where: {
          storeId,
          tableId,
          manualEntry: true,
          deletedAt: null,
          status: { in: [...BLOCKING_MANUAL_ENTRY_STATUSES] },
        },
      });
      if (blockingManualCount > 0) return false;

      // 同桌仍有有效扫码会话时交给会话归档链路处理，避免提前清掉仍在进行的扫码轮次
      const occupyingSessionCount = await tx.scanOrderingSession.count({
        where: {
          storeId,
          tableId,
          status: 'active',
          deletedAt: null,
          OR: [
            { expiresAt: { gt: now } },
            {
              orders: {
                some: {
                  deletedAt: null,
                  status: { in: [...OCCUPYING_ORDER_STATUSES] },
                },
              },
            },
          ],
        },
      });
      if (occupyingSessionCount > 0) return false;

      const orders = await tx.scanOrders.findMany({
        where: {
          storeId,
          tableId,
          manualEntry: true,
          deletedAt: null,
          status: 'served',
        },
        select: { id: true, createdAt: true, servedAt: true },
      });
      if (orders.length === 0) return false;

      const firstOrderAt = orders.reduce(
        (earliest, order) =>
          order.createdAt < earliest ? order.createdAt : earliest,
        orders[0].createdAt,
      );
      const lastActivityAt = orders.reduce((latest, order) => {
        const at = order.servedAt ?? order.createdAt;
        return at > latest ? at : latest;
      }, orders[0].servedAt ?? orders[0].createdAt);
      // 录入轮次无会话 expiresAt：夜间用首单 + 会话 TTL 推导等价过期点
      const impliedExpiresAt = new Date(
        firstOrderAt.getTime() + policy.sessionTtlMs,
      );
      const { idleSince, idleMs } = resolveArchiveIdleDecision(
        lastActivityAt,
        impliedExpiresAt,
        policy,
      );
      if (idleSince.getTime() > now.getTime() - idleMs) return false;

      const updated = await tx.scanOrders.updateMany({
        where: {
          storeId,
          tableId,
          manualEntry: true,
          deletedAt: null,
          status: 'served',
        },
        data: { status: 'completed', completedAt: now },
      });
      if (updated.count === 0) return false;
      await tx.scanOrderStatusHistory.createMany({
        data: orders.map((order) => ({
          orderId: order.id,
          storeId,
          fromStatus: 'served',
          toStatus: 'completed',
          operatorType: 'system',
          reason: '手工录入轮次超时归档，订单自动完成',
        })),
      });
      const otherActiveSessions = await tx.scanOrderingSession.count({
        where: { storeId, tableId, status: 'active', deletedAt: null },
      });
      if (otherActiveSessions === 0) {
        await tx.scanOrderingTable.updateMany({
          where: { id: tableId, storeId, status: { not: 'disabled' } },
          data: { status: 'empty', version: { increment: 1 } },
        });
      }
      return true;
    });
  }
}
