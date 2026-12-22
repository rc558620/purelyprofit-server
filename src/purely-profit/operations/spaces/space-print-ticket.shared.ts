import type { SpacePrintOrder } from './space-print-receipt.shared';
import type { SpaceEscPosTicket } from '../scan-ordering/escpos-ticket.builder';

/** 云打印文本分隔线（与 80mm 小票宽度对齐）。 */
const CLOUD_DIVIDER = '--------------------------------';

/** 是否为空间套餐小票（套餐已含/套餐已付/空间费用任一存在即按套餐分组展示） */
const isPackageOrder = (order: SpacePrintOrder): boolean =>
  Boolean(order.packageName) ||
  (order.packageItems?.length ?? 0) > 0 ||
  (order.packagePaid ?? 0) > 0 ||
  (order.spaceFee ?? 0) > 0;

/** 云打印商品明细区：含商品行、规格行与商品合计（套餐单分「套餐已含/额外消费」） */
const buildCloudItemLines = (order: SpacePrintOrder): string[] => {
  const lines: string[] = [];
  if (isPackageOrder(order)) {
    if (order.packageName) {
      lines.push(`套餐：${order.packageName}<BR>`);
    }
    const packageItems = order.packageItems ?? [];
    if (packageItems.length > 0) {
      lines.push('套餐已含<BR>');
      packageItems.forEach((item) => {
        const specSuffix =
          item.specNames && item.specNames.length > 0
            ? ` [${item.specNames.join('、')}]`
            : '';
        lines.push(
          `${item.name}${specSuffix} x${item.quantity}  (套餐已含)<BR>`,
        );
      });
    }
    if (order.items.length > 0) {
      lines.push('额外消费<BR>');
      order.items.forEach((item) => {
        const name =
          item.sourceType === 'member_self_order'
            ? `${item.name} (自助)`
            : item.name;
        lines.push(
          `${name} x${item.quantity}  ￥${item.subtotal.toFixed(2)}<BR>`,
        );
        if (item.specNames && item.specNames.length > 0) {
          lines.push(`  ${item.specNames.join('、')}<BR>`);
        }
      });
      lines.push(`额外消费合计：￥${order.itemsCost.toFixed(2)}<BR>`);
    }
    return lines;
  }
  if (order.items.length === 0) return [];
  lines.push('商品明细<BR>');
  order.items.forEach((item) => {
    // 自助下单商品：商品名后拼「 (自助)」标注（半角括号，热敏机 ASCII 字库最规整）
    const name =
      item.sourceType === 'member_self_order'
        ? `${item.name} (自助)`
        : item.name;
    lines.push(`${name} x${item.quantity}  ￥${item.subtotal.toFixed(2)}<BR>`);
    // 规格另起一行（对齐餐饮扫码点餐小票口径）
    if (item.specNames && item.specNames.length > 0) {
      lines.push(`  ${item.specNames.join('、')}<BR>`);
    }
  });
  lines.push(`商品合计：￥${order.itemsCost.toFixed(2)}<BR>`);
  return lines;
};

/** 云打印汇总区：台位费/空间费用、套餐已付/券面消费与各类抵扣行。 */
const buildCloudSummaryLines = (order: SpacePrintOrder): string[] => {
  const lines: string[] = [];
  if (isPackageOrder(order)) {
    // 套餐已付：券在 purelyClub 已付，与等额已付行相消，只结清套餐本身
    if ((order.packagePaid ?? 0) > 0) {
      lines.push(`套餐已付：￥${order.packagePaid!.toFixed(2)}<BR>`);
    }
    // 空间费用：含时超时/另计，现场真实营收
    if ((order.spaceFee ?? 0) > 0) {
      const label = order.spaceFeeLabel ? ` (${order.spaceFeeLabel})` : '';
      lines.push(`空间费用${label}：￥${order.spaceFee!.toFixed(2)}<BR>`);
    }
  } else if (order.timeCost > 0) {
    // 台位费：不占商品明细行，作为「商品合计」下方的单列汇总行
    lines.push(
      `台位费 (${order.timeFeeLabel})：￥${order.timeCost.toFixed(2)}<BR>`,
    );
  }
  // 券面消费行：券面已在 purelyClub 付过，与下方「预付抵扣」等额冲抵。
  // 两行必须成对出现，否则票面只剩单向抵扣，明细加总与合计对不上。
  if (order.voucherConsumption > 0) {
    lines.push(
      `券面消费 (团购券)：￥${order.voucherConsumption.toFixed(2)}<BR>`,
    );
  }
  // 套餐已付抵扣：与「套餐已付」等额反号，仅结清套餐在线已付，不抵加购/空间费
  if (isPackageOrder(order) && (order.packagePaid ?? 0) > 0) {
    lines.push(`套餐已付抵扣：-￥${order.packagePaid!.toFixed(2)}<BR>`);
  }
  if (order.renewDeduction > 0) {
    lines.push(`续费抵扣：-￥${order.renewDeduction.toFixed(2)}<BR>`);
  }
  if (order.prepaidDeduction > 0) {
    lines.push(`预付抵扣：-￥${order.prepaidDeduction.toFixed(2)}<BR>`);
  }
  if (order.selfOrderDeduction > 0) {
    lines.push(
      `自助下单 (已支付)：-￥${order.selfOrderDeduction.toFixed(2)}<BR>`,
    );
  }
  // 卡抵扣是「付款方式从现金换成卡权益」，营业额里台位费仍存在，故单列冲减
  if (order.cardDeduction > 0) {
    lines.push(`会员卡抵扣：-￥${order.cardDeduction.toFixed(2)}<BR>`);
  }
  return lines;
};

