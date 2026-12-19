import 'dotenv/config';
import { randomUUID } from 'node:crypto';
import { ConfigService } from '@nestjs/config';
import { Test, TestingModule } from '@nestjs/testing';
import { PrismaService } from '../src/prisma/prisma.service';
import { ClubAuthQuotaGateService } from '../src/purely-club/auth/club-auth-quota-gate.service';
import { ClubAuthService } from '../src/purely-club/auth/club-auth.service';
import { ClubWechatAuthService } from '../src/purely-club/auth/club-wechat-auth.service';
import { ClubStoreAccessService } from '../src/purely-club/stores/club-store-access.service';
import { AuthProductAuthService } from '../src/shared/auth/auth-product-auth.service';
import { AuthCodeVerifyService } from '../src/purely-profit/auth/auth-code-verify.service';
import { AuthAccountLookupService } from '../src/purely-profit/auth/auth-account-lookup.service';
import { AuthSessionService } from '../src/purely-profit/auth/auth-session.service';
import { ClubPhoneBindService } from '../src/purely-club/auth/club-phone-bind.service';
import { ClubPhoneRebindProfilesService } from '../src/purely-club/auth/club-phone-rebind-profiles.service';
import { ClubPhoneRebindService } from '../src/purely-club/auth/club-phone-rebind.service';
import { NewCustomerQuotaService } from '../src/purely-profit/member/new-customer-quota/new-customer-quota.service';
import { ClubCurrentStoreContextService } from '../src/purely-club/stores/club-current-store-context.service';

/**
 * 真实数据库 E2E：换绑手机号后的档案同步。
 *
 * 为什么必须用真实数据库：
 * 单测只能断言「调用了哪些 updateMany、条件是什么」——**条件本身可能写错**。
 * 本用例的由来就是一次真实事故：换绑按 `Member.customerId` 定位档案，而
 * `members.customer_id` 在现存数据里**全为 null**（该列是「可选、兼容历史数据」），
 * 于是更新命中 0 条，`Member.phone` 留在旧号 →
 * `findAccessibleStores` 按新号匹配不到门店 → **用户当场失去全部门店访问权**。
 * 当时的单测断言了错误的 WHERE 子句，所以一路绿灯。
 *
 * 因此本用例刻意**按线上真实形态造数**：`Member.customer_id` 保持 null。
 */
