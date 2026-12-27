// 客存核销服务单测：后四位防爆破锁定、防泄露预览脱敏与核销主链路集成
import { BadRequestException, ConflictException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type { PrismaService } from '../../../prisma/prisma.service';
import type { AuthenticatedUser } from '../../auth/strategies/jwt.strategy';
import { mapVerifyPreview } from './custody.mapper';
import { CustodyPickupService } from './custody-pickup.service';
import { CustodyPickupVerifyService } from './custody-pickup-verify.service';
import type { ConfirmPickupDto } from './dto/custody-request.dto';

const STORE_ID = 7;
const ORDER_ID = 55;
const NOW_EXPIRE = new Date(Date.now() + 86_400_000);

const buildOrderRow = () => ({
  id: ORDER_ID,
  storeId: STORE_ID,
  orderNo: 'CS20261227001',
  memberId: 303,
  memberNameSnapshot: '王会员',
  memberPhoneSnapshot: '13800008000',
  productId: 101,
  productName: '白酒',
  specName: null,
  unit: '瓶',
  totalQty: 10,
  remainingQty: 10,
  stockMode: 'frozen',
  location: 'A1',
  storedAt: new Date(Date.now() - 1000),
  expireAt: NOW_EXPIRE,
  status: 'stored',
  sourceOrderId: null,
  createdByStaffId: 8,
  createdByNameSnapshot: '店长',
  voidedByStaffId: null,
  voidedAt: null,
  voidReason: null,
  idempotencyKey: null,
  image: null,
  note: null,
  deletedAt: null,
  createdAt: new Date(),
  updatedAt: new Date(),
});

const createService = (overrides: { locked?: boolean } = {}) => {
  const order = buildOrderRow();
  const custodyOrderUpdateMany = jest
    .fn()
    .mockResolvedValueOnce({ count: 1 })
    .mockResolvedValue({ count: 1 });
  const tx = {
    $queryRaw: jest.fn().mockResolvedValue([{ id: 101, stock: 10 }]),
    product: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
    custodyOrder: {
      updateMany: custodyOrderUpdateMany,
      findUniqueOrThrow: jest
        .fn()
        .mockResolvedValue({ remainingQty: 9, status: 'stored' }),
    },
    custodyPickup: { create: jest.fn().mockResolvedValue({ id: 1 }) },
    inventoryAdjustmentLog: {
      create: jest.fn().mockResolvedValue({ id: 1 }),
    },
  };
  const prisma = {
    product: { findFirst: jest.fn().mockResolvedValue({ price: 60000 }) },
    custodyOrder: { findFirst: jest.fn().mockResolvedValue(order) },
    custodyPickup: { findFirst: jest.fn().mockResolvedValue(null) },
    $transaction: jest
      .fn()
      .mockImplementation((cb: (txArg: typeof tx) => Promise<unknown>) =>
        cb(tx),
      ),
  };
  const commerceAccessService = {
    resolveSingleStoreId: jest.fn().mockResolvedValue(STORE_ID),
    findOperatorStaffIdForStore: jest.fn().mockResolvedValue(88),
  };
  const settings = {
    pickupPhoneVerifyEnabled: true,
    pickupPhoneVerifyThreshold: null,
  };
  const custodyReadService = {
    getSettings: jest.fn().mockResolvedValue(settings),
    resolveOperatorRole: jest.fn().mockResolvedValue('staff'),
  };
  const consumedPayload = {
    custodyOrderId: ORDER_ID,
    storeId: STORE_ID,
    pickupCode: '123456',
  };
  const custodyCodeService = {
    isConfirmFailLocked: jest.fn().mockResolvedValue(overrides.locked === true),
    registerConfirmFailure: jest.fn().mockResolvedValue(undefined),
    peekVerifyToken: jest.fn().mockResolvedValue(consumedPayload),
    consumeVerifyToken: jest.fn().mockResolvedValue(consumedPayload),
    restoreVerifyToken: jest.fn().mockResolvedValue(undefined),
    peekPickupCode: jest.fn().mockResolvedValue({
      custodyOrderId: 999,
      storeId: 999,
    }),
    consumePickupCode: jest.fn(),
    issueVerifyTokenAndClearFailure: jest.fn(),
    invalidateAfterWrite: jest.fn().mockResolvedValue(undefined),
  };
  const pickupVerifyService = new CustodyPickupVerifyService(
    prisma as unknown as PrismaService,
    custodyReadService as never,
  );
  const service = new CustodyPickupService(
    prisma as never,
    commerceAccessService as never,
    custodyCodeService as never,
    custodyReadService as never,
    pickupVerifyService,
    { record: jest.fn() } as never,
    { publishPicked: jest.fn().mockResolvedValue(undefined) } as never,
  );
  return {
    service,
    custodyCodeService,
    custodyOrderUpdateMany,
    tx,
    prisma,
  };
};

const USER = { id: 99, name: '店员小张' } as unknown as AuthenticatedUser;

const buildDto = (phoneSuffix: string): ConfirmPickupDto => ({
  verifyToken: 'a'.repeat(64),
  qty: 1,
  identityChecked: true,
  phoneSuffix,
  idempotencyKey: 'pickup-idem-1',
});

describe('CustodyPickupService.confirmPickup 手机号后四位防爆破', () => {
  it('后四位输错计入失败次数且不消费令牌、不扣减库存', async () => {
    const { service, custodyCodeService, custodyOrderUpdateMany } =
      createService();

    await expect(service.confirmPickup(USER, buildDto('1234'))).rejects.toThrow(
      BadRequestException,
    );

    expect(custodyCodeService.registerConfirmFailure).toHaveBeenCalledWith(
      STORE_ID,
      88,
    );
    expect(custodyCodeService.consumeVerifyToken).not.toHaveBeenCalled();
    expect(custodyOrderUpdateMany).not.toHaveBeenCalled();
  });

  it('后四位校验同样受失败锁定约束，锁定期内连确认请求也在验码前直接拒绝', async () => {
    const { service, custodyCodeService } = createService({ locked: true });

    await expect(service.confirmPickup(USER, buildDto('8000'))).rejects.toThrow(
      /核销尝试次数过多/,
    );

    expect(custodyCodeService.peekVerifyToken).not.toHaveBeenCalled();
    expect(custodyCodeService.consumeVerifyToken).not.toHaveBeenCalled();
  });

  it('后四位正确时正常扣减取出并同步扣减冻结商品物理库存', async () => {
    const { service, custodyCodeService, tx } = createService();

    const result = await service.confirmPickup(USER, buildDto('8000'));

    expect(custodyCodeService.consumeVerifyToken).toHaveBeenCalledTimes(1);
    expect(custodyCodeService.registerConfirmFailure).not.toHaveBeenCalled();
    expect(tx.product.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: { stock: { decrement: 1 } } }),
    );
    expect(result.order.remainingQty).toBe(9);
  });
});

