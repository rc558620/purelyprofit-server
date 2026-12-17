// 录入订单（手工补录）响应类型定义：菜单聚合、价格预览与建单结果（金额统一后端计算并以元输出）

/** 录入订单规格选项（对齐前端 ManualEntrySpecOption 语义） */
export interface ManualEntrySpecOptionResponse {
  /** 选项 ID */
  id: number;
  /** 选项名称 */
  name: string;
  /** 相对商品基础价的差额（元；正为加价，负为减价） */
  extraPrice: number;
  /** 是否默认选中 */
  isDefault: boolean;
  /** 是否在售；菜单接口只下发在售选项，保留字段供前端判定停用态 */
  isActive: boolean;
}

/** 录入订单规格组（对齐前端 ManualEntrySpecGroup 语义） */
export interface ManualEntrySpecGroupResponse {
  /** 规格组 ID */
  id: number;
  /** 规格组名称 */
  name: string;
  /** 选择模式：single 单选 / multiple 多选 */
  selectionType: 'single' | 'multiple';
  /** 最少必选数量 */
  minSelections: number;
  /** 最多可选数量（null 表示不限） */
  maxSelections: number | null;
  /** 该组下所有在售选项（按 sortOrder 排序） */
  options: ManualEntrySpecOptionResponse[];
}

/** 录入订单菜单商品（对齐前端 ManualEntryProduct 语义） */
export interface ManualEntryProductResponse {
  /** 菜单商品 ID */
  id: number;
  /** 商品名称 */
  name: string;
  /** 商品描述 */
  description: string | null;
  /** 基础售价（元） */
  basePrice: number;
  /** 封面图 URL（null 表示无图） */
  imageUrl: string | null;
  /** 可用库存（总库存 − 未接单预留；null 表示不限量） */
  stockQuantity: number | null;
  /** 是否售罄（售罄商品不可加入草稿） */
  soldOut: boolean;
  /** 规格组列表（空数组表示无规格商品） */
  specGroups: ManualEntrySpecGroupResponse[];
}

/** 录入订单菜单分类（对齐前端 ManualEntryCategory 语义） */
export interface ManualEntryCategoryResponse {
  /** 分类 ID */
  id: number;
  /** 分类名称 */
  name: string;
  /** 该分类下在售商品（按 sortOrder 排序） */
  products: ManualEntryProductResponse[];
}

/** 录入订单菜单聚合响应 */
export interface ManualEntryMenuResponse {
  /** 分类列表（按 sortOrder 排序） */
  categories: ManualEntryCategoryResponse[];
}

/** 价格预览行（每行对应一组商品 + 规格组合） */
export interface ManualEntryPreviewItem {
  /** 菜单商品 ID */
  productId: number;
  /** 商品名称快照 */
  productName: string;
  /** 规格名称快照（升序，无规格为空数组） */
  specNames: string[];
  /** 规格组合单价（元；基础价 + 规格加价合计，后端权威计算） */
  unitPrice: number;
  /** 数量 */
  quantity: number;
  /** 行小计（元；单价 × 数量） */
  lineTotal: number;
}

/** 纯利宝餐饮团购券套餐明细规格快照（只读，金额单位分） */
export interface ManualEntryVoucherPackageSpecResponse {
  /** 规格选项 ID 快照 */
  specOptionId: number;
  /** 规格组名称快照 */
  specGroupName: string | null;
  /** 规格选项名称快照 */
  specOptionName: string;
  /** 规格加价快照（分） */
  extraPriceFen: number;
}

/** 纯利宝餐饮团购券套餐明细行（单份数量与购买展开总量分列，金额单位分） */
export interface ManualEntryVoucherPackageItemResponse {
  /** 菜单菜品 ID 快照 */
  menuProductId: number;
  /** 菜品名称快照 */
  menuProductName: string;
  /** 分类名称快照 */
  categoryName: string | null;
  /** 菜品图片快照 */
  imageUrl: string | null;
  /** 每份套餐中该菜品数量（单份口径） */
  quantityPerPack: number;
  /** 购买份数（与整单 quantity 一致） */
  purchaseQuantity: number;
  /** 展开总量 = 单份数量 × 购买份数 */
  totalQuantity: number;
  /** 单份原价快照（分） */
  unitOriginalPriceFen: number;
  /** 展开行总原价快照（分） */
  lineOriginalAmountFen: number;
  /** 排序值 */
  sortOrder: number;
  /** 固定规格快照 */
  specs: ManualEntryVoucherPackageSpecResponse[];
}

