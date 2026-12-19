// 纯利宝餐饮团购券服务单测夹具：券订单快照、可履约菜单、依赖 mock 与错误断言工具
import { BadRequestException } from '@nestjs/common';
import type { PrismaService } from '../../../../prisma/prisma.service';
import type { CommerceAccessService } from '../../../commerce/commerce-access.service';
import type { StoreBusinessCapabilityService } from '../../../stores/store-business-capability.service';
import type { AuthenticatedUser } from '../../../auth/strategies/jwt.strategy';
import { ManualEntryVoucherService } from './manual-entry-voucher.service';
import type { ManualEntryVoucherOrderRecord } from './manual-entry-voucher.helper';
import type { ManualEntryPreviewDto } from './dto/manual-entry.dto';

export const STORE_ID = 1;
export const voucherSpecUser = {} as AuthenticatedUser;

const buildPackageItems = () => [
  {
    id: 1,
    menuProductId: 12,
    menuProductNameSnapshot: '招牌牛肉面',
    categoryNameSnapshot: '主食',
    imageUrlSnapshot: null,
    quantityPerPack: 2,
    purchaseQuantity: 2,
    totalQuantity: 4,
    basePriceFen: 2200,
    specExtraAmountFen: 0,
    unitOriginalPriceFen: 2200,
    lineOriginalAmountFen: 8800,
    sortOrder: 0,
    specs: [
      {
        specOptionId: 11,
        specGroupNameSnapshot: '份量',
        specOptionNameSnapshot: '大份',
        extraPriceFen: 0,
        sortOrder: 0,
      },
    ],
  },
  {
    id: 2,
    menuProductId: 13,
    menuProductNameSnapshot: '柠檬茶',
    categoryNameSnapshot: '饮品',
    imageUrlSnapshot: null,
    quantityPerPack: 2,
    purchaseQuantity: 2,
    totalQuantity: 4,
    basePriceFen: 1000,
    specExtraAmountFen: 0,
    unitOriginalPriceFen: 1000,
    lineOriginalAmountFen: 4000,
    sortOrder: 1,
    specs: [
      {
        specOptionId: 21,
        specGroupNameSnapshot: '温度',
        specOptionNameSnapshot: '冰',
        extraPriceFen: 0,
        sortOrder: 0,
      },
    ],
  },
];

export const buildManualEntryVoucherTestOrder = (
  overrides: Record<string, unknown> = {},
): ManualEntryVoucherOrderRecord =>
  ({
    id: 501,
    storeId: STORE_ID,
    orderNo: 'VO202612150001',
    voucherCode: '123456789012',
    platform: 'chunlibao',
    usage: 'scan_ordering',
    status: 'pending',
    refundNo: null,
    expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
    paidAmountFen: 8800,
    discountAmountFen: 4000,
    originalAmountFen: 12800,
    quantity: 2,
    personCount: 2,
    guestName: '张三',
    guestPhone: '13800138000',
    remark: '少辣',
    productName: '餐饮团购券',
    packageVersionId: 9,
    packageVersion: 2,
    packageName: '双人套餐',
    rightsDescription: '到店出示券码由店员核销',
    validDaysSnapshot: 7,
    usedSessionId: null,
    usedScanOrderId: null,
    breakdownItems: [
      {
        id: 'original-price',
        label: '原价',
        value: '¥128',
        isDeduction: false,
        isStrikethrough: true,
      },
      {
        id: 'member-price',
        label: '会员售价',
        value: '¥100',
        isDeduction: false,
        isStrikethrough: false,
      },
      {
        id: 'level-discount',
        label: '会员等级折扣 8折',
        value: '-¥20',
        isDeduction: true,
        isStrikethrough: false,
      },
      {
        id: 'promotion-discount',
        label: '活动折扣 8.2折',
        value: '-¥18',
        isDeduction: true,
        isStrikethrough: true,
      },
      {
        id: 'price-before-points',
        label: '优惠后小计',
        value: '¥80',
        isDeduction: false,
        isStrikethrough: false,
      },
    ],
    updatedAt: new Date('2026-12-15T10:00:00.000Z'),
    packageItems: buildPackageItems(),
    ...overrides,
  }) as unknown as ManualEntryVoucherOrderRecord;