/** 组装飞鹅云打印标签内容（字段与顺序对齐 80mm 小票口径）。 */
export function buildSpaceCloudTicketContent(
  storeName: string | null | undefined,
  order: SpacePrintOrder,
): string {
  const lines: string[] = [];
  lines.push(`<CB>${storeName ?? '门店'}</CB><BR>`);
  lines.push('<C>消费小票</C><BR>');
  lines.push(`空间：${order.spaceName}<BR>`);
  // 顾客与人数合并一行：顾客在前、人数在后，中间留两个半角空格作间距
  const guestInfoParts: string[] = [];
  if (order.guestName) {
    guestInfoParts.push(`顾客：${order.guestName}`);
  }
  if (order.guestCount != null) {
    // 数字与汉字之间不留半角空格：热敏机中文模式下空格按全角宽度出纸，会拉出一个字的缝
    guestInfoParts.push(`人数：${order.guestCount}人`);
  }
  if (guestInfoParts.length > 0) {
    lines.push(`${guestInfoParts.join('  ')}<BR>`);
  }
  lines.push(`开台：${order.startTimeLabel}<BR>`);
  lines.push(`结账：${order.endTimeLabel}<BR>`);
  lines.push(`时长：${order.durationLabel}<BR>`);
  lines.push(`计费：${order.billingModeLabel}<BR>`);
  if (order.hourlyRate != null) {
    const rateLabel = isPackageOrder(order) ? '空间费率' : '台位费单价';
    lines.push(`${rateLabel}：￥${order.hourlyRate.toFixed(2)}/小时<BR>`);
  }
  lines.push(`${CLOUD_DIVIDER}<BR>`);
  lines.push(...buildCloudItemLines(order));
  lines.push(...buildCloudSummaryLines(order));
  lines.push(`${CLOUD_DIVIDER}<BR>`);
  // 合计可能为负数（应退），与 USB 通道一致保持常规字重
  lines.push(`合计：￥${order.totalAmount.toFixed(2)}<BR>`);
  lines.push(`支付方式：${order.paymentMethodLabel}<BR>`);
  if (order.note) {
    lines.push(`备注：${order.note}<BR>`);
  }
  if (order.operatorName) {
    lines.push(`操作员：${order.operatorName}<BR>`);
  }
  lines.push('<BR>');
  lines.push('<C>谢谢惠顾，欢迎再次光临</C><BR>');
  lines.push('<CUT>');
  return lines.join('');
}

/** 组装 ESC/POS 空间小票结构（operatorFallback 只补缺失的操作员）。 */
export function buildSpaceEscPosTicket(
  order: SpacePrintOrder,
  storeName: string | null | undefined,
  operatorFallback: string | null,
): SpaceEscPosTicket {
  return {
    storeName: storeName ?? '',
    title: '消费小票',
    spaceName: order.spaceName,
    guestName: order.guestName,
    guestCount: order.guestCount,
    startTimeLabel: order.startTimeLabel,
    endTimeLabel: order.endTimeLabel,
    durationLabel: order.durationLabel,
    billingModeLabel: order.billingModeLabel,
    hourlyRate: order.hourlyRate,
    timeCost: order.timeCost,
    timeFeeLabel: order.timeFeeLabel,
    items: order.items,
    itemsCost: order.itemsCost,
    renewDeduction: order.renewDeduction,
    prepaidDeduction: order.prepaidDeduction,
    selfOrderDeduction: order.selfOrderDeduction,
    cardDeduction: order.cardDeduction,
    voucherConsumption: order.voucherConsumption,
    ...(order.packageName ? { packageName: order.packageName } : {}),
    ...(order.packageItems && order.packageItems.length > 0
      ? { packageItems: order.packageItems }
      : {}),
    packagePaid: order.packagePaid ?? 0,
    spaceFee: order.spaceFee ?? 0,
    ...(order.spaceFeeLabel ? { spaceFeeLabel: order.spaceFeeLabel } : {}),
    totalAmount: order.totalAmount,
    paymentMethodLabel: order.paymentMethodLabel,
    note: order.note,
    operatorName: order.operatorName ?? operatorFallback,
    footer: '谢谢惠顾，欢迎再次光临',
  };
}