/** 纯利宝餐饮团购券只读查券响应（用于录入页回填；不返回无关会员资产） */
export interface ManualEntryVoucherReadResponse {
  /** 券用途：固定为餐饮扫码点餐券 */
  usage: 'scan_ordering';
  /** 团购平台：固定纯利宝 */
  platform: 'chunlibao';
  /** 团购券码 */
  voucherCode: string;
  /** 原购券订单号 */
  orderNo: string;
  /** 券状态：查券仅放行待使用 */
  status: 'pending';
  /** 券版本：标识券记录与套餐快照版本 */
  voucherVersion: string;
  /** 顾客姓名（无昵称时按手机号派生展示名） */
  guestName: string | null;
  /** 顾客手机号：仅具备 members:view 权限时返回完整号码，否则为 null */
  guestPhone: string | null;
  /** 脱敏手机号（仅用于只读展示，不能写入手机号输入框或提交 DTO） */
  guestPhoneMasked: string | null;
  /** 手机号权限口径：full=可回填输入框，masked=仅脱敏只读展示 */
  phoneAccess: 'full' | 'masked';
  /** 到店人数（券单快照，不乘购买份数） */
  personCount: number | null;
  /** 下单备注（顾客填写） */
  remark: string | null;
  /** 使用门店名称 */
  storeName: string;
  /** 有效期截止时间 ISO */
  expiresAt: string | null;
  /** 套餐模板版本 ID */
  packageVersionId: number;
  /** 套餐模板版本号 */
  packageVersion: number;
  /** 套餐名称快照 */
  packageName: string;
  /** 套餐权益说明快照 */
  rightsDescription: string | null;
  /** 有效期规则快照（天） */
  validDaysSnapshot: number | null;
  /** 购买份数 */
  purchaseQuantity: number;
  /** 菜品原价合计（分，套餐原价） */
  packageOriginalAmountFen: number;
  /** 团购优惠（分） */
  packageDiscountAmountFen: number;
  /** 购券已付（分，整单实付，不乘购买份数） */
  paidAmountFen: number;
  /** 到店应收（分，固定套餐为 0） */
  inStoreReceivableFen: number;
  /** 按购买份数展开的套餐明细快照 */
  packageItems: ManualEntryVoucherPackageItemResponse[];
}

/** 纯利宝餐饮团购券权威报价（金额单位分，报价版本用于核销建单校验） */
export interface ManualEntryVoucherQuoteResponse {
  /** 券用途 */
  usage: 'scan_ordering';
  /** 团购券码 */
  voucherCode: string;
  /** 原购券订单号 */
  orderNo: string;
  /** 套餐名称快照 */
  packageName: string;
  /** 购买份数 */
  purchaseQuantity: number;
  /** 券版本 */
  voucherVersion: string;
  /** 报价版本：绑定门店、券、套餐明细与金额，建单时须原样回传 */
  quoteVersion: string;
  /** 商品合计（菜品原价，分） */
  itemsTotalFen: number;
  /** 优惠金额（套餐优惠，分） */
  discountAmountFen: number;
  /** 购券已付（整单实付，分，不乘份数） */
  paidAmountFen: number;
  /** 履约销售额（分；固定套餐取购券实付） */
  fulfillmentSalesFen: number;
  /** 到店应收（分；固定套餐为 0） */
  inStoreReceivableFen: number;
}

/** 价格预览响应（金额全部由后端计算，前端只读展示；元字段保持既有口径） */
export interface ManualEntryPreviewResponse {
  /** 定价行明细 */
  items: ManualEntryPreviewItem[];
  /** 商品合计（元） */
  itemsTotal: number;
  /** 优惠金额（元；平台结算券面抵扣或套餐优惠，封顶不找零） */
  discountAmount: number;
  /** 应付金额（元；含券固定套餐时为到店应收 0） */
  payableAmount: number;
  /** 纯利宝团购券报价（仅含券且来源渠道为 chunlibao 的预览返回） */
  voucherQuote?: ManualEntryVoucherQuoteResponse;
}

/** 建单成功响应 */
export interface ManualEntryOrderCreatedResponse {
  /** 销售记录 ID */
  orderId: number;
  /** 订单号（手工补录号段 #M-YYYYMMDD-NNN） */
  orderNo: string;
  /** 应付金额（元） */
  payableAmount: number;
  /** 创建时间戳（毫秒） */
  createdAt: number;
}
