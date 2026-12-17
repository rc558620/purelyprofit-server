// 团购券退款资格回归：餐饮券绑定扫码点餐单后（usedSessionId 为空也必须）不可退款，且占位条件在数据库层互斥。
import type { ClubVoucherOrder } from '@prisma/client';
import { assertVoucherRefundable } from './club-voucher-order-refund-eligibility.helper';
import {
  CLUB_VOUCHER_REFUND_USED_SCAN_ORDER_MESSAGE,
  CLUB_VOUCHER_REFUND_USED_SESSION_MESSAGE,
} from './club-voucher-orders.constants';

const buildOrder = (
  overrides: Partial<ClubVoucherOrder> = {},
): ClubVoucherOrder =>
  ({
    id: 1,
    orderNo: 'VO1',
    status: 'pending',
    usage: 'scan_ordering',
    usedSessionId: null,
    usedScanOrderId: null as number | null,
    expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
    ...overrides,
  }) as ClubVoucherOrder;

describe('assertVoucherRefundable', () => {
  it('餐饮待使用券（未绑定扫码点餐单）允许退款', () => {
    expect(() => assertVoucherRefundable(buildOrder())).not.toThrow();
  });

  it('已绑定扫码点餐单的餐饮 used 券：即使 usedSessionId 为空也禁止退款', () => {
    const order = buildOrder({
      status: 'used',
      usedScanOrderId: 18 as never,
      usedSessionId: null,
    });

    expect(() => assertVoucherRefundable(order)).toThrow(
      CLUB_VOUCHER_REFUND_USED_SCAN_ORDER_MESSAGE,
    );
  });

  it('餐饮 used 券即使历史数据漏绑定也禁止退款', () => {
    const order = buildOrder({ status: 'used', usedSessionId: null });

    expect(() => assertVoucherRefundable(order)).toThrow(
      CLUB_VOUCHER_REFUND_USED_SCAN_ORDER_MESSAGE,
    );
  });

  it('空间 used 券已绑定开台会话仍按原规则禁止退款', () => {
    const order = buildOrder({
      usage: 'space',
      status: 'used',
      usedSessionId: 9,
    });

    expect(() => assertVoucherRefundable(order)).toThrow(
      CLUB_VOUCHER_REFUND_USED_SESSION_MESSAGE,
    );
  });

  it('用户端已核销未绑定消费凭证的 used 券：用户端不可退，商家端拒绝可退', () => {
    const userVerified = {
      status: 'used',
      usedSessionId: null,
      usedScanOrderId: null,
      verifyAt: new Date(),
    } as Partial<ClubVoucherOrder>;

    const catering = buildOrder({ ...userVerified, usage: 'scan_ordering' });
    const space = buildOrder({ ...userVerified, usage: 'space' });

    expect(() => assertVoucherRefundable(catering)).toThrow(
      '当前订单状态不允许退款',
    );
    expect(() => assertVoucherRefundable(space)).toThrow(
      '当前订单状态不允许退款',
    );

    expect(() =>
      assertVoucherRefundable(catering, { allowUserVerifiedUsed: true }),
    ).not.toThrow();
    expect(() =>
      assertVoucherRefundable(space, { allowUserVerifiedUsed: true }),
    ).not.toThrow();
  });

  it('已退款/已过期保留原规则拦截', () => {
    expect(() =>
      assertVoucherRefundable(buildOrder({ status: 'refunded' })),
    ).toThrow('当前订单状态不允许退款');
    expect(() =>
      assertVoucherRefundable(
        buildOrder({ expiresAt: new Date(Date.now() - 1000) }),
      ),
    ).toThrow('团购券已过期，无法退款');
  });
});
