// 扫码点餐小票文本右对齐工具：按 80mm 热敏纸 32 半角列宽计算显示宽度，统一金额列右对齐
/** 80mm 热敏纸单行半角列数（与分隔线宽度一致）。 */
export const RECEIPT_LINE_WIDTH = 32;

/** 最小字段间距（半角空格数）：内容超宽时兜底，避免左右文案粘连。 */
const MIN_AMOUNT_GAP = 2;

/** 是否按全角（2 列）计宽的字符区间（CJK 及全角符号，含全角 ￥）。 */
const isFullWidthCodePoint = (codePoint: number): boolean =>
  (codePoint >= 0x1100 && codePoint <= 0x115f) ||
  (codePoint >= 0x2e80 && codePoint <= 0xa4cf) ||
  (codePoint >= 0xac00 && codePoint <= 0xd7a3) ||
  (codePoint >= 0xf900 && codePoint <= 0xfaff) ||
  (codePoint >= 0xfe30 && codePoint <= 0xfe6f) ||
  (codePoint >= 0xff00 && codePoint <= 0xff60) ||
  (codePoint >= 0xffe0 && codePoint <= 0xffe6);

/** 计算文本在热敏小票上的显示宽度（全角字符 2 列、半角字符 1 列）。 */
export const measureReceiptDisplayWidth = (text: string): number => {
  let width = 0;
  for (const char of text) {
    const codePoint = char.codePointAt(0) ?? 0;
    width += isFullWidthCodePoint(codePoint) ? 2 : 1;
  }
  return width;
};

/**
 * 右对齐金额行：左侧文案 + 空格填充 + 右侧金额，使金额右边缘对齐 32 列。
 * 内容超宽时至少保留 2 个半角空格，避免左右文案粘连。
 */
export const rightAlignReceiptAmount = (
  left: string,
  right: string,
  lineWidth = RECEIPT_LINE_WIDTH,
): string => {
  const gap = Math.max(
    MIN_AMOUNT_GAP,
    lineWidth -
      measureReceiptDisplayWidth(left) -
      measureReceiptDisplayWidth(right),
  );
  return `${left}${' '.repeat(gap)}${right}`;
};
