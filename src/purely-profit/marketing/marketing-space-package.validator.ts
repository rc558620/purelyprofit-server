// 非餐饮空间套餐校验/规范化纯函数（无数据库副作用）：
// 规范化入参（同商品/同服务配置合并）、按门店数据生成不可变快照、规则字段清理与参考原价计算
import { createHash } from 'node:crypto';
import { BadRequestException } from '@nestjs/common';
import { Money } from '../../shared/money.utils';
import type { MarketingProductSpacePackageInputDto } from './dto/marketing-product-space-package.dto';
import {
  MARKETING_SPACE_PACKAGE_MAX_INCLUDED_MINUTES,
  MARKETING_SPACE_PACKAGE_MAX_LINES,
  MARKETING_SPACE_PACKAGE_MAX_QUANTITY,
  MARKETING_SPACE_PACKAGE_MAX_SERVICE_MINUTES,
  MARKETING_SPACE_PACKAGE_MAX_SPEC_OPTIONS,
  MARKETING_SPACE_PACKAGE_SERVICE_NAME_MAX_LENGTH,
  MARKETING_SPACE_PACKAGE_USAGE_NOTES_MAX_LENGTH,
  SPACE_PACKAGE_POLICY_LABELS,
  SPACE_PACKAGE_YUAN_PATTERN,
  isSpacePackagePolicyValue,
  type SpacePackageLineKindValue,
  type SpacePackagePolicyValue,
} from './marketing-space-package.constants';

/** 商品规格选项读侧最小结构 */
export interface SpacePackageSpecOptionRecord {
  id: number;
  name: string;
  extraPrice: number;
  isDefault: boolean;
  isActive: boolean;
  sortOrder: number;
}

/** 商品规格组读侧最小结构（来自未删除的扫码菜单规格宿主，宿主要求 isActive=false 仍可承载规格） */
export interface SpacePackageSpecGroupRecord {
  id: number;
  name: string;
  selectionType: 'single' | 'multiple';
  minSelections: number;
  maxSelections: number | null;
  sortOrder: number;
  isActive: boolean;
  options: SpacePackageSpecOptionRecord[];
}

/** 门店商品读侧最小结构 */
export interface SpacePackageProductRecord {
  id: number;
  storeId: number;
  name: string;
  unit: string;
  category: string;
  image: string | null;
  price: number;
  costPrice: number | null;
  isActive: boolean;
  deletedAt: Date | null;
  /** 规格组（取未删除规格宿主；无规格为空数组） */
  specGroups: SpacePackageSpecGroupRecord[];
}

/** 提成服务配置读侧最小结构 */
export interface SpacePackageCommissionServiceRecord {
  id: number;
  storeId: number;
  name: string;
  enabled: boolean;
  deletedAt: Date | null;
}

/** 空间类型读侧最小结构 */
export interface SpacePackageSpaceTypeRecord {
  id: number;
  storeId: number;
  name: string;
}

/** 空间读侧最小结构（仅未删除空间） */
export interface SpacePackageSpaceRecord {
  id: number;
  storeId: number;
  typeId: number;
}

/** 构建快照所需的门店数据集合 */
export interface SpacePackageStoreData {
  products: Map<number, SpacePackageProductRecord>;
  commissionServices: Map<number, SpacePackageCommissionServiceRecord>;
  spaceTypes: Map<number, SpacePackageSpaceTypeRecord>;
  spaces: SpacePackageSpaceRecord[];
}

/** 规范化后的空间规则草稿（金额：分） */
export interface SpacePackagePolicyDraft {
  spacePolicy: SpacePackagePolicyValue;
  includedMinutes: number | null;
  hourlyRateFen: number | null;
  referenceSpacePriceFen: number;
  usageNotes: string | null;
  applicableSpaceTypeIds: number[];
}

/** 规范化后的套餐行草稿（合并后；金额：分） */
/** 规范化后的套餐规格快照 */
export interface NormalizedSpacePackageLineSpecSnapshot {
  specOptionId: number;
  specGroupNameSnapshot: string | null;
  specOptionNameSnapshot: string;
  extraPriceFen: number;
  sortOrder: number;
}

