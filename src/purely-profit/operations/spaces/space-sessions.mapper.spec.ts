/**
 * 会话响应映射单测：按权限裁剪提成金额。
 *
 * 覆盖：
 *  - 无 commission:view 时裁掉 commissionAssignments[].commission
 *  - 裁剪返回新对象，不修改共享缓存里的原响应
 */
import type { SpaceSessionResponseDto } from './dto/space-session.dto';
import { maskSpaceSessionCommission } from './space-sessions.mapper';

const buildResponse = (): SpaceSessionResponseDto =>
  ({
    id: 1001,
    spaceId: 3,
    status: 'active',
    commissionAssignments: [
      {
        technicianId: 5,
        technicianName: '王强',
        serviceIds: [1],
        serviceNames: ['足疗'],
        commission: 45,
      },
    ],
  }) as unknown as SpaceSessionResponseDto;

describe('maskSpaceSessionCommission', () => {
  it('裁掉提成金额但保留分配关系', () => {
    const masked = maskSpaceSessionCommission(buildResponse());

    expect(masked.commissionAssignments).toEqual([
      {
        technicianId: 5,
        technicianName: '王强',
        serviceIds: [1],
        serviceNames: ['足疗'],
      },
    ]);
    expect(masked.commissionAssignments?.[0]).not.toHaveProperty('commission');
  });

  it('不修改原响应，避免污染共享缓存', () => {
    const original = buildResponse();

    maskSpaceSessionCommission(original);

    expect(original.commissionAssignments?.[0]?.commission).toBe(45);
  });

  it('没有提成分配时原样返回', () => {
    const original = { id: 1 } as unknown as SpaceSessionResponseDto;

    expect(maskSpaceSessionCommission(original)).toBe(original);
  });

  it('空间套餐摘要：无提成查看权时裁掉提成服务关联字段，保留履约行与技师分配', () => {
    const original = {
      id: 1,
      package: {
        voucherOrderId: '501',
        packageName: '欢享理疗套餐',
        spacePolicy: 'waived',
        spacePolicyLabel: '本次免空间费',
        feeDescription: '本次开台至结账免空间费',
        paidAmountFen: 39800,
        items: [
          {
            id: '11',
            voucherOrderSpaceLineId: 101,
            kind: 'service',
            productName: '针灸',
            totalQuantity: 1,
            unitPriceFen: 3000,
            lineAmountFen: 3000,
            commissionServiceId: 1,
            commissionServiceName: '针灸',
            assignments: [
              { technicianId: 8, technicianName: '技师甲', times: 1 },
            ],
          },
        ],
      },
    } as unknown as SpaceSessionResponseDto;

    const masked = maskSpaceSessionCommission(original);

    expect(masked).not.toBe(original);
    expect(masked.package?.items[0]).not.toHaveProperty('commissionServiceId');
    expect(masked.package?.items[0]).not.toHaveProperty(
      'commissionServiceName',
    );
    expect(masked.package?.items[0]?.assignments).toEqual([
      { technicianId: 8, technicianName: '技师甲', times: 1 },
    ]);
    expect(original.package?.items[0]?.commissionServiceId).toBe(1);
  });
});
