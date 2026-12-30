import type { AuthenticatedUser } from '../../purely-profit/auth/strategies/jwt.strategy';
import { ClubSelfOrderingOrderService } from './club-self-ordering-order.service';
import {
  toSelfOrderResponse,
  type SelfOrderResponseRow,
} from './club-self-ordering-order.mapper';

/** 构造 C 端订单响应投影行：两行金额分别为 800×3=2400 与 600×2=1200 */
const buildOrderRow = (): SelfOrderResponseRow => ({
  id: 9,
  orderNo: 'SF-QUOTE-1',
  storeId: 1,
  sessionId: 42,
  spaceId: 7,
  remark: null,
  itemTotalAmount: 3600,
  payableAmount: 3600,
  paymentStatus: 'paid',
  version: 1,
  paidAt: new Date('2026-12-29T11:00:00.000Z'),
  settledAt: null,
  createdAt: new Date('2026-12-29T10:50:00.000Z'),
  items: [
    {
      id: 1,
      productId: '101',
      productName: '可口可乐',
      categoryName: '酒水饮料',
      imageUrl: null,
      salePrice: 800,
      quantity: 3,
      specSignature: null,
      specs: [],
    },
    {
      id: 2,
      productId: '102',
      productName: '柠檬茶',
      categoryName: '饮品',
      imageUrl: null,
      salePrice: 600,
      quantity: 2,
      specSignature: 'sig-11',
      specs: [{ specOptionNameSnapshot: '大杯' }],
    },
  ],
});

describe('自助下单订单行 lineTotalAmount 增量契约（C 端）', () => {
  it('toSelfOrderResponse 输出 lineTotalAmount = salePrice × quantity 且保留旧字段（严格 toEqual）', () => {
    const result = toSelfOrderResponse(buildOrderRow());

    expect(result.items).toEqual([
      {
        id: 1,
        productId: '101',
        productName: '可口可乐',
        categoryName: '酒水饮料',
        imageUrl: null,
        salePrice: 800,
        quantity: 3,
        lineTotalAmount: 2400,
        specSignature: null,
        specNames: [],
      },
      {
        id: 2,
        productId: '102',
        productName: '柠檬茶',
        categoryName: '饮品',
        imageUrl: null,
        salePrice: 600,
        quantity: 2,
        lineTotalAmount: 1200,
        specSignature: 'sig-11',
        specNames: ['大杯'],
      },
    ]);
  });

  it('C 端详情 findOwnedOrder 与 my-orders listMyOrders 自动携带 lineTotalAmount', async () => {
    const user = { id: 100 } as unknown as AuthenticatedUser;
    const prisma = {
      selfOrder: { findFirst: jest.fn(), findMany: jest.fn() },
      space: {
        findMany: jest
          .fn()
          .mockResolvedValue([{ id: 7, name: 'A03', zone: null, type: null }]),
      },
    };
    const currentStoreContext = {
      requireCurrentContext: jest
        .fn()
        .mockResolvedValue({ store: { id: 1, businessMode: 'general' } }),
    };
    const service = new ClubSelfOrderingOrderService(
      prisma as never,
      {} as never,
      { verifyAndSettle: jest.fn() } as never,
      {} as never,
      {} as never,
      currentStoreContext as never,
    );

    prisma.selfOrder.findFirst.mockResolvedValueOnce(buildOrderRow());
    const detail = await service.findOwnedOrder(user, 9);
    expect(detail.items).toEqual([
      expect.objectContaining({
        salePrice: 800,
        quantity: 3,
        lineTotalAmount: 2400,
      }),
      expect.objectContaining({
        salePrice: 600,
        quantity: 2,
        lineTotalAmount: 1200,
      }),
    ]);

    prisma.selfOrder.findMany.mockResolvedValueOnce([buildOrderRow()]);
    const page = await service.listMyOrders(user, { limit: 10 });
    const firstOrder = page.items[0] as {
      items: Array<{
        salePrice: number;
        quantity: number;
        lineTotalAmount: number;
      }>;
    };
    expect(firstOrder.items).toHaveLength(2);
    for (const line of firstOrder.items) {
      expect(line.lineTotalAmount).toBe(line.salePrice * line.quantity);
    }
  });
});
