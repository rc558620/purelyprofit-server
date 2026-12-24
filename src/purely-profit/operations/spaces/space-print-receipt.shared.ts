/**
 * 空间小票票面口径（唯一判定源）：商品明细、抵扣分栏与合计净额共用同一份归类结果，
 * 供 space-print-data.service 的映射与各打印通道读取。
 *
 * 任何一处单独判重、单独剔除，都会打出「明细加总 ≠ 合计 / 抵扣显示 ¥0」的自相矛盾票面
 * （历史行只冲减净额却不进分栏时，¥50 商品 + ¥20 抵扣会打成明细 ¥70、合计 ¥30）。
 */
import {
  CARD_DEDUCTION_PRODUCT_NAME,
  isDeductionProductName,
  PACKAGE_PAID_PRODUCT_NAME,
  PREPAID_DEDUCTION_PRODUCT_NAME,
  RENEW_DEDUCTION_PRODUCT_NAME,
  SELF_ORDER_DEDUCTION_PRODUCT_NAME,
} from '../../commerce/commerce.utils';
import { resolveGrouponPlatformZh } from '../handover/handover.constants';

/** 仅以下团购平台在票面支付方式中追加「团购」，与商家端开台下拉选项同口径。 */
const RECEIPT_GROUPON_PLATFORM_SUFFIX_LABELS: readonly string[] = [
  '纯利宝',
  '美团',
  '抖音',
  '京东',
];

/** 空间小票系统商品 ID（与前端 spaceManagement 常量对齐）。 */
const SYS_RENEW_DEDUCTION_ID = 'SYS_RENEW_DEDUCTION';
const SYS_PREPAID_DEDUCTION_ID = 'SYS_PREPAID_DEDUCTION';
const SYS_SELF_ORDER_DEDUCTION_ID = 'SYS_SELF_ORDER_DEDUCTION';
/**
 * 会员卡抵扣行：结账时同样以正数落库（buildSettlementSessionItemRows 对抵扣项取绝对值），
 * 但净额函数只按 productName 白名单识别预付/续费/自助下单，不认识「会员卡抵扣」，
 * 必须在这里单独扣除，否则小票合计会把卡抵扣当成商品金额加回去。
 */
const SYS_CARD_DEDUCTION_ID = 'SYS_CARD_DEDUCTION';
/** 台位费行：不占商品明细，改由「商品合计」下方单列汇总行呈现。 */
const SYS_TIME_BILLING_ID = 'SYS_TIME_BILLING';
/**
 * 纯消费模式开台团购券的券面消费行：券面已在 purelyClub 支付完成，
 * 小票商品明细区不展示（itemsCost 只统计本次点单，若展示会导致
 * 明细小计与「商品合计」对不上），券面与已付金额在汇总区单列。
 */
const SYS_GROUPON_VOUCHER_ID = 'SYS_GROUPON_VOUCHER';
/** 空间套餐消费父行：承载套餐已付金额（与等额已付行成对）。 */
const SYS_PACKAGE_CONSUMPTION_ID = 'SYS_PACKAGE_CONSUMPTION';
/** 空间套餐已付抵扣行：与消费父行等额反号，只结清套餐在线已付。 */
const SYS_PACKAGE_PAID_ID = 'SYS_PACKAGE_PAID';
/** 空间费用行：含时超时/另计空间费（正数营收）。 */
const SYS_PACKAGE_SPACE_FEE_ID = 'SYS_PACKAGE_SPACE_FEE';

/** 票面抵扣分栏：汇总区按这五类分别展示（空间套餐已付只抵套餐本身）。 */
export type DeductionBucket =
  | 'renew'
  | 'prepaid'
  | 'selfOrder'
  | 'card'
  | 'packagePaid';

/** 会话明细行在票面上的角色（唯一判定源）。 */
export type ReceiptItemBucket =
  | 'item'
  | 'timeBilling'
  | 'voucher'
  | 'package'
  | 'spaceFee'
  | DeductionBucket;

/** 台位费行的系统商品 ID：映射时需要单独取出它的标签。 */
export const TIME_BILLING_PRODUCT_ID = SYS_TIME_BILLING_ID;

/**
 * 真实商品的 productId 一定是数字（会话明细的 String 列存真实商品主键），
 * 系统行统一是 SYS_*；只有「非数字 ID」才允许按名称兜底历史数据。
 */
