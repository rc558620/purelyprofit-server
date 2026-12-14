import type { SpacePrintChannel } from './space-print-settings.service';
import type { SpacePrintOrder } from './space-print-receipt.shared';
import type { PrintAgentService } from '../scan-ordering/print-agent.service';

export interface SpacePrintSubmitResult {
  orderId: string;
  channel: SpacePrintChannel;
}

/** 补打结果：status=submitted 已下发 / printed 代理已出纸 / failed 失败。 */
export interface SpacePrintReprintResult extends SpacePrintSubmitResult {
  status: string;
}

/**
 * 销售记录补打结果：通道由后端一次决定，前端不得回退到其他通道。
 * - browser：只回权威快照，前端渲染 80mm 小票后调用浏览器打印，不下发设备
 * - cloud / usb：已下发（submitted），是否出纸以回执/人工确认为准
 * - off：门店已关闭空间小票打印，前端提示去设置里开启
 */
export interface SpaceSalesReceiptResult {
  channel: SpacePrintChannel;
  /**
   * snapshot=浏览器快照 / submitted=已下发 / printed=去重窗口内命中已出票任务（未重复下发）
   * / off=门店已关闭打印。
   */
  status: 'snapshot' | 'submitted' | 'printed' | 'off';
  /** 设备任务 ID（云打印=飞鹅订单号；USB 本机=提交回执）；browser/off 为 null。 */
  orderId: string | null;
  /** USB 代理任务 ID（用于按本次任务查回执）；仅代理下发时有值。 */
  taskId: string | null;
  /** browser 通道的权威小票快照；其余通道为 null（低权限端拿不到设备配置）。 */
  snapshot: SpacePrintOrder | null;
}

/** 代理台账「最近一条任务」：闸门判定只需要这几个字段。 */
export type SpaceLatestPrintTask = NonNullable<
  Awaited<ReturnType<PrintAgentService['findLatestTask']>>
>;

/** 内部下发结果：额外回带 USB 代理 taskId，用于「只核对本次任务」的回执查询。 */
export interface SpacePrintDispatchResult {
  orderId: string;
  channel: 'cloud' | 'usb';
  taskId: string | null;
}

/** 去重 + 占位后的提交结果（补打与销售记录补打共用）。 */
export interface SpacePrintSubmitOutcome {
  orderId: string;
  /** 命中「去重复用」时回带当前配置通道（可能为 browser/off，便于前端提示）。 */
  channel: SpacePrintChannel;
  /** USB 代理任务 ID；仅代理下发时有值。 */
  taskId: string | null;
  status: string;
}
