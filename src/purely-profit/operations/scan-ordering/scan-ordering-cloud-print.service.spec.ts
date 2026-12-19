import { Test, TestingModule } from '@nestjs/testing';
import { BadRequestException, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../../../prisma/prisma.service';
import { CommerceAccessService } from '../../commerce/commerce-access.service';
import { ScanOrderingPrintSettingsService } from './scan-ordering-print-settings.service';
import { ScanOrderingPrintDataService } from './scan-ordering-print-data.service';
import { FeiePrintService } from './feie-print.service';
import { ScanOrderingCloudPrintService } from './scan-ordering-cloud-print.service';
import {
  measureReceiptDisplayWidth,
  rightAlignReceiptAmount,
} from './scan-ordering-receipt-layout.utils';
import type { AuthenticatedUser } from '../../auth/strategies/jwt.strategy';

describe('ScanOrderingCloudPrintService', () => {
  let service: ScanOrderingCloudPrintService;

  const prismaService = {
    store: { findUnique: jest.fn() },
    scanOrders: { findFirst: jest.fn() },
  };
  const commerceAccessService = {
    resolveSingleStoreId: jest.fn(),
  };
  const printSettingsService = {
    getByStoreId: jest.fn(),
  };
  const printDataService = {
    loadOrder: jest.fn(),
  };
  const feiePrintService = {
    enabled: true,
    printMessage: jest.fn(),
  };
  const user = { id: 1, name: '张三' } as AuthenticatedUser;

  const settings = {
    cashierPrintChannel: 'browser' as const,
    kitchenPrintChannel: 'cloud' as const,
    cashierCloudPrinterSn: null,
    kitchenCloudPrinterSn: 'KITCHEN-SN',
    cashierUsbPrinter: null,
    kitchenUsbPrinter: null,
  };

  beforeEach(async () => {
    jest.clearAllMocks();
    feiePrintService.enabled = true;
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        ScanOrderingCloudPrintService,
        { provide: PrismaService, useValue: prismaService },
        { provide: CommerceAccessService, useValue: commerceAccessService },
        {
          provide: ScanOrderingPrintSettingsService,
          useValue: printSettingsService,
        },
        { provide: ScanOrderingPrintDataService, useValue: printDataService },
        { provide: FeiePrintService, useValue: feiePrintService },
      ],
    }).compile();
    service = module.get<ScanOrderingCloudPrintService>(
      ScanOrderingCloudPrintService,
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
  });

  it('后厨通道未配置云 SN 时抛 400（明确未送达，可重试）', async () => {
    await expect(
      service.printSnapshot({
        storeId: 11,
        settings: { ...settings, kitchenCloudPrinterSn: null },
        target: 'kitchen',
        orderId: 1,
        operatorName: '张三',
      }),
    ).rejects.toThrow(BadRequestException);
    expect(feiePrintService.printMessage).not.toHaveBeenCalled();
  });

  it('飞鹅账号未配置时抛 400，且不占用自动打印名额', async () => {
    feiePrintService.enabled = false;

    await expect(
      service.printSnapshot({
        storeId: 11,
        settings,
        target: 'kitchen',
        orderId: 1,
      }),
    ).rejects.toThrow(BadRequestException);
    expect(feiePrintService.printMessage).not.toHaveBeenCalled();
  });

  it('后厨云打印：组装制作单内容并下发飞鹅', async () => {
    feiePrintService.printMessage.mockResolvedValue('order-x');

    const result = await service.printSnapshot({
      storeId: 11,
      settings,
      target: 'kitchen',
      orderId: 1,
      operatorName: '张三',
    });

    expect(result).toBe('order-x');
    expect(feiePrintService.printMessage).toHaveBeenCalledWith(
      'KITCHEN-SN',
      expect.stringContaining('后厨制作单'),
    );
    expect(feiePrintService.printMessage).toHaveBeenCalledWith(
      'KITCHEN-SN',
      expect.stringContaining('桌台：A01  取餐号：005<BR>'),
    );
    expect(feiePrintService.printMessage).toHaveBeenCalledWith(
      'KITCHEN-SN',
      expect.stringContaining('牛肉面 x2'),
    );
    expect(feiePrintService.printMessage).toHaveBeenCalledWith(
      'KITCHEN-SN',
      expect.stringContaining('操作员：张三'),
    );
  });

  it('纯利宝团购券核销单收银云打印：标题为纯利宝团购，不打印来源/支付状态/到店无需再收款与完整券码手机号', async () => {
    printDataService.loadOrder.mockResolvedValue({
      orderNo: '#M-20261215-001',
      receiptTitle: '纯利宝团购',
      createdAtLabel: '2026-12-15 12:00',
      pickupNumberLabel: '003',
      tableName: 'A01',
      remark: '少辣',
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
    feiePrintService.printMessage.mockResolvedValue('order-voucher');

    await service.printSnapshot({
      storeId: 11,
      settings: { ...settings, cashierCloudPrinterSn: 'CASHIER-SN' },
      target: 'cashier',
      orderId: 1,
      operatorName: '店长小李',
    });

    const content = feiePrintService.printMessage.mock.calls[0][1] as string;
    expect(content).toContain('<C>纯利宝团购</C>');
    expect(content).toContain('订单号：#M-20261215-001<BR>');
    expect(content).toContain('桌台：A01  取餐号：003<BR>');
    expect(content).toContain('优惠清单<BR>');
    expect(content).toContain('团购优惠  -￥40.00<BR>');
    expect(content).toContain('合计：￥128.00<BR>');
    expect(content.indexOf('优惠清单<BR>')).toBeLessThan(
      content.indexOf('合计：￥128.00<BR>'),
    );
    expect(content.indexOf('合计：￥128.00<BR>')).toBeLessThan(
      content.indexOf('已优惠：￥40.00 元'),
    );
    expect(content).not.toContain('取餐号：003<BR>桌台');
    expect(content).not.toContain('来源：纯利宝团购');
    expect(content).not.toContain('支付状态：已支付');
    expect(content).not.toContain('到店无需再收款');
    expect(content).toContain('招牌牛肉面 x4');
    expect(content).toContain(
      `${rightAlignReceiptAmount('招牌牛肉面 x4', '￥88.00')}<BR>`,
    );
    expect(content).toContain('大份');
    expect(content).not.toContain('123456789012');
    expect(content).not.toContain('13800138000');
  });

  it('收银云打印：商品明细金额右对齐到 32 列，优惠清单保持原样式', async () => {
    printDataService.loadOrder.mockResolvedValue({
      orderNo: 'SO-006',
      receiptTitle: '扫码点餐订单',
      createdAtLabel: '2026-12-18 18:18',
      pickupNumberLabel: null,
      tableName: 'A01',
      remark: null,
      itemOriginalAmount: 14.05,
      specificationExtraAmount: 0,
      originalAmount: '14.05',
      payableAmount: '6.05',
      discountAmount: 8,
      pointsDeductAmount: 0,
      discountItems: [{ label: '满50减8', amount: -8, isStrikethrough: false }],
      items: [
        {
          name: '招牌水煮鱼',
          quantity: 1,
          unitPrice: 0.05,
          lineTotalAmount: 0.05,
          payableLineAmount: 0.05,
          specs: [],
        },
        {
          name: '烤鸡翅',
          quantity: 1,
          unitPrice: 8,
          lineTotalAmount: 8,
          payableLineAmount: 8,
          specs: [],
        },
      ],
    });
    feiePrintService.printMessage.mockResolvedValue('order-align');

    await service.printSnapshot({
      storeId: 11,
      settings: { ...settings, cashierCloudPrinterSn: 'CASHIER-SN' },
      target: 'cashier',
      orderId: 1,
    });

    const content = feiePrintService.printMessage.mock.calls[0][1] as string;
    const firstItemLine = rightAlignReceiptAmount('招牌水煮鱼 x1', '￥0.05');
    const secondItemLine = rightAlignReceiptAmount('烤鸡翅 x1', '￥8.00');
    expect(content).toContain(`${firstItemLine}<BR>`);
    expect(content).toContain(`${secondItemLine}<BR>`);
    expect(measureReceiptDisplayWidth(firstItemLine)).toBe(32);
    expect(measureReceiptDisplayWidth(secondItemLine)).toBe(32);
    // 优惠清单金额不参与右对齐，普通扫码点餐小票同样在已优惠上方输出合计
    expect(content).toContain('满50减8  -￥8.00<BR>');
    expect(content).toContain('合计：￥14.05<BR>');
    expect(content.indexOf('合计：￥14.05')).toBeLessThan(
      content.indexOf('已优惠：￥8.00 元'),
    );
  });

  it('团购小票优惠清单展示会员等级折扣并跳过划线活动项', async () => {
    printDataService.loadOrder.mockResolvedValue({
      orderNo: '#M-20261217-024',
      receiptTitle: '纯利宝团购',
      createdAtLabel: '2026-12-18 21:23',
      pickupNumberLabel: '024',
      tableName: 'A01',
      remark: null,
      itemOriginalAmount: 50.06,
      specificationExtraAmount: 0,
      originalAmount: '50.06',
      payableAmount: '26.40',
      discountAmount: 23.66,
      pointsDeductAmount: 0,
      discountItems: [
        { label: '团购优惠', amount: -17.06, isStrikethrough: false },
        { label: '会员等级折扣 8折', amount: -6.6, isStrikethrough: false },
        { label: '活动折扣 8.2折', amount: -5.94, isStrikethrough: true },
      ],
      items: [
        {
          name: '招牌水煮鱼',
          quantity: 1,
          unitPrice: 0.05,
          lineTotalAmount: 0.05,
          payableLineAmount: 0.05,
          specs: [],
        },
      ],
    });
    feiePrintService.printMessage.mockResolvedValue('order-groupon-discount');

    await service.printSnapshot({
      storeId: 11,
      settings: { ...settings, cashierCloudPrinterSn: 'CASHIER-SN' },
      target: 'cashier',
      orderId: 1,
    });

    const content = feiePrintService.printMessage.mock.calls[0][1] as string;
    expect(content).toContain('优惠清单<BR>');
    expect(content).toContain('团购优惠  -￥17.06<BR>');
    expect(content).toContain('会员等级折扣 8折  -￥6.60<BR>');
    expect(content).not.toContain('活动折扣');
    expect(content.indexOf('优惠清单<BR>')).toBeLessThan(
      content.indexOf('合计：￥50.06<BR>'),
    );
    expect(content.indexOf('合计：￥50.06<BR>')).toBeLessThan(
      content.indexOf('已优惠：￥23.66 元<BR>'),
    );
  });

  it('订单不存在时抛 404', async () => {
    printDataService.loadOrder.mockRejectedValue(
      new NotFoundException('扫码点餐订单不存在'),
    );
    await expect(
      service.printSnapshot({
        storeId: 11,
        settings,
        target: 'kitchen',
        orderId: 999,
      }),
    ).rejects.toThrow(NotFoundException);
  });

  it('测试云打印：下发测试小票到目标打印机', async () => {
    printSettingsService.getByStoreId.mockResolvedValue({
      ...settings,
      cashierPrintChannel: 'cloud',
      kitchenPrintChannel: 'off',
      cashierCloudPrinterSn: 'CASHIER-SN',
    });
    feiePrintService.printMessage.mockResolvedValue('order-test');

    const result = await service.testPrintForMerchant(user, 'cashier');

    expect(result).toBe('order-test');
    expect(feiePrintService.printMessage).toHaveBeenCalledWith(
      'CASHIER-SN',
      expect.stringContaining('测试打印'),
    );
  });
});
