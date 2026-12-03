import { Injectable, Logger } from '@nestjs/common';
import type {
  RefundNotifyChannelStatus,
  RefundNotifyHandler,
} from './refund-notify.types';

/**
 * 退款回调处理器注册表。
 *
 * 支付回调入口（purely-club/payments）只认「退款单号前缀」，不 import 任何业务实现：
 * 各业务在 onModuleInit 里登记自己的处理器，注册表按前缀路由。
 * 未命中任何前缀时由调用方走默认逻辑，保持既有行为不回归。
 */
@Injectable()
export class RefundNotifyHandlerRegistry {
  private readonly logger = new Logger(RefundNotifyHandlerRegistry.name);
  private readonly handlers = new Map<string, RefundNotifyHandler>();

  /** 登记处理器；同一前缀重复登记以最后一次为准并告警（多半是模块被重复装配） */
  register(handler: RefundNotifyHandler): void {
    const prefix = handler.refundNoPrefix.trim().toUpperCase();
    if (!prefix) {
      this.logger.error(
        `退款回调处理器缺少单号前缀，已忽略: business=${handler.businessName}`,
      );
      return;
    }
    const existing = this.handlers.get(prefix);
    if (existing && existing.businessName !== handler.businessName) {
      this.logger.warn(
        `退款回调前缀 ${prefix} 已被 ${existing.businessName} 占用，` +
          `本次由 ${handler.businessName} 覆盖`,
      );
    }
    this.handlers.set(prefix, handler);
  }

  /** 按退款单号前缀解析处理器；无匹配返回 null */
  resolve(refundNo: string): RefundNotifyHandler | null {
    const normalized = refundNo.trim().toUpperCase();
    if (!normalized) return null;
    for (const [prefix, handler] of this.handlers) {
      if (normalized.startsWith(prefix)) return handler;
    }
    return null;
  }

  /** 已登记的处理器（排查用） */
  listBusinessNames(): string[] {
    return [...this.handlers.values()].map((handler) => handler.businessName);
  }
}

/**
 * 回调处理器可安全忽略的状态：非终态一律不落库，等下一次通知或查单收敛。
 * 抽成纯函数便于两个调用方共用同一口径。
 */
export const isTerminalRefundNotifyStatus = (
  status: RefundNotifyChannelStatus,
): boolean =>
  status === 'SUCCESS' || status === 'ABNORMAL' || status === 'CLOSED';
