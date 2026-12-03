/**
 * 券订单「预下单收款主体」回归：建单落库的 sp_mch_id / sub_mch_id 必须来自
 * 真正发起预下单的那一次身份解析，且未走微信预下单时不得编造商户号。
 */
import type { ClubCurrentContext } from '../stores/club-stores.types';
import type { ClubNewCustomerQuotaService } from '../shared/club-new-customer-quota.service';
import type { ClubOrderPreviewBreakdownService } from '../orders/club-order-preview-breakdown.service';
import type { ClubPaymentModeService } from '../payments/club-payment-mode.service';
import type { ClubWechatJsapiService } from '../payments/club-wechat-jsapi.service';
import type { ClubWechatOpenidService } from '../payments/club-wechat-openid.service';
import type { ClubVoucherOrderContextService } from './club-voucher-order-context.service';
import type { CreateClubVoucherOrderDto } from './dto/club-voucher-order.dto';
import {
  ClubVoucherOrderDraftService,
  type VoucherOrderDraftPreparation,
} from './club-voucher-order-draft.service';

describe('ClubVoucherOrderDraftService 预下单收款主体', () => {
  const contextService = {
    resolveContext: jest.fn(),
    resolvePricing: jest.fn(),
  };
  const breakdownService = { build: jest.fn() };
  const quotaService = { assertAvailableForOrder: jest.fn() };
  const clubPaymentModeService = { isManualConfirmPaidAllowed: jest.fn() };
  const openidService = { resolveOpenid: jest.fn() };
  const jsapiService = {
    resolvePayableTargetOrThrow: jest.fn(),
    createJsapiPaymentParams: jest.fn(),
  };

  const currentContext = {
    user: { id: 7, phone: '13800000000' },
  } as unknown as ClubCurrentContext;
  const dto = {
    storeId: 11,
    productId: 21,
    quantity: 1,
    openid: 'openid-1',
  } as unknown as CreateClubVoucherOrderDto;

  const draft = {
    context: {
      store: { id: 11 },
      product: { id: 21, name: '双人套餐' },
      customer: { id: 3, balance: 100_000 },
    },
    quantity: 1,
    personCount: 1,
    pricing: { paidAmountFen: 9900 },
    orderNo: 'VC20261203000010',
    guestName: '张三',
    guestPhone: null,
    breakdownItems: [],
    paymentMethod: 'wechat',
    remark: undefined,
  } as unknown as VoucherOrderDraftPreparation;

  let service: ClubVoucherOrderDraftService;

  const stubDraft = (
    patch: Partial<VoucherOrderDraftPreparation> = {},
  ): void => {
    jest
      .spyOn(
        service as unknown as {
          buildDraft: () => Promise<VoucherOrderDraftPreparation>;
        },
        'buildDraft',
      )
      .mockResolvedValue({
        ...draft,
        ...patch,
      } as VoucherOrderDraftPreparation);
  };

  beforeEach(() => {
    jest.clearAllMocks();
    clubPaymentModeService.isManualConfirmPaidAllowed.mockResolvedValue(false);
    openidService.resolveOpenid.mockResolvedValue('openid-1');
    jsapiService.resolvePayableTargetOrThrow.mockResolvedValue({
      mode: 'partner',
      signMchId: '1004668090',
      settleMchId: '1004782093',
      appId: 'wx_sp_appid',
      notifyUrl: 'https://api.chunlibao.cn/api/club/payments/wechat/callback',
    });
    jsapiService.createJsapiPaymentParams.mockResolvedValue({
      timeStamp: '1',
      nonceStr: 'n',
      package: 'prepay_id=wx1',
      signType: 'RSA',
      paySign: 's',
    });

    service = new ClubVoucherOrderDraftService(
      contextService as unknown as ClubVoucherOrderContextService,
      breakdownService as unknown as ClubOrderPreviewBreakdownService,
      quotaService as unknown as ClubNewCustomerQuotaService,
      clubPaymentModeService as unknown as ClubPaymentModeService,
      openidService as unknown as ClubWechatOpenidService,
      jsapiService as unknown as ClubWechatJsapiService,
    );
  });

  it('微信预下单：收款身份只解析一次，并回传给建单落库', async () => {
    stubDraft();

    const plan = await service.prepare(currentContext, dto);

    expect(jsapiService.resolvePayableTargetOrThrow).toHaveBeenCalledTimes(1);
    expect(jsapiService.resolvePayableTargetOrThrow).toHaveBeenCalledWith(11);
    expect(jsapiService.createJsapiPaymentParams).toHaveBeenCalledWith(
      expect.objectContaining({
        orderNo: 'VC20261203000010',
        target: expect.objectContaining({
          signMchId: '1004668090',
          settleMchId: '1004782093',
        }),
      }),
    );
    expect(plan.collectionIdentity).toEqual({
      spMchId: '1004668090',
      subMchId: '1004782093',
    });
  });

  it('余额支付：不预下单，也不落任何商户号', async () => {
    stubDraft({ paymentMethod: 'balance' });

    const plan = await service.prepare(currentContext, dto);

    expect(jsapiService.resolvePayableTargetOrThrow).not.toHaveBeenCalled();
    expect(jsapiService.createJsapiPaymentParams).not.toHaveBeenCalled();
    expect(plan.collectionIdentity).toBeNull();
  });

  it('测试模式（手动确认支付）：不预下单，也不落任何商户号', async () => {
    clubPaymentModeService.isManualConfirmPaidAllowed.mockResolvedValue(true);
    stubDraft();

    const plan = await service.prepare(currentContext, dto);

    expect(jsapiService.resolvePayableTargetOrThrow).not.toHaveBeenCalled();
    expect(plan.collectionIdentity).toBeNull();
  });

  it('解析不到 openid 时不调起真实支付，同样不落商户号', async () => {
    openidService.resolveOpenid.mockResolvedValue(null);
    stubDraft();

    const plan = await service.prepare(currentContext, dto);

    expect(jsapiService.resolvePayableTargetOrThrow).not.toHaveBeenCalled();
    expect(plan.paymentParams).toBeUndefined();
    expect(plan.collectionIdentity).toBeNull();
  });
});
