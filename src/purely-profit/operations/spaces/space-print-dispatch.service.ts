import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { PrismaService } from '../../../prisma/prisma.service';
import { SpacePrintDataService } from './space-print-data.service';
import { SpacePrintSubmitLockService } from './space-print-submit-lock.service';
import { FeiePrintService } from '../scan-ordering/feie-print.service';
import { UsbPrintService } from '../scan-ordering/usb-print.service';
import { PrintAgentService } from '../scan-ordering/print-agent.service';
import { EscPosTicketBuilder } from '../scan-ordering/escpos-ticket.builder';
import {
  buildSpaceCloudTicketContent,
  buildSpaceEscPosTicket,
} from './space-print-ticket.shared';
import {
  REPRINT_AUTO_RETRY_BLOCK_MS,
  REPRINT_DEDUPE_WINDOW_MS,
  SPACE_PRINT_TARGET,
} from './space-print.constants';
import type { SpacePrintSettings } from './space-print-settings.service';
import type {
  SpaceLatestPrintTask,
  SpacePrintDispatchResult,
  SpacePrintSubmitOutcome,
} from './space-print.types';

/**
 * 空间消费小票下发编排：防重闸门、补打去重、并发占位与云/USB 通道下发。
 * 依赖扫码点餐的打印通道基础设施，但与扫码点餐的配置、内容与目标完全隔离。
 */
@Injectable()
export class SpacePrintDispatchService {
  private readonly logger = new Logger(SpacePrintDispatchService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly printDataService: SpacePrintDataService,
    private readonly feiePrintService: FeiePrintService,
    private readonly usbPrintService: UsbPrintService,
    private readonly agentService: PrintAgentService,
    private readonly ticketBuilder: EscPosTicketBuilder,
    private readonly submitLock: SpacePrintSubmitLockService,
  ) {}

  /**
   * 「上一张仍可能出纸」闸门：三个下发入口（结账首打 / 会话补打 / 销售记录补打）
   * 共用，与当前通道无关。
   *
   * 台账只记录 USB/代理任务，因此这里挡的是「上一张 USB 票还没落定」的情况：
   * 占位锁只活 30 秒，切通道或锁过期后若不查台账，同一张票会再发一份。
   * submitted 且未超窗 → 拒绝；failed / printed / 超窗 → 放行（超窗视为链路异常，
   * 代理长期离线时不能永久堵住人工补打）。
   *
   * @returns 最近一条任务，供调用方复用（如按 taskId 释放失败任务的锁）
   */
  async assertNoInflightTicket(
    storeId: number,
    saleOrderId: number,
  ): Promise<SpaceLatestPrintTask | null> {
    const latest = await this.agentService.findLatestTask(storeId, {
      domain: 'space',
      saleOrderId,
      target: SPACE_PRINT_TARGET,
    });
    if (
      latest?.status === 'submitted' &&
      Date.now() - latest.createdAt.getTime() <= REPRINT_AUTO_RETRY_BLOCK_MS
    ) {
      throw new ConflictException(
        '该订单上一张小票仍在打印中，请稍后确认出纸结果',
      );
    }
    return latest;
  }

  /** 浏览器通道补打占位：先过防重闸门，再原子占用设备路径同一把出票锁。 */
  async reserveBrowserSlot(
    storeId: number,
    saleOrderId: number,
  ): Promise<void> {
    // 浏览器通道不下发设备，但「同一订单仍可能出纸」的两条路径都要拦：
    // 1) 台账停在 submitted：代理已落盘、正在自动补打；
    // 2) 设备请求（cloud/usb）正在下发或即将下发。
    // 第 2 条不能只查一次锁：设备请求可能已经读完通道、还没抢锁，
    // 浏览器查空后设备再抢锁成功 → 两边都出票。因此浏览器也必须
    // 原子占用同一把出票占位（SET NX），与设备路径真正竞争同一资源。
    await this.assertNoInflightTicket(storeId, saleOrderId);
    // 占位不主动释放：它要覆盖「前端弹打印框 → 出纸」这段窗口，
    // 期间设备路径抢锁会 409，租约到期后自然恢复可重试。
    await this.submitLock.acquire(storeId, saleOrderId, 'browser');
  }

