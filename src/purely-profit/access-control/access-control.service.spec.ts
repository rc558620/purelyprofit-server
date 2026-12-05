import {
  StaffRole,
  StoreSubAccountRole,
  StoreSubAccountStatus,
} from '@prisma/client';
import {
  AccessControlService,
  type AuthenticatedMembership,
} from './access-control.service';

describe('AccessControlService', () => {
  let service: AccessControlService;

  beforeEach(() => {
    service = new AccessControlService();
  });

  const buildSubAccountMembership = (
    role: StoreSubAccountRole,
    overrides: Partial<AuthenticatedMembership> = {},
  ): AuthenticatedMembership => ({
    staffId: 8,
    storeId: 18,
    role: StaffRole.staff,
    permissions: [],
    isActive: true,
    subjectType: 'sub_account',
    linkedEmployeeId: 12,
    subAccountId: 6,
    subAccountRole: role,
    subAccountStatus: StoreSubAccountStatus.active,
    subAccountAssigned: true,
    canAccessHome: true,
    canUseHandover: role !== StoreSubAccountRole.finance,
    ...overrides,
  });

  it('cashier 子账号应仅拥有营业收录/空间查看/商品查看/交班权限', () => {
    const permissions = service.getEffectivePermissions(
      buildSubAccountMembership(StoreSubAccountRole.cashier),
    );

    expect(permissions).toEqual([
      'operation-entry:view',
      'operation-entry:create',
      'goods:view',
      'space:view',
      // 会员卡：收银员可查看持卡与售卡订单（卡模板/调次归 member-card:manage）
      'member-card:view',
      // 自助下单查看权限：非餐饮门店收银员需实时接收新订单弹窗，与空间查看对齐
      'self-ordering:view',
      'scan-ordering:view',
      'scan-ordering:table-manage',
      'scan-ordering:order-process',
      'service-call:view',
      'service-call:process',
      'handover:view',
      'handover:create',
      'handover:update',
      // 客存：收银员可查看台账、发起存入与核销取出
      'custody:view',
      'custody:create',
      'custody:pickup',
    ]);
    expect(permissions).toContain('goods:view');
    expect(permissions).not.toContain('sales:view');
    expect(permissions).not.toContain('scan-ordering:table-config');
    expect(permissions).not.toContain('member-card:manage');
    expect(permissions).not.toContain('marketing:view');
  });

  it('manager 子账号应拥有门店运营与营销读写权限，但不包含财务与门店设置权限', () => {
    const permissions = service.getEffectivePermissions(
      buildSubAccountMembership(StoreSubAccountRole.manager),
    );

    expect(permissions).toEqual([
      'staff:view',
      'staff:create',
      'staff:update',
      'report:view',
      'goods:view',
      'goods:create',
      'goods:update',
      'supplier:view',
      'supplier:create',
      'supplier:update',
      'purchase:view',
      'purchase:create',
      'cost:view',
      'operation-entry:view',
      'operation-entry:create',
      'operation-entry:delete',
      'sales:view',
      'sales:create',
      'sales:delete',
      'inventory:view',
      'inventory:update',
      'space:view',
      'space:create',
      'space:update',
      'space:delete',
      // 会员卡：店长可只读持卡/售卡订单，并维护卡模板与手动调次
      'member-card:view',
      'member-card:manage',
      // 会员卡作废：不可逆的权益终止，仅店主与非餐饮店长持有
      'member-card:void',
      'commission:view',
      'commission:manage',
      'service-call:view',
      'service-call:process',
      'self-ordering:view',
      'self-ordering:menu-manage',
      'self-ordering:order-process',
      'handover:view',
      'handover:create',
      'handover:update',
      // 营销中心读写（6 项禁止由 SubAccountBlockGuard 与前端硬锁收紧）
      'marketing:view',
      'marketing:manage',
      // 客存：店长额外拥有作废与门店口径配置
      'custody:view',
      'custody:create',
      'custody:pickup',
      'custody:void',
      'custody:manage',
    ]);
    expect(permissions).not.toContain('members:view');
    expect(permissions).not.toContain('partner:view');
    expect(permissions).not.toContain('finance:view');
    expect(permissions).not.toContain('finance:export');
    expect(permissions).not.toContain('store:view');
    expect(permissions).not.toContain('store:update');
  });

  it('餐饮店长应获得扫码点餐权限集，且不包含空间权限', () => {
    const permissions = service.getEffectivePermissions(
      buildSubAccountMembership(StoreSubAccountRole.manager, {
        businessMode: 'catering',
      }),
    );

    expect(permissions).toContain('scan-ordering:view');
    expect(permissions).toContain('scan-ordering:table-manage');
    expect(permissions).toContain('scan-ordering:table-config');
    expect(permissions).toContain('scan-ordering:order-process');
    expect(permissions).not.toContain('space:view');
    expect(permissions).not.toContain('space:create');
    expect(permissions).not.toContain('space:update');
    expect(permissions).not.toContain('space:delete');
  });

  it('非餐饮店长应获得空间管理权限集，且不包含扫码点餐权限', () => {
    const permissions = service.getEffectivePermissions(
      buildSubAccountMembership(StoreSubAccountRole.manager, {
        businessMode: 'general',
      }),
    );

    expect(permissions).toContain('space:view');
    expect(permissions).toContain('space:create');
    expect(permissions).toContain('space:update');
    expect(permissions).toContain('space:delete');
    expect(permissions).not.toContain('scan-ordering:view');
    expect(permissions).not.toContain('scan-ordering:table-manage');
    expect(permissions).not.toContain('scan-ordering:table-config');
    expect(permissions).not.toContain('scan-ordering:order-process');
  });

  it('membership 携带业态时即使调用方不传参也应按业态解析店长权限', () => {
    const permissions = service.getEffectivePermissions(
      buildSubAccountMembership(StoreSubAccountRole.manager, {
        businessMode: 'catering',
      }),
    );

    // 调用方（如 AuthCapabilityService）未传 businessMode 参数时，
    // 应回退到 membership.businessMode 完成餐饮店长权限解析
    expect(permissions).toContain('scan-ordering:view');
    expect(permissions).not.toContain('space:view');
  });

  it('finance 子账号应拥有财务与进货管理操作权限，且仅保留交班只读查看', () => {
    const permissions = service.getEffectivePermissions(
      buildSubAccountMembership(StoreSubAccountRole.finance),
    );

    expect(permissions).toEqual([
      'finance:view',
      'finance:manage',
      'finance:export',
      'report:view',
      'goods:view',
      'inventory:view',
      'inventory:update',
      'supplier:view',
      'supplier:create',
      'supplier:update',
      'purchase:view',
      'purchase:create',
      'cost:view',
      'sales:view',
      'staff:view',
      'service-call:view',
      'service-call:process',
      // 财务不参与交班（canUseHandover=false），但保留 handover:view 只读审计查看
      'handover:view',
    ]);
    expect(permissions).toContain('inventory:update');
    expect(permissions).toContain('supplier:view');
    expect(permissions).toContain('supplier:create');
    expect(permissions).toContain('supplier:update');
    expect(permissions).toContain('purchase:view');
    expect(permissions).toContain('purchase:create');
    // 财务子账号成本只读：前端隐藏新增/删除入口，后端同步不授予写权限
    expect(permissions).not.toContain('cost:create');
    expect(permissions).not.toContain('cost:delete');
    expect(permissions).not.toContain('space:view');
    expect(permissions).not.toContain('handover:create');
    expect(permissions).not.toContain('handover:update');
    expect(permissions).not.toContain('operation-entry:view');
    // 财务不查看服务人员提成（明细/配置/导出均由 commission:view 把关）
    expect(permissions).not.toContain('commission:view');
    expect(permissions).not.toContain('commission:manage');
  });

  it('禁用交班时应从 cashier 权限中移除 handover:*', () => {
    const permissions = service.getEffectivePermissions(
      buildSubAccountMembership(StoreSubAccountRole.cashier, {
        canUseHandover: false,
      }),
    );

    expect(permissions).toEqual([
      'operation-entry:view',
      'operation-entry:create',
      'goods:view',
      'space:view',
      'member-card:view',
      'self-ordering:view',
      'scan-ordering:view',
      'scan-ordering:table-manage',
      'scan-ordering:order-process',
      'service-call:view',
      'service-call:process',
      'custody:view',
      'custody:create',
      'custody:pickup',
    ]);
    expect(permissions).toContain('goods:view');
    expect(permissions).not.toContain('handover:view');
    expect(permissions).not.toContain('handover:create');
    expect(permissions).not.toContain('handover:update');
  });

  it('resolveCurrentStoreIdByPermission 应优先使用当前登录 membership 的权限', () => {
    const storeId = service.resolveCurrentStoreIdByPermission(
      {
        currentMembership: buildSubAccountMembership(
          StoreSubAccountRole.finance,
        ),
      },
      'finance:view',
    );

    expect(storeId).toBe(18);
    expect(
      service.resolveCurrentStoreIdByPermission(
        {
          currentMembership: buildSubAccountMembership(
            StoreSubAccountRole.finance,
          ),
        },
        'marketing:view',
      ),
    ).toBeNull();
  });

  it('canAccessHome=false 时 resolveCurrentStoreIdByPermission 应回收权限并返回 null', () => {
    const membership = buildSubAccountMembership(StoreSubAccountRole.finance, {
      canAccessHome: false,
    });

    expect(
      service.resolveCurrentStoreIdByPermission(
        { currentMembership: membership },
        'finance:view',
      ),
    ).toBeNull();
  });

  it('canAccessHome=false 且 permissions 非空时 resolveCurrentStoreIdByPermission 仍应回收权限', () => {
    const membership = buildSubAccountMembership(StoreSubAccountRole.cashier, {
      canAccessHome: false,
      permissions: ['space:view', 'goods:view'],
    });

    expect(
      service.resolveCurrentStoreIdByPermission(
        { currentMembership: membership },
        'space:view',
      ),
    ).toBeNull();
    expect(
      service.resolveCurrentStoreIdByPermission(
        { currentMembership: membership },
        'goods:view',
      ),
    ).toBeNull();
  });

  it('buildMembershipContext 子账号 canAccessHome 为 null 时应默认 false', () => {
    const result = service.buildMembershipContext(
      {
        id: 1,
        storeId: 10,
        role: StaffRole.staff,
        permissions: [],
        isActive: true,
        linkedEmployeeId: null,
      },
      {
        id: 5,
        employeeId: null,
        role: StoreSubAccountRole.cashier,
        status: StoreSubAccountStatus.active,
        isAssigned: true,
        canAccessHome: null as unknown as boolean,
        canUseHandover: true,
      },
    );

    expect(result.canAccessHome).toBe(false);
    expect(result.permissions).toEqual([]);
  });

  it('buildMembershipContext 主账号 canAccessHome 应为 true', () => {
    const result = service.buildMembershipContext({
      id: 1,
      storeId: 10,
      role: StaffRole.owner,
      permissions: ['*'],
      isActive: true,
    });

    expect(result.canAccessHome).toBe(true);
  });

  it('主账号员工行命中子账号席位时保持 owner 身份，不被子账号权限集降级', () => {
    const result = service.buildMembershipContext(
      {
        id: 1,
        storeId: 10,
        role: StaffRole.owner,
        permissions: ['*'],
        isActive: true,
      },
      {
        id: 6,
        employeeId: 12,
        role: StoreSubAccountRole.finance,
        status: StoreSubAccountStatus.active,
        isAssigned: true,
        canAccessHome: true,
        canUseHandover: false,
      },
    );

    expect(result.subjectType).toBe('owner');
    expect(result.permissions).toContain('*');
    // 通配符展开后应命中 owner 专属的删除权限（子账号权限集没有该权限）
    expect(service.hasPermission(result.permissions, 'purchase:delete')).toBe(
      true,
    );
    expect(result.canAccessHome).toBe(true);
  });

  it('resolveCurrentStaffIdForStore 应返回当前 membership 的 staffId', () => {
    expect(
      service.resolveCurrentStaffIdForStore(
        {
          currentMembership: buildSubAccountMembership(
            StoreSubAccountRole.manager,
          ),
        },
        18,
      ),
    ).toBe(8);
    expect(
      service.resolveCurrentStaffIdForStore(
        {
          currentMembership: buildSubAccountMembership(
            StoreSubAccountRole.manager,
          ),
        },
        19,
      ),
    ).toBeNull();
  });
});