export interface SpacePackageLineDraft {
  kind: SpacePackageLineKindValue;
  productId: number | null;
  serviceName: string | null;
  serviceUnit: string | null;
  /** 实物行规格选项 ID（已升序去重；服务行为空数组） */
  specOptionIds: number[];
  quantityPerPack: number;
  referencePriceFen: number | null;
  serviceMinutes: number | null;
  commissionServiceId: number | null;
  firstIndex: number;
}

/** 写入模板版本的空间套餐行快照 */
export interface NormalizedSpacePackageLineSnapshot {
  kind: SpacePackageLineKindValue;
  /** 规范化唯一键：同版本内唯一（goods:{productId}:{specSignature} / goods:{productId} / service:{sha256}） */
  lineKey: string;
  productId: number | null;
  productNameSnapshot: string;
  unitSnapshot: string | null;
  categoryNameSnapshot: string | null;
  imageUrlSnapshot: string | null;
  /** 规格签名（规格选项 ID 升序逗号拼接；无规格为空串） */
  specSignature: string;
  quantityPerPack: number;
  /** 基础单价快照（分；商品基础售价 / 服务参考单价） */
  basePriceFen: number;
  /** 规格加价合计快照（分；无规格为 0） */
  specExtraAmountFen: number;
  unitPriceFen: number;
  unitCostFen: number | null;
  serviceMinutes: number | null;
  commissionServiceId: number | null;
  commissionServiceNameSnapshot: string | null;
  lineAmountFen: number;
  sortOrder: number;
  specs: NormalizedSpacePackageLineSpecSnapshot[];
}

/** 写入模板版本的空间套餐快照 */
export interface NormalizedSpacePackageSnapshot {
  spacePolicy: SpacePackagePolicyValue;
  includedMinutes: number | null;
  hourlyRateFen: number | null;
  referenceSpacePriceFen: number;
  usageNotes: string | null;
  applicableSpaceTypes: Array<{
    spaceTypeId: number;
    spaceTypeNameSnapshot: string;
  }>;
  lines: NormalizedSpacePackageLineSnapshot[];
  originalAmountFen: number;
}

const assertYuanAmount = (
  value: number,
  label: string,
  options?: { allowZero?: boolean },
): number => {
  if (
    !Number.isFinite(value) ||
    !SPACE_PACKAGE_YUAN_PATTERN.test(String(value))
  ) {
    throw new BadRequestException(`${label}最多支持两位小数`);
  }
  const fen = Money.fromInputYuan(value).toDbCents();
  if (options?.allowZero ? fen < 0 : fen <= 0) {
    throw new BadRequestException(
      options?.allowZero ? `${label}不能小于 0` : `${label}必须大于 0`,
    );
  }
  return fen;
};

const assertPositiveInt = (
  value: number,
  label: string,
  max: number,
): number => {
  if (!Number.isInteger(value) || value < 1 || value > max) {
    throw new BadRequestException(`${label}必须是 1 到 ${max} 之间的整数`);
  }
  return value;
};

/** 规范化规格选项 ID：非负整数升序去重，最多 20 个（空数组表示无规格） */
const normalizeSpecOptionIds = (
  rawIds: ReadonlyArray<number> | undefined | null,
): number[] => {
  const ids = rawIds ?? [];
  if (ids.length > MARKETING_SPACE_PACKAGE_MAX_SPEC_OPTIONS) {
    throw new BadRequestException(
      `单行套餐规格选项最多 ${MARKETING_SPACE_PACKAGE_MAX_SPEC_OPTIONS} 个`,
    );
  }
  const normalized = ids.map((id) => Number(id));
  for (const id of normalized) {
    if (!Number.isInteger(id) || id < 1) {
      throw new BadRequestException('套餐规格选项 ID 不合法');
    }
  }
  return Array.from(new Set(normalized)).sort((left, right) => left - right);
};

