// 扫码点餐规格增量同步：按稳定 ID 原地更新，避免物理重建导致历史订单引用的选项 ID 漂移
import { Money } from '../../../shared/money.utils';
import type {
  ProductSpecGroupDto,
  ProductSpecOptionDto,
} from './dto/product.dto';
import { hasSameProductSpecifications } from './products-scan-ordering-spec.shared';
import {
  createGhostMenuProduct,
  findMenuProduct,
  type ScanOrderingDbClient,
} from './products-scan-ordering-host';

/** 已落库规格选项（读侧投影） */
interface CurrentSpecOption {
  id: number;
  name: string;
  extraPrice: number;
  isDefault: boolean;
  isActive: boolean;
  sortOrder: number;
}

/** 已落库规格组（读侧投影，供内容比对与 ID 命中） */
interface CurrentSpecGroup {
  id: number;
  name: string;
  selectionType: string;
  minSelections: number;
  maxSelections: number | null;
  sortOrder: number;
  options: CurrentSpecOption[];
}

/** 一次规格同步的共享写入上下文（命中集合在写入过程中累积） */
interface SpecSyncContext {
  client: ScanOrderingDbClient;
  /** 同步前的已落库规格，用于按稳定 ID 命中 */
  currentGroups: CurrentSpecGroup[];
  /** 本次已被入参命中的规格组 ID */
  matchedGroupIds: Set<number>;
  /** 本次已被入参命中的规格选项 ID（含新建选项） */
  matchedOptionIds: Set<number>;
}

/**
 * 规格增量同步（事务内执行）：按稳定 ID 更新，不再「全删全建」。
 *
 * 选项 ID 会被历史订单的 `scan_order_item_specs.spec_option_id` 引用（该表无外键），
 * 物理重建后 ID 漂移，退款/释放预留按旧 ID 恢复库存时会静默丢量。因此：
 * - 入参带 id 且属于当前菜单商品 → 原地更新，ID、库存、预留量保持不变；
 * - 入参未带 id → 新建选项（旧前端 / 新增选项）；
 * - 现有选项不在入参中 → 无历史引用时删除，有引用时停用并取消默认；
 * - 现有规格组未被入参命中 → 组内仍有保留选项时停用，否则删除。
 *
 * 返回规格是否真的被重建，供调用方决定要不要重查商品。
 */
export const syncSpecificationsWithClient = async (
  client: ScanOrderingDbClient,
  storeId: number,
  productId: number,
  groups: ProductSpecGroupDto[],
  prefetchedMenuProduct?: { id: number } | null,
): Promise<boolean> => {
  const existingMenuProduct =
    prefetchedMenuProduct !== undefined
      ? prefetchedMenuProduct
      : await findMenuProduct(client, storeId, productId);
  // 空规格短路：全业态放开规格配置后，未配置规格的商品（含每次编辑保存）不得
  // 凭空生成幽灵宿主，否则非餐饮门店每次编辑商品都会静默多出一条菜单商品记录。
  if (groups.length === 0 && !existingMenuProduct) return false;
  const menuProduct =
    existingMenuProduct ??
    (await createGhostMenuProduct(client, storeId, productId));
  const currentGroups = await loadCurrentGroups(client, menuProduct.id);
  // 无变更则不写库：内容完全一致时直接跳过，避免无谓的 updatedAt/version 抖动。
  if (hasSameProductSpecifications(currentGroups, groups)) return false;

  await applySpecifications(client, menuProduct.id, currentGroups, groups);
  return true;
};

/** 读取菜单商品当前的规格组与选项（排序口径与内容比对保持一致） */
const loadCurrentGroups = async (
  client: ScanOrderingDbClient,
  menuProductId: number,
): Promise<CurrentSpecGroup[]> => {
  const rows = await client.scanOrderingSpecGroup.findMany({
    where: { menuProductId },
    orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }],
    select: {
      id: true,
      name: true,
      selectionType: true,
      minSelections: true,
      maxSelections: true,
      sortOrder: true,
      options: {
        orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }],
        select: {
          id: true,
          name: true,
          extraPrice: true,
          isDefault: true,
          isActive: true,
          sortOrder: true,
        },
      },
    },
  });
  return rows;
};

/** 按「先更新命中、再新建、最后清理未命中」三步落地规格差异 */
const applySpecifications = async (
  client: ScanOrderingDbClient,
  menuProductId: number,
  currentGroups: CurrentSpecGroup[],
  groups: ProductSpecGroupDto[],
): Promise<void> => {
  const ctx: SpecSyncContext = {
    client,
    currentGroups,
    matchedGroupIds: new Set<number>(),
    matchedOptionIds: new Set<number>(),
  };
  const sortedGroups = [...groups].sort(
    (left, right) => left.sort - right.sort,
  );

  for (const group of sortedGroups) {
    const { groupId, matchedGroup } = await syncGroup(
      ctx,
      menuProductId,
      group,
    );
    await syncGroupOptions(ctx, groupId, matchedGroup, group.options);
  }

  const keptOptionIds = await pruneOrphanOptions(ctx);
  await pruneOrphanGroups(ctx, keptOptionIds);
};

