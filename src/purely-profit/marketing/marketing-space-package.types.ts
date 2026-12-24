// 非餐饮空间套餐校验/规范化/快照相关的共享类型定义（无运行时副作用）
import type {
  SpacePackageLineKindValue,
  SpacePackagePolicyValue,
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
  /** 实物商品当前可用库存（物理库存 − 客存冻结 − 扫码预留）；缺省时跳过库存校验 */
  availableStock?: Map<number, number>;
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

/** 已解析的规格选项与其所属规格组 */
export interface ResolvedGoodsSpec {
  option: SpacePackageSpecOptionRecord;
  group: SpacePackageSpecGroupRecord;
}

/** 规格选择校验结果：成功返回已解析规格，失败返回可直接展示的中文原因 */
export type GoodsSpecSelectionCheck =
  | { ok: true; selected: ResolvedGoodsSpec[] }
  | { ok: false; message: string };
