// 非餐饮空间套餐行快照构建：按门店数据校验实物行/服务行并生成不可变行快照（金额：分）
import { createHash } from 'node:crypto';
import { BadRequestException } from '@nestjs/common';
import { resolveGoodsSpecs } from './marketing-space-package.spec-selection';
import type {
  NormalizedSpacePackageLineSnapshot,
  NormalizedSpacePackageLineSpecSnapshot,
  ResolvedGoodsSpec,
  SpacePackageLineDraft,
  SpacePackageProductRecord,
  SpacePackageStoreData,
} from './marketing-space-package.types';

export const buildLineSnapshot = (
  line: SpacePackageLineDraft,
  index: number,
  store: SpacePackageStoreData,
  rules: {
    requireActiveProducts: boolean;
    requireActiveCommissionServices: boolean;
  },
): NormalizedSpacePackageLineSnapshot => {
  if (line.kind === 'goods') {
    return buildGoodsLineSnapshot(
      line,
      index,
      store,
      rules.requireActiveProducts,
    );
  }
  return buildServiceLineSnapshot(
    line,
    index,
    store,
    rules.requireActiveCommissionServices,
  );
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

const resolveGoodsLineProduct = (
  store: SpacePackageStoreData,
  productId: number | null,
  requireActiveProducts: boolean,
): SpacePackageProductRecord => {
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
  return product;
};

interface GoodsLinePricing {
  basePriceFen: number;
  specExtraAmountFen: number;
  unitPriceFen: number;
  lineAmountFen: number;
}

const resolveGoodsLinePricing = (
  product: SpacePackageProductRecord,
  selectedSpecs: ResolvedGoodsSpec[],
  quantityPerPack: number,
): GoodsLinePricing => {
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
  const lineAmountFen = unitPriceFen * quantityPerPack;
  if (!Number.isSafeInteger(lineAmountFen)) {
    throw new BadRequestException(
      `套餐商品「${product.name}」金额超出系统可表示范围`,
    );
  }
  return { basePriceFen, specExtraAmountFen, unitPriceFen, lineAmountFen };
};

const buildGoodsLineSpecSnapshots = (
  selectedSpecs: ResolvedGoodsSpec[],
): NormalizedSpacePackageLineSpecSnapshot[] =>
  selectedSpecs.map((entry, specIndex) => ({
    specOptionId: entry.option.id,
    specGroupNameSnapshot: entry.group.name ?? null,
    specOptionNameSnapshot: entry.option.name,
    extraPriceFen: entry.option.extraPrice,
    sortOrder: specIndex,
  }));

const buildGoodsLineSnapshot = (
  line: SpacePackageLineDraft,
  index: number,
  store: SpacePackageStoreData,
  requireActiveProducts: boolean,
): NormalizedSpacePackageLineSnapshot => {
  const product = resolveGoodsLineProduct(
    store,
    line.productId,
    requireActiveProducts,
  );
  const selectedSpecs = resolveGoodsSpecs(product, line.specOptionIds);
  const pricing = resolveGoodsLinePricing(
    product,
    selectedSpecs,
    line.quantityPerPack,
  );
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
    basePriceFen: pricing.basePriceFen,
    specExtraAmountFen: pricing.specExtraAmountFen,
    unitPriceFen: pricing.unitPriceFen,
    unitCostFen: product.costPrice,
    serviceMinutes: null,
    commissionServiceId: null,
    commissionServiceNameSnapshot: null,
    lineAmountFen: pricing.lineAmountFen,
    sortOrder: index,
    specs: buildGoodsLineSpecSnapshots(selectedSpecs),
  };
};

const buildServiceLineSnapshot = (
  line: SpacePackageLineDraft,
  index: number,
  store: SpacePackageStoreData,
  requireActiveCommissionServices: boolean,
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
    if (
      !commissionService ||
      (requireActiveCommissionServices &&
        (commissionService.deletedAt !== null || !commissionService.enabled))
    ) {
      throw new BadRequestException(
        '关联的提成服务配置不存在、已停用或已删除，请重新选择',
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