const isRealProductId = (productId: string): boolean => /^\d+$/.test(productId);

/**
 * 历史抵扣行的分栏归属：早期系统行没有 SYS_* ID，只能按名称还原。
 * 识别不出具体类型时归入预付（历史数据里最常见的是「预付抵扣」）。
 */
const resolveHistoricalDeductionBucket = (
  productName: string,
): DeductionBucket => {
  if (productName === RENEW_DEDUCTION_PRODUCT_NAME) return 'renew';
  if (productName === SELF_ORDER_DEDUCTION_PRODUCT_NAME) return 'selfOrder';
  if (productName === PACKAGE_PAID_PRODUCT_NAME) return 'packagePaid';
  if (productName === CARD_DEDUCTION_PRODUCT_NAME) return 'card';
  if (productName === PREPAID_DEDUCTION_PRODUCT_NAME) return 'prepaid';
  return 'prepaid';
};

/**
 * 会话明细行在票面上的角色（唯一判定源）。
 *
 * 商品明细、抵扣分栏与合计净额必须共用这一份结果，禁止各自判重剔除。
 */
export const resolveReceiptItemBucket = (item: {
  productId: string;
  productName: string;
}): ReceiptItemBucket => {
  switch (item.productId) {
    case SYS_RENEW_DEDUCTION_ID:
      return 'renew';
    case SYS_PREPAID_DEDUCTION_ID:
      return 'prepaid';
    case SYS_SELF_ORDER_DEDUCTION_ID:
      return 'selfOrder';
    case SYS_CARD_DEDUCTION_ID:
      return 'card';
    case SYS_TIME_BILLING_ID:
      return 'timeBilling';
    case SYS_GROUPON_VOUCHER_ID:
      return 'voucher';
    case SYS_PACKAGE_CONSUMPTION_ID:
      return 'package';
    case SYS_PACKAGE_PAID_ID:
      return 'packagePaid';
    case SYS_PACKAGE_SPACE_FEE_ID:
      return 'spaceFee';
    default:
      // 非数字 ID 且名称命中抵扣：早期系统行，同样要进分栏而不是只冲净额
      return !isRealProductId(item.productId) &&
        isDeductionProductName(item.productName)
        ? resolveHistoricalDeductionBucket(item.productName)
        : 'item';
  }
};

/** 计费模式中文标签（与前端 BILLING_MODE_CONFIG 对齐）。 */
const BILLING_MODE_LABEL: Record<string, string> = {
  timed: '纯计时',
  items: '纯消费',
  mixed: '混合',
  countdown: '倒计时',
};

/** 支付方式中文标签（与前端空间小票 PAYMENT_METHOD_LABEL 对齐）。 */
const PAYMENT_METHOD_LABEL: Record<string, string> = {
  cash: '现金',
  wechat: '微信',
  alipay: '支付宝',
  card: '刷卡',
  groupon_voucher: '团购券',
  platform: '平台',
  other: '其他',
};

/** 空间套餐履约明细行（小票与普通商品同格式展示，不带价格）。 */
export interface SpacePrintPackageItem {
  name: string;
  quantity: number;
  kind: 'goods' | 'service';
  /** 单位快照（如 瓶 / 次） */
  unit?: string | null;
  /** 冻结规格名称快照（无规格缺省） */
  specNames?: string[];
}

/** 空间消费小票的商品明细行。 */
export interface SpacePrintItem {
  name: string;
  quantity: number;
  /** 销售单价（元）。 */
  unitPrice: number;
  /** 行小计金额（元）。 */
  subtotal: number;
  /** 行来源：member_self_order=会员自助下单（已在线支付）。 */
  sourceType?: string | null;
  /** 行来源支付渠道：balance=储值余额 / wechat=微信支付（仅自助下单行有值）。 */
  sourceChannel?: string | null;
  /** 规格名（如 ["大杯","热"]），无规格时不下发；打印时另起一行展示。 */
  specNames?: string[] | null;
}