describe('rebindPhone 档案同步 (e2e, real database)', () => {
  let prisma: PrismaService;
  let service: ClubAuthService;
  let moduleFixture: TestingModule;

  const createdUserIds: number[] = [];
  const createdMemberIds: number[] = [];
  const createdCustomerIds: number[] = [];
  const createdStoreIds: number[] = [];

  const configService = {
    get: (key: string): unknown => {
      switch (key) {
        case 'database.url':
          return process.env.DATABASE_URL;
        case 'database.poolMax':
          return 5;
        case 'database.poolMin':
          return 1;
        case 'database.poolIdleTimeoutMs':
          return 30_000;
        case 'database.poolConnectionTimeoutMs':
          return 5_000;
        case 'database.statementTimeoutMs':
          return 10_000;
        case 'database.pgMaxConnections':
          return 100;
        case 'app.slowQueryLogEnabled':
          return false;
        case 'app.slowQueryThresholdMs':
          return 80;
        case 'app.sqlMetricsEnabled':
          return false;
        case 'nodeEnv':
          return 'test';
        default:
          return undefined;
      }
    },
  } as ConfigService;

  const clubWechatAuthService = {
    code2session: jest.fn(),
    getPhoneNumber: jest.fn(),
  };
  const authProductAuthService = {
    wechatLogin: jest.fn(),
    sendClubLoginOrRegisterCode: jest.fn(),
    sendBindPhoneCode: jest.fn(),
    loginByCodeOrRegister: jest.fn(),
  };
  const authCodeVerifyService = {
    ensureRegisterCodeValid: jest.fn(),
    clearRegisterCode: jest.fn(),
  };
  const authAccountLookupService = {
    findUserByPhone: jest.fn(),
    assertPhoneNotRegisteredInOtherScope: jest.fn(),
  };
  const authSessionService = {
    signToken: jest.fn(),
    bumpTokenVersion: jest.fn(),
    removeAllSessions: jest.fn(),
  };
  // 契约本身就是「换绑后必须清缓存」，因此这里用真的 spy 断言，
  // 不接真实 Redis（e2e 只验证数据库侧结果）
  const clubStoreAccessService = {
    invalidateAccessibleStoresCache: jest.fn(),
  };

  beforeAll(async () => {
    moduleFixture = await Test.createTestingModule({
      providers: [
        { provide: ConfigService, useValue: configService },
        PrismaService,
        ClubAuthService,
        { provide: ClubWechatAuthService, useValue: clubWechatAuthService },
        { provide: AuthProductAuthService, useValue: authProductAuthService },
        { provide: AuthCodeVerifyService, useValue: authCodeVerifyService },
        {
          provide: AuthAccountLookupService,
          useValue: authAccountLookupService,
        },
        { provide: AuthSessionService, useValue: authSessionService },
        {
          provide: ClubStoreAccessService,
          useValue: clubStoreAccessService,
        },
        // 换绑逻辑已抽到 ClubPhoneRebindService，本用例需要真实实现才能在
        // 真实数据库上验证 Member / MarketingCustomer 档案同步
        ClubPhoneRebindService,
        ClubPhoneRebindProfilesService,
        // 以下依赖仅用于满足 ClubAuthService 构造器注入，rebindPhone 链路不会调用
        {
          provide: ClubPhoneBindService,
          useValue: { bindVerifiedPhone: jest.fn() },
        },
        {
          provide: NewCustomerQuotaService,
          useValue: {
            hasRemaining: jest.fn().mockResolvedValue(true),
            isNewCustomer: jest.fn().mockResolvedValue(false),
            ensureAvailableForNewCustomer: jest
              .fn()
              .mockResolvedValue(undefined),
            consumeForNewCustomer: jest
              .fn()
              .mockResolvedValue({ consumed: false, remaining: 0 }),
            getOverview: jest
              .fn()
              .mockResolvedValue({ remaining: 0, warningThreshold: 100 }),
          },
        },
        {
          provide: ClubCurrentStoreContextService,
          useValue: { getCurrentStore: jest.fn().mockResolvedValue({ id: 1 }) },
        },
        {
          provide: ClubAuthQuotaGateService,
          useValue: {
            getStatus: jest.fn().mockResolvedValue({}),
            resolveBoundUserId: jest.fn().mockResolvedValue(1),
            assertAvailableForBind: jest.fn().mockResolvedValue(null),
            consumeForNewCustomer: jest.fn().mockResolvedValue(undefined),
          },
        },
      ],
    }).compile();

    prisma = moduleFixture.get(PrismaService);
    service = moduleFixture.get(ClubAuthService);
  });

  beforeEach(() => {
    jest.clearAllMocks();
    authSessionService.signToken.mockResolvedValue({
      access_token: 'e2e-rebind-token',
      userId: 0,
    });
    authCodeVerifyService.ensureRegisterCodeValid.mockResolvedValue(undefined);
    authCodeVerifyService.clearRegisterCode.mockResolvedValue(undefined);
    // 新号不属于任何账号 → 走「直接改号」分支
    authAccountLookupService.findUserByPhone.mockResolvedValue(null);
    authAccountLookupService.assertPhoneNotRegisteredInOtherScope.mockResolvedValue(
      undefined,
    );
  });

  afterAll(async () => {
    // 逆序清理本用例产生的数据，避免污染开发库
    if (createdMemberIds.length > 0) {
      await prisma.member.deleteMany({
        where: { id: { in: createdMemberIds } },
      });
    }
    if (createdCustomerIds.length > 0) {
      await prisma.marketingCustomer.deleteMany({
        where: { id: { in: createdCustomerIds } },
      });
    }
    if (createdStoreIds.length > 0) {
      await prisma.store.deleteMany({
        where: { id: { in: createdStoreIds } },
      });
    }
    if (createdUserIds.length > 0) {
      await prisma.user.deleteMany({ where: { id: { in: createdUserIds } } });
    }
    await moduleFixture?.close();
  });

  /** 自建探针门店（+ owner），让用例不依赖库里已有数据，用例结束后统一清理 */
  async function requireStoreIds(count: number): Promise<number[]> {
    const ids: number[] = [];
    for (let index = 0; index < count; index += 1) {
      const suffix = `${Date.now()}-${index}-${randomUUID()}`;
      const owner = await prisma.user.create({
        data: { email: `e2e-rebind-owner-${suffix}@test.local`, password: 'x' },
        select: { id: true },
      });
      createdUserIds.push(owner.id);
      const store = await prisma.store.create({
        data: {
          name: `E2E换绑门店${suffix}`,
          ownerId: owner.id,
          businessMode: 'general',
        },
        select: { id: true },
      });
      createdStoreIds.push(store.id);
      ids.push(store.id);
    }
    return ids;
  }

  /** 造一个已绑手机号的 club 用户 */
  async function createBoundUser(phone: string): Promise<number> {
    const openid = `e2e_rebind_${randomUUID().replace(/-/g, '')}`;
    const user = await prisma.user.create({
      data: {
        email: `club_wechat_${openid}@purelyprofit.local`,
        password: 'e2e-placeholder-hash',
        wechatOpenid: openid,
        wechatPhone: phone,
      },
      select: { id: true },
    });
    createdUserIds.push(user.id);
    return user.id;
  }

  /**
   * 造该用户在指定门店的档案。
   *
   * `Member.customerId` **刻意不写**——线上现存数据全为 null，
   * 换绑若按 customerId 定位就会漏掉这些记录（本用例要覆盖的正是这一点）。
   */
  async function createProfiles(
    userId: number,
    storeId: number,
    phone: string,
    name: string,
  ): Promise<{ memberId: number; customerId: number }> {
    const member = await prisma.member.create({
      data: { storeId, name, phone },
      select: { id: true },
    });
    createdMemberIds.push(member.id);

    const customer = await prisma.marketingCustomer.create({
      data: { storeId, clubUserId: userId, name, phone },
      select: { id: true },
    });
    createdCustomerIds.push(customer.id);

    return { memberId: member.id, customerId: customer.id };
  }

  it('换绑后 Member.phone 必须同步 —— 否则用户当场失去全部门店访问权', async () => {
    const [storeId] = await requireStoreIds(1);
    const previousPhone = '13800139911';
    const nextPhone = '13800139910';
    const userId = await createBoundUser(previousPhone);
    const { memberId, customerId } = await createProfiles(
      userId,
      storeId,
      previousPhone,
      '纯利会员9911',
    );

    await expect(
      service.rebindPhone(userId, { phone: nextPhone, code: '123456' }),
    ).resolves.toEqual(
      expect.objectContaining({ access_token: 'e2e-rebind-token' }),
    );

    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: { wechatPhone: true, phoneRebindAt: true },
    });
    expect(user?.wechatPhone).toBe(nextPhone);
    expect(user?.phoneRebindAt).not.toBeNull();

    // —— 本次事故的核心断言 ——
    const member = await prisma.member.findUnique({
      where: { id: memberId },
      select: { phone: true, name: true },
    });
    expect(member?.phone).toBe(nextPhone);

    const customer = await prisma.marketingCustomer.findUnique({
      where: { id: customerId },
      select: { phone: true, name: true },
    });
    expect(customer?.phone).toBe(nextPhone);

    // 展示名同步：否则商家端一直显示旧号后 4 位（「纯利会员9911」）
    expect(member?.name).toBe('纯利会员9910');
    expect(customer?.name).toBe('纯利会员9910');

    // 端到端结论：按新号必须能查回该门店
    // （这一条就是 ClubStoreAccessService.buildMemberIdentityWhere 的两层语义：
    // 已绑定 clubUserId 的档案优先，无主档案才按 phone 认领）
    const accessibleStores = await prisma.store.findMany({
      where: {
        deletedAt: null,
        members: {
          some: {
            OR: [
              { clubUserId: userId },
              { phone: nextPhone, clubUserId: null },
            ],
            status: { not: 'banned' },
          },
        },
      },
      select: { id: true },
    });
    expect(accessibleStores.map((store) => store.id)).toContain(storeId);
  });

  it('Member 已绑定 clubUserId 时按 clubUserId 同步 —— 即使 phone 已不是旧号', async () => {
    const [storeId] = await requireStoreIds(1);
    const previousPhone = '13800139961';
    const nextPhone = '13800139960';
    const userId = await createBoundUser(previousPhone);

    // 会员档的 phone 已被商家端改成另一个号码：旧实现按
    // (storeId, phone = 旧号) 更新会命中 0 条，会员档永远停在旧值；
    // 且该档若 clubUserId 为 null，findAccessibleStores 的第 2 层会失配，
    // 用户当场失去这家门店。
    const member = await prisma.member.create({
      data: {
        storeId,
        name: '纯利会员9961',
        phone: '13800139888',
        clubUserId: userId,
      },
      select: { id: true },
    });
    createdMemberIds.push(member.id);
    const customer = await prisma.marketingCustomer.create({
      data: {
        storeId,
        clubUserId: userId,
        name: '纯利会员9961',
        phone: previousPhone,
      },
      select: { id: true },
    });
    createdCustomerIds.push(customer.id);

    await service.rebindPhone(userId, { phone: nextPhone, code: '123456' });

    const updatedMember = await prisma.member.findUnique({
      where: { id: member.id },
      select: { phone: true },
    });
    expect(updatedMember?.phone).toBe(nextPhone);

    const updatedCustomer = await prisma.marketingCustomer.findUnique({
      where: { id: customer.id },
      select: { phone: true },
    });
    expect(updatedCustomer?.phone).toBe(nextPhone);
  });

  it('门店内已有其他会员档案占用新号时拒绝换绑', async () => {
    const [storeId] = await requireStoreIds(1);
    const previousPhone = '13800139971';
    const nextPhone = '13800139970';
    const userId = await createBoundUser(previousPhone);
    await createProfiles(userId, storeId, previousPhone, '纯利会员9971');

    // 商家手工建档占了新号：不拦的话换绑后同店留下两条同号会员，
    // getSnapshotByStoreAndPhone 按 (storeId, phone) findFirst 会命中错的那条
    const occupiedMember = await prisma.member.create({
      data: { storeId, name: '手工建档', phone: nextPhone },
      select: { id: true },
    });
    createdMemberIds.push(occupiedMember.id);

    await expect(
      service.rebindPhone(userId, { phone: nextPhone, code: '123456' }),
    ).rejects.toThrow('该手机号已被门店内的其他会员档案占用');
  });

  it('多门店：该用户在所有门店的档案都要同步', async () => {
    const [firstStoreId, secondStoreId] = await requireStoreIds(2);
    const previousPhone = '13800139921';
    const nextPhone = '13800139920';
    const userId = await createBoundUser(previousPhone);

    const first = await createProfiles(
      userId,
      firstStoreId,
      previousPhone,
      '纯利会员9921',
    );
    const second = await createProfiles(
      userId,
      secondStoreId,
      previousPhone,
      '纯利会员9921',
    );

    await service.rebindPhone(userId, { phone: nextPhone, code: '123456' });

    const members = await prisma.member.findMany({
      where: { id: { in: [first.memberId, second.memberId] } },
      select: { phone: true },
    });
    expect(members).toHaveLength(2);
    for (const item of members) {
      expect(item.phone).toBe(nextPhone);
    }

    const customers = await prisma.marketingCustomer.findMany({
      where: { id: { in: [first.customerId, second.customerId] } },
      select: { phone: true },
    });
    expect(customers).toHaveLength(2);
    for (const item of customers) {
      expect(item.phone).toBe(nextPhone);
    }
  });

  it('同一门店内其他用户的档案不受影响（不跨用户串改）', async () => {
    const [storeId] = await requireStoreIds(1);
    const previousPhone = '13800139931';
    const nextPhone = '13800139930';
    const userId = await createBoundUser(previousPhone);

    // 目标用户
    const target = await createProfiles(
      userId,
      storeId,
      previousPhone,
      '纯利会员9931',
    );
    // 同门店另一个用户（号码不同，绝不能被改）
    const otherUserId = await createBoundUser('13800139999');
    const other = await createProfiles(
      otherUserId,
      storeId,
      '13800139999',
      '纯利会员9999',
    );

    await service.rebindPhone(userId, { phone: nextPhone, code: '123456' });

    const untouchedMember = await prisma.member.findUnique({
      where: { id: other.memberId },
      select: { phone: true, name: true },
    });
    expect(untouchedMember?.phone).toBe('13800139999');
    expect(untouchedMember?.name).toBe('纯利会员9999');

    const untouchedCustomer = await prisma.marketingCustomer.findUnique({
      where: { id: other.customerId },
      select: { phone: true },
    });
    expect(untouchedCustomer?.phone).toBe('13800139999');

    const reboundMember = await prisma.member.findUnique({
      where: { id: target.memberId },
      select: { phone: true },
    });
    expect(reboundMember?.phone).toBe(nextPhone);
  });

  it('换绑后清「可访问门店」缓存', async () => {
    const [storeId] = await requireStoreIds(1);
    const userId = await createBoundUser('13800139941');
    await createProfiles(userId, storeId, '13800139941', '纯利会员9941');

    await service.rebindPhone(userId, { phone: '13800139940', code: '123456' });

    expect(
      clubStoreAccessService.invalidateAccessibleStoresCache,
    ).toHaveBeenCalledWith(userId);
  });

  it('换绑后作废旧登录态：bump 版本号 + 吊销 refresh token，且都早于重新签发', async () => {
    const [storeId] = await requireStoreIds(1);
    const userId = await createBoundUser('13800139951');
    await createProfiles(userId, storeId, '13800139951', '纯利会员9951');

    await service.rebindPhone(userId, { phone: '13800139950', code: '123456' });

    // bumpTokenVersion 让带着旧手机号的 access_token 立刻失效（sessionVersion 落后），
    // removeAllSessions 吊销 Redis 里的 refresh_token —— 后者的 payload 冻结着旧手机号，
    // 不删的话 refreshAccessToken 会据此签出一个「带旧号」的新 access_token。
    expect(authSessionService.bumpTokenVersion).toHaveBeenCalledWith(userId);
    expect(authSessionService.removeAllSessions).toHaveBeenCalledWith(userId);

    // 顺序必须严格「先作废、再签发」：反过来的 bump 会让新 token 签发即失效，
    // 反过来的 removeAllSessions 会把刚签发的 refresh_token 一起删掉。
    const bumpOrder =
      authSessionService.bumpTokenVersion.mock.invocationCallOrder[0];
    const removeOrder =
      authSessionService.removeAllSessions.mock.invocationCallOrder[0];
    const signOrder = authSessionService.signToken.mock.invocationCallOrder[0];

    expect(bumpOrder).toBeLessThan(signOrder);
    expect(removeOrder).toBeLessThan(signOrder);
  });
});
