// 扫码点餐核销单撤销单测：按绑定 ID 原子退券/过期退款占位、审计、广播与原路退款续跑
import { ConflictException } from '@nestjs/common';
import type { CommerceAccessService } from '../../commerce/commerce-access.service';
import type { CacheInvalidatorService } from '../../../redis/invalidator';
import type { ScanOrderingRealtimeService } from '../../../purely-club/scan-ordering/scan-ordering-realtime.service';
import type { ClubVoucherOrderRefundService } from '../../../purely-club/voucher-orders/club-voucher-order-refund.service';
import type { AuthenticatedUser } from '../../auth/strategies/jwt.strategy';
import { ScanOrderingVoucherRevocationService } from './scan-ordering-voucher-revocation.service';
import {
  VOUCHER_REVOCATION_REASON,
  buildVoucherRevocationCloseReason,
  isVoucherExpiredAt,
  revokeBoundVoucherInTransaction,
} from './scan-ordering-voucher-revocation.helper';
import type { BoundVoucherSnapshot } from './scan-ordering-voucher-revocation.helper';

const NOW = new Date('2026-12-15T12:00:00.000Z');
const future = new Date('2026-12-16T12:00:00.000Z');
const past = new Date('2026-12-14T12:00:00.000Z');

const buildVoucher = (
  overrides: Partial<BoundVoucherSnapshot> = {},
): BoundVoucherSnapshot => ({
  id: 501,
  orderNo: 'VO202612150001',
  voucherCode: '123456789012',
  paymentChannel: 'wechat',
  expiresAt: future,
  packageVersion: 2,
  packageName: '双人套餐',
  ...overrides,
});

const buildRevocationTx = (updateCount = 1) => ({
  clubVoucherOrder: {
    findFirst: jest.fn(),
    updateMany: jest.fn().mockResolvedValue({ count: updateCount }),
  },
  clubVoucherOrderRevocation: {
    create: jest.fn().mockResolvedValue({ id: 1 }),
  },
});

const buildService = () => {
  const commerceAccessService = {
    findOperatorStaffIdForStore: jest.fn().mockResolvedValue(3),
  };
  const realtimeService = {
    publishVoucherOrderStatusChanged: jest.fn(),
  };
  const voucherRefundService = {
    continueRevokedExpiredRefund: jest.fn().mockResolvedValue(undefined),
  };
  const cacheInvalidatorService = {
    invalidateMarketingCustomerDerived: jest.fn().mockResolvedValue(undefined),
  };
  const service = new ScanOrderingVoucherRevocationService(
    commerceAccessService as unknown as CommerceAccessService,
    realtimeService as unknown as ScanOrderingRealtimeService,
    voucherRefundService as unknown as ClubVoucherOrderRefundService,
    cacheInvalidatorService as unknown as CacheInvalidatorService,
  );
  return {
    service,
    commerceAccessService,
    realtimeService,
    voucherRefundService,
    cacheInvalidatorService,
  };
};

const merchantOperator = {
  staffId: 3,
  name: '店长小李',
  role: 'manager' as const,
};

