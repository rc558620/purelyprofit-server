// Pulse 短信账户一览：关键词 / 健康度 / 分页必须下推到一条 join SQL。
// 这里守两件事：分页参数真的进了 SQL，DTO 展示口径与改造前一致。
import type { AuthenticatedUser } from '../../../purely-profit/auth/strategies/jwt.strategy';
import { PrismaService } from '../../../prisma/prisma.service';
import { SmsAccountService } from '../../../purely-profit/marketing/sms/sms-account.service';
import { PulseMembershipAccessService } from '../../membership/membership-access.service';
import { PulseSmsService } from './pulse-sms.service';

const WARNING_THRESHOLD_FEN = 1000;

const buildRow = (overrides: Record<string, unknown> = {}) => ({
  storeId: 18,
  storeName: '纯利宝南山店',
  contactPhone: '13619654020',
  ownerEmail: 'phone_13619654020@purelyprofit.local',
  ownerName: '刘梅',
  ownerRealName: '刘梅梅',
  ownerAvatar: null,
  ownerWechatPhone: '13900139000',
  ownerLastActiveAt: null,
  accountStoreId: 18,
  balanceFen: 500,
  totalRechargedFen: 2000,
  totalConsumedFen: 1500,
  sentSmsCount: 30,
  accountUpdatedAt: new Date('2026-05-20T10:00:00.000Z'),
  totalCount: BigInt(1),
  ...overrides,
});

/**
 * 还原 $queryRaw 模板的完整 SQL 文本：
 * 嵌套的 `Prisma.sql` 片段（范围 / 关键词 / 健康度条件）取 `.text`，
 * 普通标量参数渲染成 `?`，便于断言结构而不依赖参数顺序。
 */
const readSql = (call: unknown[]): string => {
  const [strings, ...values] = call as [TemplateStringsArray, ...unknown[]];

  return strings.reduce((acc, chunk, index) => {
    const value = values[index] as { text?: string } | undefined;
    const rendered =
      typeof value?.text === 'string'
        ? value.text
        : index < values.length
          ? '?'
          : '';
    return `${acc}${chunk}${rendered}`;
  }, '');
};

/** 取某次模板调用的标量参数（跳过 Prisma.sql 片段）。 */
const scalarParams = (call: unknown[]): unknown[] =>
  (call.slice(1) as unknown[]).filter(
    (value) => typeof (value as { text?: string })?.text !== 'string',
  );

const buildService = (options?: {
  isDeveloper?: boolean;
  storeIds?: number[];
  pageRows?: ReturnType<typeof buildRow>[];
}) => {
  const prismaMock = {
    $queryRaw: jest.fn().mockImplementation((strings: TemplateStringsArray) => {
      const sql = strings.join('?');
      if (sql.includes('"totalCount"')) {
        return Promise.resolve(options?.pageRows ?? [buildRow()]);
      }
      if (sql.includes('"warningCount"')) {
        return Promise.resolve([
          {
            storeCount: BigInt(1),
            totalBalanceFen: BigInt(500),
            warningCount: BigInt(1),
            exhaustedCount: BigInt(0),
          },
        ]);
      }
      // 页码越界时的窄 COUNT 兜底
      return Promise.resolve([{ total: BigInt(1) }]);
    }),
    store: { findMany: jest.fn() },
  };
  const accessService = {
    isDeveloper: jest.fn().mockReturnValue(options?.isDeveloper ?? true),
    listAdminStoreExcludedEmails: jest
      .fn()
      .mockReturnValue(['dev@example.com']),
    resolveAdminMemberStoreIds: jest
      .fn()
      .mockResolvedValue(options?.storeIds ?? []),
  } as unknown as PulseMembershipAccessService;
  const smsAccountService = {
    resolveWarningThresholdFen: jest
      .fn()
      .mockReturnValue(WARNING_THRESHOLD_FEN),
  } as unknown as SmsAccountService;

  const service = new PulseSmsService(
    prismaMock as unknown as PrismaService,
    accessService,
    smsAccountService,
  );

  return { service, prismaMock, accessService };
};