  /**
   * 补打去重 + 并发占位（结账打印与销售记录补打共用，撞在一起也不会重复出票）。
   * 失败任务不拦截，允许立即重试；仍可能自动重试的 submitted 任务拒绝再发。
   */
  async submitWithDedupe(
    storeId: number,
    saleOrderId: number,
    settings: SpacePrintSettings,
  ): Promise<SpacePrintSubmitOutcome> {
    const channel = settings.spacePrintChannel;
    if (channel === 'usb') {
      const reused = await this.findReusableUsbTask(storeId, saleOrderId);
      if (reused) return reused;
    }
    // 与当前通道无关：本单上一次下发若仍可能出纸（代理在自动补打、台账停在
    // submitted），任何通道都不能再发。判定收敛在 assertNoInflightTicket，
    // 结账首打与浏览器补打走同一个口子，避免只堵住其中一条。
    const latest = await this.assertNoInflightTicket(storeId, saleOrderId);
    // 只有「这张票已被代理判定最终失败」才允许提前释放它占用的锁：
    // 按 taskId 做 compare-and-delete，锁值已被另一终端换成新任务时不会误删。
    // 不按订单无条件删锁——那会让两个终端同时补打各自删掉对方的锁（双双重复下发），
    // 也会让云打印超时（结果未知、锁必须保留）后的立即补打绕过锁再次下发。
    if (channel === 'usb' && latest?.status === 'failed') {
      await this.submitLock.release(storeId, saleOrderId, latest.taskId);
    }
    const dispatched = await this.dispatchOrder(
      storeId,
      saleOrderId,
      settings,
      // 补打不得用补打人覆盖原收银员：只有落库快照缺失时留空
      null,
    );
    // 只有代理下发才会拿到本地任务 ID：云打印与服务器本机 USB 都没有代理台账，
    // 拿飞鹅订单号/本机回执去查台账必然查不到，查询异常还会把「已受理」打成失败。
    const taskId = dispatched.taskId;
    if (!taskId) {
      return { ...dispatched, status: 'submitted' };
    }
    return this.resolveReceiptOutcome(storeId, saleOrderId, {
      ...dispatched,
      taskId,
    });
  }

  /**
   * 按门店通道下发（cloud / usb），内部完成并发占位、任务绑定与失败释放。
   * operatorFallback 只影响 USB 票面「操作员」缺失时的兜底，补打传 null。
   */
  async dispatchOrder(
    storeId: number,
    saleOrderId: number,
    settings: SpacePrintSettings,
    operatorFallback: string | null,
  ): Promise<SpacePrintDispatchResult> {
    const channel = settings.spacePrintChannel;
    if (channel !== 'cloud' && channel !== 'usb') {
      throw new BadRequestException(
        '空间小票打印通道未启用云/USB 打印，请先在打印设置中配置',
      );
    }
    const lockToken = await this.submitLock.acquire(
      storeId,
      saleOrderId,
      channel,
    );
    try {
      const submitted: { orderId: string; taskId: string | null } =
        channel === 'cloud'
          ? {
              orderId: await this.printCloud(storeId, saleOrderId, settings),
              taskId: null,
            }
          : await this.printUsb(
              storeId,
              saleOrderId,
              settings,
              operatorFallback,
            );
      // 锁值升级为该任务 ID：之后「确认这张票最终失败」时才能精确释放，
      // 避免按订单无条件删锁把另一终端正在下发的锁一起删掉（→ 重复出票）。
      await this.submitLock.bindTask(
        storeId,
        saleOrderId,
        lockToken,
        submitted.orderId,
      );
      return { ...submitted, channel };
    } catch (error) {
      // 三态处理：
      // - 明确失败（配置/资源错误、USB 通道未送达）→ 释放占位，允许立即重试
      // - 结果未知（云打印超时/网络中断）→ 保留占位到期自然过期，
      //   避免飞鹅其实已收单又立刻重发一张
      if (this.isDefiniteFailure(error, channel)) {
        await this.submitLock.release(storeId, saleOrderId, lockToken);
      }
      throw error;
    }
  }

  /** 去重窗口内的 USB 代理任务复用（仅当前通道也是 usb 时成立）。 */
  private async findReusableUsbTask(
    storeId: number,
    saleOrderId: number,
  ): Promise<SpacePrintSubmitOutcome | null> {
    // 代理台账只记录 USB/代理任务：命中台账只可能是历史 USB 任务。
    // 因此「去重复用」只在当前通道也是 usb 时才成立——否则改成云打印后
    // 会直接复用旧 USB 任务、根本没下发云，却仍回「已提交」。
    const recent = await this.agentService.findRecentActiveTask(storeId, {
      domain: 'space',
      saleOrderId,
      target: SPACE_PRINT_TARGET,
      withinMs: REPRINT_DEDUPE_WINDOW_MS,
    });
    if (!recent) return null;
    // 回带台账真实通道与真实状态：printed 时前端提示「刚刚已打印」，
    // 不能再对一条已出票的旧任务说「已提交、请确认出纸」。
    return {
      orderId: recent.taskId,
      status: recent.status,
      channel: 'usb',
      taskId: recent.taskId,
    };
  }