describe('扫码核销撤销纯逻辑', () => {
  it('过期判定：无有效期视为未过期，到期时刻及之前视为已过期', () => {
    expect(isVoucherExpiredAt(null, NOW)).toBe(false);
    expect(isVoucherExpiredAt(new Date(NOW.getTime() + 1), NOW)).toBe(false);
    expect(isVoucherExpiredAt(NOW, NOW)).toBe(true);
    expect(isVoucherExpiredAt(new Date(NOW.getTime() - 1), NOW)).toBe(true);
  });

  it('关闭原因区分退券待使用与过期原路退款，不沿用普通手工单线下退款提示', () => {
    const restored = buildVoucherRevocationCloseReason('商品售罄', false);
    expect(restored).toContain('原券已退回待使用');
    expect(restored).not.toContain('线下退还');
    const refund = buildVoucherRevocationCloseReason('超时未出餐', true);
    expect(refund).toContain('原券已过期');
    expect(refund).toContain('按原支付渠道退款');
    expect(refund).not.toContain('线下退还');
  });

  it('未过期撤销售：按绑定 ID 原子解绑且不加退款占位，写审计并返回 restored', async () => {
    const tx = buildRevocationTx(1);
    const voucher = buildVoucher({ paymentChannel: 'wechat' });

    const outcome = await revokeBoundVoucherInTransaction(tx as never, {
      storeId: 7,
      scanOrderId: 77,
      scanOrderNo: '#M-20261215-001',
      voucher,
      reasonType: VOUCHER_REVOCATION_REASON.SCAN_ORDER_REJECTED,
      operatorType: 'merchant',
      operator: merchantOperator,
      baseReason: '商品售罄',
      now: NOW,
    });

    expect(tx.clubVoucherOrder.updateMany).toHaveBeenCalledWith({
      where: {
        id: 501,
        storeId: 7,
        platform: 'chunlibao',
        usage: 'scan_ordering',
        status: 'used',
        usedScanOrderId: 77,
        usedSessionId: null,
        refundNo: null,
      },
      data: {
        status: 'pending',
        usedScanOrderId: null,
        usedAt: null,
        verifyAt: null,
        usedStoreId: null,
        usedByStaffId: null,
        usedByStaffName: null,
        usedByStaffRole: null,
      },
    });
    expect(tx.clubVoucherOrderRevocation.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          storeId: 7,
          voucherOrderId: 501,
          voucherOrderNoSnapshot: 'VO202612150001',
          scanOrderId: 77,
          scanOrderNoSnapshot: '#M-20261215-001',
          reason: 'scan_order_rejected',
          dedupeKey: 'scan_order_rejected:77',
          previousStatus: 'used',
          nextStatus: 'pending',
          voucherRestored: true,
          refundNo: null,
          operatorType: 'merchant',
          operatorStaffId: 3,
          operatorName: '店长小李',
          operatorRole: 'manager',
        }),
      }),
    );
    expect(outcome).toEqual({
      action: 'restored',
      storeId: 7,
      voucherOrderId: 501,
      voucherOrderNo: 'VO202612150001',
      voucherCode: '123456789012',
    });
  });

  it('撤销时已过期（策略 C）：原子解绑并占位退款单号、审计 voucherRestored=false 与 refundNo', async () => {
    const tx = buildRevocationTx(1);
    const voucher = buildVoucher({
      expiresAt: past,
      paymentChannel: 'balance',
    });

    const outcome = await revokeBoundVoucherInTransaction(tx as never, {
      storeId: 7,
      scanOrderId: 77,
      scanOrderNo: '#M-20261215-001',
      voucher,
      reasonType: VOUCHER_REVOCATION_REASON.SCAN_ORDER_TIMEOUT,
      operatorType: 'system',
      operator: null,
      baseReason: '商家超时未出餐，系统自动退款',
      now: NOW,
    });

    expect(tx.clubVoucherOrder.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          id: 501,
          status: 'used',
          usedScanOrderId: 77,
          refundNo: null,
        }),
        data: expect.objectContaining({
          status: 'pending',
          usedScanOrderId: null,
          usedByStaffId: null,
          usedAt: null,
          verifyAt: null,
          refundNo: 'RFVO202612150001',
        }),
      }),
    );
    const auditArgs = tx.clubVoucherOrderRevocation.create.mock.calls[0][0] as {
      data: {
        voucherRestored: boolean;
        refundNo: string | null;
        operatorType: string;
        operatorStaffId: number | null;
        operatorName: string | null;
        snapshot: Record<string, unknown>;
      };
    };
    expect(auditArgs.data.voucherRestored).toBe(false);
    expect(auditArgs.data.refundNo).toBe('RFVO202612150001');
    expect(auditArgs.data.operatorType).toBe('system');
    expect(auditArgs.data.operatorStaffId).toBeNull();
    expect(auditArgs.data.operatorName).toBeNull();
    expect(auditArgs.data.snapshot).toMatchObject({
      expiredAtRevocation: true,
      refundStrategy: 'refund',
      refundNo: 'RFVO202612150001',
      scanOrderId: 77,
    });
    expect(outcome).toEqual({
      action: 'refund',
      storeId: 7,
      voucherOrderId: 501,
      voucherOrderNo: 'VO202612150001',
      voucherCode: '123456789012',
      refundNo: 'RFVO202612150001',
    });
  });

  it('条件更新命中 0 行（已解绑/已被再次核销/并发关闭）整体回滚并抛 ConflictException', async () => {
    const tx = buildRevocationTx(0);

    await expect(
      revokeBoundVoucherInTransaction(tx as never, {
        storeId: 7,
        scanOrderId: 77,
        scanOrderNo: '#M-20261215-001',
        voucher: buildVoucher(),
        reasonType: VOUCHER_REVOCATION_REASON.SCAN_ORDER_REJECTED,
        operatorType: 'merchant',
        operator: merchantOperator,
        baseReason: '商品售罄',
        now: NOW,
      }),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(tx.clubVoucherOrderRevocation.create).not.toHaveBeenCalled();
  });

  it('旧关闭事件只匹配旧点餐单绑定 ID，不会解绑已再次核销的新单', async () => {
    const tx = buildRevocationTx(0);

    await expect(
      revokeBoundVoucherInTransaction(tx as never, {
        storeId: 7,
        scanOrderId: 77,
        scanOrderNo: '#M-20261215-001',
        voucher: buildVoucher(),
        reasonType: VOUCHER_REVOCATION_REASON.SCAN_ORDER_TIMEOUT,
        operatorType: 'system',
        operator: null,
        baseReason: '商家超时未接单，系统自动退款',
        now: NOW,
      }),
    ).rejects.toThrow();
    const where = tx.clubVoucherOrder.updateMany.mock.calls[0][0].where as {
      usedScanOrderId: number;
      status: string;
      usedSessionId: null;
    };
    expect(where.usedScanOrderId).toBe(77);
    expect(where.status).toBe('used');
    expect(where.usedSessionId).toBeNull();
  });
});

