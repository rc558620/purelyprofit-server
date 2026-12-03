import { RefundNotifyHandlerRegistry } from './refund-notify-handler.registry';
import type { RefundNotifyHandler } from './refund-notify.types';

/**
 * 退款回调处理器注册表：按退款单号前缀把回调路由到对应业务。
 *
 * 存在意义：支付回调入口在 purely-club/payments，落库逻辑分散在各业务模块；
 * 注册表让两者互不 import，避免 club → profit 的反向依赖。
 */
describe('RefundNotifyHandlerRegistry', () => {
  const buildHandler = (
    prefix: string,
    businessName: string,
  ): RefundNotifyHandler => ({
    refundNoPrefix: prefix,
    businessName,
    handle: jest.fn().mockResolvedValue('settled'),
  });

  it('按前缀解析处理器（大小写不敏感）', () => {
    const registry = new RefundNotifyHandlerRegistry();
    const handler = buildHandler('SR', 'scan-ordering');
    registry.register(handler);

    expect(registry.resolve('SR17959553813977E0CF215')).toBe(handler);
    expect(registry.resolve('sr17959553813977e0cf215')).toBe(handler);
  });

  it('未登记的前缀返回 null（调用方走默认业务逻辑）', () => {
    const registry = new RefundNotifyHandlerRegistry();
    registry.register(buildHandler('SR', 'scan-ordering'));

    expect(registry.resolve('RFVC221')).toBeNull();
    expect(registry.resolve('')).toBeNull();
  });

  it('多个业务各自命中自己的前缀', () => {
    const registry = new RefundNotifyHandlerRegistry();
    const scanOrdering = buildHandler('SR', 'scan-ordering');
    const other = buildHandler('ZZ', 'other-business');
    registry.register(scanOrdering);
    registry.register(other);

    expect(registry.resolve('SR1')).toBe(scanOrdering);
    expect(registry.resolve('ZZ1')).toBe(other);
    expect(registry.listBusinessNames().sort()).toEqual([
      'other-business',
      'scan-ordering',
    ]);
  });

  it('缺少前缀的处理器被忽略，不影响既有路由', () => {
    const registry = new RefundNotifyHandlerRegistry();

    registry.register(buildHandler('  ', 'broken'));

    expect(registry.resolve('SR1')).toBeNull();
    expect(registry.listBusinessNames()).toEqual([]);
  });
});
