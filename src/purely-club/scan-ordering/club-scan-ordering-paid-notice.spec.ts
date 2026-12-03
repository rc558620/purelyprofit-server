import { PrismaService } from '../../prisma/prisma.service';
import { ScanOrderingRealtimeService } from './scan-ordering-realtime.service';
import { publishPaidOrderCreated } from './club-scan-ordering-paid-notice';

/**
 * 商家端新订单事件：「支付成功才发布」。
 *
 * 背景缺陷：order.created 曾在建单后立刻发布，商家端会插入一张待支付卡片、
 * 弹出新订单通知，而接单/拒单在后端只接受 pending_acceptance —— 点了必然 409。
 */
describe('publishPaidOrderCreated', () => {
  const prisma = {
    scanOrders: { findUnique: jest.fn() },
  };
  const realtimeService = { publishOrderCreated: jest.fn() };

  const deps = {
    prisma: prisma as unknown as PrismaService,
    realtimeService: realtimeService as unknown as ScanOrderingRealtimeService,
  };

  /** 已支付订单行（含明细/桌台，用于组装通知快照） */
  const paidOrder = {
    id: 1021,
    storeId: 37,
    sessionId: 21,
    version: 3,
    orderNo: 'SO1795955950660E1F1F8',
    status: 'pending_acceptance',
    paymentStatus: 'paid',
    fulfillmentStatus: 'preparing',
    paidAmount: 4800,
    remark: '  不要香菜  ',
    createdAt: new Date('2026-11-29T12:39:10.671Z'),
    items: [{ productNameSnapshot: '蒜蓉粉丝蒸虾', quantity: 2 }],
    table: {
      name: 'A01',
      area: { name: '1楼' },
      type: { name: '大厅' },
    },
  };

  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('已支付订单：发布带已支付状态的 order.created，供商家端插卡与语音播报', async () => {
    prisma.scanOrders.findUnique.mockResolvedValue(paidOrder);

    await publishPaidOrderCreated(deps, 1021);

    expect(realtimeService.publishOrderCreated).toHaveBeenCalledWith({
      storeId: 37,
      orderId: 1021,
      sessionId: 21,
      version: 3,
      status: 'pending_acceptance',
      paymentStatus: 'paid',
      fulfillmentStatus: 'preparing',
      orderNo: 'SO1795955950660E1F1F8',
      tableName: 'A01',
      locationLabel: '1楼 · 大厅 · A01',
      items: [{ productName: '蒜蓉粉丝蒸虾', quantity: 2 }],
      amountFen: 4800,
      remark: '不要香菜',
      createdAt: '2026-11-29T12:39:10.671Z',
    });
  });

  it('未支付订单：不发布（商家端不展示待支付订单）', async () => {
    prisma.scanOrders.findUnique.mockResolvedValue({
      ...paidOrder,
      status: 'pending_payment',
      paymentStatus: 'unpaid',
    });

    await publishPaidOrderCreated(deps, 1021);

    expect(realtimeService.publishOrderCreated).not.toHaveBeenCalled();
  });

  it('订单不存在：不发布且不抛错', async () => {
    prisma.scanOrders.findUnique.mockResolvedValue(null);

    await expect(publishPaidOrderCreated(deps, 1021)).resolves.toBeUndefined();
    expect(realtimeService.publishOrderCreated).not.toHaveBeenCalled();
  });

  it('查询异常：吞掉错误，不影响支付落账结果', async () => {
    prisma.scanOrders.findUnique.mockRejectedValue(new Error('db down'));

    await expect(publishPaidOrderCreated(deps, 1021)).resolves.toBeUndefined();
    expect(realtimeService.publishOrderCreated).not.toHaveBeenCalled();
  });
});