/** 更新命中的规格组或新建一条，返回组 ID 与命中的旧组（供选项层复用） */
const syncGroup = async (
  ctx: SpecSyncContext,
  menuProductId: number,
  group: ProductSpecGroupDto,
): Promise<{ groupId: number; matchedGroup?: CurrentSpecGroup }> => {
  // 显式 id 只认 id：旧前端不传 id 时才按位置兜底，
  // 避免「id 已失效」时把内容写到不相关的规格组上。
  const matchedGroup = group.id
    ? ctx.currentGroups.find(
        (item) =>
          String(item.id) === group.id && !ctx.matchedGroupIds.has(item.id),
      )
    : ctx.currentGroups.find((item) => !ctx.matchedGroupIds.has(item.id));

  const groupData = {
    name: group.name.trim(),
    selectionType:
      group.selectMode === 'multi'
        ? ('multiple' as const)
        : ('single' as const),
    minSelections: group.minSelect,
    // null 表示不限选，直接保留；不要回退为选项数量，否则“多选不限”会被误限。
    maxSelections: group.maxSelect,
    sortOrder: group.sort,
  };

  if (!matchedGroup) {
    const created = await ctx.client.scanOrderingSpecGroup.create({
      data: { menuProductId, ...groupData, isActive: true },
      select: { id: true },
    });
    return { groupId: created.id };
  }

  ctx.matchedGroupIds.add(matchedGroup.id);
  await ctx.client.scanOrderingSpecGroup.update({
    where: { id: matchedGroup.id },
    // 曾因在途引用被停用的组，重新提交后恢复启用
    data: { ...groupData, isActive: true },
  });
  return { groupId: matchedGroup.id, matchedGroup };
};

/** 组内选项：命中则原地更新（保留库存/预留），否则新建 */
const syncGroupOptions = async (
  ctx: SpecSyncContext,
  groupId: number,
  matchedGroup: CurrentSpecGroup | undefined,
  options: ProductSpecOptionDto[],
): Promise<void> => {
  for (const [optionIndex, option] of options.entries()) {
    const optionData = {
      name: option.name.trim(),
      extraPrice: Money.fromInputYuan(option.priceDelta).toDbCents(),
      sortOrder: optionIndex,
      isDefault: option.isDefault,
      isActive: option.isActive,
    };
    const matchedOption =
      matchedGroup && option.id
        ? matchedGroup.options.find(
            (item) =>
              String(item.id) === option.id &&
              !ctx.matchedOptionIds.has(item.id),
          )
        : undefined;

    if (matchedOption) {
      ctx.matchedOptionIds.add(matchedOption.id);
      await ctx.client.scanOrderingSpecOption.update({
        where: { id: matchedOption.id },
        // 只更新展示与价格字段：stockQuantity / reservedQuantity 原样保留
        data: { ...optionData, groupId },
      });
      continue;
    }

    const created = await ctx.client.scanOrderingSpecOption.create({
      data: { groupId, ...optionData },
      select: { id: true },
    });
    ctx.matchedOptionIds.add(created.id);
  }
};

/** 清理未命中的旧选项：有历史引用则停用，无引用则物理删除；返回仍保留的选项 ID */
const pruneOrphanOptions = async (
  ctx: SpecSyncContext,
): Promise<Set<number>> => {
  const orphanOptions = ctx.currentGroups
    .flatMap((group) => group.options)
    .filter((option) => !ctx.matchedOptionIds.has(option.id));
  const referencedOptionIds = await findReferencedOptionIds(
    ctx.client,
    orphanOptions.map((option) => option.id),
  );
  const keptOptionIds = new Set<number>();

  for (const option of orphanOptions) {
    if (referencedOptionIds.has(option.id)) {
      keptOptionIds.add(option.id);
      await ctx.client.scanOrderingSpecOption.update({
        where: { id: option.id },
        // 历史订单仍引用：停用而不是物理删除，保留 ID 供退款/释放预留回溯
        data: { isActive: false, isDefault: false },
      });
      continue;
    }
    await ctx.client.scanOrderingSpecOption.delete({
      where: { id: option.id },
    });
  }

  return keptOptionIds;
};

/** 清理未命中的旧规格组：组内仍有保留选项时停用，否则删除 */
const pruneOrphanGroups = async (
  ctx: SpecSyncContext,
  keptOptionIds: Set<number>,
): Promise<void> => {
  for (const group of ctx.currentGroups) {
    if (ctx.matchedGroupIds.has(group.id)) continue;
    const hasKeptOption = group.options.some((option) =>
      keptOptionIds.has(option.id),
    );
    if (hasKeptOption) {
      await ctx.client.scanOrderingSpecGroup.update({
        where: { id: group.id },
        data: { isActive: false },
      });
      continue;
    }
    await ctx.client.scanOrderingSpecGroup.delete({ where: { id: group.id } });
  }
};

/** 查历史订单、套餐模板、未履约/历史券快照是否仍引用这些选项（部分表无外键，必须主动比对） */
const findReferencedOptionIds = async (
  client: ScanOrderingDbClient,
  optionIds: number[],
): Promise<Set<number>> => {
  if (optionIds.length === 0) return new Set<number>();
  const [orderRows, templateRows, voucherSnapshotRows] = await Promise.all([
    client.scanOrderItemSpec.findMany({
      where: { specOptionId: { in: optionIds } },
      select: { specOptionId: true },
      distinct: ['specOptionId'],
    }),
    client.marketingProductPackageItemSpec.findMany({
      where: { specOptionId: { in: optionIds } },
      select: { specOptionId: true },
      distinct: ['specOptionId'],
    }),
    client.clubVoucherOrderPackageItemSpec.findMany({
      where: { specOptionId: { in: optionIds } },
      select: { specOptionId: true },
      distinct: ['specOptionId'],
    }),
  ]);
  return new Set(
    [...orderRows, ...templateRows, ...voucherSnapshotRows].map(
      (row) => row.specOptionId,
    ),
  );
};