const buildMenuProduct = (
  id: number,
  name: string,
  categoryId: number,
  categoryName: string,
  specOptionId: number,
  specName: string,
) => ({
  id,
  storeId: STORE_ID,
  name,
  basePrice: 1000,
  isActive: true,
  deletedAt: null,
  category: {
    id: categoryId,
    storeId: STORE_ID,
    name: categoryName,
    isActive: true,
    deletedAt: null,
  },
  specGroups: [
    {
      id: specOptionId + 100,
      name: '规格',
      selectionType: 'single',
      minSelections: 1,
      maxSelections: 1,
      isActive: true,
      sortOrder: 0,
      options: [
        {
          id: specOptionId,
          name: specName,
          extraPrice: 0,
          isActive: true,
          sortOrder: 0,
        },
      ],
    },
  ],
});

export const buildManualEntryVoucherMenuProducts = () => [
  buildMenuProduct(12, '招牌牛肉面', 1, '主食', 11, '大份'),
  buildMenuProduct(13, '柠檬茶', 2, '饮品', 21, '冰'),
];

export const createManualEntryVoucherHarness = (
  order: ManualEntryVoucherOrderRecord | null = buildManualEntryVoucherTestOrder(),
  options: { menuProducts?: unknown[]; canSeeFullPhone?: boolean } = {},
) => {
  const prisma = {
    clubVoucherOrder: {
      findFirst: jest.fn().mockResolvedValue(order),
      update: jest.fn(),
      updateMany: jest.fn(),
      create: jest.fn(),
      delete: jest.fn(),
      deleteMany: jest.fn(),
    },
    scanOrderingMenuProduct: {
      findMany: jest
        .fn()
        .mockResolvedValue(
          options.menuProducts ?? buildManualEntryVoucherMenuProducts(),
        ),
      update: jest.fn(),
      updateMany: jest.fn(),
      create: jest.fn(),
      delete: jest.fn(),
    },
    store: {
      findUnique: jest.fn().mockResolvedValue({ name: '测试餐厅' }),
      update: jest.fn(),
      updateMany: jest.fn(),
    },
    $transaction: jest.fn(),
  };
  const commerceAccessService = {
    resolveSingleStoreId: jest.fn().mockResolvedValue(STORE_ID),
    canAccessStoreWithPermission: jest
      .fn()
      .mockResolvedValue(options.canSeeFullPhone ?? true),
  };
  const capabilityService = {
    ensureCateringStore: jest.fn().mockResolvedValue(undefined),
  };
  const service = new ManualEntryVoucherService(
    prisma as unknown as PrismaService,
    commerceAccessService as unknown as CommerceAccessService,
    capabilityService as unknown as StoreBusinessCapabilityService,
  );
  return { service, prisma, commerceAccessService, capabilityService };
};

export const expectManualEntryVoucherError = async (
  promise: Promise<unknown>,
  code: string,
): Promise<void> => {
  let caught: unknown;
  try {
    await promise;
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(BadRequestException);
  const response = (caught as BadRequestException).getResponse() as {
    code?: string;
  };
  expect(response.code).toBe(code);
};

export const buildManualEntryVoucherPreviewDto = (
  overrides: Partial<ManualEntryPreviewDto> = {},
): ManualEntryPreviewDto => ({
  items: [
    { productId: 12, specOptionIds: [11], quantity: 4 },
    { productId: 13, specOptionIds: [21], quantity: 4 },
  ],
  paymentMethod: 'platform',
  diningMode: 'dineIn',
  sourceChannel: 'chunlibao',
  grouponCode: '123456789012',
  ...overrides,
});

export const assertManualEntryVoucherNoWrites = (
  prisma: ReturnType<typeof createManualEntryVoucherHarness>['prisma'],
): void => {
  expect(prisma.clubVoucherOrder.update).not.toHaveBeenCalled();
  expect(prisma.clubVoucherOrder.updateMany).not.toHaveBeenCalled();
  expect(prisma.clubVoucherOrder.create).not.toHaveBeenCalled();
  expect(prisma.clubVoucherOrder.delete).not.toHaveBeenCalled();
  expect(prisma.clubVoucherOrder.deleteMany).not.toHaveBeenCalled();
  expect(prisma.scanOrderingMenuProduct.update).not.toHaveBeenCalled();
  expect(prisma.scanOrderingMenuProduct.updateMany).not.toHaveBeenCalled();
  expect(prisma.store.update).not.toHaveBeenCalled();
  expect(prisma.$transaction).not.toHaveBeenCalled();
};

/** 捕获异步调用抛出的异常（用于断言业务异常对象，避免 .catch 链式写法） */
export const captureManualEntryVoucherError = async (
  promise: Promise<unknown>,
): Promise<unknown> => {
  try {
    await promise;
    return null;
  } catch (error) {
    return error;
  }
};
