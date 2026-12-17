// 微信退款结果回调：事件类型映射、终态落库与告警的回归用例
import { InternalServerErrorException } from '@nestjs/common';
import { ClubVoucherRefundNotifyService } from './club-voucher-refund-notify.service';
import { RefundNotifyHandlerRegistry } from '../../shared/refund-notify/refund-notify-handler.registry';
import type { ClubWechatRefundCallbackDto } from './dto/club-wechat-refund-callback.dto';

describe('ClubVoucherRefundNotifyService', () => {
  const headers = {
    timestamp: '1700000000',
    nonce: 'nonce',
    signature: 'signature',
    serial: 'serial',
  };

  const buildPayload = (
    eventType: string,
    refundStatus?: string,
    outRefundNo: string | null = 'RFVC221',
  ): ClubWechatRefundCallbackDto =>
    ({
      id: 'EV-1',
      create_time: '2026-11-28T12:00:00+08:00',
      event_type: eventType,
      resource_type: 'encrypt-resource',
      summary: '退款',
      resource: {
        algorithm: 'AEAD_AES_256_GCM',
        ciphertext: 'cipher',
        nonce: 'nonce',
        associated_data: 'refund',
      },
      // 供解密桩返回，不属于真实报文
      __refundStatus: refundStatus,
      __outRefundNo: outRefundNo,
    }) as unknown as ClubWechatRefundCallbackDto;

  const buildService = (
    payload: ClubWechatRefundCallbackDto,
    outcome: string = 'settled',
  ) => {
    const raw = payload as unknown as {
      __refundStatus?: string;
      __outRefundNo: string | null;
    };
    const signatureService = { assertWechatCallbackSignature: jest.fn() };
    const decryptorService = {
      decryptResource: jest.fn().mockResolvedValue({
        out_refund_no: raw.__outRefundNo,
        refund_status: raw.__refundStatus,
        out_trade_no: 'VC221',
        amount: { refund: 1 },
      }),
    };
    const refundService = {
      applyRefundNotify: jest.fn().mockResolvedValue(outcome),
    };
    const alertService = { send: jest.fn().mockResolvedValue(undefined) };
    const handlerRegistry = new RefundNotifyHandlerRegistry();

    const service = new ClubVoucherRefundNotifyService(
      signatureService as never,
      decryptorService as never,
      refundService as never,
      alertService as never,
      handlerRegistry,
    );
    return {
      service,
      signatureService,
      decryptorService,
      refundService,
      alertService,
      handlerRegistry,
    };
  };

  it('REFUND.SUCCESS → 以 SUCCESS 落终态并回 200', async () => {
    const payload = buildPayload('REFUND.SUCCESS', 'SUCCESS');
    const { service, refundService } = buildService(payload);

    const result = await service.handle(payload, headers, '{"raw":true}');

    expect(refundService.applyRefundNotify).toHaveBeenCalledWith({
      refundNo: 'RFVC221',
      refundStatus: 'SUCCESS',
    });
    expect(result).toEqual({
      success: true,
      refundNo: 'RFVC221',
      status: 'settled',
    });
  });

  it('单号命中已登记前缀（扫码点餐 SR）：交由注册处理器落库，不再走团购券逻辑', async () => {
    const payload = buildPayload(
      'REFUND.SUCCESS',
      'SUCCESS',
      'SR17959553813977E0CF215',
    );
    const { service, refundService, handlerRegistry } = buildService(payload);
    const handler = {
      refundNoPrefix: 'SR',
      businessName: 'scan-ordering',
      handle: jest.fn().mockResolvedValue('settled'),
    };
    handlerRegistry.register(handler);

    const result = await service.handle(payload, headers, '{"raw":true}');

    expect(handler.handle).toHaveBeenCalledWith(
      expect.objectContaining({
        refundNo: 'SR17959553813977E0CF215',
        status: 'SUCCESS',
      }),
    );
    // 团购券落库入口不得被调用（避免把扫码点餐退款单当成券退款）
    expect(refundService.applyRefundNotify).not.toHaveBeenCalled();
    expect(result.status).toBe('settled');
  });

  it('REFUND.CLOSED → 释放占位并回 200', async () => {
    const payload = buildPayload('REFUND.CLOSED', 'CLOSED');
    const { service, refundService } = buildService(payload, 'released');

    const result = await service.handle(payload, headers, '{}');

    expect(refundService.applyRefundNotify).toHaveBeenCalledWith({
      refundNo: 'RFVC221',
      refundStatus: 'CLOSED',
    });
    expect(result.status).toBe('released');
  });

  it('REFUND.ABNORMAL → 保留占位并触发人工告警', async () => {
    const payload = buildPayload('REFUND.ABNORMAL', 'ABNORMAL');
    const { service, refundService, alertService } = buildService(
      payload,
      'manual',
    );

    const result = await service.handle(payload, headers, '{}');

    expect(result.status).toBe('manual');
    expect(refundService.applyRefundNotify).toHaveBeenCalledWith({
      refundNo: 'RFVC221',
      refundStatus: 'ABNORMAL',
    });
    expect(alertService.send).toHaveBeenCalledWith(
      expect.objectContaining({
        level: 'error',
        suppressKey: 'club-voucher-refund-manual:RFVC221',
        content: expect.stringContaining('状态=ABNORMAL'),
      }),
    );
  });

  it('REFUND.CLOSED 进入人工处置时告警展示 CLOSED，不误报 ABNORMAL', async () => {
    const payload = buildPayload('REFUND.CLOSED', 'CLOSED');
    const { service, alertService } = buildService(payload, 'manual');

    const result = await service.handle(payload, headers, '{}');

    expect(result.status).toBe('manual');
    expect(alertService.send).toHaveBeenCalledWith(
      expect.objectContaining({
        level: 'error',
        title: expect.stringContaining('已关闭'),
        content: expect.stringContaining('状态=CLOSED'),
        suppressKey: 'club-voucher-refund-manual:RFVC221',
      }),
    );
    const alert = alertService.send.mock.calls[0][0] as {
      content: string;
    };
    expect(alert.content).not.toContain('ABNORMAL');
  });

  it('非退款终态事件直接忽略，不解密也不落库', async () => {
    const payload = buildPayload('TRANSACTION.SUCCESS');
    const { service, decryptorService, refundService } = buildService(payload);

    const result = await service.handle(payload, headers, '{}');

    expect(decryptorService.decryptResource).not.toHaveBeenCalled();
    expect(refundService.applyRefundNotify).not.toHaveBeenCalled();
    expect(result.status).toBe('ignored');
  });

  it('明文仍是 PROCESSING 时保持占位，交给补偿任务继续查单', async () => {
    const payload = buildPayload('REFUND.SUCCESS', 'PROCESSING');
    const { service, refundService } = buildService(payload);

    const result = await service.handle(payload, headers, '{}');

    expect(refundService.applyRefundNotify).not.toHaveBeenCalled();
    expect(result.status).toBe('ignored');
  });

  it('缺少 out_refund_no 抛 5xx 让微信重投（不静默丢通知）', async () => {
    const payload = buildPayload('REFUND.SUCCESS', 'SUCCESS', null);
    const { service } = buildService(payload);

    await expect(service.handle(payload, headers, '{}')).rejects.toBeInstanceOf(
      InternalServerErrorException,
    );
  });
});