/** 规范化单行入参（未合并前的校验） */
const normalizeLineDto = (
  dto: MarketingProductSpacePackageInputDto['lines'][number],
  index: number,
): SpacePackageLineDraft => {
  const kind = dto.kind;
  const quantityPerPack = assertPositiveInt(
    Number(dto.quantity),
    kind === 'goods' ? '商品数量' : '服务次数',
    MARKETING_SPACE_PACKAGE_MAX_QUANTITY,
  );
  const sortOrder = dto.sortOrder ?? index;
  if (!Number.isInteger(sortOrder) || sortOrder < 0) {
    throw new BadRequestException('排序值必须是不小于 0 的整数');
  }
  if (kind === 'goods') {
    return normalizeGoodsLine(dto, quantityPerPack, index);
  }
  if (kind === 'service') {
    return normalizeServiceLine(dto, quantityPerPack, index);
  }
  throw new BadRequestException('套餐行类型不合法');
};

const normalizeGoodsLine = (
  dto: MarketingProductSpacePackageInputDto['lines'][number],
  quantityPerPack: number,
  firstIndex: number,
): SpacePackageLineDraft => {
  const productId = Number(dto.productId);
  if (!Number.isInteger(productId) || productId < 1) {
    throw new BadRequestException('实物商品行必须选择本店商品');
  }
  const hasServiceOnlyField =
    (typeof dto.name === 'string' && dto.name.trim().length > 0) ||
    dto.referencePrice !== undefined ||
    dto.serviceMinutes !== undefined ||
    dto.commissionServiceId !== undefined;
  if (hasServiceOnlyField) {
    throw new BadRequestException(
      '实物商品行不能填写服务名称、参考价或提成关联',
    );
  }
  return {
    kind: 'goods',
    productId,
    serviceName: null,
    serviceUnit: null,
    specOptionIds: normalizeSpecOptionIds(dto.specOptionIds),
    quantityPerPack,
    referencePriceFen: null,
    serviceMinutes: null,
    commissionServiceId: null,
    firstIndex,
  };
};

const normalizeServiceLine = (
  dto: MarketingProductSpacePackageInputDto['lines'][number],
  quantityPerPack: number,
  firstIndex: number,
): SpacePackageLineDraft => {
  if (dto.productId !== undefined && dto.productId !== null) {
    throw new BadRequestException('服务行不能填写商品 ID');
  }
  if (Array.isArray(dto.specOptionIds) && dto.specOptionIds.length > 0) {
    throw new BadRequestException('服务行不能填写商品规格');
  }
  const name = dto.name?.trim() ?? '';
  if (!name) {
    throw new BadRequestException('服务行必须填写服务名称');
  }
  if (name.length > MARKETING_SPACE_PACKAGE_SERVICE_NAME_MAX_LENGTH) {
    throw new BadRequestException(
      `服务名称最长 ${MARKETING_SPACE_PACKAGE_SERVICE_NAME_MAX_LENGTH} 个字符`,
    );
  }
  if (dto.referencePrice === undefined || dto.referencePrice === null) {
    throw new BadRequestException('服务行必须填写参考单价');
  }
  const referencePriceFen = assertYuanAmount(
    dto.referencePrice,
    '服务参考单价',
  );
  const serviceMinutes =
    dto.serviceMinutes !== undefined && dto.serviceMinutes !== null
      ? assertPositiveInt(
          Number(dto.serviceMinutes),
          '服务参考时长',
          MARKETING_SPACE_PACKAGE_MAX_SERVICE_MINUTES,
        )
      : null;
  const commissionServiceId =
    dto.commissionServiceId !== undefined && dto.commissionServiceId !== null
      ? assertPositiveInt(
          Number(dto.commissionServiceId),
          '提成服务 ID',
          2147483647,
        )
      : null;
  const unit = dto.unit?.trim();
  if (unit && unit.length > 20) {
    throw new BadRequestException('服务单位最长 20 个字符');
  }
  return {
    kind: 'service',
    productId: null,
    serviceName: name,
    serviceUnit: unit ? unit : null,
    specOptionIds: [],
    quantityPerPack,
    referencePriceFen,
    serviceMinutes,
    commissionServiceId,
    firstIndex,
  };
};

