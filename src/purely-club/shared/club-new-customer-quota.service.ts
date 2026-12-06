// C 端建单链路共用的额度记账：建单前闸门 + 建单成功后扣减
//
// 扫码点餐之外的自助下单 / 团购券 / 服务商品三条链路同样在消耗「新客额度」，
// 闸门与扣减的语义必须与扫码点餐完全一致，否则新客可以换一条链路绕过额度。
//
// 「新客」是**全局口径**：手机号认证（微信 getPhoneNumber）一位顾客只需一次，
// 已在任意门店认证过的顾客换到别家店不再验证、不再扣额度。
// 因此额度由第一家服务该顾客的门店承担——即本次下单所在门店（若他是新客）。
//
// 【功能开关】`newCustomerQuota.enabled=false`（默认，功能已下线）时，
// 本服务是 4 条建单链路的**唯一短路点**：闸门恒放行、扣减零写入且不抛异常。
// ⚠️ 关闭期绝不能因为额度拦住用户下单，也不能让建单事务因额度回滚。
import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Prisma } from '@prisma/client';
import { NewCustomerQuotaService } from '../../purely-profit/member/new-customer-quota/new-customer-quota.service';
import type { ConsumeNewCustomerQuotaResult } from '../../purely-profit/member/new-customer-quota/new-customer-quota.types';

/** 功能下线期的扣减结果：不扣减、不写入，余额无意义统一回 0 */
const DISABLED_CONSUME_RESULT: ConsumeNewCustomerQuotaResult = {
  consumed: false,
  remaining: 0,
};

@Injectable()
export class ClubNewCustomerQuotaService {
  constructor(
    private readonly quotaService: NewCustomerQuotaService,
    private readonly configService: ConfigService,
  ) {}

  /** 功能是否开启；缺失 / 非法值一律按关闭处理（fail-closed 到功能下线） */
  private isEnabled(): boolean {
    return this.configService.get<boolean>('newCustomerQuota.enabled') === true;
  }

  /**
   * 建单前闸门：新客（任意门店都未消耗过额度）在额度耗尽时禁止下单，
   * 商家充值后才能继续。
   *
   * 刻意放在定价之前——被拦时不必白算一轮价格与促销。
   * 老客（已在任意门店消耗过额度）换店也不受限制，见
   * `ensureAvailableForNewCustomer`。
   *
   * 功能下线期恒放行（返回 false，与「老客放行」同一语义）。
   */
  assertAvailableForOrder(
    storeId: number,
    clubUserId: number,
  ): Promise<boolean> {
    if (!this.isEnabled()) return Promise.resolve(false);

    return this.quotaService.ensureAvailableForNewCustomer(storeId, clubUserId);
  }

  /**
   * 在**建单事务内**扣减新客额度：必须在订单落库之后、事务提交之前调用。
   *
   * 刻意不吞异常：扣不到额度（并发下被别人抢走最后一个）就让整个建单事务回滚，
   * 保证「服务的新客数」严格等于「扣掉的额度」——不多也不少。
   *
   * 老客由 `consumeForNewCustomer` 按 clubUserId **全局**识别后直接放行，
   * 不会走到扣减，所以这里抛错只会发生在「新客 + 额度真的没了」这一唯一场景。
   *
   * 功能下线期零写入、不抛异常、不占用事务连接。
   */
  consumeWithinOrderTransaction(
    tx: Prisma.TransactionClient,
    storeId: number,
    clubUserId: number,
    phone: string | null,
  ): Promise<ConsumeNewCustomerQuotaResult> {
    if (!this.isEnabled()) return Promise.resolve(DISABLED_CONSUME_RESULT);

    return this.quotaService.consumeForNewCustomer(
      storeId,
      clubUserId,
      phone,
      tx,
    );
  }

  /**
   * 独立事务扣减（不并入建单事务），同样**不吞异常**。
   *
   * 仅供订单不落数据库、只能用补偿方式保证一致性的链路使用（服务商品草稿只存
   * Redis）：调用方必须在扣减失败时撤销已创建的订单，否则就退化成白嫖。
   *
   * 功能下线期零写入、不抛异常。
   */
  consumeForOrder(
    storeId: number,
    clubUserId: number,
    phone: string | null,
  ): Promise<ConsumeNewCustomerQuotaResult> {
    if (!this.isEnabled()) return Promise.resolve(DISABLED_CONSUME_RESULT);

    return this.quotaService.consumeForNewCustomer(storeId, clubUserId, phone);
  }
}