/** 空间消费小票打印数据（金额均由后端分转元计算，前端只读展示）。 */
export interface SpacePrintOrder {
  orderNo: string;
  /** 门店名称（浏览器小票抬头直接使用，避免前端另拉一次门店信息）。 */
  storeName: string;
  /** 空间名称（如 A02（小包））。 */
  spaceName: string;
  /** 空间类型名称（如 包间）。 */
  spaceType: string;
  guestName: string | null;
  guestCount: number | null;
  /** 开台时间（YYYY-MM-DD HH:mm，Asia/Shanghai）。 */
  startTimeLabel: string;
  /** 结账时间（YYYY-MM-DD HH:mm，Asia/Shanghai）。 */
  endTimeLabel: string;
  /** 开台时间戳（毫秒）：浏览器小票复用的时间入参，禁止用补打时间替代。 */
  startedAt: number;
  /** 结账时间戳（毫秒）：浏览器小票复用的时间入参，禁止用补打时间替代。 */
  settledAt: number;
  /** 时长描述（如 2 小时 30 分钟）。 */
  durationLabel: string;
  /** 计费模式中文标签（纯计时/纯消费/混合/倒计时）。 */
  billingModeLabel: string;
  /** 台位费单价（元/小时，countdown 模式为固定台位费）。 */
  hourlyRate: number | null;
  /** 台位费金额（元）。 */
  timeCost: number;
  /** 台位费标签（固定 / 按单价 / 2小时30分钟），用于「商品合计」下方汇总行。 */
  timeFeeLabel: string;
  /** 消费商品明细（已剔除台位费与抵扣类系统行）。 */
  items: SpacePrintItem[];
  /** 商品费用合计（元）。 */
  itemsCost: number;
  /** 续费抵扣金额（元）。 */
  renewDeduction: number;
  /** 预付抵扣金额（元）。 */
  prepaidDeduction: number;
  /** 自助下单已支付商品抵扣合计（元）。 */
  selfOrderDeduction: number;
  /** 会员卡权益抵扣金额（元）：属于付款方式变更，不是折价，单独成行展示。 */
  cardDeduction: number;
  /**
   * 开台团购券券面金额（元）：纯消费模式下券面记为本次消费（计入营业额），
   * 同时等额冲抵应付，故不进商品明细区，只在汇总区单列。非券单为 0。
   */
  voucherConsumption: number;
  /** 空间套餐名称（非套餐会话为空） */
  packageName?: string | null;
  /** 空间套餐已含履约明细（商品/服务，只读） */
  packageItems?: SpacePrintPackageItem[];
  /** 空间套餐规则：no_fee / waived / included_minutes / separately_timed */
  packageSpacePolicy?: string | null;
  /** 空间套餐含时规则包含的分钟数 */
  packageIncludedMinutes?: number | null;
  /** 空间套餐券单真实已付金额（元）：与等额抵扣相消，不计入现场应付 */
  packagePaid?: number;
  /** 空间费用（元）：含时超时/另计空间费，非套餐会话为 0 */
  spaceFee?: number;
  /** 空间费用标签（含时规则如「含180分钟·超时 30分钟」），无空间费用行时缺省 */
  spaceFeeLabel?: string;
  /** 应付总额（元，消费 - 抵扣，可能为负数表示应退）。 */
  totalAmount: number;
  /** 支付方式原始枚举值（浏览器小票样式入参，展示仍用中文标签）。 */
  paymentMethod: string;
  /** 支付方式中文标签。 */
  paymentMethodLabel: string;
  note: string | null;
  operatorName: string | null;
}

/** 计费模式中文标签；未登记的枚举值原样透出，避免票面出现空白。 */
export const resolveBillingModeLabel = (billingMode: string): string =>
  BILLING_MODE_LABEL[billingMode] ?? billingMode;

/**
 * 支付方式中文标签；未登记的枚举值原样透出，避免票面出现空白。
 * 团购券支付与开台团购平台同口径展示：纯利宝/美团/抖音/京东显示「XX团购」，
 * 其余平台保持平台名，缺少平台时回退「团购券」。
 */
export const resolvePaymentMethodLabel = (
  paymentMethod: string,
  grouponPlatform?: string | null,
): string => {
  if (paymentMethod === 'groupon_voucher') {
    const platform = grouponPlatform?.trim();
    if (platform) {
      const zh = resolveGrouponPlatformZh(platform);
      return RECEIPT_GROUPON_PLATFORM_SUFFIX_LABELS.includes(zh)
        ? `${zh}团购`
        : zh;
    }
  }
  return PAYMENT_METHOD_LABEL[paymentMethod] ?? paymentMethod;
};