/** 同商品（goods）或同服务配置（service）合并为一行，数量累加且不超过上限 */
export const mergeSpacePackageLineDrafts = (
  drafts: SpacePackageLineDraft[],
): SpacePackageLineDraft[] => {
  const merged = new Map<string, SpacePackageLineDraft>();
  for (const draft of drafts) {
    const key =
      draft.kind === 'goods'
        ? ['goods', draft.productId ?? '', draft.specOptionIds.join(',')].join(
            ':',
          )
        : [
            'service',
            draft.serviceName ?? '',
            draft.serviceUnit ?? '',
            draft.referencePriceFen ?? '',
            draft.serviceMinutes ?? '',
            draft.commissionServiceId ?? '',
          ].join('|');
    const existing = merged.get(key);
    if (!existing) {
      merged.set(key, { ...draft });
      continue;
    }
    const nextQuantity = existing.quantityPerPack + draft.quantityPerPack;
    if (nextQuantity > MARKETING_SPACE_PACKAGE_MAX_QUANTITY) {
      throw new BadRequestException(
        `合并后单行数量不能超过 ${MARKETING_SPACE_PACKAGE_MAX_QUANTITY}`,
      );
    }
    existing.quantityPerPack = nextQuantity;
  }
  return Array.from(merged.values()).sort(
    (left, right) => left.firstIndex - right.firstIndex,
  );
};

/** 规范化空间规则：清理与选定规则无关的字段 */
export const normalizeSpacePackagePolicy = (
  dto: MarketingProductSpacePackageInputDto,
): SpacePackagePolicyDraft => {
  if (!isSpacePackagePolicyValue(dto.spacePolicy)) {
    throw new BadRequestException('空间费用规则不合法');
  }
  const policy = dto.spacePolicy;
  const hourlyRateFen =
    dto.hourlyRate !== undefined && dto.hourlyRate !== null
      ? assertYuanAmount(dto.hourlyRate, '小时费率')
      : null;
  let includedMinutes: number | null = null;
  if (dto.includedMinutes !== undefined && dto.includedMinutes !== null) {
    includedMinutes = assertPositiveInt(
      Number(dto.includedMinutes),
      '包含时长',
      MARKETING_SPACE_PACKAGE_MAX_INCLUDED_MINUTES,
    );
  }
  const referenceSpacePriceFen =
    dto.referenceSpacePrice !== undefined && dto.referenceSpacePrice !== null
      ? assertYuanAmount(dto.referenceSpacePrice, '空间参考原价', {
          allowZero: true,
        })
      : 0;
  const usageNotes = dto.usageNotes?.trim() ?? '';
  if (usageNotes.length > MARKETING_SPACE_PACKAGE_USAGE_NOTES_MAX_LENGTH) {
    throw new BadRequestException(
      `使用说明最长 ${MARKETING_SPACE_PACKAGE_USAGE_NOTES_MAX_LENGTH} 个字符`,
    );
  }
  const applicableSpaceTypeIds = Array.from(
    new Set((dto.applicableSpaceTypeIds ?? []).map((id) => Number(id))),
  );
  for (const id of applicableSpaceTypeIds) {
    if (!Number.isInteger(id) || id < 1) {
      throw new BadRequestException('适用空间类型 ID 不合法');
    }
  }
  return applyPolicyConstraints(policy, {
    includedMinutes,
    hourlyRateFen,
    referenceSpacePriceFen,
    usageNotes: usageNotes ? usageNotes : null,
    applicableSpaceTypeIds,
  });
};