describe('mapVerifyPreview 电话展示口径', () => {
  it('核销预览展示完整手机号，非真实手机号占位串不输出原文', () => {
    const row = buildOrderRow();
    const preview = mapVerifyPreview(row as never, 'token-1');
    // 按产品要求完整展示；后四位核验仍由 confirmPickup 独立强校验
    expect(preview.phoneMasked).toBe('13800008000');
    expect(preview.phoneMasked).toContain('8000');

    const placeholderPreview = mapVerifyPreview(
      { ...row, memberPhoneSnapshot: 'club_wechat:abcd1234' } as never,
      'token-2',
    );
    expect(placeholderPreview.phoneMasked).toBe('********');
  });
});

describe('CustodyPickupService 幂等粒度与令牌事务补偿', () => {
  it('幂等预查严格按 (custodyOrderId, idempotencyKey) 对齐 DB 唯一索引，命中同数量直接回放不重复消费令牌', async () => {
    const { service, prisma, custodyCodeService } = createService();
    prisma.custodyPickup.findFirst.mockResolvedValue({ qty: 1 });

    const result = await service.confirmPickup(USER, buildDto('8000'));

    expect(prisma.custodyPickup.findFirst).toHaveBeenCalledWith({
      where: {
        custodyOrderId: ORDER_ID,
        idempotencyKey: 'pickup-idem-1',
        deletedAt: null,
      },
      select: { qty: true },
    });
    expect(custodyCodeService.consumeVerifyToken).not.toHaveBeenCalled();
    expect(result.order.id).toBe(String(ORDER_ID));
  });

  it('同一幂等键但取出数量与首次不同：抛 ConflictException 且不消费令牌', async () => {
    const { service, prisma, custodyCodeService } = createService();
    prisma.custodyPickup.findFirst.mockResolvedValue({ qty: 3 });

    await expect(service.confirmPickup(USER, buildDto('8000'))).rejects.toThrow(
      ConflictException,
    );
    expect(custodyCodeService.consumeVerifyToken).not.toHaveBeenCalled();
  });

  it('idempotencyKey 为空串/纯空格时归一为 null：不查幂等、流水写入 null，不会撞空串唯一索引', async () => {
    const { service, prisma, tx } = createService();

    await service.confirmPickup(USER, {
      ...buildDto('8000'),
      idempotencyKey: '   ',
    });

    expect(prisma.custodyPickup.findFirst).not.toHaveBeenCalled();
    expect(tx.custodyPickup.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ idempotencyKey: null }),
      }),
    );
  });

  it('GETDEL 令牌后 DB 事务抛错回滚：补偿恢复令牌供原样重试，并向调用方抛出原异常', async () => {
    const { service, prisma, custodyCodeService } = createService();
    prisma.$transaction.mockRejectedValueOnce(new Error('deadlock detected'));

    await expect(service.confirmPickup(USER, buildDto('8000'))).rejects.toThrow(
      'deadlock detected',
    );
    expect(custodyCodeService.restoreVerifyToken).toHaveBeenCalledWith(
      'a'.repeat(64),
      expect.objectContaining({ custodyOrderId: ORDER_ID, storeId: STORE_ID }),
    );
  });

  it('并发另一请求用同幂等键落库导致本事务 P2002：按幂等回放成功，且不做多余令牌恢复', async () => {
    const { service, prisma, custodyCodeService } = createService();
    const p2002 = Object.assign(
      Object.create(Prisma.PrismaClientKnownRequestError.prototype) as Error,
      { code: 'P2002', meta: { target: ['idempotency_key'] } },
    );
    prisma.$transaction.mockRejectedValueOnce(p2002);
    prisma.custodyPickup.findFirst
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ qty: 1 });

    const result = await service.confirmPickup(USER, buildDto('8000'));

    expect(result.order.id).toBe(String(ORDER_ID));
    expect(custodyCodeService.restoreVerifyToken).not.toHaveBeenCalled();
  });

  it('验码输入他店取件码：先只读发现跨店直接拒绝，绝不 GETDEL 烧掉他店的有效码', async () => {
    const { service, custodyCodeService } = createService();

    await expect(
      service.verifyPickupCode(USER, { code: '654321' }),
    ).rejects.toThrow(BadRequestException);

    expect(custodyCodeService.consumePickupCode).not.toHaveBeenCalled();
    expect(custodyCodeService.registerConfirmFailure).toHaveBeenCalledWith(
      STORE_ID,
      88,
    );
  });
});
