/**
 * S12 回滚开关验证（真实库）：SPACE_PACKAGE_ENABLED=false 只拦新售/新建，
 * 已售券的读券、开台、结账、退款仍可用。
 */
import type { PrismaService } from '../src/prisma/prisma.service';
import {
  createS11Harness,
  createS11Prisma,
  previewAndCheckoutSession,
  readVoucherAndOpen,
} from './s11-space-package.harness';
import {
  buildSpacePackageInput,
  createS11Product,
  createS11SpacePackageProduct,
  createS11StoreEnv,
  createS11VoucherOrder,
  loadS11MarketingProductRow,
} from './s11-space-package.fixtures';
import { MarketingProductsSpaceService } from '../src/purely-profit/marketing/marketing-products-space.service';
import { MarketingSpacePackageService } from '../src/purely-profit/marketing/marketing-space-package.service';
import type { CreateMarketingProductDto } from '../src/purely-profit/marketing/dto/marketing-product-create.dto';
import type { UpdateMarketingProductDto } from '../src/purely-profit/marketing/dto/marketing-product-update.dto';
import { ClubVoucherOrderContextService } from '../src/purely-club/voucher-orders/club-voucher-order-context.service';
import { ClubVoucherOrderRefundService } from '../src/purely-club/voucher-orders/club-voucher-order-refund.service';
import type { AuthenticatedUser } from '../src/purely-profit/auth/strategies/jwt.strategy';
import type { ClubCurrentContext } from '../src/purely-club/stores/club-stores.types';
import type { ScanOrderingRealtimeService } from '../src/purely-club/scan-ordering/scan-ordering-realtime.service';

jest.setTimeout(120_000);

const disabledConfig = {
  get: (key: string) => (key === 'spacePackage.enabled' ? false : undefined),
};

describe('S12 空间套餐回滚开关（真实库）', () => {
  let prisma: PrismaService;

  beforeAll(async () => {
    prisma = createS11Prisma();
    await prisma.$connect();
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  it('关闭后拦住新建/编辑与 C 端新售；已售券读券/开台/结账/退款保持可用', async () => {
    const env = await createS11StoreEnv(prisma);
    const h = createS11Harness(prisma, env);
    const goods = await createS11Product(prisma, env.storeId, {
      name: '开关验证商品',
      priceFen: 1000,
      costFen: 400,
      stock: 100,
    });
    const product = await createS11SpacePackageProduct(prisma, env, {
      name: '开关验证套餐',
      priceYuan: 15,
      personCount: 2,
      spacePackage: buildSpacePackageInput({
        spacePolicy: 'waived',
        lines: [{ kind: 'goods', productId: goods.id, quantity: 2 }],
      }),
    });
    const existingOrder = await createS11VoucherOrder(prisma, env, {
      productId: product.id,
      packageVersion: product.packageVersion,
      paidAmountFen: 1500,
      quantity: 1,
      personCount: 2,
    });

    const spacePackageService = new MarketingSpacePackageService(
      prisma,
      {} as never,
    );
    const disabledSpaceService = new MarketingProductsSpaceService(
      prisma,
      spacePackageService,
      disabledConfig as never,
    );

    // 1) 商家侧：关闭后新建/编辑空间套餐被拦截
    const createDto = {
      name: '关闭后新套餐',
      categoryId: env.categoryId,
      price: 15,
      type: 'voucher',
      spacePackage: buildSpacePackageInput({
        spacePolicy: 'no_fee',
        lines: [
          {
            kind: 'service',
            name: '服务',
            unit: '次',
            quantity: 1,
            referencePrice: 20,
          },
        ],
      }),
    } as unknown as CreateMarketingProductDto;
    await expect(
      disabledSpaceService.createSpaceProduct(env.user, env.storeId, createDto),
    ).rejects.toThrow(/空间团购套餐功能已暂停新建与销售/);
    const row = await loadS11MarketingProductRow(prisma, product.id);
    await expect(
      disabledSpaceService.updateSpaceProduct(env.user, row, {
        name: '改名应被拦截',
      } as unknown as UpdateMarketingProductDto),
    ).rejects.toThrow(/空间团购套餐功能已暂停新建与销售/);

    // 2) C 端：关闭后新购券报价/下单被拦截
    const clubCustomer = await prisma.marketingCustomer.create({
      data: {
        storeId: env.storeId,
        name: '开关顾客',
        phone: '13900139000',
        clubUserId: env.clubUserId,
      },
    });
    const clubContextService = new ClubVoucherOrderContextService(
      prisma,
      {} as never,
      disabledConfig as never,
    );
    const clubCurrentContext = {
      user: {
        id: env.clubUserId,
        phone: '13900139000',
      } as AuthenticatedUser,
      store: {
        id: env.storeId,
        name: `${env.tag}-门店`,
        businessMode: 'general',
      },
    } as ClubCurrentContext;
    await expect(
      clubContextService.resolveContext(clubCurrentContext, {
        storeId: env.storeId,
        productId: product.id,
      }),
    ).rejects.toThrow(/空间团购套餐已暂停销售/);
    void clubCustomer;

    // 3) 已售券：读券 → 开台 → 结账仍可完成
    const read = await h.services.voucherRead.readVoucher(
      env.user,
      existingOrder.voucherCode!,
      env.spaceId,
    );
    expect(read.packageKind).toBe('space_fixed');
    const { sessionId } = await readVoucherAndOpen(
      h,
      existingOrder,
      env.spaceId,
    );
    const checkedOut = await previewAndCheckoutSession(h, sessionId);
    expect(checkedOut.preview.preview.totalAmount).toBe(0);
    expect(checkedOut.checkout.salesOrder).toMatchObject({
      totalRevenue: 15,
      // 零应收套餐统一归一为团购套餐已付（与 checkout.service 及单测口径一致）
      paymentMethod: 'groupon_voucher',
    });

    // 4) 已售未绑定券：关闭后仍可按原余额渠道退款（不调用微信）
    const refundOrder = await createS11VoucherOrder(prisma, env, {
      productId: product.id,
      packageVersion: product.packageVersion,
      paidAmountFen: 1500,
      quantity: 1,
      personCount: 2,
      paymentChannel: 'balance',
    });
    await prisma.clubVoucherOrder.update({
      where: { id: refundOrder.id },
      data: { customerId: clubCustomer.id },
    });
    let wechatCalls = 0;
    const refundService = new ClubVoucherOrderRefundService(
      prisma,
      {
        refundVoucher: () => {
          wechatCalls += 1;
          return Promise.resolve({ status: 'SUCCESS' });
        },
        queryRefund: () => {
          wechatCalls += 1;
          return Promise.resolve({ status: 'SUCCESS' });
        },
      } as never,
      {
        publishVoucherOrderStatusChanged: () => undefined,
      } as unknown as ScanOrderingRealtimeService,
    );
    const refunded = await refundService.refundVoucherOrder(
      clubCurrentContext,
      refundOrder.orderNo,
    );
    expect(refunded).toMatchObject({
      orderNo: refundOrder.orderNo,
      status: 'refunded',
      refundAmountFen: 1500,
    });
    expect(wechatCalls).toBe(0);
    expect(
      await prisma.clubVoucherOrder.findUniqueOrThrow({
        where: { id: refundOrder.id },
      }),
    ).toMatchObject({ status: 'refunded', refundChannel: 'balance' });
    expect(
      (
        await prisma.marketingCustomer.findUniqueOrThrow({
          where: { id: clubCustomer.id },
        })
      ).balance,
    ).toBe(1500);
  });
});