const applyPolicyConstraints = (
  policy: SpacePackagePolicyValue,
  base: Omit<SpacePackagePolicyDraft, 'spacePolicy'>,
): SpacePackagePolicyDraft => {
  if (policy === 'no_fee') {
    return {
      spacePolicy: policy,
      includedMinutes: null,
      hourlyRateFen: null,
      referenceSpacePriceFen: 0,
      usageNotes: base.usageNotes,
      applicableSpaceTypeIds: base.applicableSpaceTypeIds,
    };
  }
  if (policy === 'waived') {
    return {
      spacePolicy: policy,
      includedMinutes: null,
      hourlyRateFen: null,
      referenceSpacePriceFen: base.referenceSpacePriceFen,
      usageNotes: base.usageNotes,
      applicableSpaceTypeIds: base.applicableSpaceTypeIds,
    };
  }
  if (policy === 'included_minutes') {
    if (base.includedMinutes === null) {
      throw new BadRequestException('含时规则必须填写包含分钟数');
    }
    if (base.hourlyRateFen === null) {
      throw new BadRequestException('含时规则必须填写超时小时费率');
    }
    return {
      spacePolicy: policy,
      includedMinutes: base.includedMinutes,
      hourlyRateFen: base.hourlyRateFen,
      referenceSpacePriceFen: base.referenceSpacePriceFen,
      usageNotes: base.usageNotes,
      applicableSpaceTypeIds: base.applicableSpaceTypeIds,
    };
  }
  if (base.hourlyRateFen === null) {
    throw new BadRequestException('空间费另计规则必须填写小时费率');
  }
  return {
    spacePolicy: policy,
    includedMinutes: null,
    hourlyRateFen: base.hourlyRateFen,
    referenceSpacePriceFen: 0,
    usageNotes: base.usageNotes,
    applicableSpaceTypeIds: base.applicableSpaceTypeIds,
  };
};

/** 规范化入参：校验 + 合并 + 规则清理，产出可构建快照的草稿 */
export const normalizeSpacePackageDto = (
  dto: MarketingProductSpacePackageInputDto,
): { policy: SpacePackagePolicyDraft; lines: SpacePackageLineDraft[] } => {
  const rawLines = dto.lines ?? [];
  if (rawLines.length === 0) {
    throw new BadRequestException('套餐内容至少需要 1 行商品或服务');
  }
  if (rawLines.length > MARKETING_SPACE_PACKAGE_MAX_LINES) {
    throw new BadRequestException(
      `套餐内容最多 ${MARKETING_SPACE_PACKAGE_MAX_LINES} 行`,
    );
  }
  const drafts = rawLines.map((line, index) => normalizeLineDto(line, index));
  const lines = mergeSpacePackageLineDrafts(drafts);
  const policy = normalizeSpacePackagePolicy(dto);
  return { policy, lines };
};

/** 按门店数据校验并生成空间套餐快照（商品取本店售价/成本，提成服务只取名称） */
export const buildSpacePackageSnapshot = (params: {
  storeId: number;
  policy: SpacePackagePolicyDraft;
  lines: SpacePackageLineDraft[];
  store: SpacePackageStoreData;
  requireActiveProducts: boolean;
}): NormalizedSpacePackageSnapshot => {
  const { storeId, policy, lines, store } = params;
  if (lines.length === 0) {
    throw new BadRequestException('套餐内容至少需要 1 行商品或服务');
  }
  const applicableSpaceTypes = resolveApplicableSpaceTypes(
    storeId,
    policy,
    store,
  );
  assertStoreHasUsableSpace(storeId, policy, store, applicableSpaceTypes);
  const snapshotLines = lines.map((line, index) =>
    buildLineSnapshot(line, index, store, params.requireActiveProducts),
  );
  const originalAmountFen =
    snapshotLines.reduce((sum, line) => sum + line.lineAmountFen, 0) +
    policy.referenceSpacePriceFen;
  if (!Number.isSafeInteger(originalAmountFen)) {
    throw new BadRequestException('套餐参考原价超出系统可表示范围');
  }
  return {
    spacePolicy: policy.spacePolicy,
    includedMinutes: policy.includedMinutes,
    hourlyRateFen: policy.hourlyRateFen,
    referenceSpacePriceFen: policy.referenceSpacePriceFen,
    usageNotes: policy.usageNotes,
    applicableSpaceTypes,
    lines: snapshotLines,
    originalAmountFen,
  };
};

