// 非餐饮空间套餐入参规范化纯函数：行校验、同配置合并、空间规则字段清理（金额：分）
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
  SPACE_PACKAGE_YUAN_PATTERN,
  isSpacePackagePolicyValue,
  type SpacePackagePolicyValue,
} from './marketing-space-package.constants';
import type {
  SpacePackageLineDraft,
  SpacePackagePolicyDraft,
} from './marketing-space-package.types';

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

type ServiceLineInput = MarketingProductSpacePackageInputDto['lines'][number];

/** 服务行禁止填写商品专属字段 */
const assertServiceLineNoGoodsFields = (dto: ServiceLineInput): void => {
  if (dto.productId !== undefined && dto.productId !== null) {
    throw new BadRequestException('服务行不能填写商品 ID');
  }
  if (Array.isArray(dto.specOptionIds) && dto.specOptionIds.length > 0) {
    throw new BadRequestException('服务行不能填写商品规格');
  }
};

const normalizeServiceName = (dto: ServiceLineInput): string => {
  const name = dto.name?.trim() ?? '';
  if (!name) {
    throw new BadRequestException('服务行必须填写服务名称');
  }
  if (name.length > MARKETING_SPACE_PACKAGE_SERVICE_NAME_MAX_LENGTH) {
    throw new BadRequestException(
      `服务名称最长 ${MARKETING_SPACE_PACKAGE_SERVICE_NAME_MAX_LENGTH} 个字符`,
    );
  }
  return name;
};

const normalizeServiceReferencePrice = (dto: ServiceLineInput): number => {
  if (dto.referencePrice === undefined || dto.referencePrice === null) {
    throw new BadRequestException('服务行必须填写参考单价');
  }
  return assertYuanAmount(dto.referencePrice, '服务参考单价');
};

/** 规范化服务行可选的参考时长与提成服务关联 */
const normalizeServiceOptionalLimits = (
  dto: ServiceLineInput,
): { serviceMinutes: number | null; commissionServiceId: number | null } => {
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
  return { serviceMinutes, commissionServiceId };
};

const normalizeServiceUnit = (dto: ServiceLineInput): string | null => {
  const unit = dto.unit?.trim();
  if (unit && unit.length > 20) {
    throw new BadRequestException('服务单位最长 20 个字符');
  }
  return unit ? unit : null;
};

const normalizeServiceLine = (
  dto: ServiceLineInput,
  quantityPerPack: number,
  firstIndex: number,
): SpacePackageLineDraft => {
  assertServiceLineNoGoodsFields(dto);
  const serviceName = normalizeServiceName(dto);
  const referencePriceFen = normalizeServiceReferencePrice(dto);
  const { serviceMinutes, commissionServiceId } =
    normalizeServiceOptionalLimits(dto);
  const serviceUnit = normalizeServiceUnit(dto);
  return {
    kind: 'service',
    productId: null,
    serviceName,
    serviceUnit,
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
