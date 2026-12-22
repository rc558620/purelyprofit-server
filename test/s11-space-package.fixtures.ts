/**
 * S11 隔离数据库验收夹具：真实 Prisma 造数（非餐饮空间套餐链路）。
 *
 * 约束：
 * - 只允许连接隔离库（数据库名必须包含 `s11`），避免污染开发库；
 * - 所有夹具按唯一 tag 隔离，重复运行不会命中上一轮数据；
 * - 空间套餐商品通过真实营销服务创建，保证版本/明细/快照口径与线上一致；
 * - 券单冻结快照复用生产 helper（loadCurrentVoucherSpacePackageSnapshot /
 *   buildSpacePackageOrderLineCreates / buildSpacePackageOrderTypeCreates），
 *   与 S05 购券落库口径一致。
 */
import { createHash } from 'node:crypto';
import { env as nodeProcessEnv } from 'node:process';
import type { PrismaService } from '../src/prisma/prisma.service';
import { loadCurrentVoucherSpacePackageSnapshot } from '../src/purely-club/voucher-orders/club-voucher-order-space-package.helper';
import {
  buildSpacePackageOrderLineCreates,
  buildSpacePackageOrderTypeCreates,
  resolveSpacePackageCostFen,
} from '../src/purely-club/voucher-orders/club-voucher-order-space-package.helper';
import type { CreateMarketingProductDto } from '../src/purely-profit/marketing/dto/marketing-product-create.dto';
import type { UpdateMarketingProductDto } from '../src/purely-profit/marketing/dto/marketing-product-update.dto';
import { MarketingProductsSpaceService } from '../src/purely-profit/marketing/marketing-products-space.service';
import { MarketingSpacePackageService } from '../src/purely-profit/marketing/marketing-space-package.service';
import {
  MARKETING_PRODUCT_ROW_INCLUDE,
  toProductRow,
} from '../src/purely-profit/marketing/marketing-products.mapper';
import type { MarketingProductRow } from '../src/purely-profit/marketing/marketing.types';
import type { MarketingProductSpacePackageInputDto } from '../src/purely-profit/marketing/dto/marketing-product-space-package.dto';
import type { SpacePackagePolicyValue } from '../src/purely-profit/marketing/marketing-space-package.constants';
import type { AuthenticatedUser } from '../src/purely-profit/auth/strategies/jwt.strategy';

