import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import type { AuthenticatedUser } from '../../purely-profit/auth/strategies/jwt.strategy';
import { StoresProfileService } from '../../purely-profit/stores/stores-profile.service';
import { PrismaService } from '../../prisma/prisma.service';
import { RedisLockService } from '../../redis/redis-lock.service';
import { RedisService } from '../../redis/redis.service';
import { ClubCurrentContextCache } from './club-current-context.cache';
import { ClubCurrentStoreContextService } from './club-current-store-context.service';
import { ClubInviteAttributionService } from './club-invite-attribution.service';
import { ClubInviteCodeMapService } from './club-invite-code-map.service';
import { ClubInviteScanResolveService } from './club-invite-scan-resolve.service';
import { ClubMemberBindingService } from './club-member-binding.service';
import { ClubStoreAccessService } from './club-store-access.service';
import { aNonEmptyObject } from '../../spec-matchers';
import { ClubStoreViewService } from './club-store-view.service';
import { ClubStoresService } from './club-stores.service';

/** ClubCurrentStoreContextService 中 CLUB_SELECTED_STORE_TTL_SECONDS 的值 */
const CLUB_SELECTED_STORE_TTL = 30 * 24 * 60 * 60;

describe('ClubStoresService', () => {
  let service: ClubStoresService;

  const prismaService = {
    store: {
      findMany: jest.fn(),
      findFirst: jest.fn(),
    },
    storeInviteCode: {
      findMany: jest.fn(),
    },
    member: {
      findFirst: jest.fn(),
      findMany: jest.fn(),
      create: jest.fn(),
      update: jest.fn(),
      upsert: jest.fn(),
    },
    marketingCustomer: {
      findMany: jest.fn(),
      create: jest.fn(),
      update: jest.fn(),
      upsert: jest.fn(),
    },
    $transaction: jest.fn(),
  };

  const redisService = {
    get: jest.fn(),
    mget: jest.fn(),
    set: jest.fn(),
    del: jest.fn(),
    getJson: jest.fn(),
    setJson: jest.fn(),
  };

  const storesProfileService = {
    readStoreProfileMetadata: jest.fn(),
    readStoreProfileMetadataCached: jest.fn(),
    batchReadStoreProfileMetadata: jest.fn(),
  };

  const inviteAttributionService = {
    logInviteScan: jest.fn(),
    resolveIssueScanAttribution: jest.fn(),
    incrementIssueJoinedCount: jest.fn(),
  };

  const user: AuthenticatedUser = {
    id: 201,
    email: 'club_phone_13800138000@purelyprofit.local',
    phone: '13800138000',
    name: '俱乐部用户',
    createdAt: new Date('2026-05-12T00:00:00.000Z'),
    updatedAt: new Date('2026-05-13T00:00:00.000Z'),
    lastActiveAt: null,
    accountScope: 'purely_club',
    currentMembership: null,
  };

  const wechatUser: AuthenticatedUser = {
    ...user,
    id: 301,
    email: 'club_wechat_oOPENID123@purelyprofit.local',
    phone: 'club_wechat:oOPENID123',
    name: '微信昵称',
  };

  const mockMetadata = {
    storeType: '',
    region: [],
    storeLogo: 'https://cdn.example.com/store-cover.png',
    latitude: 39.984104,
    longitude: 116.307503,
  };

  /** 期望的门店摘要结构 */
  const expectedStoreSummary = {
    address: '北京市朝阳区望京 SOHO T3 B1',
    businessMode: 'general',
    memberCareEnabled: false,
    isOpen: true,
    coverImage: 'https://cdn.example.com/store-cover.png',
    latitude: 39.984104,
    longitude: 116.307503,
  };

  beforeEach(async () => {
    jest.clearAllMocks();
    // Mock $transaction to execute callback with prismaService as tx
    prismaService.$transaction.mockImplementation(async (callback) => {
      if (typeof callback === 'function') {
        return callback(prismaService);
      }
      return Promise.all(callback);
    });
    storesProfileService.readStoreProfileMetadata.mockResolvedValue(
      mockMetadata,
    );
    // C 端缓存优先读取与 DB 优先读取返回同一份扩展字段，代理到同一个 mock
    storesProfileService.readStoreProfileMetadataCached.mockImplementation(() =>
      storesProfileService.readStoreProfileMetadata(),
    );
    storesProfileService.batchReadStoreProfileMetadata.mockResolvedValue([]);
    // 默认邀请码映射缓存未命中
    redisService.getJson.mockResolvedValue(null);
    // 默认上下文快照缓存未命中（门店列表 + 选中门店），走回源路径
    redisService.mget.mockResolvedValue([null, null]);
    // 真实事务链路：member / marketingCustomer 均不存在时走创建路径
    prismaService.member.findFirst.mockResolvedValue(null);
    prismaService.member.findMany.mockResolvedValue([]);
    prismaService.marketingCustomer.findMany.mockResolvedValue([]);
    inviteAttributionService.resolveIssueScanAttribution.mockResolvedValue({
      continueScan: true,
    });

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        ClubCurrentContextCache,
        ClubStoreAccessService,
        ClubCurrentStoreContextService,
        ClubStoreViewService,
        ClubStoresService,
        { provide: PrismaService, useValue: prismaService },
        { provide: RedisService, useValue: redisService },
        { provide: StoresProfileService, useValue: storesProfileService },
        // ClubInviteCodeMapService 依赖分布式锁做跨 worker 单飞；
        // 本用例不触发未命中回源路径，只保证装配可解析。
        RedisLockService,
        ClubInviteCodeMapService,
        {
          provide: ClubInviteAttributionService,
          useValue: inviteAttributionService,
        },
        { provide: ClubInviteScanResolveService, useValue: {} },
        ClubMemberBindingService,
      ],
    }).compile();

    service = module.get<ClubStoresService>(ClubStoresService);
  });

  it('list 在多门店且无历史选择时不替用户选店，currentStoreId 为 null', async () => {
    const store11 = createStore({ id: 11, name: '望京旗舰店' });
    const store12 = createStore({ id: 12, name: '三里屯店' });

    prismaService.store.findMany.mockResolvedValueOnce([store11, store12]);
    redisService.get.mockResolvedValue(null);
    storesProfileService.batchReadStoreProfileMetadata.mockResolvedValue([
      mockMetadata,
      mockMetadata,
    ]);

    await expect(service.list(user)).resolves.toEqual({
      items: [
        { id: 11, name: '望京旗舰店', ...expectedStoreSummary },
        { id: 12, name: '三里屯店', ...expectedStoreSummary },
      ],
      currentStoreId: null,
    });
    // 不能把第一个门店写进选店缓存：否则选店页会「替用户选好」，
    // 让 getCurrentStore 的强制选店拦截形同虚设。
    expect(redisService.set).not.toHaveBeenCalled();
  });

  it('list 仅一家门店时仍自动选中并持久化，保持老用户零感知', async () => {
    const onlyStore = createStore({ id: 11, name: '望京旗舰店' });

    prismaService.store.findMany.mockResolvedValueOnce([onlyStore]);
    redisService.get.mockResolvedValue(null);
    storesProfileService.batchReadStoreProfileMetadata.mockResolvedValue([
      mockMetadata,
    ]);

    await expect(service.list(user)).resolves.toMatchObject({
      currentStoreId: 11,
    });
    expect(redisService.set).toHaveBeenCalledWith(
      'club:selected-store:201',
      '11',
      CLUB_SELECTED_STORE_TTL,
    );
  });

  it('list 会优先返回已保存且仍可访问的当前门店', async () => {
    const store11 = createStore({ id: 11, name: '望京旗舰店' });
    const store12 = createStore({ id: 12, name: '三里屯店' });

    prismaService.store.findMany.mockResolvedValueOnce([store11, store12]);
    // 门店列表与选中门店由一次 MGET 读回：首项未命中走回源，次项为已选门店
    redisService.mget.mockResolvedValue([null, '12']);
    storesProfileService.batchReadStoreProfileMetadata.mockResolvedValue([
      mockMetadata,
      mockMetadata,
    ]);

    await expect(service.list(user)).resolves.toMatchObject({
      currentStoreId: 12,
    });
    expect(redisService.set).not.toHaveBeenCalled();
    // 不再单独 GET 选中门店 key
    expect(redisService.get).not.toHaveBeenCalled();
    expect(redisService.mget).toHaveBeenCalledWith([
      'club:accessible-stores:201',
      'club:selected-store:201',
    ]);
  });

  it('getCurrent 返回当前上下文中的门店信息', async () => {
    storesProfileService.readStoreProfileMetadata.mockResolvedValue(
      mockMetadata,
    );

    await expect(
      service.getCurrent({
        user,
        store: createStore({ id: 11, name: '望京旗舰店' }),
      }),
    ).resolves.toEqual({
      id: 11,
      name: '望京旗舰店',
      ...expectedStoreSummary,
    });
    expect(redisService.del).not.toHaveBeenCalled();
  });

  it('switchCurrent 只允许切换到本人可访问的门店', async () => {
    prismaService.store.findFirst.mockResolvedValue(
      createStore({ id: 18, name: '中关村店' }),
    );

    await expect(service.switchCurrent(user, 18)).resolves.toEqual({
      success: true,
      store: {
        id: 18,
        name: '中关村店',
        ...expectedStoreSummary,
      },
    });
    expect(prismaService.store.findFirst).toHaveBeenCalledWith({
      where: {
        id: 18,
        deletedAt: null,
        members: {
          some: {
            // 门店访问凭据已从 phone 收敛为 clubUserId（权威）+ 无主档案认领（兜底）：
            // 单独按 phone 匹配会命中换绑后注册了该号码的其他用户
            OR: [
              { clubUserId: 201 },
              { phone: '13800138000', clubUserId: null },
            ],
            status: { not: 'banned' },
          },
        },
      },
      select: {
        id: true,
        name: true,
        address: true,
        businessMode: true,
        memberCareEnabled: true,
        technicianLabel: true,
        createdAt: true,
        updatedAt: true,
      },
    });
    expect(redisService.set).toHaveBeenCalledWith(
      'club:selected-store:201',
      '18',
      CLUB_SELECTED_STORE_TTL,
    );

    prismaService.store.findFirst.mockResolvedValue(null);

    await expect(service.switchCurrent(user, 19)).rejects.toBeInstanceOf(
      ForbiddenException,
    );
  });

  it('joinByScanCode 会识别二维码 URL 中的邀请码并切换门店', async () => {
    const inviteCode = 'AB23CD45'; // 持久化邀请码（8 位，新字符集）

    // 设置邀请码映射缓存命中
    redisService.getJson.mockResolvedValue({ [inviteCode]: 18 });
    prismaService.store.findFirst.mockResolvedValue(
      createStore({ id: 18, name: '中关村店' }),
    );
    prismaService.member.findMany.mockResolvedValue([]);
    prismaService.member.create.mockResolvedValue({ id: 2801 });
    prismaService.marketingCustomer.create.mockResolvedValue({ id: 3801 });

    await expect(
      service.joinByScanCode(
        user,
        `https://club.purelyprofit.local/pages/storeSelect/index?inviteCode=${inviteCode}`,
      ),
    ).resolves.toEqual({
      success: true,
      store: {
        id: 18,
        name: '中关村店',
        ...expectedStoreSummary,
      },
    });
    expect(prismaService.member.create).toHaveBeenCalledWith({
      data: {
        storeId: 18,
        name: '俱乐部用户',
        phone: '13800138000',
        clubUserId: 201,
      },
    });
    expect(prismaService.marketingCustomer.create).toHaveBeenCalledWith({
      data: {
        storeId: 18,
        name: '俱乐部用户',
        phone: '13800138000',
        // 必须落 clubUserId：换绑手机号按它定位顧客档案，缺了会整店漏同步
        clubUserId: 201,
      },
    });
    expect(prismaService.$transaction).toHaveBeenCalledTimes(1);
    expect(redisService.set).toHaveBeenCalledWith(
      'club:selected-store:201',
      '18',
      CLUB_SELECTED_STORE_TTL,
    );
  });

  it('joinByInviteCode 会自动入会并切换到邀请码对应门店', async () => {
    const inviteCode = 'AB23CD45'; // 持久化邀请码（8 位，新字符集）

    redisService.getJson.mockResolvedValue({ [inviteCode]: 18 });
    prismaService.store.findFirst.mockResolvedValue(
      createStore({ id: 18, name: '中关村店' }),
    );
    prismaService.member.findMany.mockResolvedValue([]);
    prismaService.member.create.mockResolvedValue({ id: 2801 });
    prismaService.marketingCustomer.create.mockResolvedValue({ id: 3801 });

    await expect(service.joinByInviteCode(user, inviteCode)).resolves.toEqual({
      success: true,
      store: {
        id: 18,
        name: '中关村店',
        ...expectedStoreSummary,
      },
    });
    expect(prismaService.member.create).toHaveBeenCalledWith({
      data: {
        storeId: 18,
        name: '俱乐部用户',
        phone: '13800138000',
        clubUserId: 201,
      },
    });
    expect(prismaService.marketingCustomer.create).toHaveBeenCalledWith({
      data: {
        storeId: 18,
        name: '俱乐部用户',
        phone: '13800138000',
        // 详见 joinByScanCode 用例注释：缺 clubUserId 会让换绑漏掉这家店
        clubUserId: 201,
      },
    });
    expect(prismaService.$transaction).toHaveBeenCalledTimes(1);
    expect(redisService.set).toHaveBeenCalledWith(
      'club:selected-store:201',
      '18',
      CLUB_SELECTED_STORE_TTL,
    );
  });

  it('joinByInviteCode 对微信登录用户使用稳定标识建档', async () => {
    const inviteCode = 'AB23CD45'; // 持久化邀请码（8 位，新字符集）

    redisService.getJson.mockResolvedValue({ [inviteCode]: 18 });
    prismaService.store.findFirst.mockResolvedValue(
      createStore({ id: 18, name: '中关村店' }),
    );
    prismaService.member.findMany.mockResolvedValue([]);
    prismaService.member.create.mockResolvedValue({ id: 4801 });
    prismaService.marketingCustomer.create.mockResolvedValue({ id: 5801 });

    await expect(
      service.joinByInviteCode(wechatUser, inviteCode),
    ).resolves.toEqual({
      success: true,
      store: {
        id: 18,
        name: '中关村店',
        ...expectedStoreSummary,
      },
    });
    expect(prismaService.member.create).toHaveBeenCalledWith({
      data: {
        storeId: 18,
        name: '微信昵称',
        phone: 'club_wechat:oOPENID123',
        clubUserId: 301,
      },
    });
    expect(prismaService.marketingCustomer.create).toHaveBeenCalledWith({
      data: {
        storeId: 18,
        name: '微信昵称',
        phone: 'club_wechat:oOPENID123',
        // 微信占位手机号用户同样要落 clubUserId：后续绑定真实手机号时
        // 需要按它把占位值档案迁到真实号码
        clubUserId: 301,
      },
    });
    expect(redisService.set).toHaveBeenCalledWith(
      'club:selected-store:301',
      '18',
      CLUB_SELECTED_STORE_TTL,
    );
  });

  it('joinByInviteCode 缓存未命中时从 store_invite_codes 表构建邀请码映射', async () => {
    const inviteCode = 'AB23CD45'; // 持久化邀请码（非 LCG 算法）

    // 缓存未命中：getJson 返回 null
    redisService.getJson.mockResolvedValue(null);
    // loadInviteCodeMap 内部调用 storeInviteCode.findMany
    prismaService.storeInviteCode.findMany.mockResolvedValue([
      { code: 'XY56ZW78', storeId: 11 },
      { code: inviteCode, storeId: 18 },
    ]);
    prismaService.store.findFirst.mockResolvedValue(
      createStore({ id: 18, name: '中关村店' }),
    );
    prismaService.member.findMany.mockResolvedValue([]);
    prismaService.member.create.mockResolvedValue({ id: 2801 });
    prismaService.marketingCustomer.create.mockResolvedValue({ id: 3801 });

    const result = await service.joinByInviteCode(user, inviteCode);
    expect(result.success).toBe(true);
    expect(result.store.id).toBe(18);

    // 验证映射已写入缓存
    expect(redisService.setJson).toHaveBeenCalledWith(
      'club:invite-code-map',
      aNonEmptyObject,
      3600,
    );
  });

  it('joinByScanCode 在扫码内容无法识别时拒绝加入', async () => {
    await expect(
      service.joinByScanCode(user, 'not-a-store-code'),
    ).rejects.toThrow('扫码结果无效，未识别到门店邀请码');
    expect(prismaService.store.findMany).not.toHaveBeenCalled();
  });

  it('joinByInviteCode 在邀请码无效时拒绝加入', async () => {
    redisService.getJson.mockResolvedValue({});

    await expect(
      service.joinByInviteCode(user, 'INVALID'),
    ).rejects.toBeInstanceOf(NotFoundException);
  });
});

const baseStore = {
  id: 1,
  name: '门店',
  address: '北京市朝阳区望京 SOHO T3 B1',
  businessMode: 'general' as const,
  memberCareEnabled: false,
  createdAt: new Date('2026-05-12T00:00:00.000Z'),
  updatedAt: new Date('2026-05-13T00:00:00.000Z'),
};

function createStore(overrides?: Partial<typeof baseStore>): typeof baseStore {
  return { ...baseStore, ...overrides };
}
