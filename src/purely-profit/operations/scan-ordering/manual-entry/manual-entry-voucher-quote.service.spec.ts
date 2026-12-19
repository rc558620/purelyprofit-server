// 纯利宝餐饮团购券含券预览单测：套餐展开、明细核对、权威报价、报价版本与错误分支
import { MANUAL_ENTRY_VOUCHER_ERROR_CODE } from './manual-entry-voucher.errors';
import {
  assertManualEntryVoucherNoWrites,
  buildManualEntryVoucherMenuProducts,
  buildManualEntryVoucherPreviewDto,
  buildManualEntryVoucherTestOrder,
  createManualEntryVoucherHarness,
  expectManualEntryVoucherError,
  STORE_ID,
} from './manual-entry-voucher.test-helpers';
import {
  calculateManualEntryVoucherAmounts,
  buildManualEntryVoucherQuoteVersion,
  buildManualEntryVoucherVersion,
  expandManualEntryVoucherItems,
} from './manual-entry-voucher.helper';

describe('ManualEntryVoucherService.previewVoucher', () => {
  it('按冻结快照展开并返回权威报价、报价版本与既有元口径字段', async () => {
    const { service, prisma } = createManualEntryVoucherHarness();

    const result = await service.previewVoucher(
      STORE_ID,
      buildManualEntryVoucherPreviewDto(),
    );

    expect(result.items).toEqual([
      {
        productId: 12,
        productName: '招牌牛肉面',
        specNames: ['大份'],
        unitPrice: 22,
        quantity: 4,
        lineTotal: 88,
      },
      {
        productId: 13,
        productName: '柠檬茶',
        specNames: ['冰'],
        unitPrice: 10,
        quantity: 4,
        lineTotal: 40,
      },
    ]);
    expect(result.itemsTotal).toBe(128);
    expect(result.discountAmount).toBe(40);
    expect(result.payableAmount).toBe(0);
    expect(result.voucherQuote).toMatchObject({
      usage: 'scan_ordering',
      voucherCode: '123456789012',
      orderNo: 'VO202612150001',
      packageName: '双人套餐',
      purchaseQuantity: 2,
      voucherVersion: 'v1:501:9:2',
      itemsTotalFen: 12800,
      discountAmountFen: 4000,
      paidAmountFen: 8800,
      fulfillmentSalesFen: 8800,
      inStoreReceivableFen: 0,
    });
    expect(result.voucherQuote?.quoteVersion).toMatch(/^v1:[0-9a-f]{64}$/);
    assertManualEntryVoucherNoWrites(prisma);
  });

  it('请求明细被规范化后与快照精确比对（拆行/乱序规格可合并匹配）', async () => {
    const { service } = createManualEntryVoucherHarness();
    const result = await service.previewVoucher(
      STORE_ID,
      buildManualEntryVoucherPreviewDto({
        items: [
          { productId: 13, specOptionIds: [21], quantity: 2 },
          { productId: 12, specOptionIds: [11], quantity: 2 },
          { productId: 12, specOptionIds: [11], quantity: 2 },
          { productId: 13, specOptionIds: [21], quantity: 2 },
        ],
      }),
    );
    expect(result.voucherQuote?.quoteVersion).toMatch(/^v1:/);
  });

  it('请求明细与快照不一致（数量不符/错规格）拒绝', async () => {
    const { service } = createManualEntryVoucherHarness();
    await expectManualEntryVoucherError(
      service.previewVoucher(
        STORE_ID,
        buildManualEntryVoucherPreviewDto({
          items: [
            { productId: 12, specOptionIds: [11], quantity: 3 },
            { productId: 13, specOptionIds: [21], quantity: 4 },
          ],
        }),
      ),
      MANUAL_ENTRY_VOUCHER_ERROR_CODE.ITEMS_MISMATCH,
    );
    await expectManualEntryVoucherError(
      service.previewVoucher(
        STORE_ID,
        buildManualEntryVoucherPreviewDto({
          items: [
            { productId: 12, specOptionIds: [11], quantity: 4 },
            { productId: 13, specOptionIds: [22], quantity: 4 },
          ],
        }),
      ),
      MANUAL_ENTRY_VOUCHER_ERROR_CODE.ITEMS_MISMATCH,
    );
  });

  it('拒绝手填券面金额与平台单号覆盖事实', async () => {
    const { service } = createManualEntryVoucherHarness();
    await expectManualEntryVoucherError(
      service.previewVoucher(
        STORE_ID,
        buildManualEntryVoucherPreviewDto({ voucherAmount: 100 }),
      ),
      MANUAL_ENTRY_VOUCHER_ERROR_CODE.FIELD_OVERRIDE_NOT_ALLOWED,
    );
    await expectManualEntryVoucherError(
      service.previewVoucher(
        STORE_ID,
        buildManualEntryVoucherPreviewDto({ externalOrderNo: 'EXT-1' }),
      ),
      MANUAL_ENTRY_VOUCHER_ERROR_CODE.FIELD_OVERRIDE_NOT_ALLOWED,
    );
  });

  it('渠道组合不合法时拒绝，不降级为普通平台单', async () => {
    const { service, prisma } = createManualEntryVoucherHarness();
    await expectManualEntryVoucherError(
      service.previewVoucher(
        STORE_ID,
        buildManualEntryVoucherPreviewDto({ diningMode: 'platform' }),
      ),
      MANUAL_ENTRY_VOUCHER_ERROR_CODE.CHANNEL_INVALID,
    );
    await expectManualEntryVoucherError(
      service.previewVoucher(
        STORE_ID,
        buildManualEntryVoucherPreviewDto({ paymentMethod: 'cash' }),
      ),
      MANUAL_ENTRY_VOUCHER_ERROR_CODE.CHANNEL_INVALID,
    );
    expect(prisma.clubVoucherOrder.findFirst).not.toHaveBeenCalled();
  });

  it('零元券保留显式零值，不被当成缺值', async () => {
    const { service } = createManualEntryVoucherHarness(
      buildManualEntryVoucherTestOrder({ paidAmountFen: 0 }),
    );
    const result = await service.previewVoucher(
      STORE_ID,
      buildManualEntryVoucherPreviewDto(),
    );
    expect(result.voucherQuote?.paidAmountFen).toBe(0);
    expect(result.voucherQuote?.discountAmountFen).toBe(12800);
    expect(result.voucherQuote?.fulfillmentSalesFen).toBe(0);
    expect(result.voucherQuote?.inStoreReceivableFen).toBe(0);
  });

  it('报价版本绑定门店/券/明细/金额，稳定可复现且任一变化即失效', async () => {
    const order = buildManualEntryVoucherTestOrder();
    const items = expandManualEntryVoucherItems(order);
    const amounts = calculateManualEntryVoucherAmounts(order, items);
    const base = buildManualEntryVoucherQuoteVersion({
      storeId: STORE_ID,
      order,
      items,
      amounts,
    });
    const same = await createManualEntryVoucherHarness().service.previewVoucher(
      STORE_ID,
      buildManualEntryVoucherPreviewDto(),
    );
    expect(same.voucherQuote?.quoteVersion).toBe(base);
    expect(
      buildManualEntryVoucherQuoteVersion({
        storeId: 2,
        order,
        items,
        amounts,
      }),
    ).not.toBe(base);
    const changedAmounts = calculateManualEntryVoucherAmounts(
      { ...order, paidAmountFen: 0 },
      items,
    );
    expect(
      buildManualEntryVoucherQuoteVersion({
        storeId: STORE_ID,
        order,
        items,
        amounts: changedAmounts,
      }),
    ).not.toBe(base);
    expect(buildManualEntryVoucherVersion(order)).toBe('v1:501:9:2');
  });

  it('菜品后来新增必选规格组时，旧券报价仍可正常返回', async () => {
    const menuProducts = buildManualEntryVoucherMenuProducts();
    menuProducts[0].specGroups.push({
      id: 203,
      name: '餐具',
      selectionType: 'single',
      minSelections: 1,
      maxSelections: 1,
      isActive: true,
      sortOrder: 1,
      options: [
        {
          id: 401,
          name: '需要餐具',
          extraPrice: 0,
          isActive: true,
          sortOrder: 0,
        },
      ],
    });
    const { service } = createManualEntryVoucherHarness(
      buildManualEntryVoucherTestOrder(),
      { menuProducts },
    );

    const result = await service.previewVoucher(
      STORE_ID,
      buildManualEntryVoucherPreviewDto(),
    );

    expect(result.voucherQuote?.quoteVersion).toMatch(/^v1:/);
  });
});