/** 规格名快照 JSON → string[]；非数组或空数组视为无规格。 */
export const parseSpecNames = (value: unknown): string[] | null => {
  if (!Array.isArray(value)) return null;
  const names = value.filter(
    (item): item is string => typeof item === 'string',
  );
  return names.length > 0 ? names : null;
};

/** 剥离商品名尾部的规格后缀「（规格1/规格2）」。 */
export const stripSpecSuffix = (name: string): string =>
  (name ?? '').replace(/（[^）]*）\s*$/, '');

/** 从台位费行商品名中提取标签：台位费（固定）→ 固定；台位费 2小时30分钟 → 2小时30分钟。 */
export const resolveTimeFeeLabel = (productName: string): string =>
  (productName ?? '')
    .replace(/^台位费\s*/, '')
    .replace(/^[（(]/, '')
    .replace(/[）)]$/, '')
    .trim();

/** 从空间费用行商品名中提取标签：空间费用（超时 30分钟）→ 超时 30分钟；空间费用 30分钟 → 30分钟。 */
export const resolveSpaceFeeLabel = (productName: string): string =>
  (productName ?? '')
    .replace(/^空间费用\s*/, '')
    .replace(/^[（(]/, '')
    .replace(/[）)]$/, '')
    .trim();

/** 是否为空间费用减免规则（no_fee=配置页「减免」；waived=本次免空间费） */
const isReceiptSpaceFeeWaivedPolicy = (policy?: string | null): boolean =>
  policy === 'no_fee' || policy === 'waived';

/**
 * 空间费用展示标签（票面口径）：
 * - 含时规则固定带「含N分钟」，有超时时追加「· 超时 xxx」；
 * - 减免规则固定为「减免」；
 * - 其余规则沿用空间费用行提取的标签（如「30分钟」）。
 */
export const resolveReceiptSpaceFeeLabel = (params: {
  policy?: string | null;
  includedMinutes?: number | null;
  overtimeLabel?: string;
}): string | undefined => {
  const { policy, includedMinutes, overtimeLabel } = params;
  if (policy === 'included_minutes') {
    const base = `含${includedMinutes ?? 0}分钟`;
    // 热敏机中文模式下半角空格按全角宽度出纸，分隔符两侧不留空格
    return overtimeLabel ? `${base}·${overtimeLabel}` : base;
  }
  if (isReceiptSpaceFeeWaivedPolicy(policy)) {
    return '减免';
  }
  return overtimeLabel || undefined;
};

/** 票面空间费用行是否展示：有金额，或为含时/减免规则（未收/未超时也展示 0 元） */
export const shouldShowReceiptSpaceFee = (params: {
  spaceFee?: number | null;
  packageSpacePolicy?: string | null;
}): boolean => {
  if ((params.spaceFee ?? 0) > 0) return true;
  const policy = params.packageSpacePolicy;
  return policy === 'included_minutes' || isReceiptSpaceFeeWaivedPolicy(policy);
};

/** 票面空间费用行标题：减免规则用全角括号「空间费用（减免）」，其余沿用半角括号标签 */
export const formatReceiptSpaceFeeTitle = (label?: string): string => {
  if (!label) return '空间费用';
  if (label === '减免') return '空间费用（减免）';
  return `空间费用 (${label})`;
};

/** 格式化时间戳为 YYYY-MM-DD HH:mm（Asia/Shanghai，与扫码点餐打印一致）。 */
export const formatReceiptDateTime = (date: Date): string => {
  const parts = new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  })
    .formatToParts(date)
    .reduce<Record<string, string>>((result, part) => {
      result[part.type] = part.value;
      return result;
    }, {});
  return `${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute}`;
};

/** 格式化时长为「x小时y分钟 / y分钟 / 不足1分钟」（与前端 formatDurationLabel 对齐）。
 *  数字与汉字之间不留半角空格：热敏机中文模式下空格按全角宽度出纸，会拉出一个字的缝。 */
export const formatReceiptDuration = (start: Date, end: Date): string => {
  const sec = Math.floor((end.getTime() - start.getTime()) / 1000);
  if (sec < 60) return '不足1分钟';
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  return h > 0 ? `${h}小时${m > 0 ? `${m}分钟` : ''}`.trim() : `${m}分钟`;
};
