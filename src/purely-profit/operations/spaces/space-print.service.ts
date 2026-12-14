import {
  BadRequestException,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { PrismaService } from '../../../prisma/prisma.service';
import { CommerceAccessService } from '../../commerce/commerce-access.service';
import { SpacePrintSettingsService } from './space-print-settings.service';
import type { SpacePrintSettings } from './space-print-settings.service';
import {
  RECENT_SETTLED_ORDER_DEFAULT_LIMIT,
  SpacePrintDataService,
} from './space-print-data.service';
import type { SpaceRecentSettledOrder } from './space-print-data.service';
import { FeiePrintService } from '../scan-ordering/feie-print.service';
import { UsbPrintService } from '../scan-ordering/usb-print.service';
import type { UsbPrinterInfo } from '../scan-ordering/usb-print.service';
import { PrintAgentService } from '../scan-ordering/print-agent.service';
import { EscPosTicketBuilder } from '../scan-ordering/escpos-ticket.builder';
import { SpacePrintDispatchService } from './space-print-dispatch.service';
import { SPACE_PRINT_TARGET } from './space-print.constants';
import type { AuthenticatedUser } from '../../auth/strategies/jwt.strategy';
import type {
  SpacePrintReprintResult,
  SpacePrintSubmitResult,
  SpaceSalesReceiptResult,
} from './space-print.types';

export type { SpaceRecentSettledOrder } from './space-print-data.service';
export type {
  SpacePrintReprintResult,
  SpacePrintSubmitResult,
  SpaceSalesReceiptResult,
} from './space-print.types';

/**
 * 空间消费小票下发服务（复用扫码点餐的打印通道基础设施）：
 * - cloud：读门店空间小票配置取云打印机 SN，组装飞鹅内容下发
 * - usb：组装 ESC/POS 字节流，已绑定打印代理则推送到门店代理，否则回退服务器本机 USB
 * 与扫码点餐打印完全隔离：各自独立的通道配置、内容组装与打印目标。
 */
@Injectable()
export class SpacePrintService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly commerceAccessService: CommerceAccessService,
    private readonly printSettingsService: SpacePrintSettingsService,
    private readonly printDataService: SpacePrintDataService,
    private readonly feiePrintService: FeiePrintService,
    private readonly usbPrintService: UsbPrintService,
    private readonly agentService: PrintAgentService,
    private readonly ticketBuilder: EscPosTicketBuilder,
    private readonly dispatchService: SpacePrintDispatchService,
  ) {}

  /** 商家端下发空间消费小票打印任务（按门店配置通道分派 cloud/usb）。 */
  async printForMerchant(
    user: AuthenticatedUser,
    saleOrderId: number,
  ): Promise<SpacePrintSubmitResult> {
    const storeId = await this.resolveMerchantStoreId(user);
    // 一次读取配置并在整条链路内复用：避免出票期间改配置导致「选通道用旧值、
    // 取 SN/设备用新值」的混用，也省掉 cloud/usb 分支里的重复查询。
    const settings = await this.printSettingsService.getByStoreId(storeId);
    // 结账首打也必须过闸门：占位锁只活 30 秒，代理在自动补打时锁早过期，
    // 首打接口被重放（网络重试 / 停留在旧标签页 / 手工调接口）就会出第二张。
    await this.dispatchService.assertNoInflightTicket(storeId, saleOrderId);
    const { orderId, channel } = await this.dispatchService.dispatchOrder(
      storeId,
      saleOrderId,
      settings,
      // 结账当场打印：原结账操作员缺失时才回退到发起人姓名（历史行为）
      user.name ?? null,
    );
    return { orderId, channel };
  }

  /**
   * 补打：按销售订单重新下发小票。
   * 同一订单在去重窗口内已有「已提交/已打印」任务时直接返回该任务，
   * 避免收银员连点造成重复出纸（失败任务不拦截，允许立即重试）。
   */
  async reprintForMerchant(
    user: AuthenticatedUser,
    saleOrderId: number,
  ): Promise<SpacePrintReprintResult> {
    const storeId = await this.resolveMerchantStoreId(user);
    // 先校验订单属于当前门店：跨店 saleOrderId 在这里直接 404
    await this.printDataService.loadOrder(storeId, saleOrderId);
    // 一次读取配置并在整条链路内复用（通道、设备、下发同源）
    const settings = await this.printSettingsService.getByStoreId(storeId);
    const outcome = await this.dispatchService.submitWithDedupe(
      storeId,
      saleOrderId,
      settings,
    );
    return {
      orderId: outcome.orderId,
      status: outcome.status,
      channel: outcome.channel,
    };
  }

  /**
   * 销售记录补打：由后端按当前门店配置一次决定通道，前端不回退。
   *
   * 权限：当前门店同时具备 sales:view、space:view、operation-entry:create。
   * 注意 `RequirePermissions` 多项是 OR，这里在服务层逐项校验实现 AND，
   * 不要求 sales:delete，也不把只能查看销售记录的子账号升级成能出票。
   */
  async printSalesReceiptForMerchant(
    user: AuthenticatedUser,
    saleOrderId: number,
  ): Promise<SpaceSalesReceiptResult> {
    const storeId = await this.resolveSalesReceiptStoreId(user);
    // 一次读取配置：本次请求内选通道、取设备、下发全部复用同一份
    const settings = await this.printSettingsService.getByStoreId(storeId);
    const channel = settings.spacePrintChannel;
    if (channel === 'off') {
      // 明确关闭：不调设备、不弹浏览器打印、不回退其他通道
      return {
        channel,
        status: 'off',
        orderId: null,
        taskId: null,
        snapshot: null,
      };
    }
    // 先校验订单可补打（跨店 / 不存在 / 未结账 / 已退款在这里就被拒，
    // 任何拒绝都不会读设备配置、更不会触发下发）
    const snapshot = await this.printDataService.loadSalesReceiptOrder(
      storeId,
      saleOrderId,
    );
    if (channel === 'browser') {
      // 浏览器通道不下发设备，但同样原子占用出票锁，与设备路径竞争同一资源
      await this.dispatchService.reserveBrowserSlot(storeId, saleOrderId);
      return {
        channel,
        status: 'snapshot',
        orderId: null,
        taskId: null,
        snapshot,
      };
    }
    const outcome = await this.dispatchService.submitWithDedupe(
      storeId,
      saleOrderId,
      settings,
    );
    return {
      channel: outcome.channel,
      // 去重窗口内命中「已出票」的任务时不能再说已提交：前端据此提示无需重复打印
      status: outcome.status === 'printed' ? 'printed' : 'submitted',
      orderId: outcome.orderId,
      taskId: outcome.taskId,
      snapshot: null,
    };
  }

  /**
   * 查询打印任务状态（收银端确认是否真的出纸）。
   * 传入 taskId 时只核对本次下发的那一张票，不读同订单历史补打的结果。
   */
  async getPrintTaskStatus(
    user: AuthenticatedUser,
    saleOrderId: number,
    taskId?: string,
  ): Promise<{ taskId: string; status: string; error: string | null } | null> {
    const storeId = await this.resolveMerchantStoreIdForView(user);
    // 轮询只需要确认订单属于当前门店（防止跨店读任务），不必每次加载整张小票明细
    const ownedOrder = await this.prisma.saleOrder.findFirst({
      where: { id: saleOrderId, storeId },
      select: { id: true },
    });
    if (!ownedOrder) {
      throw new NotFoundException('销售订单不存在');
    }
    if (taskId) {
      // 校验任务归属：同门店任意 taskId 都能查到会把别的订单/票种的回执当成本次结果
      return this.agentService.findTaskById(storeId, taskId, {
        domain: 'space',
        saleOrderId,
        target: SPACE_PRINT_TARGET,
      });
    }
    const latest = await this.agentService.findLatestTask(storeId, {
      domain: 'space',
      saleOrderId,
      target: SPACE_PRINT_TARGET,
    });
    // createdAt 只用于后端判断补打窗口，不对外暴露
    return latest
      ? { taskId: latest.taskId, status: latest.status, error: latest.error }
      : null;
  }

  /**
   * 最近结账的空间订单（补打入口数据源）。
   *
   * 刻意与打印通道、打印开关、下发结果完全解耦：结账只要生成了销售订单，
   * 事后就必须能从补打入口找回，否则「当时没勾打印 / 通道是 browser / 配置没拉到」
   * 这些与「要不要补打」无关的原因会让订单永久消失。
   */
  async listRecentSettledOrders(
    user: AuthenticatedUser,
    limit: number = RECENT_SETTLED_ORDER_DEFAULT_LIMIT,
  ): Promise<SpaceRecentSettledOrder[]> {
    const storeId = await this.resolveMerchantStoreIdForView(user);
    return this.printDataService.listRecentSettledOrders(storeId, limit);
  }

  /** 商家端测试空间小票打印（按门店配置通道向目标打印机下发测试小票）。 */
  async testPrintForMerchant(
    user: AuthenticatedUser,
  ): Promise<{ orderId: string }> {
    const storeId = await this.resolveMerchantStoreId(user);
    const settings = await this.printSettingsService.getByStoreId(storeId);
    if (settings.spacePrintChannel === 'cloud') {
      return { orderId: await this.printCloudTest(settings) };
    }
    if (settings.spacePrintChannel === 'usb') {
      return { orderId: await this.printUsbTest(storeId, settings) };
    }
    throw new BadRequestException(
      '空间小票打印通道未启用云/USB 打印，请先在打印设置中配置',
    );
  }

  /** 商家端探测可用打印机：门店已绑定打印代理时返回代理上报列表，否则服务器本机探测。 */
  async listUsbDevices(user: AuthenticatedUser): Promise<UsbPrinterInfo[]> {
    const storeId = await this.resolveMerchantStoreIdForView(user);
    if (await this.agentService.isAgentBound(storeId)) {
      // windows 打印机的 type 对前端归一为 cups（同为"系统打印机"语义）
      const printers = await this.agentService.getPrinters(storeId);
      return printers.map((printer) => ({
        id: printer.id,
        name: printer.name,
        type: printer.type === 'windows' ? 'cups' : printer.type,
      }));
    }
    return this.usbPrintService.listDevices();
  }

  /** 云打印测试小票：校验 SN 后下发固定文案。 */
  private async printCloudTest(settings: SpacePrintSettings): Promise<string> {
    const sn = settings.spaceCloudPrinterSn;
    if (!sn) {
      throw new BadRequestException(
        '空间打印未配置云打印机 SN，请先配置后再测试',
      );
    }
    const content =
      '<CB>空间打印测试</CB><BR><BR>测试小票，验证云打印链路正常。<BR><BR>时间：' +
      `${new Date().toLocaleString('zh-CN')}<BR><CUT>`;
    return this.feiePrintService.printMessage(sn, content);
  }

  /** USB 测试小票：代理优先，未绑定时回退服务器本机 USB。 */
  private async printUsbTest(
    storeId: number,
    settings: SpacePrintSettings,
  ): Promise<string> {
    const data = this.ticketBuilder.buildTest('空间打印测试');
    if (await this.agentService.isAgentBound(storeId)) {
      // target 沿用 cashier：Go 代理 resolvePrinter 只区分 kitchen，其余目标（含协议
      // 预留的 space）一律走门店「收银台」打印机，与空间小票落到同一台的预期一致。
      // deviceId 由代理按上报的设备列表选择具体打印机；旧代理忽略该字段时行为不变。
      const result = await this.agentService.dispatch(
        storeId,
        {
          taskId: PrintAgentService.newTaskId(),
          target: 'cashier',
          deviceId: settings.spaceUsbPrinter ?? undefined,
          dataBase64: data.toString('base64'),
        },
        { domain: 'space' },
      );
      if (!result.ok) {
        throw new ServiceUnavailableException(result.message);
      }
      return result.taskId;
    }
    return this.usbPrintService.printRaw(
      data,
      settings.spaceUsbPrinter ?? undefined,
    );
  }

  /**
   * 销售记录补打的门店与权限：当前门店必须同时满足 sales:view + space:view +
   * operation-entry:create（AND）。`RequirePermissions` 多项是 OR，故在服务层逐项校验。
   * 不要求 sales:delete：能补打不等于能删单。
   */
  private async resolveSalesReceiptStoreId(
    user: AuthenticatedUser,
  ): Promise<number> {
    const forbidden = '无权从销售记录打印空间小票';
    const storeId = await this.commerceAccessService.resolveSingleStoreId(
      user,
      undefined,
      'sales:view',
      forbidden,
    );
    await this.commerceAccessService.ensureCanAccessStore(
      user,
      storeId,
      'space:view',
      forbidden,
    );
    await this.commerceAccessService.ensureCanAccessStore(
      user,
      storeId,
      'operation-entry:create',
      forbidden,
    );
    return storeId;
  }

  private async resolveMerchantStoreId(
    user: AuthenticatedUser,
  ): Promise<number> {
    return this.commerceAccessService.resolveSingleStoreId(
      user,
      undefined,
      'operation-entry:create',
      '无权操作空间小票打印',
    );
  }

  private async resolveMerchantStoreIdForView(
    user: AuthenticatedUser,
  ): Promise<number> {
    return this.commerceAccessService.resolveSingleStoreId(
      user,
      undefined,
      'space:view',
      '无权查看空间小票打印设备',
    );
  }
}
