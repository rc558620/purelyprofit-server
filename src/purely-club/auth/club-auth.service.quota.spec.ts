import { ForbiddenException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { Test, TestingModule } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import type { AuthenticatedUser } from '../../purely-profit/auth/strategies/jwt.strategy';
import { PrismaService } from '../../prisma/prisma.service';
import { NewCustomerQuotaService } from '../../purely-profit/member/new-customer-quota/new-customer-quota.service';
import {
  NEW_CUSTOMER_QUOTA_EXHAUSTED_CODE,
  NEW_CUSTOMER_QUOTA_EXHAUSTED_MESSAGE,
} from '../../purely-profit/member/new-customer-quota/new-customer-quota.constants';
import { AuthProductAuthService } from '../../shared/auth/auth-product-auth.service';
import { AuthCodeVerifyService } from '../../purely-profit/auth/auth-code-verify.service';
import { ClubAccountMergeService } from './club-account-merge.service';
import { ClubAuthQuotaGateService } from './club-auth-quota-gate.service';
import { ClubAuthService } from './club-auth.service';
import { ClubCurrentStoreContextService } from '../stores/club-current-store-context.service';
import { ClubPhoneBindService } from './club-phone-bind.service';
import { ClubPhoneRebindService } from './club-phone-rebind.service';
import { ClubWechatAuthService } from './club-wechat-auth.service';

/** 构造唯一约束冲突（同一顾客重复扣减：唯一键已收紧为 clubUserId 全局唯一） */
const buildUniqueConstraintError = (): Prisma.PrismaClientKnownRequestError =>
  new Prisma.PrismaClientKnownRequestError('duplicate key', {
    code: 'P2002',
    clientVersion: 'test',
  });

/**
 * 绑定手机号链路的「新用户额度」行为测试。
 *
 * 真实微信授权无法在单测里复现，因此把 getPhoneNumber（微信侧）与
 * bindVerifiedPhone（落库侧）都换成 mock，只验证额度相关的编排：
 * 预检时机、拦截错误码、新客扣减、老客不扣、重复绑定幂等、无门店不拦截。
 *
 * 两条绑定入口（短信 bindPhone / 微信 bindPhoneByWechatCode）都要覆盖——
 * 微信入口受 auth.wechatPhoneBindEnabled 控制、默认关闭，前端会撤掉一键授权按钮
 * 展开短信表单，短信任一条链路没接额度闸门就是一条完整的绕过路径。
 *
 * 额度服务用**真实实现**（PrismService 为 mock），保证测的是真实扣减逻辑。
 */
describe('ClubAuthService 新用户额度', () => {
  let service: ClubAuthService;

  const REAL_PHONE = '13800000000';

  /** 真实额度服务依赖的 Prisma delegate（事务内外共用） */
  const delegates = {
    storeMembershipProfile: {
      findUnique: jest.fn(),
      upsert: jest.fn(),
      update: jest.fn(),
      updateMany: jest.fn(),
    },
    storeNewCustomerQuotaLog: {
      create: jest.fn(),
      findMany: jest.fn(),
      aggregate: jest.fn(),
    },
    storeNewCustomerQuotaConsume: {
      create: jest.fn(),
      findUnique: jest.fn(),
    },
    scanOrderingSession: {
      findFirst: jest.fn(),
    },
    user: {
      findFirst: jest.fn(),
    },
  };

  /** 扣减前的事务级顾问锁（跨店并发首单串行化） */
  const executeRaw = jest.fn();

  /** 额度概览已改为单条 $queryRaw（档案余额 + 流水汇总一次查完） */
  const queryRaw = jest.fn();

  /** 事务客户端 = delegates + 顾问锁，与事务外的 prismaService 共用同一批 mock */
  const txClient = {
    ...delegates,
    $executeRaw: executeRaw,
    $queryRaw: queryRaw,
  };

  const prismaService = {
    ...delegates,
    $executeRaw: executeRaw,
    $queryRaw: queryRaw,
    $transaction: jest.fn((fn: (tx: unknown) => Promise<unknown>) =>
      fn(txClient),
    ),
  };

  const clubWechatAuthService = {
    getPhoneNumber: jest.fn(),
  };

  const clubPhoneBindService = {
    bindVerifiedPhone: jest.fn(),
  };

  const clubCurrentStoreContextService = {
    getCurrentStore: jest.fn(),
  };

  const authCodeVerifyService = {
    ensureRegisterCodeValid: jest.fn(),
    clearRegisterCode: jest.fn(),
  };

  const configService = {
    get: jest.fn((key: string): unknown => {
      if (key === 'auth.wechatPhoneBindEnabled') return true;
      // 新客额度功能开关：默认开启，关闭态用例在嵌套 describe 里置为 false
      if (key === 'newCustomerQuota.enabled') return quotaEnabled;
      return undefined;
    }),
  };

  /** 新客额度功能开关；外层默认开启，关闭态嵌套 describe 里置为 false */
  let quotaEnabled = true;

  const USER_ID = 1001;
  /** 额度链路只用到 user.id，其余字段用最小对象 + 断言补型 */
  const buildUser = (): AuthenticatedUser =>
    ({
      id: USER_ID,
      email: 'club@test.com',
      phone: null,
    }) as unknown as AuthenticatedUser;

  /** 调用微信一键绑定：签名是 (userId, dto, currentUser?) */
  const bindByWechatCode = (sessionId?: number): Promise<unknown> =>
    service.bindPhoneByWechatCode(
      USER_ID,
      { code: 'wx-code', ...(sessionId ? { sessionId } : {}) },
      buildUser(),
    );

  /** 调用短信验证码绑定：签名是 (userId, dto, currentUser?) */
  const bindBySms = (sessionId?: number): Promise<unknown> =>
    service.bindPhone(
      USER_ID,
      {
        phone: REAL_PHONE,
        code: '123456',
        ...(sessionId ? { sessionId } : {}),
      },
      buildUser(),
    );

  /** 捕获抛出的业务异常，便于断言响应体里的业务码 */
  const captureError = async (): Promise<ForbiddenException> => {
    try {
      await bindByWechatCode();
    } catch (error) {
      return error as ForbiddenException;
    }
    throw new Error('预期抛出 ForbiddenException，但实际成功');
  };

  /** 装配 ClubAuthService：额度服务用真实实现，只把周边依赖换成桩 */
  const createService = async (): Promise<ClubAuthService> => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        ClubAuthService,
        ClubAuthQuotaGateService,
        NewCustomerQuotaService,
        { provide: PrismaService, useValue: prismaService },
        { provide: ClubWechatAuthService, useValue: clubWechatAuthService },
        { provide: ClubPhoneBindService, useValue: clubPhoneBindService },
        { provide: ClubPhoneRebindService, useValue: {} },
        { provide: ClubAccountMergeService, useValue: {} },
        { provide: AuthProductAuthService, useValue: {} },
        {
          provide: AuthCodeVerifyService,
          useValue: authCodeVerifyService,
        },
        {
          provide: ClubCurrentStoreContextService,
          useValue: clubCurrentStoreContextService,
        },
        { provide: ConfigService, useValue: configService },
      ],
    }).compile();

    return module.get<ClubAuthService>(ClubAuthService);
  };

  beforeEach(async () => {
    jest.clearAllMocks();
    quotaEnabled = true;

    clubWechatAuthService.getPhoneNumber.mockResolvedValue({
      purePhoneNumber: REAL_PHONE,
    });
    clubPhoneBindService.bindVerifiedPhone.mockResolvedValue({
      access_token: 'token',
    });
    clubCurrentStoreContextService.getCurrentStore.mockResolvedValue({
      id: 42,
    });
    // 绑定后按 users.wechat_phone 解析最终账号：默认未触发合并，仍是当前账号
    delegates.user.findFirst.mockResolvedValue({ id: USER_ID });
    delegates.storeMembershipProfile.findUnique.mockResolvedValue({
      newCustomerQuota: 10,
    });
    delegates.storeNewCustomerQuotaLog.aggregate.mockResolvedValue({
      _sum: { changeAmount: 0 },
    });
    // 默认按「尚未消耗过额度」：全局无消耗记录
    delegates.storeNewCustomerQuotaConsume.findUnique.mockResolvedValue(null);

    service = await createService();
  });

  it('额度为 0：在调用微信 getPhoneNumber 之前就拦截（不产生接口费用）', async () => {
    delegates.storeMembershipProfile.findUnique.mockResolvedValue({
      newCustomerQuota: 0,
    });

    await expect(bindByWechatCode()).rejects.toBeInstanceOf(ForbiddenException);

    expect(clubWechatAuthService.getPhoneNumber).not.toHaveBeenCalled();
    expect(clubPhoneBindService.bindVerifiedPhone).not.toHaveBeenCalled();
  });

  it('额度为 0：错误体带 NEW_CUSTOMER_QUOTA_EXHAUSTED 业务码，供 C 端提示', async () => {
    delegates.storeMembershipProfile.findUnique.mockResolvedValue({
      newCustomerQuota: 0,
    });

    const error = await captureError();

    expect(error.getResponse()).toEqual({
      message: NEW_CUSTOMER_QUOTA_EXHAUSTED_MESSAGE,
      code: NEW_CUSTOMER_QUOTA_EXHAUSTED_CODE,
    });
  });

  it('新客绑定：绑定成功后扣减 1 位新客额度并写消耗流水', async () => {
    delegates.storeNewCustomerQuotaConsume.create.mockResolvedValue({ id: 1 });
    delegates.storeMembershipProfile.updateMany.mockResolvedValue({ count: 1 });
    delegates.storeMembershipProfile.findUnique.mockResolvedValue({
      newCustomerQuota: 9,
    });

    await bindByWechatCode();

    expect(clubWechatAuthService.getPhoneNumber).toHaveBeenCalledWith(
      'wx-code',
    );
    expect(clubPhoneBindService.bindVerifiedPhone).toHaveBeenCalledWith(
      1001,
      REAL_PHONE,
    );
    expect(delegates.storeMembershipProfile.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { storeId: 42, newCustomerQuota: { gt: 0 } },
      }),
    );
    expect(delegates.storeNewCustomerQuotaLog.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          type: 'consume',
          changeAmount: -1,
          balanceAfter: 9,
        }),
      }),
    );
  });

  it('手机号命中已有账号触发合并：额度留痕落到合并后的目标账号', async () => {
    const MERGED_USER_ID = 2002;
    // 绑定后 token 属于目标账号，后续所有请求用的都是它
    delegates.user.findFirst.mockResolvedValue({ id: MERGED_USER_ID });
    delegates.storeNewCustomerQuotaConsume.create.mockResolvedValue({ id: 1 });
    delegates.storeMembershipProfile.updateMany.mockResolvedValue({ count: 1 });
    delegates.storeMembershipProfile.findUnique.mockResolvedValue({
      newCustomerQuota: 9,
    });

    await bindByWechatCode();

    expect(delegates.user.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { wechatPhone: REAL_PHONE } }),
    );
    // 留痕必须挂在合并后的账号上：挂在被合并掉的旧 id 上，该顾客下次下单 / 换店
    // 就会被判成新客再扣一次额度
    expect(delegates.storeNewCustomerQuotaConsume.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          clubUserId: MERGED_USER_ID,
          phone: REAL_PHONE,
        }),
      }),
    );
  });

  it('老客户（已在任意门店消耗过额度）重复绑定不扣减额度', async () => {
    delegates.storeNewCustomerQuotaConsume.findUnique.mockResolvedValue({
      id: 777,
    });
    delegates.storeNewCustomerQuotaConsume.create.mockRejectedValue(
      buildUniqueConstraintError(),
    );

    await bindByWechatCode();

    expect(clubPhoneBindService.bindVerifiedPhone).toHaveBeenCalled();
    expect(delegates.storeMembershipProfile.updateMany).not.toHaveBeenCalled();
    expect(delegates.storeNewCustomerQuotaLog.create).not.toHaveBeenCalled();
  });

  it('老客户在额度为 0 时仍可绑定（额度只限制新客，不误伤老客）', async () => {
    delegates.storeNewCustomerQuotaConsume.findUnique.mockResolvedValue({
      id: 777,
    });
    delegates.storeMembershipProfile.findUnique.mockResolvedValue({
      newCustomerQuota: 0,
    });

    await expect(bindByWechatCode()).resolves.toEqual({
      access_token: 'token',
    });
    expect(clubPhoneBindService.bindVerifiedPhone).toHaveBeenCalled();
  });

  it('无可访问门店时不拦截也不扣减（绑定是账号级操作）', async () => {
    clubCurrentStoreContextService.getCurrentStore.mockRejectedValue(
      new Error('NO_ACCESSIBLE_STORE'),
    );

    await bindByWechatCode();

    expect(clubPhoneBindService.bindVerifiedPhone).toHaveBeenCalled();
    expect(
      delegates.storeNewCustomerQuotaConsume.create,
    ).not.toHaveBeenCalled();
  });

  it('额度扣减失败不影响已完成的绑定（只告警，不抛给 C 端）', async () => {
    delegates.storeNewCustomerQuotaConsume.create.mockRejectedValue(
      new Error('db down'),
    );

    await expect(bindByWechatCode()).resolves.toEqual({
      access_token: 'token',
    });
  });

  // ─── 短信验证码链路：不能在额度上被绕过去 ───────────────────────────────────

  it('短信绑定：额度为 0 时同样被拦截，且带 NEW_CUSTOMER_QUOTA_EXHAUSTED 业务码', async () => {
    delegates.storeMembershipProfile.findUnique.mockResolvedValue({
      newCustomerQuota: 0,
    });

    const error = await (async () => {
      try {
        await bindBySms();
      } catch (caught) {
        return caught as ForbiddenException;
      }
      throw new Error('预期抛出 ForbiddenException，但实际成功');
    })();

    expect(error.getResponse()).toEqual({
      message: NEW_CUSTOMER_QUOTA_EXHAUSTED_MESSAGE,
      code: NEW_CUSTOMER_QUOTA_EXHAUSTED_CODE,
    });
    expect(clubPhoneBindService.bindVerifiedPhone).not.toHaveBeenCalled();
  });

  it('短信绑定：被拦截时不消耗验证码（一次性且按条计费，不能白扣）', async () => {
    delegates.storeMembershipProfile.findUnique.mockResolvedValue({
      newCustomerQuota: 0,
    });

    await expect(bindBySms()).rejects.toBeInstanceOf(ForbiddenException);

    expect(
      authCodeVerifyService.ensureRegisterCodeValid,
    ).not.toHaveBeenCalled();
    expect(authCodeVerifyService.clearRegisterCode).not.toHaveBeenCalled();
  });

  it('短信绑定：新客绑定成功后扣减 1 位新客额度', async () => {
    delegates.storeNewCustomerQuotaConsume.create.mockResolvedValue({ id: 1 });
    delegates.storeMembershipProfile.updateMany.mockResolvedValue({ count: 1 });
    delegates.storeMembershipProfile.findUnique.mockResolvedValue({
      newCustomerQuota: 9,
    });

    await bindBySms();

    expect(authCodeVerifyService.ensureRegisterCodeValid).toHaveBeenCalledWith(
      REAL_PHONE,
      '123456',
      'purely_club',
    );
    expect(clubPhoneBindService.bindVerifiedPhone).toHaveBeenCalledWith(
      1001,
      REAL_PHONE,
    );
    expect(delegates.storeMembershipProfile.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { storeId: 42, newCustomerQuota: { gt: 0 } },
      }),
    );
  });

  it('短信绑定：老客户在额度为 0 时仍可绑定（不误伤老客）', async () => {
    delegates.storeNewCustomerQuotaConsume.findUnique.mockResolvedValue({
      id: 777,
    });
    // 已有消耗记录 → 唯一约束冲突，扣减退化为 no-op
    delegates.storeNewCustomerQuotaConsume.create.mockRejectedValue(
      buildUniqueConstraintError(),
    );
    delegates.storeMembershipProfile.findUnique.mockResolvedValue({
      newCustomerQuota: 0,
    });

    await expect(bindBySms()).resolves.toEqual({ access_token: 'token' });
    expect(clubPhoneBindService.bindVerifiedPhone).toHaveBeenCalled();
    expect(delegates.storeMembershipProfile.updateMany).not.toHaveBeenCalled();
  });

  // ─── 门店归属：必须与「扫码进的那家店」一致 ─────────────────────────────────

  it('传 sessionId：额度按会话所属门店扣减，而非当前选中门店', async () => {
    const SESSION_STORE_ID = 88;
    delegates.scanOrderingSession.findFirst.mockResolvedValue({
      storeId: SESSION_STORE_ID,
    });
    delegates.storeNewCustomerQuotaConsume.create.mockResolvedValue({ id: 1 });
    delegates.storeMembershipProfile.updateMany.mockResolvedValue({ count: 1 });
    delegates.storeMembershipProfile.findUnique.mockResolvedValue({
      newCustomerQuota: 9,
    });

    await bindBySms(9527);

    expect(delegates.scanOrderingSession.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          id: 9527,
          clubUserId: USER_ID,
          status: 'active',
        }),
      }),
    );
    expect(delegates.storeMembershipProfile.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { storeId: SESSION_STORE_ID, newCustomerQuota: { gt: 0 } },
      }),
    );
    // 会话可用时不该再读「当前选中门店」
    expect(
      clubCurrentStoreContextService.getCurrentStore,
    ).not.toHaveBeenCalled();
  });

  it('传 sessionId：微信链路同样按会话所属门店判定', async () => {
    const SESSION_STORE_ID = 88;
    delegates.scanOrderingSession.findFirst.mockResolvedValue({
      storeId: SESSION_STORE_ID,
    });
    delegates.storeNewCustomerQuotaConsume.create.mockResolvedValue({ id: 1 });
    delegates.storeMembershipProfile.updateMany.mockResolvedValue({ count: 1 });

    await bindByWechatCode(9527);

    expect(delegates.storeMembershipProfile.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { storeId: SESSION_STORE_ID, newCustomerQuota: { gt: 0 } },
      }),
    );
  });

  it('会话不存在 / 已结束时不拦截也不扣减（避免拿已失效的会话锁定门店）', async () => {
    delegates.scanOrderingSession.findFirst.mockResolvedValue(null);

    await expect(bindBySms(9527)).resolves.toEqual({ access_token: 'token' });

    expect(clubPhoneBindService.bindVerifiedPhone).toHaveBeenCalled();
    expect(
      delegates.storeNewCustomerQuotaConsume.create,
    ).not.toHaveBeenCalled();
  });

  it('预检接口：新客在额度充足时 blocked=false，额度为 0 时 blocked=true', async () => {
    queryRaw.mockResolvedValueOnce([
      { remaining: 10, totalConsumed: 1, totalRecharged: 0n, totalGranted: 0n },
    ]);
    await expect(
      service.getNewCustomerQuotaStatus(buildUser()),
    ).resolves.toEqual({
      isNewCustomer: true,
      blocked: false,
      remaining: 10,
    });

    queryRaw.mockResolvedValueOnce([
      { remaining: 0, totalConsumed: 1, totalRecharged: 0n, totalGranted: 0n },
    ]);
    await expect(
      service.getNewCustomerQuotaStatus(buildUser()),
    ).resolves.toEqual({
      isNewCustomer: true,
      blocked: true,
      remaining: 0,
    });
  });

  it('预检接口：老客恒为 blocked=false（换店 / 额度耗尽都不挡老客）', async () => {
    delegates.storeNewCustomerQuotaConsume.findUnique.mockResolvedValue({
      id: 777,
    });
    queryRaw.mockResolvedValue([
      { remaining: 0, totalConsumed: 99, totalRecharged: 0n, totalGranted: 0n },
    ]);

    await expect(
      service.getNewCustomerQuotaStatus(buildUser()),
    ).resolves.toEqual({
      isNewCustomer: false,
      blocked: false,
      remaining: 0,
    });
  });

  it('预检接口：无门店时不拦截', async () => {
    clubCurrentStoreContextService.getCurrentStore.mockRejectedValue(
      new Error('NO_ACCESSIBLE_STORE'),
    );

    await expect(
      service.getNewCustomerQuotaStatus(buildUser()),
    ).resolves.toEqual({
      isNewCustomer: false,
      blocked: false,
      remaining: 0,
    });
  });

  // ─── 功能下线（newCustomerQuota.enabled=false）──────────────────────────

  describe('功能下线', () => {
    beforeEach(async () => {
      quotaEnabled = false;
      service = await createService();
    });

    it('额度为 0 的新客仍可绑定：不被拦，也不解析门店', async () => {
      delegates.storeMembershipProfile.findUnique.mockResolvedValue({
        newCustomerQuota: 0,
      });

      await expect(bindByWechatCode()).resolves.toBeDefined();

      expect(clubWechatAuthService.getPhoneNumber).toHaveBeenCalledWith(
        'wx-code',
      );
      expect(clubPhoneBindService.bindVerifiedPhone).toHaveBeenCalled();
      expect(
        clubCurrentStoreContextService.getCurrentStore,
      ).not.toHaveBeenCalled();
    });

    it('绑定后不扣减：不扣余额、不写消耗记录、不写流水', async () => {
      await bindByWechatCode();

      expect(
        delegates.storeMembershipProfile.updateMany,
      ).not.toHaveBeenCalled();
      expect(
        delegates.storeNewCustomerQuotaConsume.create,
      ).not.toHaveBeenCalled();
      expect(delegates.storeNewCustomerQuotaLog.create).not.toHaveBeenCalled();
      expect(executeRaw).not.toHaveBeenCalled();
    });

    it('短信绑定同样不被拦（短信不是绕过路径，也不能反被下线拦住）', async () => {
      delegates.storeMembershipProfile.findUnique.mockResolvedValue({
        newCustomerQuota: 0,
      });

      await expect(bindBySms()).resolves.toBeDefined();

      expect(clubPhoneBindService.bindVerifiedPhone).toHaveBeenCalled();
      expect(
        delegates.storeMembershipProfile.updateMany,
      ).not.toHaveBeenCalled();
    });

    it('预检接口恒返回未拦截：不查库', async () => {
      await expect(
        service.getNewCustomerQuotaStatus(buildUser()),
      ).resolves.toEqual({
        isNewCustomer: false,
        blocked: false,
        remaining: 0,
      });

      expect(
        delegates.storeNewCustomerQuotaConsume.findUnique,
      ).not.toHaveBeenCalled();
      expect(
        delegates.storeMembershipProfile.findUnique,
      ).not.toHaveBeenCalled();
    });
  });
});
