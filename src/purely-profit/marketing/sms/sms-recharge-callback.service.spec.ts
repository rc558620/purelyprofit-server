// 短信充值**微信回调**相关用例（下单 / 直充 / 轮询见 sms-recharge.service.spec.ts）
import { InternalServerErrorException } from '@nestjs/common';
import { PrismaService } from '../../../prisma/prisma.service';
import { ClubPaymentCallbackSignatureService } from '../../../purely-club/payments/club-payment-callback-signature.service';
import { SmsAccountService } from './sms-account.service';
import { SmsRechargeCallbackService } from './sms-recharge-callback.service';
import { SmsRechargeService } from './sms-recharge.service';
import { SmsWechatCallbackDecryptorService } from './sms-wechat-callback-decryptor.service';
import { PlatformPaymentRealtimeService } from '../../payments/platform-payment-realtime.service';
import { buildSmsOrderNo } from './sms.utils';

const STORE_ID = 18;
const AMOUNT_FEN = 1000;
const SMS_ORDER_NO = buildSmsOrderNo();
const CLUB_ORDER_NO = 'RC202610152030001234AB';

const SUCCESS_TX = {
  out_trade_no: SMS_ORDER_NO,
  transaction_id: 'wx-tx-1',
  trade_state: 'SUCCESS',
  mchid: '1234567890',
  appid: 'wxappid',
  amount: { total: AMOUNT_FEN },
};