/** 隔离库校验：防止误连开发/生产库跑破坏性迁移或造数 */
export const resolveS11DatabaseUrl = (): string => {
  const url =
    nodeProcessEnv.S11_DATABASE_URL ?? nodeProcessEnv.DATABASE_URL ?? '';
  if (!url) {
    throw new Error(
      '缺少 S11_DATABASE_URL（隔离库），例如 postgresql://user@localhost:5432/purelyprofit_s11?schema=public',
    );
  }
  const dbName = decodeURIComponent(new URL(url).pathname.replace(/^\//, ''));
  if (!dbName.includes('s11')) {
    throw new Error(
      `S11 真实库验收只允许连接隔离库（库名需包含 s11），当前为「${dbName}」`,
    );
  }
  return url;
};

export interface S11StoreEnv {
  tag: string;
  storeId: number;
  ownerUserId: number;
  ownerStaffId: number;
  user: AuthenticatedUser;
  categoryId: number;
  spaceTypeId: number;
  otherSpaceTypeId: number;
  spaceId: number;
  otherSpaceId: number;
  clubUserId: number;
}

export interface S11ProductInput {
  name: string;
  priceFen: number;
  costFen?: number | null;
  stock?: number;
  unit?: string;
  category?: string;
}

export interface S11SpacePackageProductInput {
  name: string;
  priceYuan: number;
  originalPriceYuan?: number;
  costPriceYuan?: number;
  stock?: number;
  validDays?: number;
  personCount?: number;
  spacePackage: MarketingProductSpacePackageInputDto;
}

const tagSeed = (): string =>
  `s11${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;

const makeUser = (
  env: Omit<
    S11StoreEnv,
    | 'user'
    | 'categoryId'
    | 'spaceTypeId'
    | 'otherSpaceTypeId'
    | 'spaceId'
    | 'otherSpaceId'
    | 'clubUserId'
  >,
): AuthenticatedUser =>
  ({
    id: env.ownerUserId,
    email: `${env.tag}-owner@example.com`,
    phone: '13800138000',
    name: '老板',
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
    updatedAt: new Date('2026-01-01T00:00:00.000Z'),
    lastActiveAt: null,
    currentMembership: {
      staffId: env.ownerStaffId,
      storeId: env.storeId,
      role: 'owner',
      permissions: ['*'],
      isActive: true,
      subjectType: 'owner',
      linkedEmployeeId: null,
      subAccountId: null,
      subAccountRole: null,
      subAccountStatus: null,
      subAccountAssigned: false,
      canAccessHome: true,
      canUseHandover: true,
    },
  }) as unknown as AuthenticatedUser;

/** 创建一套隔离门店环境：老板账号/员工/分类/两类空间类型/两个空间/顾客账号 */
export async function createS11StoreEnv(
  prisma: PrismaService,
  options: {
    tag?: string;
    memberCareEnabled?: boolean;
    spacePrintChannel?: string;
    capacity?: number;
  } = {},
): Promise<S11StoreEnv> {
  const tag = options.tag ?? tagSeed();
  const ownerUser = await prisma.user.create({
    data: {
      email: `${tag}-owner@example.com`,
      password: 'hashed-placeholder',
      name: '老板',
      wechatPhone: null,
    },
  });
  const store = await prisma.store.create({
    data: {
      name: `${tag}-门店`,
      ownerId: ownerUser.id,
      businessMode: 'general',
      memberCareEnabled: options.memberCareEnabled ?? true,
      spacePrintChannel: options.spacePrintChannel ?? 'browser',
    },
  });
  const ownerStaff = await prisma.staff.create({
    data: {
      storeId: store.id,
      userId: ownerUser.id,
      email: `${tag}-owner@example.com`,
      name: '老板',
      role: 'owner',
      status: 'active',
      isActive: true,
      permissions: ['*'],
    },
  });
  const category = await prisma.marketingProductCategory.create({
    data: { storeId: store.id, name: `${tag}-分类` },
  });
  const spaceType = await prisma.spaceType.create({
    data: { storeId: store.id, name: `${tag}-理疗床` },
  });
  const otherSpaceType = await prisma.spaceType.create({
    data: { storeId: store.id, name: `${tag}-小包` },
  });
  const space = await prisma.space.create({
    data: {
      storeId: store.id,
      typeId: spaceType.id,
      name: `${tag}-A01`,
      capacity: options.capacity ?? 6,
    },
  });
  const otherSpace = await prisma.space.create({
    data: {
      storeId: store.id,
      typeId: otherSpaceType.id,
      name: `${tag}-B01`,
      capacity: options.capacity ?? 6,
    },
  });
  const clubUser = await prisma.user.create({
    data: {
      email: `${tag}-club@example.com`,
      password: 'hashed-placeholder',
      name: '顾客',
      wechatPhone: `139${String(Number.parseInt(createHash('md5').update(tag).digest('hex').slice(0, 8), 16) % 100000000).padStart(8, '0')}`,
    },
  });
  const base = {
    tag,
    storeId: store.id,
    ownerUserId: ownerUser.id,
    ownerStaffId: ownerStaff.id,
  };
  return {
    ...base,
    user: makeUser(base),
    categoryId: category.id,
    spaceTypeId: spaceType.id,
    otherSpaceTypeId: otherSpaceType.id,
    spaceId: space.id,
    otherSpaceId: otherSpace.id,
    clubUserId: clubUser.id,
  };
}

export async function createS11Product(
  prisma: PrismaService,
  storeId: number,
  input: S11ProductInput,
): Promise<{
  id: number;
  name: string;
  price: number;
  costPrice: number | null;
}> {
  const created = await prisma.product.create({
    data: {
      storeId,
      category: input.category ?? '酒水',
      code: `P${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`.slice(
        0,
        40,
      ),
      name: input.name,
      price: input.priceFen,
      profit: input.priceFen - (input.costFen ?? 0),
      costPrice: input.costFen ?? null,
      unit: input.unit ?? '瓶',
      stock: input.stock ?? 100,
      isActive: true,
    },
  });
  return {
    id: created.id,
    name: created.name,
    price: created.price,
    costPrice: created.costPrice,
  };
}

export async function createS11CommissionService(
  prisma: PrismaService,
  storeId: number,
  input: {
    name: string;
    defaultCommissionFen: number;
    overrides?: Array<{ technicianId: number; commission: number }>;
    enabled?: boolean;
  },
): Promise<{ id: number; name: string }> {
  const created = await prisma.commissionService.create({
    data: {
      storeId,
      name: input.name,
      defaultCommission: input.defaultCommissionFen,
      enabled: input.enabled ?? true,
      overrides: (input.overrides ?? []) as unknown as object,
    },
  });
  return { id: created.id, name: created.name };
}

export async function createS11Technician(
  prisma: PrismaService,
  storeId: number,
  input: { name: string; isTechnician?: boolean },
): Promise<{ id: number; name: string }> {
  const created = await prisma.employee.create({
    data: {
      storeId,
      empNo:
        `E${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`.slice(
          0,
          30,
        ),
      name: input.name,
      phone: `138${String(Math.floor(Math.random() * 1e8)).padStart(8, '0')}`,
      position: '技师',
      department: '服务部',
      isTechnician: input.isTechnician ?? true,
      joinDate: new Date('2026-01-01T00:00:00.000Z'),
      baseSalary: 0,
      status: 'active',
    },
  });
  return { id: created.id, name: created.name };
}

export async function createS11Space(
  prisma: PrismaService,
  storeId: number,
  typeId: number,
  input: { name: string; capacity?: number | null },
): Promise<{ id: number }> {
  const created = await prisma.space.create({
    data: {
      storeId,
      typeId,
      name: input.name,
      capacity: input.capacity ?? 6,
    },
  });
  return { id: created.id };
}

/** 真实营销服务：创建空间套餐商品（写商品 + 版本 1 + 明细/适用类型快照） */
export async function createS11SpacePackageProduct(
  prisma: PrismaService,
  env: S11StoreEnv,
  input: S11SpacePackageProductInput,
): Promise<{ id: number; name: string; packageVersion: number }> {
  const spacePackageService = new MarketingSpacePackageService(
    prisma,
    {} as never,
  );
  const service = new MarketingProductsSpaceService(
    prisma,
    spacePackageService,
    {
      get: (key: string) => (key === 'spacePackage.enabled' ? true : undefined),
    } as never,
  );
  const dto = {
    name: input.name,
    categoryId: env.categoryId,
    price: input.priceYuan,
    originalPrice: input.originalPriceYuan,
    costPrice: input.costPriceYuan,
    stock: input.stock ?? 10,
    validDays: input.validDays ?? 30,
    personCount: input.personCount ?? 4,
    type: 'voucher',
    spacePackage: input.spacePackage,
  } as unknown as CreateMarketingProductDto;
  const created = await service.createSpaceProduct(env.user, env.storeId, dto);
  const productId = Number(created.id);
  const row = await prisma.marketingProduct.findUniqueOrThrow({
    where: { id: productId },
    select: { id: true, name: true, packageVersion: true },
  });
  return row;
}

/** 取带最新快照的营销商品行（供编辑/上下架服务使用） */
export async function loadS11MarketingProductRow(
  prisma: PrismaService,
  productId: number,
): Promise<MarketingProductRow> {
  const row = await prisma.marketingProduct.findUniqueOrThrow({
    where: { id: productId },
    include: MARKETING_PRODUCT_ROW_INCLUDE,
  });
  return toProductRow(row);
}

export async function updateS11SpacePackageProduct(
  prisma: PrismaService,
  env: S11StoreEnv,
  productId: number,
  dto: Partial<UpdateMarketingProductDto> & {
    spacePackage?: MarketingProductSpacePackageInputDto;
  },
): Promise<number> {
  const spacePackageService = new MarketingSpacePackageService(
    prisma,
    {} as never,
  );
  const service = new MarketingProductsSpaceService(
    prisma,
    spacePackageService,
    {
      get: (key: string) => (key === 'spacePackage.enabled' ? true : undefined),
    } as never,
  );
  const product = await loadS11MarketingProductRow(prisma, productId);
  await service.updateSpaceProduct(
    env.user,
    product,
    dto as unknown as UpdateMarketingProductDto,
  );
  const after = await prisma.marketingProduct.findUniqueOrThrow({
    where: { id: productId },
    select: { packageVersion: true },
  });
  return after.packageVersion;
}

export async function assertS11SpacePackageListable(
  prisma: PrismaService,
  productId: number,
): Promise<void> {
  const spacePackageService = new MarketingSpacePackageService(
    prisma,
    {} as never,
  );
  const service = new MarketingProductsSpaceService(
    prisma,
    spacePackageService,
    {
      get: (key: string) => (key === 'spacePackage.enabled' ? true : undefined),
    } as never,
  );
  const product = await loadS11MarketingProductRow(prisma, productId);
  await service.assertSpaceProductListable(product);
}

export interface S11VoucherOrderInput {
  productId: number;
  packageVersion: number;
  paidAmountFen: number;
  quantity?: number;
  personCount?: number | null;
  status?: 'pending' | 'used' | 'refunded' | 'expired' | 'unpaid';
  verifyAt?: Date | null;
  usedAt?: Date | null;
  usedSessionId?: number | null;
  refundNo?: string | null;
  expiresAt?: Date | null;
  paymentChannel?: 'wechat' | 'balance';
  guestName?: string;
  guestPhone?: string;
  /** 显式整份成本（分，未乘购买份数）；不传按明细汇总 */
  explicitPackCostFen?: number | null;
}

export interface S11VoucherOrderRow {
  id: number;
  orderNo: string;
  voucherCode: string | null;
  packageVersionId: number | null;
  packageVersion: number | null;
  spacePolicy: string | null;
  spaceIncludedMinutes: number | null;
  spaceHourlyRateFen: number | null;
  spaceReferencePriceFen: number | null;
  spacePackageCostFen: number | null;
  paidAmountFen: number;
  quantity: number;
  personCount: number | null;
  status: string;
  expiresAt: Date | null;
  spacePackageLines: Array<{
    id: number;
    kind: string;
    productId: number | null;
    productNameSnapshot: string;
    quantityPerPack: number;
    purchaseQuantity: number;
    totalQuantity: number;
    unitOriginalPriceFen: number;
    unitCostFen: number | null;
    serviceMinutes: number | null;
    commissionServiceId: number | null;
    sortOrder: number;
  }>;
}

/** 按当前版本快照冻结一张空间套餐券单（pending/used 可配置），复用生产冻结构造器 */
export async function createS11VoucherOrder(
  prisma: PrismaService,
  env: S11StoreEnv,
  input: S11VoucherOrderInput,
): Promise<S11VoucherOrderRow> {
  const product = await prisma.marketingProduct.findUniqueOrThrow({
    where: { id: input.productId },
  });
  const quantity = input.quantity ?? 1;
  const snapshot = await loadCurrentVoucherSpacePackageSnapshot(
    prisma,
    input.productId,
    input.packageVersion,
  );
  if (!snapshot) {
    throw new Error('空间套餐版本快照缺失，无法冻结券单');
  }
  const suffix =
    `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`.toUpperCase();
  const orderNo = `S11VO${suffix}`;
  const voucherCode = `S11VC${suffix}`;
  const status = input.status ?? 'pending';
  const expiresAt =
    input.expiresAt === undefined
      ? new Date(Date.now() + 30 * 24 * 60 * 60 * 1000)
      : input.expiresAt;
  const costFen =
    input.explicitPackCostFen !== undefined
      ? resolveSpacePackageCostFen({
          snapshot,
          purchaseQuantity: quantity,
          explicitPackCostFen: input.explicitPackCostFen,
        })
      : resolveSpacePackageCostFen({
          snapshot,
          purchaseQuantity: quantity,
          explicitPackCostFen: product.costPrice,
        });
  const created = await prisma.clubVoucherOrder.create({
    data: {
      voucherCode,
      platform: 'chunlibao',
      storeId: env.storeId,
      userId: env.clubUserId,
      productId: product.id,
      productName: product.name,
      productPrice: product.price,
      productOriginalPrice: product.originalPrice,
      productCostPrice: product.costPrice,
      usage: 'space',
      packageVersionId: snapshot.versionId,
      packageVersion: snapshot.version,
      packageName: snapshot.packageName,
      rightsDescription: snapshot.rightsDescription,
      validDaysSnapshot: snapshot.validDays,
      spacePolicy: snapshot.spacePolicy,
      spaceIncludedMinutes: snapshot.includedMinutes,
      spaceHourlyRateFen: snapshot.hourlyRateFen,
      spaceReferencePriceFen: snapshot.referenceSpacePriceFen,
      spacePackageCostFen: costFen,
      spaceUsageNotes: snapshot.usageNotes,
      quantity,
      personCount:
        input.personCount === undefined
          ? snapshot.personCount
          : input.personCount,
      guestName: input.guestName ?? '张三',
      guestPhone: input.guestPhone ?? '13800138000',
      guestType: 'member',
      orderNo,
      originalAmountFen: snapshot.originalAmountFen * quantity,
      discountAmountFen: Math.max(
        0,
        snapshot.originalAmountFen * quantity - input.paidAmountFen,
      ),
      paidAmountFen: input.paidAmountFen,
      paymentChannel: input.paymentChannel ?? 'wechat',
      status,
      expiresAt,
      verifyAt: input.verifyAt ?? null,
      usedAt: input.usedAt ?? null,
      usedSessionId: input.usedSessionId ?? null,
      refundNo: input.refundNo ?? null,
      spacePackageLines: {
        create: buildSpacePackageOrderLineCreates(snapshot, quantity),
      },
      spacePackageSpaceTypes: {
        create: buildSpacePackageOrderTypeCreates(snapshot),
      },
    },
    include: {
      spacePackageLines: {
        orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }],
      },
    },
  });
  return {
    id: created.id,
    orderNo: created.orderNo,
    voucherCode: created.voucherCode,
    packageVersionId: created.packageVersionId,
    packageVersion: created.packageVersion,
    spacePolicy: created.spacePolicy,
    spaceIncludedMinutes: created.spaceIncludedMinutes,
    spaceHourlyRateFen: created.spaceHourlyRateFen,
    spaceReferencePriceFen: created.spaceReferencePriceFen,
    spacePackageCostFen: created.spacePackageCostFen,
    paidAmountFen: created.paidAmountFen,
    quantity: created.quantity,
    personCount: created.personCount,
    status: created.status,
    expiresAt: created.expiresAt,
    spacePackageLines: created.spacePackageLines.map((line) => ({
      id: line.id,
      kind: line.kind,
      productId: line.productId,
      productNameSnapshot: line.productNameSnapshot,
      quantityPerPack: line.quantityPerPack,
      purchaseQuantity: line.purchaseQuantity,
      totalQuantity: line.totalQuantity,
      unitOriginalPriceFen: line.unitOriginalPriceFen,
      unitCostFen: line.unitCostFen,
      serviceMinutes: line.serviceMinutes,
      commissionServiceId: line.commissionServiceId,
      sortOrder: line.sortOrder,
    })),
  };
}

/** 常见空间套餐输入构造：商品行 / 服务行 */
export const buildSpacePackageInput = (params: {
  spacePolicy: SpacePackagePolicyValue;
  lines: MarketingProductSpacePackageInputDto['lines'];
  includedMinutes?: number;
  hourlyRate?: number;
  referenceSpacePrice?: number;
  applicableSpaceTypeIds?: number[];
  usageNotes?: string;
}): MarketingProductSpacePackageInputDto =>
  ({
    lines: params.lines,
    spacePolicy: params.spacePolicy,
    ...(params.includedMinutes !== undefined
      ? { includedMinutes: params.includedMinutes }
      : {}),
    ...(params.hourlyRate !== undefined
      ? { hourlyRate: params.hourlyRate }
      : {}),
    ...(params.referenceSpacePrice !== undefined
      ? { referenceSpacePrice: params.referenceSpacePrice }
      : {}),
    ...(params.applicableSpaceTypeIds !== undefined
      ? { applicableSpaceTypeIds: params.applicableSpaceTypeIds }
      : {}),
    ...(params.usageNotes !== undefined
      ? { usageNotes: params.usageNotes }
      : {}),
  }) as MarketingProductSpacePackageInputDto;

/** 把券单冻结快照的规则描述成断言可读文本（仅供失败信息） */
export const describePolicy = (policy: SpacePackagePolicyValue): string =>
  policy;
