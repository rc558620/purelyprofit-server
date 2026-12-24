// 非餐饮空间套餐校验/规范化/快照纯函数单测（金额：分；时长：分钟）
import { BadRequestException } from '@nestjs/common';
import type { MarketingProductSpacePackageInputDto } from './dto/marketing-product-space-package.dto';
import {
  assertSpacePackagePriceWithinOriginal,
  buildSpacePackageSnapshot,
  normalizeSpacePackageDto,
  toSpacePackageDrafts,
  type SpacePackageCommissionServiceRecord,
  type SpacePackageProductRecord,
  type SpacePackageStoreData,
} from './marketing-space-package.validator';

const buildProduct = (
  overrides: Partial<SpacePackageProductRecord> = {},
): SpacePackageProductRecord => ({
  id: 11,
  storeId: 1,
  name: '嘉士伯',
  unit: '瓶',
  category: '啤酒',
  image: 'https://cdn.example.com/carlsberg.jpg',
  price: 1200,
  costPrice: 600,
  isActive: true,
  deletedAt: null,
  ...overrides,
  specGroups: overrides.specGroups ?? [],
});

const buildStoreData = (
  overrides: Partial<SpacePackageStoreData> = {},
): SpacePackageStoreData => ({
  products: new Map([[11, buildProduct()]]),
  commissionServices: new Map<number, SpacePackageCommissionServiceRecord>([
    [5, { id: 5, storeId: 1, name: '推拿', enabled: true, deletedAt: null }],
  ]),
  spaceTypes: new Map([
    [3, { id: 3, storeId: 1, name: '理疗床' }],
    [4, { id: 4, storeId: 1, name: '小包' }],
  ]),
  spaces: [
    { id: 101, storeId: 1, typeId: 3 },
    { id: 102, storeId: 1, typeId: 4 },
  ],
  ...overrides,
});

const buildDto = (
  overrides: Partial<MarketingProductSpacePackageInputDto> = {},
): MarketingProductSpacePackageInputDto => ({
  spacePolicy: 'waived',
  referenceSpacePrice: 100,
  applicableSpaceTypeIds: [4],
  usageNotes: '仅限小包/中包',
  lines: [
    {
      kind: 'goods',
      productId: 11,
      quantity: 10,
    },
    {
      kind: 'goods',
      productId: 11,
      quantity: 10,
    },
  ],
  ...overrides,
});