describe('ScanOrderingVoucherRevocationService', () => {
  it('findBoundVoucher 按当前绑定 ID、门店、餐饮用途与纯利宝平台查询', async () => {
    const { service } = buildService();
    const tx = buildRevocationTx();

    await service.findBoundVoucher(tx as never, 7, 77);

    expect(tx.clubVoucherOrder.findFirst).toHaveBeenCalledWith({
      where: {
        storeId: 7,
        usedScanOrderId: 77,
        usage: 'scan_ordering',
        platform: 'chunlibao',
      },
      select: {
        id: true,
        orderNo: true,
        voucherCode: true,
        paymentChannel: true,
        expiresAt: true,
        packageVersion: true,
        packageName: true,
      },
    });
  });

  it('系统超时的经办人快照为 null，商家操作解析员工姓名/角色', async () => {
    const { service, commerceAccessService } = buildService();
    const tx = {
      staff: {
        findUnique: jest.fn().mockResolvedValue({
          name: '店长小李',
          role: 'staff',
          employeeProfile: { subAccounts: { role: 'manager' } },
        }),
      },
      store: { findUnique: jest.fn().mockResolvedValue({ ownerId: 1 }) },
    };
    const user = { id: 9 } as AuthenticatedUser;

    await expect(
      service.resolveOperator(tx as never, user, 7, 'system'),
    ).resolves.toBeNull();
    await expect(
      service.resolveOperator(tx as never, user, 7, 'merchant'),
    ).resolves.toEqual({ staffId: 3, name: '店长小李', role: 'manager' });
    expect(
      commerceAccessService.findOperatorStaffIdForStore,
    ).toHaveBeenCalledWith(user, 7);
  });

  it('退券恢复提交后只广播 voucher_order.status_changed(pending)', async () => {
    const { service, realtimeService, voucherRefundService } = buildService();

    await service.applyPostCommit({
      action: 'restored',
      storeId: 7,
      voucherOrderId: 501,
      voucherOrderNo: 'VO202612150001',
      voucherCode: '123456789012',
    });

    expect(
      realtimeService.publishVoucherOrderStatusChanged,
    ).toHaveBeenCalledWith({
      storeId: 7,
      orderNo: 'VO202612150001',
      voucherCode: '123456789012',
      status: 'pending',
    });
    expect(
      voucherRefundService.continueRevokedExpiredRefund,
    ).not.toHaveBeenCalled();
  });

  it('过期券撤销提交后按已占位 refundNo 续跑原路退款并失效营销缓存', async () => {
    const {
      service,
      voucherRefundService,
      cacheInvalidatorService,
      realtimeService,
    } = buildService();

    await service.applyPostCommit({
      action: 'refund',
      storeId: 7,
      voucherOrderId: 501,
      voucherOrderNo: 'VO202612150001',
      voucherCode: '123456789012',
      refundNo: 'RFVO202612150001',
    });

    expect(
      voucherRefundService.continueRevokedExpiredRefund,
    ).toHaveBeenCalledWith({
      orderId: 501,
      refundNo: 'RFVO202612150001',
      reason: '纯利宝团购券核销撤销（原券已过期），按原支付渠道退款',
      logLabel: '纯利宝团购券过期撤销退款成功',
    });
    expect(
      cacheInvalidatorService.invalidateMarketingCustomerDerived,
    ).toHaveBeenCalledWith(7);
    expect(
      realtimeService.publishVoucherOrderStatusChanged,
    ).not.toHaveBeenCalled();
  });

  it('退款续跑或缓存失效失败只记录日志，不向关单链路抛错', async () => {
    const { service, voucherRefundService, cacheInvalidatorService } =
      buildService();
    voucherRefundService.continueRevokedExpiredRefund.mockRejectedValue(
      new Error('微信退款请求失败'),
    );
    cacheInvalidatorService.invalidateMarketingCustomerDerived.mockRejectedValue(
      new Error('redis down'),
    );

    await expect(
      service.applyPostCommit({
        action: 'refund',
        storeId: 7,
        voucherOrderId: 501,
        voucherOrderNo: 'VO202612150001',
        voucherCode: '123456789012',
        refundNo: 'RFVO202612150001',
      }),
    ).resolves.toBeUndefined();
    expect(
      cacheInvalidatorService.invalidateMarketingCustomerDerived,
    ).toHaveBeenCalledWith(7);
  });
});