const resolveApplicableSpaceTypes = (
  storeId: number,
  policy: SpacePackagePolicyDraft,
  store: SpacePackageStoreData,
): Array<{ spaceTypeId: number; spaceTypeNameSnapshot: string }> => {
  const result: Array<{ spaceTypeId: number; spaceTypeNameSnapshot: string }> =
    [];
  for (const id of policy.applicableSpaceTypeIds) {
    const type = store.spaceTypes.get(id);
    if (!type || type.storeId !== storeId) {
      throw new BadRequestException(
        '适用空间类型包含不存在或不属于当前门店的类型',
      );
    }
    result.push({ spaceTypeId: type.id, spaceTypeNameSnapshot: type.name });
  }
  return result;
};

const assertStoreHasUsableSpace = (
  storeId: number,
  policy: SpacePackagePolicyDraft,
  store: SpacePackageStoreData,
  applicableSpaceTypes: Array<{ spaceTypeId: number }>,
): void => {
  if (store.spaceTypes.size === 0) {
    throw new BadRequestException(
      '当前门店尚未配置空间类型与空间，请先在空间管理中添加空间后再配置团购套餐',
    );
  }
  const allowedTypeIds =
    applicableSpaceTypes.length > 0
      ? new Set(applicableSpaceTypes.map((item) => item.spaceTypeId))
      : null;
  const hasUsableSpace = store.spaces.some(
    (space) =>
      space.storeId === storeId &&
      (allowedTypeIds === null || allowedTypeIds.has(space.typeId)),
  );
  if (!hasUsableSpace) {
    const policyLabel = SPACE_PACKAGE_POLICY_LABELS[policy.spacePolicy];
    throw new BadRequestException(
      `当前门店没有可用于「${policyLabel}」套餐的空间（适用空间类型下无可用空间），请先在空间管理中添加或调整空间`,
    );
  }
};

const buildLineSnapshot = (
  line: SpacePackageLineDraft,
  index: number,
  store: SpacePackageStoreData,
  requireActiveProducts: boolean,
): NormalizedSpacePackageLineSnapshot => {
  if (line.kind === 'goods') {
    return buildGoodsLineSnapshot(line, index, store, requireActiveProducts);
  }
  return buildServiceLineSnapshot(line, index, store);
};

/** 实物行唯一键：同版本同商品同规格组合唯一；无规格兼容旧键 goods:{productId} */
const buildGoodsLineKey = (productId: number, specSignature: string): string =>
  specSignature === ''
    ? `goods:${productId}`
    : `goods:${productId}:${specSignature}`;

/** 服务行唯一键：按名称/单位/参考价/参考时长/提成关联做确定性摘要 */
const buildServiceLineKey = (input: {
  name: string;
  unit: string | null;
  referencePriceFen: number;
  serviceMinutes: number | null;
  commissionServiceId: number | null;
}): string => {
  const digest = createHash('sha256')
    .update(
      JSON.stringify([
        input.name,
        input.unit ?? '',
        input.referencePriceFen,
        input.serviceMinutes ?? 0,
        input.commissionServiceId ?? 0,
      ]),
    )
    .digest('hex');
  return `service:${digest}`;
};

interface ResolvedGoodsSpec {
  option: SpacePackageSpecOptionRecord;
  group: SpacePackageSpecGroupRecord;
}

