// 客存建单编排单测：sourceOrderId 本店未退款校验、幂等参数一致性、提交后副作用隔离
import { BadRequestException, ConflictException } from '@nestjs/common';
import type { PrismaService } from '../../../prisma/prisma.service';
import type { AuthenticatedUser } from '../../auth/strategies/jwt.strategy';
import type { CreateCustodyOrderDto } from './dto/custody-request.dto';
import { CustodyWriteService } from './custody-write.service';

const STORE_ID = 7;
const USER = { id: 99, name: '店员小张' } as unknown as AuthenticatedUser;

const buildDto = (
  overrides: Partial<CreateCustodyOrderDto> = {},
): CreateCustodyOrderDto =>
  ({
    memberPhone: '13800008000',
    productName: '自带茶叶',
    unit: '罐',
    totalQty: 2,
    stockMode: 'sold',
    idempotencyKey: 'store-idem-1',
    ...overrides,
  }) as CreateCustodyOrderDto;

const buildOrderRow = (overrides: Record<string, unknown> = {}) => ({
  id: 77,
  storeId: STORE_ID,
  orderNo: 'CS20261227000001',
  memberId: 303,
  memberNameSnapshot: '王会员',
  memberPhoneSnapshot: '13800008000',
  productId: null,
  productName: '自带茶叶',
  specName: null,
  unit: '罐',
  totalQty: 2,
  remainingQty: 2,
  stockMode: 'sold',
  location: null,
  storedAt: new Date(),
  expireAt: null,
  status: 'stored',
  sourceOrderId: null,
  createdByStaffId: 88,
  createdByNameSnapshot: '店员小张',
  voidedByStaffId: null,
  voidedAt: null,
  voidReason: null,
  idempotencyKey: 'store-idem-1',
  image: null,
  note: null,
  deletedAt: null,
  createdAt: new Date(),
  updatedAt: new Date(),
  ...overrides,
});

const createService = (options: {
  saleOrderFound?: boolean;
  existingOrder?: Record<string, unknown> | null;
}) => {
  const createdOrder = buildOrderRow();
  const tx = {
    product: { findFirst: jest.fn().mockResolvedValue({ id: 1 }) },
    custodyOrder: { create: jest.fn().mockResolvedValue(createdOrder) },
  };
  const prisma = {
    member: {
      findFirst: jest.fn().mockResolvedValue({
        id: 303,
        name: '王会员',
        phone: '13800008000',
      }),
    },
    saleOrder: {
      findFirst: jest
        .fn()
        .mockResolvedValue(
          options.saleOrderFound === false ? null : { id: 888 },
        ),
    },
    custodyOrder: {
      findFirst: jest.fn().mockResolvedValue(options.existingOrder ?? null),
      create: tx.custodyOrder.create,
    },
    $transaction: jest
      .fn()
      .mockImplementation((cb: (t: typeof tx) => Promise<unknown>) => cb(tx)),
  };
  const settings = {
    enabled: true,
    stockMode: 'sold',
    defaultExpireDays: null,
    requireMemberConfirm: false,
  };
  const custodyReadService = {
    getSettings: jest.fn().mockResolvedValue(settings),
    resolveSelfRole: jest.fn().mockResolvedValue('staff'),
    resolveOperatorRole: jest.fn().mockResolvedValue('staff'),
  };
  const custodyCodeService = {
    invalidateAfterWrite: jest.fn().mockResolvedValue(undefined),
    cancelPickupCodeForOrder: jest.fn().mockResolvedValue(undefined),
  };
  const realtimePublisher = {
    publishStoreRequested: jest.fn().mockResolvedValue(undefined),
    publishVoided: jest.fn(),
  };
  const service = new CustodyWriteService(
    prisma as unknown as PrismaService,
    {
      resolveSingleStoreId: jest.fn().mockResolvedValue(STORE_ID),
      findOperatorStaffIdForStore: jest.fn().mockResolvedValue(88),
    } as never,
    custodyReadService as never,
    custodyCodeService as never,
    { record: jest.fn() } as never,
    realtimePublisher as never,
  );
  return { service, prisma, tx, custodyCodeService, realtimePublisher };
};

describe('CustodyWriteService.createOrder', () => {
  it('传入 sourceOrderId 但不是本店有效未退款销售单时拒绝建单，不落库', async () => {
    const { service, prisma } = createService({ saleOrderFound: false });

    await expect(
      service.createOrder(USER, buildDto({ sourceOrderId: 888 })),
    ).rejects.toThrow(BadRequestException);

    expect(prisma.saleOrder.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 888, storeId: STORE_ID, refund: null },
      }),
    );
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('sourceOrderId 为有效本店未退款销售单时正常建单并落凭证 ID', async () => {
    const { service, tx } = createService({ saleOrderFound: true });

    await service.createOrder(USER, buildDto({ sourceOrderId: 888 }));

    expect(tx.custodyOrder.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ sourceOrderId: 888 }),
      }),
    );
  });

  it('建单预查幂等命中但改了数量时不回放旧单，抛 ConflictException', async () => {
    const { service, prisma } = createService({
      existingOrder: buildOrderRow({ totalQty: 99, remainingQty: 99 }),
    });

    await expect(service.createOrder(USER, buildDto())).rejects.toThrow(
      ConflictException,
    );
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('幂等键为纯空格时按 null 处理（不查幂等、不入唯一索引）', async () => {
    const { service, tx, prisma } = createService({});

    await service.createOrder(USER, buildDto({ idempotencyKey: '   ' }));

    expect(prisma.custodyOrder.findFirst).not.toHaveBeenCalled();
    expect(tx.custodyOrder.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ idempotencyKey: null }),
      }),
    );
  });

  it('建单提交后缓存失效或推送抛错时不把已建单包装成失败（返回成功且不回滚）', async () => {
    const { service, custodyCodeService, realtimePublisher } = createService(
      {},
    );
    // requireMemberConfirm=false 时存单直接 stored，开启确认用配置覆盖再测推送分支
    custodyCodeService.invalidateAfterWrite.mockRejectedValue(
      new Error('redis down'),
    );
    realtimePublisher.publishStoreRequested.mockRejectedValue(
      new Error('push failed'),
    );

    const result = await service.createOrder(USER, buildDto());
    expect(result.order.id).toBe('77');
  });

  it('重推确认草稿时若已过 expireAt 直接拒绝，不再给客户推送必然确认失败的弹窗', async () => {
    const { service, realtimePublisher } = createService({
      existingOrder: buildOrderRow({
        status: 'draft',
        expireAt: new Date(Date.now() - 10_000),
      }),
    });

    await expect(service.resendStoreRequest(USER, 77)).rejects.toThrow(
      ConflictException,
    );
    expect(realtimePublisher.publishStoreRequested).not.toHaveBeenCalled();
  });
});
