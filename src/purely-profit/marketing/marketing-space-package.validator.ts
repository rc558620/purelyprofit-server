// 非餐饮空间套餐校验/规范化纯函数统一出口（无数据库副作用）：
// 实现按职责拆分为 types / normalize / spec-selection / line-snapshot / snapshot，对外 API 保持不变
export type {
  GoodsSpecSelectionCheck,
  NormalizedSpacePackageLineSnapshot,
  NormalizedSpacePackageLineSpecSnapshot,
  NormalizedSpacePackageSnapshot,
  SpacePackageCommissionServiceRecord,
  SpacePackageLineDraft,
  SpacePackagePolicyDraft,
  SpacePackageProductRecord,
  SpacePackageSpaceRecord,
  SpacePackageSpaceTypeRecord,
  SpacePackageSpecGroupRecord,
  SpacePackageSpecOptionRecord,
  SpacePackageStoreData,
} from './marketing-space-package.types';

export {
  mergeSpacePackageLineDrafts,
  normalizeSpacePackageDto,
  normalizeSpacePackagePolicy,
} from './marketing-space-package.normalize';

export { checkGoodsSpecSelection } from './marketing-space-package.spec-selection';

export {
  assertSpacePackagePriceWithinOriginal,
  buildSpacePackageSnapshot,
  toSpacePackageDrafts,
} from './marketing-space-package.snapshot';