/** 按商品当前规格宿主校验所选规格：过滤停用组/选项，校验归属与最少/最多/单选规则 */
const resolveGoodsSpecs = (
  product: SpacePackageProductRecord,
  specOptionIds: readonly number[],
): ResolvedGoodsSpec[] => {
  const activeGroups = (product.specGroups ?? []).filter(
    (group) => group.isActive,
  );
  const activeOptionMap = new Map<number, ResolvedGoodsSpec>();
  for (const group of activeGroups) {
    for (const option of group.options) {
      if (option.isActive) {
        activeOptionMap.set(option.id, { option, group });
      }
    }
  }
  const selected = specOptionIds.map((specOptionId) => {
    const entry = activeOptionMap.get(specOptionId);
    if (!entry) {
      throw new BadRequestException(
        `套餐商品「${product.name}」的规格已更新或已停用，请重新选择`,
      );
    }
    return entry;
  });
  for (const group of activeGroups) {
    const selectedCount = selected.filter(
      (entry) => entry.group.id === group.id,
    ).length;
    const minSelections = Math.max(0, group.minSelections ?? 0);
    if (selectedCount < minSelections) {
      throw new BadRequestException(
        `套餐商品「${product.name}」的规格「${group.name}」至少选择 ${minSelections} 项`,
      );
    }
    if (group.selectionType === 'single' && selectedCount > 1) {
      throw new BadRequestException(
        `套餐商品「${product.name}」的规格「${group.name}」为单选，最多选择 1 项`,
      );
    }
    if (
      group.maxSelections !== null &&
      group.maxSelections !== undefined &&
      selectedCount > group.maxSelections
    ) {
      throw new BadRequestException(
        `套餐商品「${product.name}」的规格「${group.name}」最多选择 ${group.maxSelections} 项`,
      );
    }
  }
  return selected;
};

const buildGoodsLineSnapshot = (
  line: SpacePackageLineDraft,
  index: number,
  store: SpacePackageStoreData,
  requireActiveProducts: boolean,
): NormalizedSpacePackageLineSnapshot => {
  const productId = line.productId;
  const product =
    productId !== null ? store.products.get(productId) : undefined;
  if (!product || product.deletedAt !== null) {
    throw new BadRequestException(
      '套餐包含不存在、已删除或不属于当前门店的商品，请刷新后重试',
    );
  }
  if (requireActiveProducts && !product.isActive) {
    throw new BadRequestException(
      `套餐商品「${product.name}」已停用，请先启用商品或移除该行`,
    );
  }
  if (product.price <= 0) {
    throw new BadRequestException(`套餐商品「${product.name}」售价必须大于 0`);
  }
  const selectedSpecs = resolveGoodsSpecs(product, line.specOptionIds);
  const specExtraAmountFen = selectedSpecs.reduce(
    (sum, entry) => sum + entry.option.extraPrice,
    0,
  );
  if (!Number.isSafeInteger(specExtraAmountFen)) {
    throw new BadRequestException(
      `套餐商品「${product.name}」规格加价超出系统可表示范围`,
    );
  }
  const basePriceFen = product.price;
  const unitPriceFen = basePriceFen + specExtraAmountFen;
  if (!Number.isSafeInteger(unitPriceFen) || unitPriceFen <= 0) {
    throw new BadRequestException(
      `套餐商品「${product.name}」规格组合后参考单价必须大于 0`,
    );
  }
  const lineAmountFen = unitPriceFen * line.quantityPerPack;
  if (!Number.isSafeInteger(lineAmountFen)) {
    throw new BadRequestException(
      `套餐商品「${product.name}」金额超出系统可表示范围`,
    );
  }
  const specSignature = line.specOptionIds.join(',');
  return {
    kind: 'goods',
    lineKey: buildGoodsLineKey(product.id, specSignature),
    productId: product.id,
    productNameSnapshot: product.name,
    unitSnapshot: product.unit,
    categoryNameSnapshot: product.category,
    imageUrlSnapshot: product.image,
    specSignature,
    quantityPerPack: line.quantityPerPack,
    basePriceFen,
    specExtraAmountFen,
    unitPriceFen,
    unitCostFen: product.costPrice,
    serviceMinutes: null,
    commissionServiceId: null,
    commissionServiceNameSnapshot: null,
    lineAmountFen,
    sortOrder: index,
    specs: selectedSpecs.map((entry, specIndex) => ({
      specOptionId: entry.option.id,
      specGroupNameSnapshot: entry.group.name ?? null,
      specOptionNameSnapshot: entry.option.name,
      extraPriceFen: entry.option.extraPrice,
      sortOrder: specIndex,
    })),
  };
};

