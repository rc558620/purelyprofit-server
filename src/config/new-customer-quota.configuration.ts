/**
 * `newCustomerQuota` 配置块：新客额度功能的总开关。
 *
 * 【功能语义】新客额度是平台按微信 `getPhoneNumber` 成本（0.03 元/位）向商家计费的机制：
 * 商家充值 / 会员赠送获得额度 → C 端新客首次手机号认证或首单时扣减 1 位 →
 * 额度耗尽则拦截新客下单。
 *
 * 【当前状态：默认关闭】功能已整体下线，但**代码与数据模型完整保留**：
 * 关闭期所有闸门一律放行、不产生任何额度写入、会员开通不再赠送额度、
 * 商家端与平台端接口统一返回「功能未开放」。保留底座是为了后续
 * 「微信服务商模式上线后按费率加价收费」可以直接复用同一套额度账本与流水。
 *
 * 【关闭期必须成立的三条不变量】
 * 1. C 端绝不因额度被拦截：绑定手机号与 4 条下单链路（扫码点餐 / 自助下单 /
 *    团购券 / 服务商品）全部放行；
 * 2. 不新增 `recharge` / `grant` / `consume` / `admin_adjust` 四类流水，
 *    也不新增 `store_new_customer_quota_consumes` 记录。
 *    ⚠️ `clear` 是唯一例外且**刻意保留**：账号注销 / 降级免费会员仍会把残余余额归零，
 *    避免已注销或已降级的门店继续挂着余额；`writeClear` 在余额 ≤ 0 时直接 return，
 *    因此清零脚本跑完后不会再产生噪音流水；
 * 3. 支付回调与对账补偿链路**保持可用**：`bizType = new_customer_quota` 的支付单
 *    仍必须能入账，否则下线瞬间的 pending / 已付未入账单会让商家付了钱没额度。
 *
 * 【恢复方式】把 `NEW_CUSTOMER_QUOTA_ENABLED` 设为 `true` 并重启进程即可恢复闸门、
 * 扣减与赠送。⚠️ 恢复前必须先处理历史口径：关闭期注册的 C 端用户都没有消耗记录，
 * 会被全部判为新客并重新扣额度，需先决定是否补写「已认证老客」标记。
 *
 * 【清零不可逆】关闭期若执行过存量余额清零脚本，余额不会自动恢复，
 * 回滚需从备份或 `clear` 流水人工回补。
 */
export interface NewCustomerQuotaConfig {
  /**
   * 新客额度功能总开关。
   * true = 恢复额度闸门 / 扣减 / 会员赠送 / 商家端与平台端接口；
   * false（默认）= 功能下线：全部放行、零写入、接口返回未开放。
   */
  enabled: boolean;
}

/** 解析 `newCustomerQuota` 配置块。 */
export function resolveNewCustomerQuotaConfig(): NewCustomerQuotaConfig {
  return {
    /**
     * 对应环境变量：NEW_CUSTOMER_QUOTA_ENABLED
     *
     * 默认 false（fail-closed 到「功能下线」）：缺失 / 拼写错误 / 非法值一律按关闭处理，
     * 避免误开导致商家端重新出现充值入口而 C 端开始拦截新客。
     */
    enabled: (process.env.NEW_CUSTOMER_QUOTA_ENABLED ?? 'false') === 'true',
  };
}
