import { DECORATORS } from '@nestjs/swagger';
import type { SelfOrderResponseRow } from '../../../purely-club/self-ordering/club-self-ordering-order.mapper';
import { SelfOrderManageGoodsItemDto } from './dto/self-ordering-manage.dto';
import { toProfitSelfOrderItem } from './self-ordering-manage.helper';

describe('toProfitSelfOrderItem（商家端自助订单行映射）', () => {
  const buildRow = (): SelfOrderResponseRow => ({
    id: 10,
    orderNo: 'SF1001',
    storeId: 7,
    sessionId: 101,
    spaceId: 303,
    remark: '加冰',
    itemTotalAmount: 4300,
    payableAmount: 4300,
    paymentStatus: 'paid',
    version: 1,
    paidAt: new Date('2026-12-29T11:00:00.000Z'),
    settledAt: null,
    createdAt: new Date('2026-12-28T06:32:00.000Z'),
    items: [
      {
        id: 91,
        productId: '501',
        productName: '矿泉水',
        categoryName: '饮料',
        imageUrl: 'https://img.example.com/w.png',
        salePrice: 600,
        quantity: 3,
        specSignature: null,
        specs: [],
      },
      {
        id: 92,
        productId: '502',
        productName: '柠檬茶',
        categoryName: '饮品',
        imageUrl: null,
        salePrice: 1250,
        quantity: 2,
        specSignature: 'sig-12',
        specs: [{ specOptionNameSnapshot: '少冰' }],
      },
    ],
  });

  it('输出 lineTotalAmount = salePrice × quantity，且不删改原有字段', () => {
    const result = toProfitSelfOrderItem(buildRow(), '大厅 · A03');

    expect(result.items).toHaveLength(2);
    expect(result.items[0]).toEqual({
      id: 91,
      productId: '501',
      productName: '矿泉水',
      categoryName: '饮料',
      imageUrl: 'https://img.example.com/w.png',
      specNames: [],
      salePrice: 600,
      quantity: 3,
      lineTotalAmount: 1800,
    });
    expect(result.items[1]).toEqual({
      id: 92,
      productId: '502',
      productName: '柠檬茶',
      categoryName: '饮品',
      imageUrl: null,
      specNames: ['少冰'],
      salePrice: 1250,
      quantity: 2,
      lineTotalAmount: 2500,
    });
    for (const item of result.items) {
      expect(item.lineTotalAmount).toBe(item.salePrice * item.quantity);
    }
  });

  it('SelfOrderManageGoodsItemDto 声明 lineTotalAmount 非空字段与 Swagger 元数据', () => {
    const dto: SelfOrderManageGoodsItemDto = {
      id: 91,
      productId: '501',
      productName: '矿泉水',
      categoryName: null,
      imageUrl: null,
      specNames: [],
      salePrice: 600,
      quantity: 3,
      lineTotalAmount: 1800,
    };
    expect(dto.lineTotalAmount).toBe(dto.salePrice * dto.quantity);
    expect(
      Reflect.getMetadata(
        DECORATORS.API_MODEL_PROPERTIES,
        SelfOrderManageGoodsItemDto.prototype,
        'lineTotalAmount',
      ),
    ).toEqual(expect.objectContaining({ description: '行小计金额（分）' }));
  });
});