const buildServiceLineSnapshot = (
  line: SpacePackageLineDraft,
  index: number,
  store: SpacePackageStoreData,
): NormalizedSpacePackageLineSnapshot => {
  const name = line.serviceName?.trim() ?? '';
  const referencePriceFen = line.referencePriceFen ?? 0;
  if (!name || referencePriceFen <= 0) {
    throw new BadRequestException('服务行必须填写服务名称与正的参考单价');
  }
  let commissionServiceName: string | null = null;
  if (line.commissionServiceId !== null) {
    const commissionService = store.commissionServices.get(
      line.commissionServiceId,
    );
    if (!commissionService || commissionService.deletedAt !== null) {
      throw new BadRequestException(
        '关联的提成服务配置不存在或已删除，请重新选择',
      );
    }
    commissionServiceName = commissionService.name;
  }
  const lineAmountFen = referencePriceFen * line.quantityPerPack;
  if (!Number.isSafeInteger(lineAmountFen)) {
    throw new BadRequestException(`服务「${name}」参考金额超出系统可表示范围`);
  }
  return {
    kind: 'service',
    lineKey: buildServiceLineKey({
      name,
      unit: line.serviceUnit,
      referencePriceFen,
      serviceMinutes: line.serviceMinutes,
      commissionServiceId: line.commissionServiceId,
    }),
    productId: null,
    productNameSnapshot: name,
    unitSnapshot: line.serviceUnit,
    categoryNameSnapshot: null,
    imageUrlSnapshot: null,
    specSignature: '',
    quantityPerPack: line.quantityPerPack,
    basePriceFen: referencePriceFen,
    specExtraAmountFen: 0,
    unitPriceFen: referencePriceFen,
    unitCostFen: null,
    serviceMinutes: line.serviceMinutes,
    commissionServiceId: line.commissionServiceId,
    commissionServiceNameSnapshot: commissionServiceName,
    lineAmountFen,
    sortOrder: index,
    specs: [],
  };
};

/** 由已落库快照还原为草稿，供编辑/上架重新校验复用同一套规则 */
export const toSpacePackageDrafts = (
  snapshot: NormalizedSpacePackageSnapshot,
): { policy: SpacePackagePolicyDraft; lines: SpacePackageLineDraft[] } => {
  const policy: SpacePackagePolicyDraft = {
    spacePolicy: snapshot.spacePolicy,
    includedMinutes: snapshot.includedMinutes,
    hourlyRateFen: snapshot.hourlyRateFen,
    referenceSpacePriceFen: snapshot.referenceSpacePriceFen,
    usageNotes: snapshot.usageNotes,
    applicableSpaceTypeIds: snapshot.applicableSpaceTypes.map(
      (item) => item.spaceTypeId,
    ),
  };
  const lines: SpacePackageLineDraft[] = snapshot.lines.map((line, index) => ({
    kind: line.kind,
    productId: line.productId,
    serviceName: line.kind === 'service' ? line.productNameSnapshot : null,
    serviceUnit: line.kind === 'service' ? line.unitSnapshot : null,
    specOptionIds:
      line.kind === 'goods'
        ? line.specs.map((spec) => spec.specOptionId).sort((a, b) => a - b)
        : [],
    quantityPerPack: line.quantityPerPack,
    referencePriceFen: line.kind === 'service' ? line.unitPriceFen : null,
    serviceMinutes: line.serviceMinutes,
    commissionServiceId: line.commissionServiceId,
    firstIndex: index,
  }));
  return { policy, lines };
};

/** 校验套餐售价为正且不高于每份参考原价合计 */
export const assertSpacePackagePriceWithinOriginal = (
  priceFen: number,
  originalAmountFen: number,
  message = '套餐售价不得高于每份参考原价合计',
): void => {
  if (priceFen <= 0) {
    throw new BadRequestException('套餐售价必须大于 0');
  }
  if (priceFen > originalAmountFen) {
    throw new BadRequestException(message);
  }
};
