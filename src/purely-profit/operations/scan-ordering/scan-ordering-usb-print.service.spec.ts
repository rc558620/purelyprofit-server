import { Test, TestingModule } from '@nestjs/testing';
import { ServiceUnavailableException } from '@nestjs/common';
import { PrismaService } from '../../../prisma/prisma.service';
import { CommerceAccessService } from '../../commerce/commerce-access.service';
import { ScanOrderingPrintSettingsService } from './scan-ordering-print-settings.service';
import { ScanOrderingPrintDataService } from './scan-ordering-print-data.service';
import { EscPosTicketBuilder } from './escpos-ticket.builder';
import { UsbPrintService } from './usb-print.service';
import { PrintAgentService } from './print-agent.service';
import { ScanOrderingUsbPrintService } from './scan-ordering-usb-print.service';
import type { AuthenticatedUser } from '../../auth/strategies/jwt.strategy';

describe('ScanOrderingUsbPrintService', () => {
  let service: ScanOrderingUsbPrintService;

  const prismaService = { store: { findUnique: jest.fn() } };
  const commerceAccessService = { resolveSingleStoreId: jest.fn() };
  const printSettingsService = { getByStoreId: jest.fn() };
  const printDataService = { loadOrder: jest.fn() };
  const usbPrintService = { printRaw: jest.fn(), listDevices: jest.fn() };
  const agentService = {
    isAgentBound: jest.fn(),
    dispatch: jest.fn(),
    getPrinters: jest.fn(),
  };
  const user = { id: 1, name: '张三' } as AuthenticatedUser;

  const kitchenSettings = {
    cashierPrintChannel: 'browser' as const,
    kitchenPrintChannel: 'usb' as const,
    cashierCloudPrinterSn: null,
    kitchenCloudPrinterSn: null,
    cashierUsbPrinter: null,
    kitchenUsbPrinter: 'Kitchen80',
  };

  beforeEach(async () => {
    jest.clearAllMocks();
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        ScanOrderingUsbPrintService,
        { provide: PrismaService, useValue: prismaService },
        { provide: CommerceAccessService, useValue: commerceAccessService },
        {
          provide: ScanOrderingPrintSettingsService,
          useValue: printSettingsService,
        },
        { provide: ScanOrderingPrintDataService, useValue: printDataService },
        { provide: UsbPrintService, useValue: usbPrintService },
        {
          provide: EscPosTicketBuilder,
          useValue: new EscPosTicketBuilder('utf8'),
        },
        { provide: PrintAgentService, useValue: agentService },
      ],
    }).compile();
    service = module.get<ScanOrderingUsbPrintService>(
      ScanOrderingUsbPrintService,
    );
    commerceAccessService.resolveSingleStoreId.mockResolvedValue(11);
    prismaService.store.findUnique.mockResolvedValue({ name: '测试门店' });
    printDataService.loadOrder.mockResolvedValue({
      orderNo: 'SO-001',
      receiptTitle: '扫码点餐订单',
      createdAtLabel: '2026-08-17 15:45',
      pickupNumberLabel: '005',
      tableName: 'A01',
      remark: '不要辣',
      itemOriginalAmount: 50,
      specificationExtraAmount: 5,
      originalAmount: '55.00',
      payableAmount: '37.00',
      discountAmount: 18,
      pointsDeductAmount: 2,
      discountItems: [
        { label: '会员等级折扣 8折', amount: -10, isStrikethrough: false },
        { label: '满50减8', amount: -8, isStrikethrough: false },
      ],
      items: [
        {
          name: '牛肉面',
          quantity: 2,
          unitPrice: 25,
          lineTotalAmount: 50,
          payableLineAmount: 40,
          specs: [{ name: '微辣' }],
        },
      ],
    });
    agentService.isAgentBound.mockResolvedValue(false);
  });

  it('后厨 USB 打印：使用后厨打印机并下发制作单字节流', async () => {
    usbPrintService.printRaw.mockResolvedValue('Kitchen80');

    const result = await service.printSnapshot({
      storeId: 11,
      settings: kitchenSettings,
      target: 'kitchen',
      orderId: 1,
      operatorName: '张三',
    });

    expect(result).toBe('Kitchen80');
    expect(usbPrintService.printRaw).toHaveBeenCalledTimes(1);
    const [data, device] = usbPrintService.printRaw.mock.calls[0];
    expect(device).toBe('Kitchen80');
    expect(data).toBeInstanceOf(Buffer);
    const text = data.toString('utf8');
    expect(text).toContain('后厨制作单');
    expect(text).toContain('x2');
    expect(text).toContain('操作员：张三');
    expect(text).not.toContain('应付');
  });

  it('收银台 USB 打印：未配置打印机时由硬件层自动探测，含应付金额', async () => {
    usbPrintService.printRaw.mockResolvedValue('/dev/usb/lp0');

    const result = await service.printSnapshot({
      storeId: 11,
      settings: {
        ...kitchenSettings,
        cashierPrintChannel: 'usb',
        kitchenPrintChannel: 'off',
        kitchenUsbPrinter: null,
      },
      target: 'cashier',
      orderId: 1,
      operatorName: '张三',
    });

    expect(result).toBe('/dev/usb/lp0');
    const [data, device] = usbPrintService.printRaw.mock.calls[0];
    expect(device).toBeUndefined();
    const text = data.toString('utf8');
    expect(text).toContain('扫码点餐订单');
    expect(text).toContain('合计：￥55.00');
    expect(text.indexOf('合计：￥55.00')).toBeLessThan(
      text.indexOf('已优惠：¥18.00 元'),
    );
    expect(text).toContain('实付：￥37.00');
    expect(text).toContain('操作员：张三');
    expect(text).toContain('谢谢惠顾，欢迎再次光临');
  });

  it('收银台 USB 打印：录入单团购小票使用渠道标题且不打印来源/支付状态/到店无需再收款', async () => {
    usbPrintService.printRaw.mockResolvedValue('Cashier80');
    printDataService.loadOrder.mockResolvedValue({
      orderNo: '#M-20261215-001',
      receiptTitle: '纯利宝团购',
      createdAtLabel: '2026-12-15 12:00',
      pickupNumberLabel: '003',
      tableName: 'A01',
      remark: null,
      itemOriginalAmount: 128,
      specificationExtraAmount: 0,
      originalAmount: '128.00',
      payableAmount: '88.00',
      discountAmount: 40,
      pointsDeductAmount: 0,
      discountItems: [
        { label: '团购优惠', amount: -40, isStrikethrough: false },
      ],
      items: [
        {
          name: '招牌牛肉面',
          quantity: 4,
          unitPrice: 22,
          lineTotalAmount: 88,
          payableLineAmount: 88,
          specs: [{ name: '大份' }],
        },
      ],
    });

    await service.printSnapshot({
      storeId: 11,
      settings: {
        ...kitchenSettings,
        cashierPrintChannel: 'usb',
        kitchenPrintChannel: 'off',
        cashierUsbPrinter: 'Cashier80',
        kitchenUsbPrinter: null,
      },
      target: 'cashier',
      orderId: 1,
      operatorName: '店长小李',
    });

    const [data] = usbPrintService.printRaw.mock.calls[0];
    const text = data.toString('utf8');
    expect(text).toContain('纯利宝团购');
    expect(text).toContain('桌台：A01  取餐号：003');
    expect(text).toContain('优惠清单');
    expect(text).toContain('团购优惠  -￥40.00');
    expect(text).toContain('合计：￥128.00');
    expect(text.indexOf('合计：￥128.00')).toBeLessThan(
      text.indexOf('已优惠：¥40.00 元'),
    );
    expect(text).not.toContain('扫码点餐订单');
    expect(text).not.toContain('来源：纯利宝团购');
    expect(text).not.toContain('支付状态：已支付');
    expect(text).not.toContain('到店无需再收款');
  });

  it('测试 USB 打印：下发测试小票到目标打印机', async () => {
    printSettingsService.getByStoreId.mockResolvedValue({
      ...kitchenSettings,
      cashierPrintChannel: 'usb',
      kitchenPrintChannel: 'off',
      cashierUsbPrinter: 'CASHIER-USB',
      kitchenUsbPrinter: null,
    });
    usbPrintService.printRaw.mockResolvedValue('CASHIER-USB');

    const result = await service.testPrintForMerchant(user, 'cashier');

    expect(result).toBe('CASHIER-USB');
    expect(usbPrintService.printRaw.mock.calls[0][1]).toBe('CASHIER-USB');
    expect(
      usbPrintService.printRaw.mock.calls[0][0].toString('utf8'),
    ).toContain('收银台测试打印');
  });

  it('listUsbDevices 校验权限后透传硬件层探测结果', async () => {
    usbPrintService.listDevices.mockResolvedValue([
      { id: '/dev/usb/lp0', name: 'lp0', type: 'device' },
    ]);
    const devices = await service.listUsbDevices(user);
    expect(devices).toHaveLength(1);
    expect(devices[0].id).toBe('/dev/usb/lp0');
    expect(commerceAccessService.resolveSingleStoreId).toHaveBeenCalled();
  });

  it('门店绑定代理后打印走代理推送（返回任务 ID、透传打印机与订单关联）', async () => {
    agentService.isAgentBound.mockResolvedValue(true);
    agentService.dispatch.mockResolvedValue({
      ok: true,
      taskId: 'task-123',
    });

    const result = await service.printSnapshot({
      storeId: 11,
      settings: {
        ...kitchenSettings,
        cashierPrintChannel: 'usb',
        kitchenPrintChannel: 'off',
        cashierUsbPrinter: 'CASHIER-USB',
        kitchenUsbPrinter: null,
      },
      target: 'cashier',
      orderId: 66,
      operatorName: '张三',
    });

    expect(result).toBe('task-123');
    expect(usbPrintService.printRaw).not.toHaveBeenCalled();
    const [storeId, task, meta] = agentService.dispatch.mock.calls[0];
    expect(storeId).toBe(11);
    expect(task.target).toBe('cashier');
    // 门店选中的打印机必须透传：否则代理只能按本机配置猜，可能打到别的机器
    expect(task.deviceId).toBe('CASHIER-USB');
    expect(typeof task.dataBase64).toBe('string');
    // 扫码订单关联 + 业务域，代理回执台账才能按「业务域 + 订单 + 票种」查到打印结果
    expect(meta).toEqual({ domain: 'scan', saleOrderId: 66 });
    // 字节流 Base64 解码后包含小票关键内容
    expect(Buffer.from(task.dataBase64, 'base64').toString('utf8')).toContain(
      '实付：￥37.00',
    );
  });

  it('门店未配置打印机时代理任务不携带 deviceId（保持自动选择语义）', async () => {
    agentService.isAgentBound.mockResolvedValue(true);
    agentService.dispatch.mockResolvedValue({ ok: true, taskId: 'task-456' });

    await service.printSnapshot({
      storeId: 11,
      settings: {
        ...kitchenSettings,
        cashierPrintChannel: 'usb',
        kitchenPrintChannel: 'off',
        kitchenUsbPrinter: null,
      },
      target: 'cashier',
      orderId: 1,
    });

    const [, task] = agentService.dispatch.mock.calls[0];
    expect(task.deviceId).toBeUndefined();
  });

  it('门店绑定代理但代理离线时打印抛 503（明确未送达，可重试）', async () => {
    agentService.isAgentBound.mockResolvedValue(true);
    agentService.dispatch.mockResolvedValue({
      ok: false,
      reason: 'agent-offline',
      message: '门店打印代理未在线',
    });

    await expect(
      service.printSnapshot({
        storeId: 11,
        settings: {
          ...kitchenSettings,
          cashierPrintChannel: 'usb',
          kitchenPrintChannel: 'off',
          kitchenUsbPrinter: null,
        },
        target: 'cashier',
        orderId: 1,
      }),
    ).rejects.toThrow(ServiceUnavailableException);
  });

  it('门店绑定代理时 listUsbDevices 返回代理上报打印机列表', async () => {
    agentService.isAgentBound.mockResolvedValue(true);
    agentService.getPrinters.mockResolvedValue([
      { id: 'RP58', name: 'RP58', type: 'windows' },
      { id: '/dev/usb/lp0', name: 'lp0', type: 'device' },
    ]);
    const devices = await service.listUsbDevices(user);
    expect(devices).toEqual([
      { id: 'RP58', name: 'RP58', type: 'cups' },
      { id: '/dev/usb/lp0', name: 'lp0', type: 'device' },
    ]);
    expect(usbPrintService.listDevices).not.toHaveBeenCalled();
  });
});
