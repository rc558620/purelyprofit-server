import { recomputeAndSettleCommissions } from './space-session-settlement-commission.shared';
import type { CommissionCoreService } from '../commission/commission-core.service';
import type { SettleSpaceSessionParams } from './space-session-settlement.types';
import { createSpaceSessionRecord } from './space-session.spec-helpers';

const buildCommissionCoreMock = (options: {
  openableServiceIds: number[];
  defaults: Record<number, number>;
  names: Record<number, string>;
}) => {
  const servicesMap = {
    defaultByServiceId: new Map(
      Object.entries(options.defaults).map(([k, v]) => [Number(k), v]),
    ),
    overridesByServiceId: new Map<number, Map<number, number>>(),
    nameByServiceId: new Map(
      Object.entries(options.names).map(([k, v]) => [Number(k), v]),
    ),
    openableServiceIds: new Set(options.openableServiceIds),
  };
  const core = {
    buildServicesMap: jest.fn().mockResolvedValue(servicesMap),
    resolveServiceCommission: jest.fn(
      (_map: typeof servicesMap, serviceId: number) =>
        options.defaults[serviceId] ?? 0,
    ),
    recomputeAssignments: jest.fn(
      (_map: unknown, assignments: unknown) => assignments,
    ),
    createSettledRecords: jest.fn().mockResolvedValue(undefined),
  };
  return { core, servicesMap };
};

const buildParams = (
  overrides: Partial<SettleSpaceSessionParams> = {},
): SettleSpaceSessionParams => {
  const session = createSpaceSessionRecord();
  return {
    session: {
      ...session,
      voucherOrderId: 501,
      packageSpacePolicy: 'waived',
      commissionAssignments: null,
    },
    checkoutAt: new Date('2026-12-20T12:00:00.000Z').getTime(),
    paymentMethod: 'cash',
    settlement: {
      durationMinutes: 60,
      durationLabel: '1小时',
      timeCost: 0,
      itemsCost: 0,
      renewDeduction: 0,
      prepaidDeduction: 0,
      selfOrderDeduction: 0,
      voucherConsumption: 0,
      packageConsumption: 398,
      cardDeduction: 0,
      totalAmount: 0,
      orderItems: [],
      totalRevenue: 0,
      totalProfit: -120,
      grossRevenue: 398,
      grossProfit: 278,
      consumptionRevenue: 0,
      totalQuantity: 0,
    },
    renewRecords: [],
    ...overrides,
  };
};

describe('space package settlement commissions', () => {
  beforeEach(() => jest.clearAllMocks());

  it('按「履约行+技师+次数」聚合：同技师同服务多次累计次数与金额，只落一次提成记录', async () => {
    const { core } = buildCommissionCoreMock({
      openableServiceIds: [1, 2],
      defaults: { 1: 1000, 2: 500 },
      names: { 1: '针灸', 2: '按摩' },
    });
    const params = buildParams();
    const assignments = await recomputeAndSettleCommissions(
      core as unknown as CommissionCoreService,
      {} as never,
      params,
      {
        isPackageSession: true,
        packageItems: [
          {
            id: 11,
            kind: 'service',
            productNameSnapshot: '针灸',
            commissionServiceId: 1,
            commissionServiceNameSnapshot: '针灸',
            assignments: [
              { technicianId: 8, technicianNameSnapshot: '技师甲', times: 1 },
            ],
          },
          {
            id: 12,
            kind: 'service',
            productNameSnapshot: '按摩',
            commissionServiceId: 2,
            commissionServiceNameSnapshot: '按摩',
            assignments: [
              { technicianId: 8, technicianNameSnapshot: '技师甲', times: 2 },
              { technicianId: 9, technicianNameSnapshot: '技师乙', times: 1 },
            ],
          },
        ],
      },
    );

    expect(assignments).toEqual([
      {
        technicianId: 8,
        technicianName: '技师甲',
        serviceIds: [1, 2],
        serviceNames: ['针灸', '按摩'],
        serviceCommissions: [1000, 1000],
        serviceQuantities: [1, 2],
        commission: 2000,
      },
      {
        technicianId: 9,
        technicianName: '技师乙',
        serviceIds: [2],
        serviceNames: ['按摩'],
        serviceCommissions: [500],
        serviceQuantities: [1],
        commission: 500,
      },
    ]);
    expect(core.createSettledRecords).toHaveBeenCalledTimes(1);
    expect(core.createSettledRecords).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        sessionId: 9,
        assignments: expect.arrayContaining([
          expect.objectContaining({ technicianId: 8, commission: 2000 }),
        ]),
      }),
    );
  });

  it('已停用/已删除的提成规则不再计提，其余服务仍正常计提且不阻断结账', async () => {
    const { core } = buildCommissionCoreMock({
      openableServiceIds: [2],
      defaults: { 1: 1000, 2: 500 },
      names: { 1: '针灸', 2: '按摩' },
    });
    const assignments = await recomputeAndSettleCommissions(
      core as unknown as CommissionCoreService,
      {} as never,
      buildParams(),
      {
        isPackageSession: true,
        packageItems: [
          {
            id: 11,
            kind: 'service',
            productNameSnapshot: '针灸',
            commissionServiceId: 1,
            commissionServiceNameSnapshot: '针灸',
            assignments: [
              { technicianId: 8, technicianNameSnapshot: '技师甲', times: 1 },
            ],
          },
          {
            id: 12,
            kind: 'service',
            productNameSnapshot: '按摩',
            commissionServiceId: 2,
            commissionServiceNameSnapshot: '按摩',
            assignments: [
              { technicianId: 9, technicianNameSnapshot: '技师乙', times: 1 },
            ],
          },
        ],
      },
    );
    expect(assignments).toEqual([
      expect.objectContaining({
        technicianId: 9,
        serviceIds: [2],
        commission: 500,
      }),
    ]);
  });

  it('无提成关联/未分配技师/无提成配置也可正常完成，不生成提成记录', async () => {
    const { core } = buildCommissionCoreMock({
      openableServiceIds: [],
      defaults: {},
      names: {},
    });
    await expect(
      recomputeAndSettleCommissions(
        core as unknown as CommissionCoreService,
        {} as never,
        buildParams(),
        {
          isPackageSession: true,
          packageItems: [
            {
              id: 11,
              kind: 'service',
              productNameSnapshot: '针灸',
              commissionServiceId: null,
              commissionServiceNameSnapshot: null,
              assignments: [],
            },
          ],
        },
      ),
    ).resolves.toBeUndefined();
    expect(core.createSettledRecords).not.toHaveBeenCalled();
  });
});
