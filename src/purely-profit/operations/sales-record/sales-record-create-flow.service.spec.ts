import { Test, TestingModule } from '@nestjs/testing';
import { Prisma } from '@prisma/client';
import { InventoryService } from '../../goods/inventory/inventory.service';
import { PrismaService } from '../../../prisma/prisma.service';
import { SalesRecordCreateFlowService } from './sales-record-create-flow.service';
import { Money } from '../../../shared/money.utils';

describe('SalesRecordCreateFlowService', () => {
  let service: SalesRecordCreateFlowService;

  const transactionClient = {
    $executeRaw: jest.fn(),
    // 订单号生成：SQL 侧 MAX 聚合，返回单行 max_serial
    $queryRaw: jest.fn(),
    saleOrder: {
      count: jest.fn(),
      findMany: jest.fn(),
      create: jest.fn(),
    },
    financeCashFlowRecord: {
      create: jest.fn(),
    },
    storeMemberMetric: {
      upsert: jest.fn().mockResolvedValue({}),
    },
  };

  const prismaService = {
    $transaction: jest.fn(),
  };

  const inventoryService = {
    recordSaleDeduction: jest.fn(),
  };

  beforeEach(async () => {
    jest.clearAllMocks();
    prismaService.$transaction.mockImplementation(
      async (
        callback: (client: typeof transactionClient) => Promise<unknown>,
      ) => callback(transactionClient),
    );

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        SalesRecordCreateFlowService,
        { provide: PrismaService, useValue: prismaService },
        { provide: InventoryService, useValue: inventoryService },
      ],
    }).compile();

    service = module.get<SalesRecordCreateFlowService>(
      SalesRecordCreateFlowService,
    );
  });

  it('createRecord 会创建订单、扣减库存并写入财务流水', async () => {
    const orderDate = new Date('2026-05-14T11:30:00.000Z');
    const createdAt = new Date('2026-05-14T11:35:00.000Z');
    transactionClient.$queryRaw.mockResolvedValue([{ max_serial: 3 }]);
    transactionClient.saleOrder.create.mockResolvedValue({
      id: 11,
      storeId: 18,
      operatorStaffId: 8,
      orderNo: '#20260514-004',
      totalRevenue: new Prisma.Decimal('4900'),
      totalProfit: new Prisma.Decimal('1300'),
      totalQuantity: 3,
      paymentMethod: 'cash',
      paymentLabel: '现金',
      calcMode: 'business',
      note: '补录',
      date: orderDate,
      createdAt,
      updatedAt: createdAt,
      items: [
        {
          id: 101,
          orderId: 11,
          storeId: 18,
          productId: 201,
          productName: '可口可乐 330ml',
          categoryName: '饮品',
          salePrice: new Prisma.Decimal('1550'),
          profit: new Prisma.Decimal('400'),
          quantity: 2,
          image: 'https://example.com/coke.png',
          createdAt,
        },
        {
          id: 102,
          orderId: 11,
          storeId: 18,
          productId: null,
          productName: '手冲咖啡',
          categoryName: '饮品',
          salePrice: new Prisma.Decimal('1800'),
          profit: new Prisma.Decimal('500'),
          quantity: 1,
          image: null,
          createdAt,
        },
      ],
    });

    await expect(
      service.createRecord({
        storeId: 18,
        operatorStaffId: 8,
        dto: {
          items: [],
          totalRevenue: 49,
          totalProfit: 13,
          totalQuantity: 3,
          paymentMethod: 'cash',
          calcMode: 'business',
        } as never,
        preparedItems: [
          {
            productId: 201,
            productName: '可口可乐 330ml',
            categoryName: '饮品',
            salePrice: Money.fromDbCents(1550),
            profit: Money.fromDbCents(400),
            quantity: 2,
            countsTowardTotalQuantity: true,
            image: 'https://example.com/coke.png',
          },
          {
            productId: null,
            productName: '手冲咖啡',
            categoryName: '饮品',
            salePrice: Money.fromDbCents(1800),
            profit: Money.fromDbCents(500),
            quantity: 1,
            countsTowardTotalQuantity: true,
          },
        ],
        totalRevenue: 49,
        totalProfit: 13,
        totalQuantity: 3,
        note: '补录',
        orderDate,
      }),
    ).resolves.toEqual({
      id: '11',
      orderNo: '#20260514-004',
      items: [
        {
          productId: '201',
          productName: '可口可乐 330ml',
          categoryName: '饮品',
          salePrice: 15.5,
          profit: 4,
          quantity: 2,
          subtotal: 31,
        },
        {
          productId: 'manual_102',
          productName: '手冲咖啡',
          categoryName: '饮品',
          salePrice: 18,
          profit: 5,
          quantity: 1,
          subtotal: 18,
        },
      ],
      totalRevenue: 49,
      // 实付金额：结算净值；收款事件 = 结账（现金）49
      payableAmount: 49,
      paymentEvents: [
        { kind: 'checkout_due', method: 'cash', amount: 49, direction: 'in' },
      ],
      totalProfit: 13,
      totalQuantity: 3,
      paymentMethod: 'cash',
      paymentLabel: '现金',
      calcMode: 'business',
      note: '补录',
      date: orderDate.getTime(),
      createdAt: createdAt.getTime(),
      refundedAt: null,
      isSpaceCheckoutOrder: false,
    });

    expect(transactionClient.$executeRaw).toHaveBeenCalledTimes(1);
    expect(transactionClient.$queryRaw).toHaveBeenCalledTimes(1);
    expect(transactionClient.saleOrder.create).toHaveBeenCalledTimes(1);
    expect(inventoryService.recordSaleDeduction).toHaveBeenCalledWith(
      transactionClient,
      {
        storeId: 18,
        saleOrderId: 11,
        operatorStaffId: 8,
        items: [{ productId: 201, quantity: 2 }],
      },
    );
    expect(transactionClient.financeCashFlowRecord.create).toHaveBeenCalledWith(
      {
        data: expect.objectContaining({
          storeId: 18,
          saleOrderId: 11,
          direction: 'income',
          category: 'sales',
          amount: 4900,
          payment: 'cash',
        }),
      },
    );
  });

  it('旧团购券结账：现金流水按实际应收现金入账，不把券面抵扣算作现金', async () => {
    const orderDate = new Date('2026-12-22T02:00:00.000Z');
    const createdAt = new Date('2026-12-22T02:05:00.000Z');
    transactionClient.$queryRaw.mockResolvedValue([{ max_serial: 1 }]);
    transactionClient.saleOrder.create.mockResolvedValue({
      id: 31,
      storeId: 18,
      operatorStaffId: 8,
      orderNo: '#20261222-002',
      totalRevenue: new Prisma.Decimal('7000'),
      totalProfit: new Prisma.Decimal('7000'),
      totalQuantity: 1,
      paymentMethod: 'cash',
      calcMode: 'business',
      note: '旧券结账',
      date: orderDate,
      createdAt,
      updatedAt: createdAt,
      items: [
        {
          id: 301,
          orderId: 31,
          storeId: 18,
          productId: null,
          productName: '台位费 1小时30分钟',
          categoryName: '场地费',
          salePrice: new Prisma.Decimal('9000'),
          profit: new Prisma.Decimal('9000'),
          quantity: 1,
          image: null,
          createdAt,
        },
      ],
      spaceSession: null,
      refund: null,
    });

    await service.createRecord({
      storeId: 18,
      operatorStaffId: 8,
      dto: {
        items: [],
        totalRevenue: 70,
        totalProfit: 70,
        totalQuantity: 1,
        paymentMethod: 'cash',
        calcMode: 'business',
        voucherCode: 'VC-LEGACY-1',
        voucherPlatform: 'chunlibao',
        voucherFaceAmount: 20,
      } as never,
      preparedItems: [
        {
          productId: null,
          productName: '台位费 1小时30分钟',
          categoryName: '场地费',
          salePrice: Money.fromInputYuan(90),
          profit: Money.fromInputYuan(90),
          quantity: 1,
          countsTowardTotalQuantity: true,
          systemProductId: 'SYS_TIME_BILLING',
        },
        {
          productId: null,
          productName: '预付款',
          categoryName: '场地费',
          salePrice: Money.fromInputYuan(20),
          profit: Money.fromInputYuan(20),
          quantity: 1,
          countsTowardTotalQuantity: false,
          systemProductId: 'SYS_PREPAID_DEDUCTION',
        },
      ],
      totalRevenue: 70,
      totalProfit: 70,
      totalQuantity: 1,
      note: '旧券结账',
      orderDate,
      options: { skipInventoryValidationAndDeduction: true },
    });

    expect(transactionClient.financeCashFlowRecord.create).toHaveBeenCalledWith(
      {
        data: expect.objectContaining({
          storeId: 18,
          saleOrderId: 31,
          direction: 'income',
          category: 'sales',
          amount: 7000,
          payment: 'cash',
        }),
      },
    );
  });

  it('空间套餐：套餐已付按平台来源单独落账，现场加购与空间费记到结账支付方式', async () => {
    const orderDate = new Date('2026-12-20T06:30:00.000Z');
    const createdAt = new Date('2026-12-20T06:31:00.000Z');
    transactionClient.$queryRaw.mockResolvedValue([{ max_serial: 1 }]);
    transactionClient.saleOrder.create.mockResolvedValue({
      id: 21,
      storeId: 18,
      operatorStaffId: 8,
      orderNo: '#20261220-002',
      totalRevenue: new Prisma.Decimal('45200'),
      totalProfit: new Prisma.Decimal('31800'),
      totalQuantity: 1,
      paymentMethod: 'wechat',
      calcMode: 'business',
      note: '空间套餐结账',
      date: orderDate,
      createdAt,
      updatedAt: createdAt,
      items: [
        {
          id: 201,
          orderId: 21,
          storeId: 18,
          productId: null,
          productName: '欢享理疗套餐（团购套餐）',
          categoryName: '团购套餐',
          salePrice: new Prisma.Decimal('39800'),
          profit: new Prisma.Decimal('27800'),
          quantity: 1,
          image: null,
          createdAt,
        },
        {
          id: 202,
          orderId: 21,
          storeId: 18,
          productId: null,
          productName: '团购套餐已付',
          categoryName: '团购套餐',
          salePrice: new Prisma.Decimal('39800'),
          profit: new Prisma.Decimal('39800'),
          quantity: 1,
          image: null,
          createdAt,
        },
        {
          id: 203,
          orderId: 21,
          storeId: 18,
          productId: null,
          productName: '空间费用 30分钟',
          categoryName: '空间费用',
          salePrice: new Prisma.Decimal('3000'),
          profit: new Prisma.Decimal('3000'),
          quantity: 1,
          image: null,
          createdAt,
        },
        {
          id: 204,
          orderId: 21,
          storeId: 18,
          productId: 301,
          productName: '百威啤酒',
          categoryName: '酒水',
          salePrice: new Prisma.Decimal('1200'),
          profit: new Prisma.Decimal('500'),
          quantity: 2,
          image: null,
          createdAt,
        },
      ],
      spaceSession: {
        status: 'settled',
        storeId: 18,
        hourlyRate: null,
        voucherOrderId: 501,
        packageSpacePolicy: 'separately_timed',
        packagePaidAmountFen: 39800,
        packageNameSnapshot: '欢享理疗套餐',
        prepaidAmount: null,
        prepaidPaymentMethod: null,
        prepaidCustomerPaymentMethod: null,
        startTime: orderDate,
        autoCheckout: false,
        openOperatorNameSnapshot: null,
        openOperatorStaff: null,
        space: { name: 'A02' },
        sessionRenewRecords: [],
      },
      refund: null,
    });

    await service.createRecord({
      storeId: 18,
      operatorStaffId: 8,
      dto: {
        items: [],
        totalRevenue: 452,
        totalProfit: 318,
        totalQuantity: 1,
        paymentMethod: 'wechat',
        calcMode: 'business',
      } as never,
      preparedItems: [
        {
          productId: null,
          productName: '欢享理疗套餐（团购套餐）',
          categoryName: '团购套餐',
          salePrice: Money.fromInputYuan(398),
          profit: Money.fromInputYuan(278),
          quantity: 1,
          countsTowardTotalQuantity: true,
          countsTowardAmounts: false,
          systemProductId: 'SYS_PACKAGE_CONSUMPTION',
        },
        {
          productId: null,
          productName: '团购套餐已付',
          categoryName: '团购套餐',
          salePrice: Money.fromInputYuan(398),
          profit: Money.fromInputYuan(398),
          quantity: 1,
          countsTowardTotalQuantity: false,
          systemProductId: 'SYS_PACKAGE_PAID',
        },
        {
          productId: null,
          productName: '空间费用 30分钟',
          categoryName: '空间费用',
          salePrice: Money.fromInputYuan(30),
          profit: Money.fromInputYuan(30),
          quantity: 1,
          countsTowardTotalQuantity: false,
          countsTowardAmounts: true,
          systemProductId: 'SYS_PACKAGE_SPACE_FEE',
        },
        {
          productId: 301,
          productName: '百威啤酒',
          categoryName: '酒水',
          salePrice: Money.fromInputYuan(12),
          profit: Money.fromInputYuan(5),
          quantity: 2,
          countsTowardTotalQuantity: true,
        },
      ],
      totalRevenue: 452,
      totalProfit: 318,
      totalQuantity: 1,
      note: '空间套餐结账',
      orderDate,
      options: { skipInventoryValidationAndDeduction: true },
    });

    const createCalls =
      transactionClient.financeCashFlowRecord.create.mock.calls.map(
        (call) => (call[0] as { data: Record<string, unknown> }).data,
      );
    expect(createCalls).toHaveLength(2);
    expect(createCalls[0]).toEqual(
      expect.objectContaining({
        storeId: 18,
        saleOrderId: 21,
        direction: 'income',
        category: 'sales',
        amount: 39800,
        payment: 'platform',
        title: expect.stringContaining('空间套餐已付'),
      }),
    );
    // 现场收款 = 空间费 30 + 加购 24 = 54（套餐已付不占本班现金）
    expect(createCalls[1]).toEqual(
      expect.objectContaining({
        amount: 5400,
        payment: 'wechat',
      }),
    );
  });

  it('createRecord 复用外层事务时不应再次开启事务', async () => {
    const orderDate = new Date('2026-05-14T12:10:00.000Z');
    const createdAt = new Date('2026-05-14T12:12:00.000Z');
    transactionClient.$queryRaw.mockResolvedValue([{ max_serial: 4 }]);
    transactionClient.saleOrder.create.mockResolvedValue({
      id: 15,
      storeId: 18,
      operatorStaffId: 8,
      orderNo: '#20260514-005',
      totalRevenue: new Prisma.Decimal('2000'),
      totalProfit: new Prisma.Decimal('800'),
      totalQuantity: 1,
      paymentMethod: 'cash',
      calcMode: 'business',
      note: '空间结账',
      date: orderDate,
      createdAt,
      updatedAt: createdAt,
      items: [
        {
          id: 105,
          orderId: 15,
          storeId: 18,
          productId: 201,
          productName: '面条',
          categoryName: '主食',
          salePrice: new Prisma.Decimal('2000'),
          profit: new Prisma.Decimal('800'),
          quantity: 1,
          image: null,
          createdAt,
        },
      ],
    });

    await service.createRecord({
      storeId: 18,
      operatorStaffId: 8,
      dto: {
        items: [],
        totalRevenue: 20,
        totalProfit: 8,
        totalQuantity: 1,
        paymentMethod: 'cash',
        calcMode: 'business',
      } as never,
      preparedItems: [
        {
          productId: 201,
          productName: '面条',
          categoryName: '主食',
          salePrice: Money.fromDbCents(2000),
          profit: Money.fromDbCents(800),
          quantity: 1,
          countsTowardTotalQuantity: true,
        },
      ],
      totalRevenue: 20,
      totalProfit: 8,
      totalQuantity: 1,
      note: '空间结账',
      orderDate,
      options: {
        skipInventoryValidationAndDeduction: true,
        transactionClient: transactionClient as never,
      },
    });

    expect(prismaService.$transaction).not.toHaveBeenCalled();
    expect(transactionClient.$executeRaw).toHaveBeenCalledTimes(1);
    expect(inventoryService.recordSaleDeduction).not.toHaveBeenCalled();
    expect(
      transactionClient.financeCashFlowRecord.create,
    ).toHaveBeenCalledTimes(1);
  });

  it('createRecord 在跳过库存校验时不会触发扣减', async () => {
    const orderDate = new Date('2026-05-14T12:10:00.000Z');
    const createdAt = new Date('2026-05-14T12:12:00.000Z');
    transactionClient.$queryRaw.mockResolvedValue([{ max_serial: 4 }]);
    transactionClient.saleOrder.create.mockResolvedValue({
      id: 15,
      storeId: 18,
      operatorStaffId: 8,
      orderNo: '#20260514-005',
      totalRevenue: new Prisma.Decimal('2000'),
      totalProfit: new Prisma.Decimal('800'),
      totalQuantity: 1,
      paymentMethod: 'cash',
      calcMode: 'business',
      note: '空间结账',
      date: orderDate,
      createdAt,
      updatedAt: createdAt,
      items: [
        {
          id: 105,
          orderId: 15,
          storeId: 18,
          productId: 201,
          productName: '面条',
          categoryName: '主食',
          salePrice: new Prisma.Decimal('2000'),
          profit: new Prisma.Decimal('800'),
          quantity: 1,
          image: null,
          createdAt,
        },
      ],
    });

    await service.createRecord({
      storeId: 18,
      operatorStaffId: 8,
      dto: {
        items: [],
        totalRevenue: 20,
        totalProfit: 8,
        totalQuantity: 1,
        paymentMethod: 'cash',
        calcMode: 'business',
      } as never,
      preparedItems: [
        {
          productId: 201,
          productName: '面条',
          categoryName: '主食',
          salePrice: Money.fromDbCents(2000),
          profit: Money.fromDbCents(800),
          quantity: 1,
          countsTowardTotalQuantity: true,
        },
      ],
      totalRevenue: 20,
      totalProfit: 8,
      totalQuantity: 1,
      note: '空间结账',
      orderDate,
      options: { skipInventoryValidationAndDeduction: true },
    });

    expect(transactionClient.$executeRaw).toHaveBeenCalledTimes(1);
    expect(inventoryService.recordSaleDeduction).not.toHaveBeenCalled();
    expect(
      transactionClient.financeCashFlowRecord.create,
    ).toHaveBeenCalledTimes(1);
  });

  it('订单号按当日最大序号递增，删除中间单据后不会复用已占用序号', async () => {
    const orderDate = new Date('2026-05-14T13:00:00.000Z');
    const createdAt = new Date('2026-05-14T13:02:00.000Z');
    // 模拟 #002 已被删除：SQL 侧 MAX 直接返回当前最大序号 003
    transactionClient.$queryRaw.mockResolvedValue([{ max_serial: 3 }]);
    transactionClient.saleOrder.create.mockResolvedValue({
      id: 16,
      storeId: 18,
      operatorStaffId: 8,
      orderNo: '#20260514-004',
      totalRevenue: new Prisma.Decimal('2000'),
      totalProfit: new Prisma.Decimal('800'),
      totalQuantity: 1,
      paymentMethod: 'cash',
      calcMode: 'business',
      note: null,
      date: orderDate,
      createdAt,
      items: [],
    });

    await service.createRecord({
      storeId: 18,
      operatorStaffId: 8,
      dto: {
        items: [],
        totalRevenue: 20,
        totalProfit: 8,
        totalQuantity: 1,
        paymentMethod: 'cash',
        calcMode: 'business',
      } as never,
      preparedItems: [],
      totalRevenue: 20,
      totalProfit: 8,
      totalQuantity: 1,
      note: null,
      orderDate,
      options: { skipInventoryValidationAndDeduction: true },
    });

    expect(transactionClient.saleOrder.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ orderNo: '#20260514-004' }),
      }),
    );
  });
});
