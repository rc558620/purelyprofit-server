// 取件码取消原子吊销与核销令牌补偿恢复脚本单测
import { CustodyCodeService } from './custody-code.service';
import {
  CANCEL_PICKUP_CODE_ATOMIC_LUA,
  RESTORE_VERIFY_TOKEN_LUA,
} from './custody-code.lua';
import {
  buildVerifyOrderTokensKey,
  buildVerifyRevokedKey,
  cancelPickupCodeAndTokensInRedis,
  restoreVerifyTokenInRedis,
} from './custody-verify-token';
import type { RedisService } from '../../redis/redis.service';

const createRedisMock = () => {
  const evalMock = jest.fn().mockResolvedValue(1);
  const pipeline = {
    set: jest.fn(),
    sadd: jest.fn(),
    expire: jest.fn(),
    del: jest.fn(),
  };
  const redisService = {
    getClient: () => ({ eval: evalMock }),
    executePipeline: jest
      .fn()
      .mockImplementation((cb: (p: typeof pipeline) => void) => {
        cb(pipeline);
        return Promise.resolve();
      }),
  } as unknown as RedisService;
  return { redisService, evalMock, pipeline };
};

describe('取消取件码原子吊销 Lua', () => {
  it('一次 EVAL 完成：按集合吊销本单未消费 token、校验归属作废码、删绑定、写取消墓碑', async () => {
    const { redisService, evalMock } = createRedisMock();

    await cancelPickupCodeAndTokensInRedis(redisService, 88);

    expect(evalMock).toHaveBeenCalledTimes(1);
    const [script, numKeys, key1, ...args] = evalMock.mock.calls[0]!;
    expect(script).toBe(CANCEL_PICKUP_CODE_ATOMIC_LUA);
    expect(numKeys).toBe(1);
    expect(key1).toBe('custody:pickup-order:88');
    expect(args).toEqual([
      'custody:pickup:',
      '88',
      'custody:verify:',
      buildVerifyOrderTokensKey(88),
      buildVerifyRevokedKey(88),
      '300',
    ]);
    expect(CANCEL_PICKUP_CODE_ATOMIC_LUA).toContain(
      "redis.call('SMEMBERS', verifySetKey)",
    );
    expect(CANCEL_PICKUP_CODE_ATOMIC_LUA).toContain(
      "tostring(tDecoded['custodyOrderId']) == orderId",
    );
    expect(CANCEL_PICKUP_CODE_ATOMIC_LUA).toContain(
      "redis.call('SET', revokedKey, '1', 'EX', ttl)",
    );
  });
});

describe('核销令牌事务回滚补偿恢复 Lua', () => {
  it('恢复前先查取消墓碑（墓碑存在则不恢复），通过后 SET token 并重新 SADD 回集合', async () => {
    const { redisService, evalMock } = createRedisMock();
    const payload = { custodyOrderId: 88, storeId: 7, pickupCode: '123456' };

    await restoreVerifyTokenInRedis(redisService, 'tok-abc', payload);

    expect(evalMock).toHaveBeenCalledTimes(1);
    const [script, numKeys, k1, k2, k3, json, ttl, token] =
      evalMock.mock.calls[0]!;
    expect(script).toBe(RESTORE_VERIFY_TOKEN_LUA);
    expect(numKeys).toBe(3);
    expect(k1).toBe('custody:verify:tok-abc');
    expect(k2).toBe(buildVerifyRevokedKey(88));
    expect(k3).toBe(buildVerifyOrderTokensKey(88));
    expect(JSON.parse(json as string)).toEqual(payload);
    expect(ttl).toBe('300');
    expect(token).toBe('tok-abc');

    const existsIndex = RESTORE_VERIFY_TOKEN_LUA.indexOf(
      "redis.call('EXISTS', KEYS[2]) == 1",
    );
    const setIndex = RESTORE_VERIFY_TOKEN_LUA.indexOf(
      "redis.call('SET', KEYS[1], ARGV[1], 'EX', tonumber(ARGV[2]))",
    );
    expect(existsIndex).toBeGreaterThanOrEqual(0);
    expect(setIndex).toBeGreaterThan(existsIndex);
  });
});

describe('CustodyCodeService 令牌集合追踪与委托', () => {
  it('签发 verifyToken 的 pipeline 同时写入集合追踪（sadd + expire）并清除失败计数', async () => {
    const { redisService, pipeline } = createRedisMock();
    const service = new CustodyCodeService(redisService);

    const token = await service.issueVerifyTokenAndClearFailure(
      7,
      88,
      '123456',
      { custodyOrderId: 55, storeId: 7 },
    );

    expect(pipeline.set).toHaveBeenCalledWith(
      `custody:verify:${token}`,
      JSON.stringify({ custodyOrderId: 55, storeId: 7, pickupCode: '123456' }),
      'EX',
      300,
    );
    expect(pipeline.sadd).toHaveBeenCalledWith(
      buildVerifyOrderTokensKey(55),
      token,
    );
    expect(pipeline.expire).toHaveBeenCalledWith(
      buildVerifyOrderTokensKey(55),
      300,
    );
    expect(pipeline.del).toHaveBeenCalledWith('custody:confirm:fail:7:88');
  });

  it('cancelPickupCodeForOrder 与 restoreVerifyToken 正确委托给原子脚本', async () => {
    const { redisService, evalMock } = createRedisMock();
    const service = new CustodyCodeService(redisService);

    await service.cancelPickupCodeForOrder(88);
    await service.restoreVerifyToken('tok-1', {
      custodyOrderId: 88,
      storeId: 7,
      pickupCode: '123456',
    });

    expect(evalMock).toHaveBeenCalledTimes(2);
    expect(evalMock.mock.calls[0]![0]).toBe(CANCEL_PICKUP_CODE_ATOMIC_LUA);
    expect(evalMock.mock.calls[1]![0]).toBe(RESTORE_VERIFY_TOKEN_LUA);
  });
});
