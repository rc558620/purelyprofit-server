/**
 * 任务包 A 专项：多房间合并单次 emit + 各业务房间隔离规则 + 原生回调契约不变。
 */
import type { Logger } from '@nestjs/common';
import type { Namespace } from 'socket.io';
import { dispatchRealtimeMessage } from './scan-ordering-realtime-dispatch.helper';
import type {
  RealtimeEvent,
  RealtimeMessage,
} from './scan-ordering-realtime.types';

const makeDeps = (namespace: Namespace) => ({
  waitForAdapterReady: jest.fn().mockResolvedValue(undefined),
  getNamespace: () => namespace,
  logger: {
    debug: jest.fn(),
    error: jest.fn(),
    warn: jest.fn(),
  } as unknown as Logger,
  onNativeOrderEvent: jest.fn(),
  onNativeVoucherOrderEvent: jest.fn(),
});

const makeNamespace = () => {
  const emit = jest.fn();
  const to = jest.fn((_rooms: string[] | string) => ({ local: { emit } }));
  return { namespace: { to } as unknown as Namespace, to, emit };
};

const dispatch = async (
  event: RealtimeEvent,
  payload: Record<string, unknown>,
) => {
  const { namespace, to, emit } = makeNamespace();
  const deps = makeDeps(namespace);
  await dispatchRealtimeMessage({ event, payload } as RealtimeMessage, deps);
  return { to, emit, deps };
};

describe('dispatchRealtimeMessage 合并 emit 与房间隔离', () => {
  it('order.status_changed：store/order/session 合并为一次 emit，重叠 socket 只收 1 次', async () => {
    const payload = {
      storeId: 11,
      orderId: 100,
      sessionId: 55,
      status: 'served',
    };
    const { to, emit, deps } = await dispatch('order.status_changed', payload);

    expect(to).toHaveBeenCalledTimes(1);
    const rooms = to.mock.calls[0]?.[0] as string[];
    expect(rooms).toHaveLength(3);
    expect(new Set(rooms)).toEqual(
      new Set(['store:11', 'order:100', 'session:55']),
    );
    expect(emit).toHaveBeenCalledTimes(1);
    expect(emit).toHaveBeenCalledWith('order.status_changed', payload);
    expect(deps.onNativeOrderEvent).toHaveBeenCalledTimes(1);
    expect(deps.onNativeOrderEvent).toHaveBeenCalledWith(100, {
      type: 'order.status_changed',
      payload,
    });
    expect(deps.onNativeVoucherOrderEvent).not.toHaveBeenCalled();
  });

  it('order.created：发 store + session 房间，不发 order 房间，不触发原生回调', async () => {
    const payload = { storeId: 11, orderId: 100, sessionId: 55 };
    const { to, emit, deps } = await dispatch('order.created', payload);

    expect(to).toHaveBeenCalledTimes(1);
    expect(to).toHaveBeenCalledWith(['store:11', 'session:55']);
    expect(emit).toHaveBeenCalledTimes(1);
    expect(deps.onNativeOrderEvent).not.toHaveBeenCalled();
  });

  it.each([
    'space_session.settled',
    'space_session.auto_checkout_failed',
    'space_session.live_preview',
  ] as const)(
    '%s：只发 space-store，绝不落 store / session 房间',
    async (event) => {
      const payload = { storeId: 11, sessionId: 9 };
      const { to, emit, deps } = await dispatch(event, payload);

      expect(to).toHaveBeenCalledTimes(1);
      expect(to).toHaveBeenCalledWith(['space-store:11']);
      expect(emit).toHaveBeenCalledWith(event, payload);
      expect(deps.onNativeOrderEvent).not.toHaveBeenCalled();
      expect(deps.onNativeVoucherOrderEvent).not.toHaveBeenCalled();
    },
  );

  it.each(['self_order.created', 'self_order.status_changed'] as const)(
    '%s：发 store + self-ordering-store，绝不发 session 房间',
    async (event) => {
      const payload = { storeId: 11, orderId: 7, sessionId: 99 };
      const { to, emit } = await dispatch(event, payload);

      expect(to).toHaveBeenCalledTimes(1);
      const rooms = to.mock.calls[0]?.[0] as string[];
      expect(new Set(rooms)).toEqual(
        new Set(['store:11', 'self-ordering-store:11']),
      );
      expect(emit).toHaveBeenCalledTimes(1);
      expect(emit).toHaveBeenCalledWith(event, payload);
    },
  );

  it('voucher_order.status_changed（customerOnly !== true）：合并 store/voucher-store/voucher-order 一次 emit + 原生回调', async () => {
    const payload = { storeId: 11, orderNo: 'V001' };
    const { to, emit, deps } = await dispatch(
      'voucher_order.status_changed',
      payload,
    );

    expect(to).toHaveBeenCalledTimes(1);
    const rooms = to.mock.calls[0]?.[0] as string[];
    expect(new Set(rooms)).toEqual(
      new Set(['store:11', 'voucher-store:11', 'voucher-order:V001']),
    );
    expect(emit).toHaveBeenCalledTimes(1);
    expect(deps.onNativeVoucherOrderEvent).toHaveBeenCalledTimes(1);
    expect(deps.onNativeVoucherOrderEvent).toHaveBeenCalledWith('V001', {
      type: 'voucher_order.status_changed',
      payload,
    });
    expect(deps.onNativeOrderEvent).not.toHaveBeenCalled();
  });

  it('voucher_order.status_changed（customerOnly === true）：跳过 voucher-store，仍发 store 与 voucher-order + 原生回调', async () => {
    const payload = { storeId: 11, orderNo: 'V001', customerOnly: true };
    const { to, emit, deps } = await dispatch(
      'voucher_order.status_changed',
      payload,
    );

    expect(to).toHaveBeenCalledTimes(1);
    expect(to).toHaveBeenCalledWith(['store:11', 'voucher-order:V001']);
    expect(emit).toHaveBeenCalledTimes(1);
    expect(deps.onNativeVoucherOrderEvent).toHaveBeenCalledWith('V001', {
      type: 'voucher_order.status_changed',
      payload,
    });
  });

  it('无效 id 不触发任何房间 emit，但 order.status_changed 有效 orderId 仍回调原生订阅者', async () => {
    const invalid = await dispatch('order.created', {
      storeId: 'bad',
      orderId: -1,
      sessionId: 0,
    });
    expect(invalid.to).not.toHaveBeenCalled();
    expect(invalid.emit).not.toHaveBeenCalled();

    const statusNoStore = await dispatch('order.status_changed', {
      storeId: null,
      orderId: 100,
      sessionId: null,
    });
    expect(statusNoStore.to).toHaveBeenCalledWith(['order:100']);
    expect(statusNoStore.deps.onNativeOrderEvent).toHaveBeenCalledTimes(1);
  });

  it('service_call.created：保持原有 store + session 房间归属', async () => {
    const { to } = await dispatch('service_call.created', {
      storeId: 11,
      sessionId: 77,
    });
    expect(to).toHaveBeenCalledWith(['store:11', 'session:77']);
  });
});