describe('marketing-space-package 规范化与快照', () => {
  it('同商品合并行数量、按门店商品生成快照并计算参考原价', () => {
    const dto = buildDto();
    const { policy, lines } = normalizeSpacePackageDto(dto);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({
      kind: 'goods',
      productId: 11,
      quantityPerPack: 20,
    });
    const snapshot = buildSpacePackageSnapshot({
      storeId: 1,
      policy,
      lines,
      store: buildStoreData(),
      requireActiveProducts: true,
    });
    expect(snapshot.spacePolicy).toBe('waived');
    expect(snapshot.referenceSpacePriceFen).toBe(10000);
    expect(snapshot.originalAmountFen).toBe(20 * 1200 + 10000);
    expect(snapshot.lines[0]).toMatchObject({
      productNameSnapshot: '嘉士伯',
      unitSnapshot: '瓶',
      categoryNameSnapshot: '啤酒',
      quantityPerPack: 20,
      unitPriceFen: 1200,
      unitCostFen: 600,
      lineAmountFen: 24000,
    });
    expect(snapshot.applicableSpaceTypes).toEqual([
      { spaceTypeId: 4, spaceTypeNameSnapshot: '小包' },
    ]);
  });

  it('服务行按商家参考价与提成配置名称生快照，不收空间费时清空空间参考原价', () => {
    const dto = buildDto({
      spacePolicy: 'no_fee',
      referenceSpacePrice: 99,
      hourlyRate: 60,
      includedMinutes: 30,
      lines: [
        {
          kind: 'service',
          name: '推拿',
          unit: '次',
          quantity: 2,
          referencePrice: 68,
          serviceMinutes: 30,
          commissionServiceId: 5,
        },
      ],
    });
    const { policy, lines } = normalizeSpacePackageDto(dto);
    expect(policy.includedMinutes).toBeNull();
    expect(policy.hourlyRateFen).toBeNull();
    expect(policy.referenceSpacePriceFen).toBe(0);
    const snapshot = buildSpacePackageSnapshot({
      storeId: 1,
      policy,
      lines,
      store: buildStoreData(),
      requireActiveProducts: true,
    });
    expect(snapshot.originalAmountFen).toBe(13600);
    expect(snapshot.lines[0]).toMatchObject({
      kind: 'service',
      productNameSnapshot: '推拿',
      unitPriceFen: 6800,
      serviceMinutes: 30,
      commissionServiceId: 5,
      commissionServiceNameSnapshot: '推拿',
      lineAmountFen: 13600,
    });
  });

  it('关联已停用的提成服务时拒绝保存，已启用服务可正常生成名称快照', () => {
    const dto = buildDto({
      lines: [
        {
          kind: 'service',
          name: '推拿',
          quantity: 1,
          referencePrice: 68,
          commissionServiceId: 5,
        },
      ],
    });
    const { policy, lines } = normalizeSpacePackageDto(dto);
    const disabledStore = buildStoreData({
      commissionServices: new Map<number, SpacePackageCommissionServiceRecord>([
        [
          5,
          { id: 5, storeId: 1, name: '推拿', enabled: false, deletedAt: null },
        ],
      ]),
    });
    expect(() =>
      buildSpacePackageSnapshot({
        storeId: 1,
        policy,
        lines,
        store: disabledStore,
        requireActiveProducts: true,
      }),
    ).toThrow('关联的提成服务配置不存在、已停用或已删除，请重新选择');

    const existingSnapshot = buildSpacePackageSnapshot({
      storeId: 1,
      policy,
      lines,
      store: disabledStore,
      requireActiveProducts: true,
      allowInactiveCommissionServices: true,
    });
    expect(existingSnapshot.lines[0]).toMatchObject({
      commissionServiceId: 5,
      commissionServiceNameSnapshot: '推拿',
    });

    const enabledStore = buildStoreData();
    const snapshot = buildSpacePackageSnapshot({
      storeId: 1,
      policy,
      lines,
      store: enabledStore,
      requireActiveProducts: true,
    });
    expect(snapshot.lines[0]).toMatchObject({
      commissionServiceId: 5,
      commissionServiceNameSnapshot: '推拿',
    });
  });

  it('软删除的提成服务新配置拒绝保存，已有快照复检允许保留关联', () => {
    const dto = buildDto({
      lines: [
        {
          kind: 'service',
          name: '推拿',
          quantity: 1,
          referencePrice: 68,
          commissionServiceId: 5,
        },
      ],
    });
    const { policy, lines } = normalizeSpacePackageDto(dto);
    const deletedStore = buildStoreData({
      commissionServices: new Map<number, SpacePackageCommissionServiceRecord>([
        [
          5,
          {
            id: 5,
            storeId: 1,
            name: '推拿',
            enabled: false,
            deletedAt: new Date('2026-12-20T00:00:00.000Z'),
          },
        ],
      ]),
    });
    expect(() =>
      buildSpacePackageSnapshot({
        storeId: 1,
        policy,
        lines,
        store: deletedStore,
        requireActiveProducts: true,
      }),
    ).toThrow('关联的提成服务配置不存在、已停用或已删除，请重新选择');

    const existingSnapshot = buildSpacePackageSnapshot({
      storeId: 1,
      policy,
      lines,
      store: deletedStore,
      requireActiveProducts: true,
      allowInactiveCommissionServices: true,
    });
    expect(existingSnapshot.lines[0]).toMatchObject({
      commissionServiceId: 5,
      commissionServiceNameSnapshot: '推拿',
    });
  });

  it('含时规则要求正整数分钟与正小时费率，另计规则清空包含分钟与参考原价', () => {
    expect(() =>
      normalizeSpacePackageDto(buildDto({ spacePolicy: 'included_minutes' })),
    ).toThrow('含时规则必须填写包含分钟数');
    expect(() =>
      normalizeSpacePackageDto(
        buildDto({
          spacePolicy: 'included_minutes',
          includedMinutes: 180,
        }),
      ),
    ).toThrow('含时规则必须填写超时小时费率');
    expect(() =>
      normalizeSpacePackageDto(
        buildDto({ spacePolicy: 'separately_timed', hourlyRate: 60 }),
      ),
    ).not.toThrow();
    const normalized = normalizeSpacePackageDto(
      buildDto({
        spacePolicy: 'separately_timed',
        hourlyRate: 60,
        includedMinutes: 180,
      }),
    );
    expect(normalized.policy).toMatchObject({
      spacePolicy: 'separately_timed',
      hourlyRateFen: 6000,
      includedMinutes: null,
      referenceSpacePriceFen: 0,
    });
    expect(normalized.policy.usageNotes).toBe('仅限小包/中包');
  });

  it('适用空间类型不存在或无可用空间时给出明确引导', () => {
    const dto = buildDto({ applicableSpaceTypeIds: [99] });
    const { policy, lines } = normalizeSpacePackageDto(dto);
    expect(() =>
      buildSpacePackageSnapshot({
        storeId: 1,
        policy,
        lines,
        store: buildStoreData(),
        requireActiveProducts: true,
      }),
    ).toThrow('适用空间类型包含不存在或不属于当前门店的类型');

    const noSpaceStore = buildStoreData({ spaces: [] });
    const ok = normalizeSpacePackageDto(
      buildDto({ applicableSpaceTypeIds: [] }),
    );
    expect(() =>
      buildSpacePackageSnapshot({
        storeId: 1,
        policy: ok.policy,
        lines: ok.lines,
        store: noSpaceStore,
        requireActiveProducts: true,
      }),
    ).toThrow('没有可用于「本次免空间费」套餐的空间');
  });

  it('商品停用或合并超上限时拒绝', () => {
    const inactiveStore = buildStoreData({
      products: new Map([[11, buildProduct({ isActive: false })]]),
    });
    const { policy, lines } = normalizeSpacePackageDto(buildDto());
    expect(() =>
      buildSpacePackageSnapshot({
        storeId: 1,
        policy,
        lines,
        store: inactiveStore,
        requireActiveProducts: true,
      }),
    ).toThrow('已停用');

    expect(() =>
      normalizeSpacePackageDto(
        buildDto({
          lines: [
            { kind: 'goods', productId: 11, quantity: 600 },
            { kind: 'goods', productId: 11, quantity: 400 },
          ],
        }),
      ),
    ).toThrow('合并后单行数量不能超过 999');
  });

  it('同一商品拆成多规格行时按商品 ID 汇总需求量校验可用库存', () => {
    const { policy, lines } = normalizeSpacePackageDto(
      buildDto({
        lines: [
          {
            kind: 'goods',
            productId: 11,
            quantity: 10,
            specOptionIds: [101],
          },
          {
            kind: 'goods',
            productId: 11,
            quantity: 10,
            specOptionIds: [102],
          },
        ],
      }),
    );
    const store = buildStoreData({
      products: new Map([
        [
          11,
          buildProduct({
            specGroups: [
              {
                id: 1,
                name: '份量',
                selectionType: 'single',
                minSelections: 1,
                maxSelections: 1,
                sortOrder: 0,
                isActive: true,
                options: [
                  {
                    id: 101,
                    name: '小份',
                    extraPrice: 0,
                    isDefault: true,
                    isActive: true,
                    sortOrder: 0,
                  },
                  {
                    id: 102,
                    name: '大份',
                    extraPrice: 0,
                    isDefault: false,
                    isActive: true,
                    sortOrder: 1,
                  },
                ],
              },
            ],
          }),
        ],
      ]),
      availableStock: new Map([[11, 19]]),
    });

    expect(() =>
      buildSpacePackageSnapshot({
        storeId: 1,
        policy,
        lines,
        store,
        requireActiveProducts: true,
      }),
    ).toThrow('套餐商品「嘉士伯」可用库存不足：需要 20，当前可用 19');

    store.availableStock?.set(11, 20);
    expect(() =>
      buildSpacePackageSnapshot({
        storeId: 1,
        policy,
        lines,
        store,
        requireActiveProducts: true,
      }),
    ).not.toThrow();
  });

  it('售价不得高于每份参考原价合计；快照还原草稿后可复检', () => {
    expect(() => assertSpacePackagePriceWithinOriginal(34001, 34000)).toThrow(
      '套餐售价不得高于每份参考原价合计',
    );
    expect(() =>
      assertSpacePackagePriceWithinOriginal(34000, 34000),
    ).not.toThrow();

    const { policy, lines } = normalizeSpacePackageDto(buildDto());
    const snapshot = buildSpacePackageSnapshot({
      storeId: 1,
      policy,
      lines,
      store: buildStoreData(),
      requireActiveProducts: true,
    });
    const drafts = toSpacePackageDrafts(snapshot);
    const rebuilt = buildSpacePackageSnapshot({
      storeId: 1,
      policy: drafts.policy,
      lines: drafts.lines,
      store: buildStoreData(),
      requireActiveProducts: true,
    });
    expect(rebuilt).toEqual(snapshot);
  });

  it('非法商品行/服务行组合直接报错', () => {
    expect(() =>
      normalizeSpacePackageDto(
        buildDto({
          lines: [
            {
              kind: 'goods',
              productId: 11,
              quantity: 1,
              name: '不应填写',
            },
          ],
        }),
      ),
    ).toThrow(BadRequestException);
    expect(() =>
      normalizeSpacePackageDto(
        buildDto({
          lines: [
            {
              kind: 'service',
              name: '推拿',
              quantity: 1,
            },
          ],
        }),
      ),
    ).toThrow('服务行必须填写参考单价');
    expect(() =>
      normalizeSpacePackageDto(buildDto({ spacePolicy: 'bogus' as never })),
    ).toThrow('空间费用规则不合法');
  });

  it('规格商品：区分同商品不同规格组合、选项顺序无关合并并按基础价+加价×每份数量计价', () => {
    const specProduct = buildProduct({
      id: 21,
      name: '精酿啤酒',
      price: 1000,
      costPrice: 400,
      specGroups: [
        {
          id: 1,
          name: '份量',
          selectionType: 'single',
          minSelections: 1,
          maxSelections: 1,
          sortOrder: 0,
          isActive: true,
          options: [
            {
              id: 101,
              name: '小份',
              extraPrice: 0,
              isDefault: true,
              isActive: true,
              sortOrder: 0,
            },
            {
              id: 102,
              name: '大份',
              extraPrice: 300,
              isDefault: false,
              isActive: true,
              sortOrder: 1,
            },
          ],
        },
      ],
    });
    const store = buildStoreData({
      products: new Map([[21, specProduct]]),
    });
    const dto = buildDto({
      spacePolicy: 'no_fee',
      referenceSpacePrice: undefined,
      applicableSpaceTypeIds: [],
      lines: [
        { kind: 'goods', productId: 21, specOptionIds: [101], quantity: 2 },
        { kind: 'goods', productId: 21, specOptionIds: [102], quantity: 1 },
      ],
    });
    const { policy, lines } = normalizeSpacePackageDto(dto);
    expect(lines).toHaveLength(2);
    const snapshot = buildSpacePackageSnapshot({
      storeId: 1,
      policy,
      lines,
      store,
      requireActiveProducts: true,
    });
    expect(snapshot.originalAmountFen).toBe(3300);
    expect(snapshot.lines).toHaveLength(2);
    expect(snapshot.lines[0]).toMatchObject({
      productId: 21,
      specSignature: '101',
      quantityPerPack: 2,
      basePriceFen: 1000,
      specExtraAmountFen: 0,
      unitPriceFen: 1000,
      lineAmountFen: 2000,
      specs: [
        {
          specOptionId: 101,
          specGroupNameSnapshot: '份量',
          specOptionNameSnapshot: '小份',
          extraPriceFen: 0,
          sortOrder: 0,
        },
      ],
    });
    expect(snapshot.lines[1]).toMatchObject({
      specSignature: '102',
      quantityPerPack: 1,
      basePriceFen: 1000,
      specExtraAmountFen: 300,
      unitPriceFen: 1300,
      lineAmountFen: 1300,
    });
    // 选项顺序不同但组合一致 → 合并数量
    const reversed = normalizeSpacePackageDto({
      ...dto,
      lines: [
        {
          kind: 'goods',
          productId: 21,
          specOptionIds: [102, 101],
          quantity: 1,
        },
        {
          kind: 'goods',
          productId: 21,
          specOptionIds: [101, 102],
          quantity: 1,
        },
      ],
    });
    expect(reversed.lines).toHaveLength(1);
    expect(reversed.lines[0].quantityPerPack).toBe(2);
    // 无规格与有规格行分行，不合并
    const mixed = normalizeSpacePackageDto({
      ...dto,
      lines: [
        { kind: 'goods', productId: 21, quantity: 1 },
        { kind: 'goods', productId: 21, specOptionIds: [101], quantity: 1 },
      ],
    });
    expect(mixed.lines).toHaveLength(2);

    // 回草稿重放保留规格组合，可用于上架复检
    const drafts = toSpacePackageDrafts(snapshot);
    expect(drafts.lines.map((line) => line.specOptionIds)).toEqual([
      [101],
      [102],
    ]);
  });

  it('规格校验：必选/单选/多选上限、停用组或选项拒绝且不静默换默认项', () => {
    const specProduct = buildProduct({
      id: 22,
      name: '咖啡',
      price: 2000,
      specGroups: [
        {
          id: 2,
          name: '温度',
          selectionType: 'single',
          minSelections: 1,
          maxSelections: 1,
          sortOrder: 0,
          isActive: true,
          options: [
            {
              id: 201,
              name: '热',
              extraPrice: 0,
              isDefault: true,
              isActive: true,
              sortOrder: 0,
            },
            {
              id: 202,
              name: '冰',
              extraPrice: 100,
              isDefault: false,
              isActive: true,
              sortOrder: 1,
            },
            {
              id: 203,
              name: '停用项',
              extraPrice: 0,
              isDefault: false,
              isActive: false,
              sortOrder: 2,
            },
          ],
        },
        {
          id: 3,
          name: '加料',
          selectionType: 'multiple',
          minSelections: 0,
          maxSelections: 1,
          sortOrder: 1,
          isActive: true,
          options: [
            {
              id: 301,
              name: '浓缩',
              extraPrice: 500,
              isDefault: false,
              isActive: true,
              sortOrder: 0,
            },
            {
              id: 302,
              name: '燕麦奶',
              extraPrice: 300,
              isDefault: false,
              isActive: true,
              sortOrder: 1,
            },
          ],
        },
      ],
    });
    const store = buildStoreData({ products: new Map([[22, specProduct]]) });
    const build = (specOptionIds?: number[]) => {
      const dto = buildDto({
        spacePolicy: 'no_fee',
        referenceSpacePrice: undefined,
        applicableSpaceTypeIds: [],
        lines: [
          {
            kind: 'goods',
            productId: 22,
            ...(specOptionIds ? { specOptionIds } : {}),
            quantity: 1,
          },
        ],
      });
      const { policy, lines } = normalizeSpacePackageDto(dto);
      return buildSpacePackageSnapshot({
        storeId: 1,
        policy,
        lines,
        store,
        requireActiveProducts: true,
      });
    };
    expect(() => build()).toThrow('至少选择 1 项');
    expect(() => build([201, 202])).toThrow('为单选，最多选择 1 项');
    expect(() => build([203])).toThrow('规格已更新或已停用');
    expect(() => build([201, 301, 302])).toThrow('最多选择 1 项');
    expect(() => build([202, 301])).not.toThrow();
    const priced = build([202, 301]);
    expect(priced.lines[0]).toMatchObject({
      basePriceFen: 2000,
      specExtraAmountFen: 600,
      unitPriceFen: 2600,
      lineAmountFen: 2600,
      specSignature: '202,301',
    });
  });
});
