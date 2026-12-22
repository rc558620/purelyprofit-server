import { EmployeeShiftType, SalesPaymentMethod } from '@prisma/client';
import {
  PACKAGE_CONSUMPTION_ITEM_SUFFIX,
  PACKAGE_PAID_PRODUCT_NAME,
  SPACE_FEE_NAME_RE,
} from '../../commerce/commerce.utils';

export const SHIFT_TIME_FALLBACKS: Record<
  EmployeeShiftType,
  { startTime: string; endTime: string }
> = {
  [EmployeeShiftType.morning]: { startTime: '08:00', endTime: '14:00' },
  [EmployeeShiftType.nine_to_six]: { startTime: '09:00', endTime: '18:00' },
  [EmployeeShiftType.middle]: { startTime: '12:00', endTime: '18:00' },
  [EmployeeShiftType.late]: { startTime: '17:00', endTime: '23:00' },
  [EmployeeShiftType.full]: { startTime: '09:00', endTime: '21:00' },
  [EmployeeShiftType.custom]: { startTime: '', endTime: '' },
};

export const PAYMENT_METHOD_CONFIG: Record<
  SalesPaymentMethod,
  { label: string; color: string }
> = {
  [SalesPaymentMethod.cash]: { label: '现金', color: '#f59e0b' },
  [SalesPaymentMethod.wechat]: { label: '微信', color: '#22c55e' },
  [SalesPaymentMethod.alipay]: { label: '支付宝', color: '#1677ff' },
  [SalesPaymentMethod.card]: { label: '刷卡', color: '#8b5cf6' },
  [SalesPaymentMethod.other]: { label: '其他', color: '#64748b' },
  [SalesPaymentMethod.groupon_voucher]: { label: '团购', color: '#b45309' },
  [SalesPaymentMethod.platform]: { label: '平台结算', color: '#0ea5e9' },
};

/** 团购券顾客支付方式标识（兼容旧数据：customerPaymentMethod 字段仍使用字符串） */
export const GROUPON_VOUCHER_CUSTOMER_PAYMENT_METHOD = 'groupon_voucher';
/** 团购券显示配置：用于开台项顾客实际支付方式为团购时的 label/color 覆盖 */
export const GROUPON_VOUCHER_DISPLAY = { label: '团购', color: '#b45309' };

/** 团购平台拼音 → 中文映射（兼容 DB 中存入拼音值的旧数据，与 GROUPON_PLATFORM_OPTIONS 对齐） */
const GROUPON_PLATFORM_ZH_MAP: Record<string, string> = {
  meituan: '美团',
  douyin: '抖音',
  tiktok: '抖音',
  kuaishou: '快手',
  xiaohongshu: '小红书',
  dianping: '大众点评',
  eleme: '饿了么',
  pinduoduo: '拼多多',
  taobao: '淘宝',
  jd: '京东',
  chunlibao: '纯利宝',
  wechat_store: '微信小商店',
  other: '其他',
};

/**
 * 团购平台中文名：拼音/英文标识（如 meituan、chunlibao）→ 中文平台名；未知平台回退原值。
 */
export const resolveGrouponPlatformZh = (
  grouponPlatform: string | null | undefined,
): string => {
  const raw = grouponPlatform?.trim();
  if (!raw) return '';
  return GROUPON_PLATFORM_ZH_MAP[raw.toLowerCase()] ?? raw;
};

/**
 * 构建团购展示标签：有平台标识时拼接为「美团团购」「抖音团购」，否则回退到默认 的「团购」。
 * 当平台值为拼音（如 meituan、douyin）时自动转换为中文。
 */
export const buildGrouponLabel = (
  grouponPlatform: string | null | undefined,
): string => {
  const normalized = resolveGrouponPlatformZh(grouponPlatform);
  return normalized ? `${normalized}团购` : GROUPON_VOUCHER_DISPLAY.label;
};

export const SHIFT_TYPE_LABELS: Partial<Record<EmployeeShiftType, string>> = {
  [EmployeeShiftType.morning]: '早班',
  [EmployeeShiftType.nine_to_six]: '行政班',
  [EmployeeShiftType.middle]: '中班',
  [EmployeeShiftType.late]: '晚班',
  [EmployeeShiftType.full]: '全天',
  [EmployeeShiftType.custom]: '自定义班次',
};

/**
 * 班次结束后允许交班定位/匹配的宽限期（小时）。
 *
 * 规则 5 要求交班必须发生在班次结束之后（handoverAt 恒 > endAt），
 * 因此所有"按班次时间段兜底匹配交班记录"的窗口上界必须扩展为
 * [startAt, endAt + 宽限]，否则合法交班记录永远落不进窗口，
 * 会导致已完成交班的班次再次被判定为未交班（重复交班）。
 */
export const HANDOVER_SHIFT_GRACE_HOURS = 4;