describe('SmsRechargeCallbackService', () => {
  let service: SmsRechargeCallbackService;
  let prisma: {
    smsRechargeOrder: {
      updateMany: jest.Mock;
      findUnique: jest.Mock;
    };
    $transaction: jest.Mock;
  };
  let tx: {
    smsRechargeOrder: { updateMany: jest.Mock };
    storeSmsAccount: { update: jest.Mock };
    smsWalletLog: { create: jest.Mock };
  };
  let signatureService: { assertWechatCallbackSignature: jest.Mock };
  let decryptorService: { decryptCallback: jest.Mock };
  let realtimeService: {
    publishPaid: jest.Mock;
    publishFailed: jest.Mock;
    publishClosed: jest.Mock;
  };

  const headers = {
    timestamp: String(Math.floor(Date.now() / 1000)),
    nonce: 'n',
    signature: 's',
    serial: 'serial',
  };

  const callbackPayload = {
    resource: { algorithm: 'AEAD_AES_256_GCM' },
  } as never;

  beforeEach(() => {
    tx = {
      // 条件更新：只有 status != paid 才返回 count 1，第二次变 0（重复回调）
      smsRechargeOrder: {
        updateMany: jest
          .fn()
          .mockResolvedValueOnce({ count: 1 })
          .mockResolvedValue({ count: 0 }),
      },
      storeSmsAccount: {
        update: jest.fn().mockResolvedValue({ balanceFen: AMOUNT_FEN }),
      },
      smsWalletLog: { create: jest.fn().mockResolvedValue({ id: 1 }) },
    };

    prisma = {
      smsRechargeOrder: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUnique: jest.fn().mockResolvedValue({
          orderNo: SMS_ORDER_NO,
          storeId: STORE_ID,
          amountFen: AMOUNT_FEN,
          status: 'pending',
        }),
      },
      $transaction: jest.fn((fn: (client: unknown) => unknown) => fn(tx)),
    };

    signatureService = { assertWechatCallbackSignature: jest.fn() };
    // 真实解密器是同步的（纯 CPU 操作），mock 同步返回
    decryptorService = {
      decryptCallback: jest.fn().mockReturnValue(SUCCESS_TX),
    };
    realtimeService = {
      publishPaid: jest.fn(),
      publishFailed: jest.fn(),
      publishClosed: jest.fn(),
    };

    // 入账仍走真实 SmsRechargeService：这里要验的正是「回调 → 入账」的联动
    const rechargeService = new SmsRechargeService(
      prisma as unknown as PrismaService,
      {
        ensureAccount: jest.fn(),
        resolveRechargeTiers: jest.fn().mockReturnValue([]),
      } as unknown as SmsAccountService,
      null as never,
      { renderPaymentQrCode: jest.fn() } as never,
      {
        isSkipPaymentAllowed: jest.fn(
          (): Promise<boolean> => Promise.resolve(false),
        ),
      } as never,
      realtimeService as unknown as PlatformPaymentRealtimeService,
      // 刻意置 false（功能已下线）：验证关闭期支付回调仍能正常给存量充值单入账
      { get: jest.fn().mockReturnValue(false) } as never,
    );

    service = new SmsRechargeCallbackService(
      prisma as unknown as PrismaService,
      rechargeService,
      signatureService as unknown as ClubPaymentCallbackSignatureService,
      decryptorService as unknown as SmsWechatCallbackDecryptorService,
      realtimeService as unknown as PlatformPaymentRealtimeService,
    );
  });

  it('回调入账：余额与累计充值增加，写一条 recharge 流水', async () => {
    const ack = await service.handleWechatCallback(
      callbackPayload,
      headers,
      '{}',
    );

    expect(signatureService.assertWechatCallbackSignature).toHaveBeenCalledWith(
      '{}',
      headers,
    );
    expect(ack).toMatchObject({ success: true, status: 'paid' });
    expect(tx.storeSmsAccount.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          balanceFen: { increment: AMOUNT_FEN },
          totalRechargedFen: { increment: AMOUNT_FEN },
        }),
      }),
    );
    expect(tx.smsWalletLog.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          type: 'recharge',
          changeFen: AMOUNT_FEN,
          payMode: 'live',
          description: '微信充值 ¥10',
        }),
      }),
    );
  });

  it('微信重复投递同一回调只入账一次', async () => {
    const first = await service.handleWechatCallback(
      callbackPayload,
      headers,
      '{}',
    );
    const second = await service.handleWechatCallback(
      callbackPayload,
      headers,
      '{}',
    );

    expect(first.message).toBe('充值已入账');
    expect(second.message).toBe('重复回调，已忽略');
    expect(tx.smsWalletLog.create).toHaveBeenCalledTimes(1);
    expect(tx.storeSmsAccount.update).toHaveBeenCalledTimes(1);
  });

  it('非 SM 前缀订单号（club 订单串台）直接忽略，绝不入账', async () => {
    decryptorService.decryptCallback.mockReturnValue({
      ...SUCCESS_TX,
      out_trade_no: CLUB_ORDER_NO,
    });

    const ack = await service.handleWechatCallback(
      callbackPayload,
      headers,
      '{}',
    );

    expect(ack.success).toBe(false);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('trade_state 非 SUCCESS 时标记订单失败且不入账', async () => {
    decryptorService.decryptCallback.mockReturnValue({
      ...SUCCESS_TX,
      trade_state: 'CLOSED',
    });

    const ack = await service.handleWechatCallback(
      callbackPayload,
      headers,
      '{}',
    );

    expect(ack).toMatchObject({ success: false, status: 'failed' });
    expect(prisma.smsRechargeOrder.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: { status: 'failed' } }),
    );
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('入账成功后推送 payment.paid：前端据此走成功分支，不再轮询', async () => {
    await service.handleWechatCallback(callbackPayload, headers, '{}');

    expect(realtimeService.publishPaid).toHaveBeenCalledWith(
      SMS_ORDER_NO,
      expect.any(String),
    );
    expect(realtimeService.publishFailed).not.toHaveBeenCalled();
  });

  it('微信重复投递（creditRecharge 返回 false）不重复推 paid：避免重复弹成功提示', async () => {
    const first = await service.handleWechatCallback(
      callbackPayload,
      headers,
      '{}',
    );
    const second = await service.handleWechatCallback(
      callbackPayload,
      headers,
      '{}',
    );

    expect(first.message).toBe('充值已入账');
    expect(second.message).toBe('重复回调，已忽略');
    // 只有第一次真正入账，推一次即可
    expect(realtimeService.publishPaid).toHaveBeenCalledTimes(1);
  });

  it('非 SUCCESS 且订单确实是 pending：推送 payment.failed', async () => {
    decryptorService.decryptCallback.mockReturnValue({
      ...SUCCESS_TX,
      trade_state: 'CLOSED',
    });
    // updateMany 命中 1 行 → markOrderFailed 返回 true
    prisma.smsRechargeOrder.updateMany.mockResolvedValue({ count: 1 });

    await service.handleWechatCallback(callbackPayload, headers, '{}');

    expect(realtimeService.publishFailed).toHaveBeenCalledWith(SMS_ORDER_NO);
    expect(realtimeService.publishPaid).not.toHaveBeenCalled();
  });

  it('非 SUCCESS 但订单已 paid：不推 failed，避免与已推送的 paid 冲突', async () => {
    decryptorService.decryptCallback.mockReturnValue({
      ...SUCCESS_TX,
      trade_state: 'PAYERROR',
    });
    // updateMany 未命中（订单已 paid，不再是 pending）→ markOrderFailed 返回 false
    prisma.smsRechargeOrder.updateMany.mockResolvedValue({ count: 0 });

    await service.handleWechatCallback(callbackPayload, headers, '{}');

    expect(realtimeService.publishFailed).not.toHaveBeenCalled();
    expect(realtimeService.publishPaid).not.toHaveBeenCalled();
  });

  it('订单不存在时不入账，返回 failed 而非抛异常（避免微信无限重试）', async () => {
    prisma.smsRechargeOrder.findUnique.mockResolvedValue(null);

    const ack = await service.handleWechatCallback(
      callbackPayload,
      headers,
      '{}',
    );

    expect(ack).toMatchObject({ success: false, message: '订单不存在' });
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('回调缺少金额时拒绝入账，返回非 2xx 让微信重投', async () => {
    decryptorService.decryptCallback.mockReturnValue({
      ...SUCCESS_TX,
      amount: undefined,
    });

    await expect(
      service.handleWechatCallback(callbackPayload, headers, '{}'),
    ).rejects.toThrow(InternalServerErrorException);

    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('回调金额与订单金额不一致时拒绝入账，且不把订单标成 failed', async () => {
    decryptorService.decryptCallback.mockReturnValue({
      ...SUCCESS_TX,
      amount: { total: AMOUNT_FEN + 1 },
    });

    await expect(
      service.handleWechatCallback(callbackPayload, headers, '{}'),
    ).rejects.toThrow(InternalServerErrorException);

    expect(prisma.$transaction).not.toHaveBeenCalled();
    // 钱可能真的收了：保持 pending 等人工核对，不能标 failed 让线索消失
    expect(prisma.smsRechargeOrder.updateMany).not.toHaveBeenCalled();
  });
});
