import { Test, TestingModule } from '@nestjs/testing';
import { CostsSyncService } from './costs-sync.service';
import {
  createCostsPrismaMock,
  createCostsSyncProviders,
} from './costs.spec-helpers';

describe('CostsSyncService', () => {
  let service: CostsSyncService;

  const prismaService = createCostsPrismaMock();

  beforeEach(async () => {
    jest.clearAllMocks();

    const module: TestingModule = await Test.createTestingModule({
      providers: createCostsSyncProviders(prismaService),
    }).compile();

    service = module.get<CostsSyncService>(CostsSyncService);
  });

  it('deletePurchaseCostRecord 会按门店和进货单 ID 删除成本记录', async () => {
    prismaService.costRecord.deleteMany.mockResolvedValue({ count: 1 });

    await service.deletePurchaseCostRecord(prismaService as never, 18, 11);

    expect(prismaService.costRecord.deleteMany).toHaveBeenCalledWith({
      where: {
        storeId: 18,
        sourceType: 'purchase',
        purchaseOrderId: 11,
      },
    });
  });

  it('syncPurchaseCost 会按 purchaseOrderId 幂等 upsert（已有记录时 update）', async () => {
    const existingRecord = { id: 99 };
    prismaService.costRecord.findFirst.mockResolvedValue(existingRecord);
    prismaService.costRecord.update.mockResolvedValue({ id: 99, amount: 120 });

    await service.syncPurchaseCost(prismaService as never, {
      storeId: 18,
      operatorStaffId: 8,
      purchaseOrderId: 11,
      amount: 120,
      title: '进货成本',
      note: '周补货',
      date: new Date('2026-05-14T00:00:00.000Z'),
    });

    expect(prismaService.costRecord.findFirst).toHaveBeenCalledWith({
      where: {
        storeId: 18,
        sourceType: 'purchase',
        purchaseOrderId: 11,
      },
    });
    expect(prismaService.costRecord.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 99 },
      }),
    );
    expect(prismaService.costRecord.create).not.toHaveBeenCalled();
  });

  it('syncPurchaseCost 在无已有记录时会 create', async () => {
    prismaService.costRecord.findFirst.mockResolvedValue(null);
    prismaService.costRecord.create.mockResolvedValue({ id: 100, amount: 120 });

    await service.syncPurchaseCost(prismaService as never, {
      storeId: 18,
      operatorStaffId: 8,
      purchaseOrderId: 11,
      amount: 120,
      title: '进货成本',
      note: '周补货',
      date: new Date('2026-05-14T00:00:00.000Z'),
    });

    expect(prismaService.costRecord.findFirst).toHaveBeenCalledWith({
      where: {
        storeId: 18,
        sourceType: 'purchase',
        purchaseOrderId: 11,
      },
    });
    expect(prismaService.costRecord.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          storeId: 18,
          purchaseOrderId: 11,
          sourceType: 'purchase',
        }),
      }),
    );
    expect(prismaService.costRecord.update).not.toHaveBeenCalled();
  });

  it('syncPayrollCosts 在金额为 0 时会删除对应社保/公积金成本记录', async () => {
    // actualSalary > 0 → 会 upsert 薪资成本记录
    prismaService.costRecord.findFirst.mockResolvedValue({ id: 101 });
    prismaService.costRecord.update.mockResolvedValue({ id: 101 });
    prismaService.costRecord.deleteMany.mockResolvedValue({ count: 1 });

    await service.syncPayrollCosts(prismaService as never, {
      storeId: 18,
      payrollId: 6,
      operatorStaffId: 8,
      employeeName: '王五',
      month: '2026-05',
      actualSalary: 5000,
      socialInsurance: 0,
      housingFund: undefined,
      note: '含加班',
    });

    // 薪资记录用 findFirst+update
    expect(prismaService.costRecord.findFirst).toHaveBeenCalled();
    expect(prismaService.costRecord.update).toHaveBeenCalledTimes(1);
    // socialInsurance=0 和 housingFund=undefined 各触发一次 deleteMany
    expect(prismaService.costRecord.deleteMany).toHaveBeenCalledTimes(2);
  });

  it('syncPayrollCosts 在 actualSalary 为 0 时会删除薪资成本记录', async () => {
    prismaService.costRecord.deleteMany.mockResolvedValue({ count: 0 });

    await service.syncPayrollCosts(prismaService as never, {
      storeId: 18,
      payrollId: 6,
      operatorStaffId: 8,
      employeeName: '王五',
      month: '2026-05',
      actualSalary: 0,
      socialInsurance: 0,
      housingFund: undefined,
      note: null,
    });

    // actualSalary=0, socialInsurance=0, housingFund=undefined 各触发一次 deleteMany
    expect(prismaService.costRecord.deleteMany).toHaveBeenCalledTimes(3);
    expect(prismaService.costRecord.deleteMany).toHaveBeenCalledWith({
      where: {
        storeId: 18,
        payrollId: 6,
        sourceType: 'payroll_salary',
      },
    });
    expect(prismaService.costRecord.findFirst).not.toHaveBeenCalled();
    expect(prismaService.costRecord.update).not.toHaveBeenCalled();
  });
});
