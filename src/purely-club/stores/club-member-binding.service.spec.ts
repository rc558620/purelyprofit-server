import { Test, TestingModule } from '@nestjs/testing';
import { PrismaService } from '../../prisma/prisma.service';
import { ClubMemberBindingService } from './club-member-binding.service';

/**
 * 入店建档的两个关键字段：Member 与 MarketingCustomer 都必须落上 `clubUserId` 身份锚点。
 *
 * 核心风险：`club_user_id` 缺失会让档案只靠手机号关联，而换绑手机号主锚点同步
 * （`syncPhoneAcrossProfiles` 主分支）按 `clubUserId` 定位 —— 漏写会漏掉这家店。
 * 同时唯一索引 `uq_members_store_club_user` 不排除软删行，写入前必须防 P2002。
 */
describe('ClubMemberBindingService', () => {
  let service: ClubMemberBindingService;

  const prismaService = {
    member: {
      findMany: jest.fn(),
      create: jest.fn(),
      update: jest.fn(),
    },
    marketingCustomer: {
      findMany: jest.fn(),
      create: jest.fn(),
      update: jest.fn(),
    },
    $transaction: jest.fn(),
  };

  beforeEach(async () => {
    jest.clearAllMocks();

    prismaService.$transaction.mockImplementation(
      async (callback: (tx: typeof prismaService) => Promise<unknown>) =>
        callback(prismaService),
    );
    prismaService.member.create.mockResolvedValue({ id: 1 });
    prismaService.marketingCustomer.create.mockResolvedValue({ id: 2 });

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        ClubMemberBindingService,
        { provide: PrismaService, useValue: prismaService },
      ],
    }).compile();

    service = module.get(ClubMemberBindingService);
  });

  it('可正常注入依赖', () => {
    expect(service).toBeDefined();
  });

  it('新建 Member 与 MarketingCustomer 档案时都写入 clubUserId', async () => {
    prismaService.member.findMany.mockResolvedValue([]);
    prismaService.marketingCustomer.findMany.mockResolvedValue([]);

    const result = await service.upsertMemberAndCustomer(
      18,
      '13800138000',
      '俱乐部用户',
      42,
    );

    expect(result).toEqual({ isNewMember: true });
    expect(prismaService.member.create).toHaveBeenCalledWith({
      data: {
        storeId: 18,
        name: '俱乐部用户',
        phone: '13800138000',
        clubUserId: 42,
      },
    });
    expect(prismaService.marketingCustomer.create).toHaveBeenCalledWith({
      data: {
        storeId: 18,
        name: '俱乐部用户',
        phone: '13800138000',
        clubUserId: 42,
      },
    });
  });

  it('Member 按 phone 命中未绑定旧档案时补写 clubUserId，且不重复新建 Member', async () => {
    prismaService.member.findMany.mockResolvedValue([
      {
        id: 10,
        name: '旧昵称',
        phone: '13800138000',
        clubUserId: null,
        deletedAt: null,
      },
    ]);
    prismaService.marketingCustomer.findMany.mockResolvedValue([
      { id: 20, name: '旧昵称', phone: '13800138000', clubUserId: null },
    ]);

    const result = await service.upsertMemberAndCustomer(
      18,
      '13800138000',
      '俱乐部用户',
      42,
    );

    expect(result).toEqual({ isNewMember: false });
    expect(prismaService.member.create).not.toHaveBeenCalled();
    expect(prismaService.member.update).toHaveBeenCalledWith({
      where: { id: 10 },
      data: { name: '俱乐部用户', clubUserId: 42 },
    });
    expect(prismaService.marketingCustomer.update).toHaveBeenCalledWith({
      where: { id: 20 },
      data: { name: '俱乐部用户', clubUserId: 42 },
    });
  });

  it('Member 查询 clubUserId 候选不过滤 deletedAt，避免漏掉占唯一索引的软删行', async () => {
    prismaService.member.findMany.mockResolvedValue([]);
    prismaService.marketingCustomer.findMany.mockResolvedValue([]);

    await service.upsertMemberAndCustomer(18, '13800138000', '昵称', 42);

    const whereArg = prismaService.member.findMany.mock.calls[0][0].where;
    expect(whereArg.OR).toEqual([
      { clubUserId: 42 },
      { phone: '13800138000', deletedAt: null },
    ]);
  });

  it('该 clubUserId 已被软删 Member 占位时不新建也不补写，避免撞部分唯一索引 P2002', async () => {
    prismaService.member.findMany.mockResolvedValue([
      {
        id: 9,
        name: '已删档案',
        phone: '13800138000',
        clubUserId: 42,
        deletedAt: new Date('2026-01-01T00:00:00.000Z'),
      },
    ]);
    prismaService.marketingCustomer.findMany.mockResolvedValue([]);

    await service.upsertMemberAndCustomer(18, '13800138000', '昵称', 42);

    expect(prismaService.member.create).not.toHaveBeenCalled();
    expect(prismaService.member.update).not.toHaveBeenCalled();
  });

  it('档案已归属其他 club 用户时不动 clubUserId（Member 与 MarketingCustomer 均避免抢绑）', async () => {
    prismaService.member.findMany.mockResolvedValue([
      {
        id: 10,
        name: '俱乐部用户',
        phone: '13800138000',
        clubUserId: 99,
        deletedAt: null,
      },
    ]);
    prismaService.marketingCustomer.findMany.mockResolvedValue([
      { id: 20, phone: '13800138000', clubUserId: 99 },
    ]);

    await service.upsertMemberAndCustomer(18, '13800138000', '俱乐部用户', 42);

    expect(prismaService.member.update).not.toHaveBeenCalled();
    expect(prismaService.marketingCustomer.update).toHaveBeenCalledWith({
      where: { id: 20 },
      data: { name: '俱乐部用户' },
    });
  });

  it('已绑定档案与手机号历史档案并存时，优先命中已绑定档案', async () => {
    prismaService.member.findMany.mockResolvedValue([
      {
        id: 30,
        name: '昵称',
        phone: '13800138000',
        clubUserId: 42,
        deletedAt: null,
      },
      {
        id: 20,
        name: '昵称',
        phone: '13800138000',
        clubUserId: null,
        deletedAt: null,
      },
    ]);
    prismaService.marketingCustomer.findMany.mockResolvedValue([
      { id: 30, phone: '13800138000', clubUserId: 42 },
      { id: 20, phone: '13800138000', clubUserId: null },
    ]);

    await service.upsertMemberAndCustomer(18, '13800138000', '新昵称', 42);

    expect(prismaService.member.update).toHaveBeenCalledTimes(1);
    expect(prismaService.member.update).toHaveBeenCalledWith({
      where: { id: 30 },
      data: { name: '新昵称' },
    });
    expect(prismaService.marketingCustomer.update).toHaveBeenCalledWith({
      where: { id: 30 },
      data: { name: '新昵称' },
    });
  });

  it('未传 clubUserId 时保持原行为：只改名，不写 clubUserId', async () => {
    prismaService.member.findMany.mockResolvedValue([
      {
        id: 10,
        name: '旧昵称',
        phone: '13800138000',
        clubUserId: null,
        deletedAt: null,
      },
    ]);
    prismaService.marketingCustomer.findMany.mockResolvedValue([
      { id: 20, phone: '13800138000', clubUserId: null },
    ]);

    await service.upsertMemberAndCustomer(18, '13800138000', '俱乐部用户');

    expect(prismaService.member.update).toHaveBeenCalledWith({
      where: { id: 10 },
      data: { name: '俱乐部用户' },
    });
    expect(prismaService.marketingCustomer.update).toHaveBeenCalledWith({
      where: { id: 20 },
      data: { name: '俱乐部用户' },
    });
  });

  it('phone 为 null 且未绑定 clubUserId 的档案不会被手机号误认领，改走新建', async () => {
    prismaService.member.findMany.mockResolvedValue([]);
    prismaService.marketingCustomer.findMany.mockResolvedValue([
      { id: 20, phone: null, clubUserId: null },
    ]);

    await service.upsertMemberAndCustomer(18, '13800138000', '俱乐部用户', 42);

    // 该行既不匹配 clubUserId 也不匹配手机号：按原语义不能认领，
    // 否则会把别人的档案改成本次入店的手机号。
    expect(prismaService.marketingCustomer.update).not.toHaveBeenCalled();
    expect(prismaService.marketingCustomer.create).toHaveBeenCalledWith({
      data: {
        storeId: 18,
        name: '俱乐部用户',
        phone: '13800138000',
        clubUserId: 42,
      },
    });
  });
});
