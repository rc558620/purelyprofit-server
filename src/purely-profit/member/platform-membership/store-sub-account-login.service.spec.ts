import { StoreSubAccountLoginService } from './store-sub-account-login.service';

jest.mock('bcrypt', () => ({
  hash: jest.fn().mockResolvedValue('hashed-password'),
}));

describe('StoreSubAccountLoginService', () => {
  const prisma = {
    employee: {
      findUnique: jest.fn(),
      updateMany: jest.fn(),
      update: jest.fn(),
    },
    staff: {
      findFirst: jest.fn(),
      create: jest.fn(),
      update: jest.fn(),
    },
    user: {
      update: jest.fn(),
    },
    store: {
      findUnique: jest.fn(),
    },
  };
  const configService = {
    get: jest.fn((key: string) => {
      if (key === 'auth.adminLoginAlias') {
        return 'admin';
      }
      return undefined;
    }),
  };
  const conflictCheck = {
    checkEmailAndPhoneConflicts: jest.fn().mockResolvedValue(undefined),
  };

  const service = new StoreSubAccountLoginService(
    prisma as never,
    configService as never,
    conflictCheck as never,
  );

  beforeEach(() => {
    jest.clearAllMocks();
    prisma.employee.findUnique.mockResolvedValue({
      id: 12,
      storeId: 2,
      phone: '13800138000',
      name: '张三',
      linkedStaffId: null,
      linkedStaff: null,
    });
    prisma.store.findUnique.mockResolvedValue({ ownerId: 1 });
    prisma.employee.updateMany.mockResolvedValue({ count: 0 });
    prisma.employee.update.mockResolvedValue({});
    prisma.staff.update.mockResolvedValue({});
    prisma.user.update.mockResolvedValue({});
  });

  it('被吊销后重新分配并更换登录账号时，复用原禁用 Staff 行而不是撞 userId 唯一键', async () => {
    prisma.staff.findFirst
      // createOrFindUser：同门店同手机号 Staff 关联的 User 可复用
      .mockResolvedValueOnce({ user: { id: 99 } })
      // 当前无 active Staff
      .mockResolvedValueOnce(null)
      // 按 userId 命中之前被吊销的禁用 Staff
      .mockResolvedValueOnce({ id: 18, userId: 99 });

    await service.ensureEmployeeHasLoginAccount(2, 12, {
      loginAccount: 'new_login_01',
      password: 'new-password',
    });

    expect(prisma.staff.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 18 },
        data: expect.objectContaining({
          userId: 99,
          isActive: true,
          loginAccount: 'new_login_01',
        }),
      }),
    );
    expect(prisma.staff.create).not.toHaveBeenCalled();
    expect(prisma.employee.update).toHaveBeenCalledWith({
      where: { id: 12 },
      data: { linkedStaffId: 18 },
    });
  });
});
