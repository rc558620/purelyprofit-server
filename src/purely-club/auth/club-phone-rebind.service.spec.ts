import { ConflictException, HttpException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { AuthAccountLookupService } from '../../purely-profit/auth/auth-account-lookup.service';
import { AuthCodeVerifyService } from '../../purely-profit/auth/auth-code-verify.service';
import { AuthSessionService } from '../../purely-profit/auth/auth-session.service';
import { PrismaService } from '../../prisma/prisma.service';
import { ClubStoreAccessService } from '../stores/club-store-access.service';
import { ClubPhoneRebindService } from './club-phone-rebind.service';
import { ClubPhoneRebindProfilesService } from './club-phone-rebind-profiles.service';
import { CLUB_AUTH_ERROR_CODE } from './club-auth.errors';

/** 构造 Prisma 已知请求错误（唯一冲突 P2002 / 记录不存在 P2025） */
const prismaError = (code: string): Prisma.PrismaClientKnownRequestError =>
  new Prisma.PrismaClientKnownRequestError('simulated prisma error', {
    code,
    clientVersion: '7.8.0',
  });

const captureError = async (task: () => Promise<unknown>): Promise<unknown> => {
  try {
    await task();
    return undefined;
  } catch (error) {
    return error;
  }
};

const readErrorCode = (error: unknown): string | undefined => {
  if (!(error instanceof HttpException)) return undefined;
  const body = error.getResponse();
  return typeof body === 'object' && body !== null && 'code' in body
    ? String(body.code)
    : undefined;
};

describe('ClubPhoneRebindService 回归测试', () => {
  const PREVIOUS_PHONE = '15919654011';
  const NEXT_PHONE = '15919654010';
  const USER_ID = 42;
  const dto = { phone: NEXT_PHONE, code: '1234' };

  const userFindUnique = jest.fn();
  const userUpdate = jest.fn();
  const customerFindMany = jest.fn();
  const customerFindFirst = jest.fn();
  const customerUpdateMany = jest.fn();
  const memberFindMany = jest.fn();
  const memberFindFirst = jest.fn();
  const memberUpdateMany = jest.fn();
  const transactionMock = jest.fn();

  const prismaMock = {
    user: { findUnique: userFindUnique, update: userUpdate },
    marketingCustomer: {
      findMany: customerFindMany,
      findFirst: customerFindFirst,
      updateMany: customerUpdateMany,
    },
    member: {
      findMany: memberFindMany,
      findFirst: memberFindFirst,
      updateMany: memberUpdateMany,
    },
    $transaction: transactionMock,
  };

  const codeVerifyMock = {
    ensureRegisterCodeValid: jest.fn(),
    clearRegisterCode: jest.fn(),
  };
  const accountLookupMock = {
    findUserByPhone: jest.fn(),
    assertPhoneNotRegisteredInOtherScope: jest.fn(),
  };
  const sessionMock = {
    signToken: jest.fn(),
    bumpTokenVersion: jest.fn(),
    removeAllSessions: jest.fn(),
  };
  const storeAccessMock = {
    invalidateAccessibleStoresCache: jest.fn(),
  };

  const service = new ClubPhoneRebindService(
    prismaMock as unknown as PrismaService,
    codeVerifyMock as unknown as AuthCodeVerifyService,
    accountLookupMock as unknown as AuthAccountLookupService,
    sessionMock as unknown as AuthSessionService,
    storeAccessMock as unknown as ClubStoreAccessService,
    new ClubPhoneRebindProfilesService(),
  );

  interface SeedOptions {
    boundCustomerStoreIds?: number[];
    unboundCustomers?: { id: number; storeId: number }[];
    boundMemberStoreIds?: number[];
    unboundMembers?: { id: number; storeId: number }[];
  }

  /** 铺一份无冲突的换绑上下文，按 where 形态分流 mock 返回值 */
  const seedHappyPath = (options: SeedOptions = {}): void => {
    const boundCustomerStoreIds = options.boundCustomerStoreIds ?? [37];
    const boundMemberStoreIds = options.boundMemberStoreIds ?? [37];
    const unboundCustomers = options.unboundCustomers ?? [];
    const unboundMembers = options.unboundMembers ?? [];

    userFindUnique.mockResolvedValue({
      email: 'club_wechat_openid@purelyprofit.local',
      wechatPhone: PREVIOUS_PHONE,
      phoneRebindAt: null,
    });
    accountLookupMock.findUserByPhone.mockResolvedValue(null);
    accountLookupMock.assertPhoneNotRegisteredInOtherScope.mockResolvedValue(
      undefined,
    );
    codeVerifyMock.ensureRegisterCodeValid.mockResolvedValue(undefined);
    codeVerifyMock.clearRegisterCode.mockResolvedValue(undefined);

    customerFindMany.mockImplementation(
      (args: { where?: Record<string, unknown> }) => {
        const where = args?.where ?? {};
        if (where.clubUserId === USER_ID && !where.id) {
          return boundCustomerStoreIds.map((storeId) => ({ storeId }));
        }
        if (where.clubUserId === USER_ID && where.id) {
          return unboundCustomers.map((item) => ({ storeId: item.storeId }));
        }
        return unboundCustomers;
      },
    );
    customerFindFirst.mockResolvedValue(null);
    customerUpdateMany.mockResolvedValue({
      count: unboundCustomers.length || 1,
    });

    memberFindMany.mockImplementation(
      (args: { where?: Record<string, unknown> }) => {
        const where = args?.where ?? {};
        if (where.clubUserId === USER_ID) {
          return boundMemberStoreIds.map((storeId) => ({ storeId }));
        }
        const scoped = where.storeId as { in: number[] } | undefined;
        return scoped
          ? unboundMembers.filter((item) => scoped.in.includes(item.storeId))
          : unboundMembers;
      },
    );
    memberFindFirst.mockResolvedValue(null);
    memberUpdateMany.mockResolvedValue({ count: 1 });
    userUpdate.mockResolvedValue({ id: USER_ID });
    transactionMock.mockImplementation(
      async (callback: (tx: typeof prismaMock) => Promise<unknown>) =>
        callback(prismaMock),
    );
    sessionMock.signToken.mockResolvedValue({
      access_token: 'new-access-token',
      refresh_token: 'new-refresh-token',
    });
  };

  beforeEach(() => {
    jest.resetAllMocks();
    seedHappyPath();
  });

  it('条件更新 users 带旧号与冷静期条件，且验证码在事务提交后才删除', async () => {
    await service.rebindPhone(USER_ID, dto);

    expect(userUpdate).toHaveBeenCalledWith({
      where: {
        id: USER_ID,
        wechatPhone: PREVIOUS_PHONE,
        OR: [
          { phoneRebindAt: null },
          { phoneRebindAt: { lte: expect.any(Date) } },
        ],
      },
      data: { wechatPhone: NEXT_PHONE, phoneRebindAt: expect.any(Date) },
    });
    expect(codeVerifyMock.clearRegisterCode).toHaveBeenCalledWith(
      NEXT_PHONE,
      'purely_club',
    );
    const updateOrder = userUpdate.mock.invocationCallOrder[0];
    const clearCodeOrder =
      codeVerifyMock.clearRegisterCode.mock.invocationCallOrder[0];
    expect(clearCodeOrder).toBeGreaterThan(updateOrder);
  });

  it('事务内门店冲突回滚时不删验证码，用户可原码重试', async () => {
    customerFindFirst.mockResolvedValue({ id: 777, storeId: 37 });

    await expect(service.rebindPhone(USER_ID, dto)).rejects.toThrow(
      '该手机号已被门店内的其他顾客档案占用',
    );

    expect(codeVerifyMock.ensureRegisterCodeValid).toHaveBeenCalledTimes(1);
    expect(codeVerifyMock.clearRegisterCode).not.toHaveBeenCalled();
    expect(userUpdate).not.toHaveBeenCalled();
    expect(sessionMock.signToken).not.toHaveBeenCalled();
  });

  it('两人并发抢同一新号触发 P2002 时返回 409 而非 500，且不删验证码', async () => {
    userUpdate.mockRejectedValueOnce(prismaError('P2002'));

    const error = await captureError(() => service.rebindPhone(USER_ID, dto));

    expect(error).toBeInstanceOf(ConflictException);
    expect((error as ConflictException).message).toBe(
      '该手机号已绑定其他账号，请更换手机号',
    );
    expect(readErrorCode(error)).toBe(
      CLUB_AUTH_ERROR_CODE.STATUS_PHONE_BOUND_BY_OTHER_ACCOUNT,
    );
    expect(codeVerifyMock.clearRegisterCode).not.toHaveBeenCalled();
    expect(sessionMock.signToken).not.toHaveBeenCalled();
  });

  it('并发换绑条件更新未命中且已进入冷静期时提示剩余天数，不删验证码', async () => {
    userUpdate.mockRejectedValueOnce(prismaError('P2025'));
    userFindUnique
      .mockResolvedValueOnce({
        email: 'club_wechat_openid@purelyprofit.local',
        wechatPhone: PREVIOUS_PHONE,
        phoneRebindAt: null,
      })
      .mockResolvedValueOnce({ phoneRebindAt: new Date() });

    await expect(service.rebindPhone(USER_ID, dto)).rejects.toThrow(
      /手机号换绑过于频繁/,
    );
    expect(codeVerifyMock.clearRegisterCode).not.toHaveBeenCalled();
    expect(sessionMock.signToken).not.toHaveBeenCalled();
  });

  it('并发换绑条件更新未命中且旧号已被改掉时返回并发冲突业务码', async () => {
    userUpdate.mockRejectedValueOnce(prismaError('P2025'));
    userFindUnique
      .mockResolvedValueOnce({
        email: 'club_wechat_openid@purelyprofit.local',
        wechatPhone: PREVIOUS_PHONE,
        phoneRebindAt: null,
      })
      .mockResolvedValueOnce({ phoneRebindAt: null });

    const error = await captureError(() => service.rebindPhone(USER_ID, dto));

    expect(readErrorCode(error)).toBe(
      CLUB_AUTH_ERROR_CODE.STATUS_PHONE_CONCURRENTLY_REBOUND,
    );
    expect(codeVerifyMock.clearRegisterCode).not.toHaveBeenCalled();
    expect(sessionMock.signToken).not.toHaveBeenCalled();
  });

  it('同店唯一孤儿顾客档案正常认领并纳入门店范围', async () => {
    seedHappyPath({ unboundCustomers: [{ id: 901, storeId: 55 }] });

    await service.rebindPhone(USER_ID, dto);

    expect(customerUpdateMany).toHaveBeenCalledWith({
      where: { id: { in: [901] }, clubUserId: null },
      data: { clubUserId: USER_ID },
    });
    expect(memberFindMany).toHaveBeenCalledWith({
      where: {
        storeId: { in: [37, 55] },
        phone: PREVIOUS_PHONE,
        clubUserId: null,
      },
      select: { id: true, storeId: true },
    });
  });

  it('同店多条同号孤儿顾客档案时不随机认领，直接阻断换绑并保留验证码', async () => {
    seedHappyPath({
      unboundCustomers: [
        { id: 901, storeId: 55 },
        { id: 902, storeId: 55 },
      ],
    });

    const error = await captureError(() => service.rebindPhone(USER_ID, dto));

    expect(readErrorCode(error)).toBe(
      CLUB_AUTH_ERROR_CODE.RULE_CUSTOMER_PROFILE_CONFLICT,
    );
    expect(customerUpdateMany).not.toHaveBeenCalledWith(
      expect.objectContaining({
        data: { clubUserId: USER_ID },
      }),
    );
    expect(userUpdate).not.toHaveBeenCalled();
    expect(codeVerifyMock.clearRegisterCode).not.toHaveBeenCalled();
  });

  it('本人已有绑定顾客档案的门店仍有同号孤儿档案时阻断换绑，避免留在旧号', async () => {
    seedHappyPath({
      boundCustomerStoreIds: [55],
      boundMemberStoreIds: [55],
      unboundCustomers: [{ id: 901, storeId: 55 }],
    });

    const error = await captureError(() => service.rebindPhone(USER_ID, dto));

    expect(readErrorCode(error)).toBe(
      CLUB_AUTH_ERROR_CODE.RULE_CUSTOMER_PROFILE_CONFLICT,
    );
    expect(userUpdate).not.toHaveBeenCalled();
    expect(codeVerifyMock.clearRegisterCode).not.toHaveBeenCalled();
  });

  it('并发抢先认领导致部分未命中时回查真实归属，不把未认领门店混入范围', async () => {
    seedHappyPath({ unboundCustomers: [{ id: 901, storeId: 55 }] });
    customerUpdateMany
      .mockResolvedValueOnce({ count: 0 })
      .mockResolvedValue({ count: 1 });
    // 认领数为 0 时触发回查：返回该 id 下真实属于本人的行（此处已被他人抢先认领，返回空）
    customerFindMany.mockImplementation(
      (args: { where?: Record<string, unknown> }) => {
        const where = args?.where ?? {};
        if (where.clubUserId === USER_ID && where.id) {
          return [];
        }
        if (where.clubUserId === USER_ID) {
          return [{ storeId: 37 }];
        }
        return [{ id: 901, storeId: 55 }];
      },
    );

    await service.rebindPhone(USER_ID, dto);

    expect(customerFindMany).toHaveBeenCalledWith({
      where: { id: { in: [901] }, clubUserId: USER_ID },
      select: { storeId: true },
    });
    // 未认领成功的门店 55 不应进入 Member 兜底扫描范围
    expect(memberFindMany).not.toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ storeId: { in: [37, 55] } }),
      }),
    );
  });
});