describe('PulseSmsService.listAdminSmsAccounts', () => {
  it('开发者视角：一次 join 查询分页 + 一次统计，不再先查门店 id', async () => {
    const { service, prismaMock } = buildService();

    await service.listAdminSmsAccounts(
      { sub: 1 } as unknown as AuthenticatedUser,
      { page: 3, pageSize: 20, keyword: '刘梅', health: 'warning' },
    );

    expect(prismaMock.$queryRaw).toHaveBeenCalledTimes(2);
    expect(prismaMock.store.findMany).not.toHaveBeenCalled();

    const pageCall = prismaMock.$queryRaw.mock.calls.find((call: unknown[]) =>
      readSql(call).includes('"totalCount"'),
    ) as unknown[];
    const pageSql = readSql(pageCall);

    expect(pageSql).toContain('LEFT JOIN store_sms_accounts');
    expect(pageSql).toContain('s.deleted_at IS NULL');
    expect(pageSql).toContain('u.email NOT IN');
    expect(pageSql).toContain('ESCAPE');
    expect(pageSql).toContain('LIMIT');
    expect(pageSql).toContain('OFFSET');
    // health 筛选下推成 CASE 表达式比较
    expect(pageSql).toContain('= $');
    expect(pageSql).toContain('::text');

    // 末尾两个标量参数就是 pageSize / offset（page=3 → offset 40）
    const params = scalarParams(pageCall);
    expect(params.slice(-2)).toEqual([20, 40]);
  });

  it('列表 DTO 保持主账号昵称 / 手机号 / 余额回落口径', async () => {
    const { service } = buildService();

    const result = await service.listAdminSmsAccounts(
      { sub: 1 } as unknown as AuthenticatedUser,
      {},
    );

    expect(result.items).toEqual([
      {
        storeId: '18',
        storeName: '纯利宝南山店',
        ownerName: '刘梅梅',
        ownerPhone: '13619654020',
        ownerAvatarUrl: '',
        balanceFen: 500,
        totalRechargedFen: 2000,
        totalConsumedFen: 1500,
        sentSmsCount: 30,
        warningThresholdFen: WARNING_THRESHOLD_FEN,
        updatedAt: new Date('2026-05-20T10:00:00.000Z').getTime(),
      },
    ]);
    expect(result.total).toBe(1);
    expect(result.stats).toEqual({
      storeCount: 1,
      totalBalanceFen: 500,
      warningCount: 1,
      exhaustedCount: 0,
    });
  });

  it('没有短信账户行的门店按零余额返回', async () => {
    const { service } = buildService({
      pageRows: [
        buildRow({
          accountStoreId: null,
          balanceFen: null,
          totalRechargedFen: null,
          totalConsumedFen: null,
          sentSmsCount: null,
          accountUpdatedAt: null,
        }),
      ],
    });

    const result = await service.listAdminSmsAccounts(
      { sub: 1 } as unknown as AuthenticatedUser,
      {},
    );

    expect(result.items[0].balanceFen).toBe(0);
    expect(result.items[0].updatedAt).toBeNull();
  });

  it('非开发者没有可见门店时直接返回空页，不发查询', async () => {
    const { service, prismaMock } = buildService({
      isDeveloper: false,
      storeIds: [],
    });

    const result = await service.listAdminSmsAccounts(
      { sub: 1 } as unknown as AuthenticatedUser,
      {},
    );

    expect(result.items).toEqual([]);
    expect(result.total).toBe(0);
    expect(prismaMock.$queryRaw).not.toHaveBeenCalled();
  });

  it('页码越界时仍返回真实总数（items 为空）', async () => {
    const { service } = buildService({ pageRows: [] });

    const result = await service.listAdminSmsAccounts(
      { sub: 1 } as unknown as AuthenticatedUser,
      { page: 99, pageSize: 20 },
    );

    expect(result.items).toEqual([]);
    expect(result.total).toBe(1);
    expect(result.hasMore).toBe(false);
  });

  it('普通商家只在自己的门店范围内查询', async () => {
    const { service, prismaMock } = buildService({
      isDeveloper: false,
      storeIds: [18],
    });

    await service.listAdminSmsAccounts(
      { sub: 1 } as unknown as AuthenticatedUser,
      {},
    );

    const pageCall = prismaMock.$queryRaw.mock.calls.find((call: unknown[]) =>
      readSql(call).includes('"totalCount"'),
    ) as unknown[];
    const pageSql = readSql(pageCall);
    expect(pageSql).toContain('s.id IN');
    expect(pageSql).not.toContain('u.email NOT IN');
  });
});