  /** 跟踪本次 USB 代理任务回执：查询失败不把「已下发」误判为「失败」。 */
  private async resolveReceiptOutcome(
    storeId: number,
    saleOrderId: number,
    dispatched: SpacePrintDispatchResult & { taskId: string },
  ): Promise<SpacePrintSubmitOutcome> {
    // 跟踪本次任务而不是只回「已提交」：USB 代理秒级回执能直接带回真实出纸结果。
    // 回执查询本身失败不能让「已下发」变成「失败」——前端据此提示重试补打，
    // 收银员会再打一张，而设备那边第一张其实已经出纸。
    try {
      const receipt = await this.agentService.findTaskById(
        storeId,
        dispatched.taskId,
        { domain: 'space', saleOrderId, target: SPACE_PRINT_TARGET },
      );
      return {
        ...dispatched,
        status: receipt?.status ?? 'submitted',
      };
    } catch (error) {
      this.logger.warn(
        `[space-print] 回执查询失败，按已提交处理 storeId=${storeId} saleOrderId=${saleOrderId} taskId=${dispatched.taskId} reason=${error instanceof Error ? error.name : 'UnknownError'}`,
      );
      return { ...dispatched, status: 'submitted' };
    }
  }

  /** 云打印：组装飞鹅标签内容并下发到配置的云打印机。 */
  private async printCloud(
    storeId: number,
    saleOrderId: number,
    settings: SpacePrintSettings,
  ): Promise<string> {
    const sn = settings.spaceCloudPrinterSn;
    if (!sn) {
      throw new BadRequestException(
        '空间打印未配置云打印机 SN，请先在打印设置中配置',
      );
    }
    const order = await this.printDataService.loadOrder(storeId, saleOrderId);
    const store = await this.prisma.store.findUnique({
      where: { id: storeId },
      select: { name: true },
    });
    const content = buildSpaceCloudTicketContent(store?.name, order);
    return this.feiePrintService.printMessage(sn, content);
  }

  /** USB 打印：组装 ESC/POS 字节流，代理推送优先，本机回退。 */
  private async printUsb(
    storeId: number,
    saleOrderId: number,
    settings: SpacePrintSettings,
    operatorFallback: string | null,
  ): Promise<{ orderId: string; taskId: string | null }> {
    const order = await this.printDataService.loadOrder(storeId, saleOrderId);
    const store = await this.prisma.store.findUnique({
      where: { id: storeId },
      select: { name: true },
    });
    const ticket = buildSpaceEscPosTicket(order, store?.name, operatorFallback);
    const data = this.ticketBuilder.buildSpaceTicket(ticket);

    if (await this.agentService.isAgentBound(storeId)) {
      // target 沿用 cashier：Go 代理 resolvePrinter 只区分 kitchen，其余目标（含协议
      // 预留的 space）一律走门店「收银台」打印机，与空间小票落到同一台的预期一致。
      // deviceId 让代理按门店选择落到具体打印机；旧代理忽略该字段时行为不变。
      const result = await this.agentService.dispatch(
        storeId,
        {
          taskId: PrintAgentService.newTaskId(),
          target: 'cashier',
          deviceId: settings.spaceUsbPrinter ?? undefined,
          dataBase64: data.toString('base64'),
        },
        { domain: 'space', saleOrderId },
      );
      if (!result.ok) {
        throw new ServiceUnavailableException(result.message);
      }
      // 代理任务：taskId 即回执查询键（本机提交没有代理台账）
      return { orderId: result.taskId, taskId: result.taskId };
    }
    const receiptId = await this.usbPrintService.printRaw(
      data,
      settings.spaceUsbPrinter ?? undefined,
    );
    return { orderId: receiptId, taskId: null };
  }

  /**
   * 明确未送达的判定：
   * - 参数/资源类异常（未配置 SN、订单不存在）一定没发出去；
   * - USB 通道失败（代理离线、本机写设备失败）也没有进入打印；
   * - 云通道的失败可能是超时（飞鹅已收单），按「结果未知」处理，保留占位。
   */
  private isDefiniteFailure(error: unknown, channel: 'cloud' | 'usb'): boolean {
    if (error instanceof BadRequestException) return true;
    return channel === 'usb';
  }
}