export const HANDOVER_NOTE_MAX_LENGTH = 500;
export const HANDOVER_ADDITIONAL_ITEM_NAME_MAX_LENGTH = 20;
export const HANDOVER_ADDITIONAL_VALUE_MAX_LENGTH = 200;
export const ORDER_ITEMS_LIMIT = 999;
export const SPACE_PREPAID_DEDUCTION_ITEM_NAME = '预付款';
/** 兼容历史数据中 productName = '预付抵扣' 的旧值 */
export const SPACE_PREPAID_DEDUCTION_LEGACY_NAME = '预付抵扣';
export const SPACE_RENEW_DEDUCTION_ITEM_NAME = '续费抵扣';
/** 续费展示名（交班订单明细中去“抵扣”二字，仅展示“续费”） */
export const SPACE_RENEW_DISPLAY_NAME = '续费';
/** 退款展示后缀（交班订单明细中退款行追加“ · 退款”） */
export const SPACE_REFUND_DISPLAY_SUFFIX = '退款';
export const SPACE_REFUND_ITEM_NAME = '空间退款';
export const SPACE_GUEST_PAYABLE_ITEM_NAME = '客人应付';
export const SPACE_GUEST_PAYABLE_COLOR = '#f43f5e';
/** 收银台商品前缀（无空间会话的普通商品统一使用此前缀） */
export const CASHIER_PREFIX = '收银台';
/** 扫码点餐订单前缀：展示桌台号（如 A01 · 酸菜肉丝面），保留桌台标识便于定位 */
export const SCAN_TABLE_PREFIX = 'A01';
/** 手工补录单（录入单子）店食前缀：店员录入、到店消费（现金/团购券核销等） */
export const DINE_IN_PREFIX = '堂食';
/** 手工补录单（录入单子）外送前缀：店员录入、平台配送/自取 */
export const TAKEOUT_PREFIX = '外卖';

/**
 * 手工补录单来源渠道中文标签映射：meituanVoucher → 美团团购，douyin → 抖音团购 等。
 * 用于交班明细支付列展示具体来源，替代笼统的「平台结算」。
 */
const MANUAL_ENTRY_SOURCE_CHANNEL_LABEL: Record<string, string> = {
  meituan: '美团外卖',
  eleme: '饿了么',
  meituanVoucher: '美团团购',
  douyin: '抖音团购',
  dianping: '大众点评',
  other: '其他平台',
  chunlibao: '纯利宝团购',
};

/** 解析手工补录单来源渠道 → 中文标签；无匹配或空值时返回空字符串。 */
export const resolveManualEntrySourceLabel = (
  sourceChannel: string | null | undefined,
): string => {
  if (!sourceChannel) return '';
  const raw = sourceChannel.trim();
  const label = MANUAL_ENTRY_SOURCE_CHANNEL_LABEL[raw];
  if (label) return label;
  // 兼容 toLowerCase 后的值（如 meituanvoucher → 美团团购）
  return MANUAL_ENTRY_SOURCE_CHANNEL_LABEL[raw.toLowerCase()] ?? '';
};

/** 判断 productName 是否为预付款项（兼容新旧名称） */
export const isPrepaidDeductionItem = (productName: string): boolean =>
  productName === SPACE_PREPAID_DEDUCTION_ITEM_NAME ||
  productName === SPACE_PREPAID_DEDUCTION_LEGACY_NAME;

/** 判断 productName 是否为开台项（预付款 / 台位费），用于团购显示覆盖 */
export const isSessionStartItem = (productName: string): boolean =>
  isPrepaidDeductionItem(productName) || productName.includes('台位费');
export const CASHIER_SHIFT_OPERATION_BLOCK_MESSAGE =
  '当前班次不属于该收银员，暂不允许操作';

/** 交班销售记录时间分类：标识该行的时间语义 */
export const HandoverTimeCategory = {
  /** 开台：预付款 / 台位费 */
  SESSION_START: 'session_start',
  /** 续费：续费抵扣 */
  SESSION_RENEW: 'session_renew',
  /** 结账：客人应付 / 退款 */
  SESSION_END: 'session_end',
} as const;

export type HandoverTimeCategory =
  (typeof HandoverTimeCategory)[keyof typeof HandoverTimeCategory];

/** 根据 productName + paymentLabel 判断时间分类 */
export const resolveTimeCategory = (
  productName: string,
  paymentLabel: string,
): HandoverTimeCategory | null => {
  // 开台：预付款 / 台位费 / 空间套餐已付
  if (isPrepaidDeductionItem(productName) || productName.includes('台位费')) {
    return HandoverTimeCategory.SESSION_START;
  }
  if (
    productName === PACKAGE_PAID_PRODUCT_NAME ||
    productName.endsWith(PACKAGE_CONSUMPTION_ITEM_SUFFIX)
  ) {
    return HandoverTimeCategory.SESSION_START;
  }
  // 续费：续费抵扣
  if (productName === SPACE_RENEW_DEDUCTION_ITEM_NAME) {
    return HandoverTimeCategory.SESSION_RENEW;
  }
  // 结账：客人应付 / 退款 / 空间费用（含时超时或另计，结账时收取）
  if (productName.includes('客人应付') || paymentLabel.includes('退款')) {
    return HandoverTimeCategory.SESSION_END;
  }
  if (SPACE_FEE_NAME_RE.test(productName)) {
    return HandoverTimeCategory.SESSION_END;
  }
  return null;
};

/** 无实际操作人时的操作员兜底展示名（空间自动结账 / 扫码点餐取当班操作员） */
export const AUTO_SETTLEMENT_OPERATOR_NAME = '空间自动结账';
