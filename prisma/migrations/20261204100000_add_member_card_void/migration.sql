-- 门店作废会员卡（一）：仅做枚举加值，不改写任何历史数据。
--
-- 业务语义（与 refunded 严格区分）：
-- - MemberCardStatus.voided = 门店与顾客线下协商后终止卡权益的终态；
--   系统不发起微信退款 / 储值退款 / 银行转账，也不伪造退款流水。
-- - MemberCardChangeType.void = 作废审计事件，deltaTimes 恒为 0，
--   作废原因写 remark，操作人 / 时间由流水快照列承载。
-- - 售卡订单的支付状态（MemberCardOrderStatus）**不新增任何枚举值**：
--   作废是卡片处置状态，不是支付事实，不得篡改订单支付状态 / 实付金额 /
--   支付时间 / 交易号。一单多卡的部分作废由「卡聚合」表达，不回写订单。
--
-- 回滚成本与兼容期：
-- - PostgreSQL 不支持 DROP VALUE；如需回滚必须重建枚举类型（改列类型 → DROP TYPE →
--   CREATE TYPE → 改回），且必须先清理所有引用该值的行，属于高成本不可逆操作。
-- - 因此本迁移可独立先上线：旧版本服务不认识 voided / void 时既不写入也不读取，
--   属于安全兼容期；新版本服务回退到旧版本时，只要没有卡被作废即可共存。
--   上线顺序要求「先执行本迁移，再发布服务」，否则作废写入会因枚举值不存在而失败。
-- - 新枚举值在同一事务内不可被立即使用（PG 限制），本迁移不引用新值，无需拆分。

-- AlterEnum：持卡终态「已作废」
ALTER TYPE "MemberCardStatus" ADD VALUE 'voided';

-- AlterEnum：会员卡操作流水的作废事件类型
ALTER TYPE "MemberCardChangeType" ADD VALUE 'void';
