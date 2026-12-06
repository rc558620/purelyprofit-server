# 任务：下线「新客额度」功能（保留代码，为服务商费率模式预留）

> 本文件是本次任务的**唯一执行依据**。执行进度与交付说明见文末「执行进度」「变更说明」「风险报告」「质量门汇总」。
> 涉及仓库：`purelyprofit-server`（后端）、`purelyProfit`（商家端）、`purelyClub`（C 端）、`purelyPulse`（平台运营端）。

## 一、背景与目标

当前「新客额度」是平台按微信 `getPhoneNumber` 成本（0.03 元/位）向商家计费的机制：
商家充值/会员赠送获得额度 → C 端新客首次手机号认证或首单时扣减 1 位 → 额度耗尽则拦截新客下单。

**本次目标**：把该功能整体下线（对商家、对 C 端用户、对平台运营都不可见、不生效），
但**一行代码都不删**、**数据库结构一个字段都不动**，为后续「微信服务商模式上线后按费率加价收费」预留完整底座。

## 二、已定决策（不要再重新论证，直接执行）

1. **关闭方式**：后端新增配置开关 `NEW_CUSTOMER_QUOTA_ENABLED`（默认 `false`），所有闸门/扣减/赠送/接口入口统一短路；前端隐藏所有入口。代码全保留。
2. **会员赠送**：关闭期**停止赠送**（`grantByPlan` 短路返回 0，不写流水），避免余额无消费出口地持续增长。
3. **purelyPulse 平台端**：新客额度管理页**一起下线**（避免运营调额后 C 端不生效）。
4. **存量余额**：**统一清零并写 `clear` 流水**（商家已充未用的额度归零，账面干净）。

## 三、硬约束（红线，违反即任务失败）

1. **禁止删除任何文件、函数、路由、DTO、Prisma model、枚举值、迁移文件**。只允许「加开关 + 短路 + 隐藏入口」。
2. **禁止修改 `prisma/schema.prisma` 及 `prisma/purely-profit/**` 下任何 model/字段/枚举**，禁止新增迁移。
3. **支付回调与对账链路必须原样保留**：`platform-payment-callback.service.ts` 与 `platform-payment-reconcile-settlement.service.ts` 中 `bizType === 'new_customer_quota'` 的分流、`NewCustomerQuotaRechargeService.settleByOrderNo()`、`platform-payment-order.shared.ts` 的 `new_customer_quota: 'PQ'` 前缀一律不动。
   理由：下线瞬间仍可能存在 pending / 已付未入账的充值单，回调必须能入账，否则商家付了钱没额度。
4. **C 端必须 100% 放行**：关闭期任何情况下都不得因为额度拦截用户绑定手机号或下单。这是本次最高风险点。
5. **不改动任何接口的字段结构**（DTO 字段不增不减），只允许改变「是否放行 / 是否抛未开放异常」的行为。
6. 三个前端仓库的改动只限「入口隐藏 + 文案隐藏 + 关闭期不发无谓请求」，不得改动既有业务字段与 service 映射。

## 四、后端改动清单（purelyprofit-server）

### 4.1 新增配置开关

- 新建 `src/config/new-customer-quota.configuration.ts`，导出 `NewCustomerQuotaConfig` 与 `resolveNewCustomerQuotaConfig()`：
  - `enabled: boolean` ← 环境变量 `NEW_CUSTOMER_QUOTA_ENABLED`，默认 `false`
  - 注释必须写明：关闭期语义、恢复方式、与服务商费率模式的关系
- `src/config/configuration.ts`：`AppConfiguration` 增加 `newCustomerQuota: NewCustomerQuotaConfig`，`buildConfiguration()` 增加对应装配
- 同步 `.env.example` 与 `deploy/production.env.example`
- **禁止在业务文件直接读 `process.env`**，统一通过 `ConfigService`（`config.get<boolean>('newCustomerQuota.enabled')`）；`ConfigModule` 已是 `isGlobal: true`，无需在模块 imports 补 `ConfigModule`

### 4.2 服务层短路（单一短路点，禁止在调用方散落判断）

`src/purely-profit/member/new-customer-quota/new-customer-quota.service.ts`（注入 `ConfigService`）：

| 方法 | 关闭期行为 |
| --- | --- |
| `ensureAvailableForNewCustomer()` | 直接 `return false`（放行），不查库、不抛 `NEW_CUSTOMER_QUOTA_EXHAUSTED` |
| `consumeForNewCustomer()` | 直接返回 `{ consumed: false, remaining: 0 }`，**不产生任何写入**（不扣余额、不写 consume 记录、不写流水） |
| `grantByPlan()` | 直接 `return 0`，不写 grant 流水 |
| `adjustQuota()` | 抛语义化业务异常（平台端已下线，双保险防误调） |
| `clear()` | **保持可用**（清零脚本依赖） |
| `getOverview()` / `getTiers()` / `getLogs()` / `hasRemaining()` / `isNewCustomer()` | 实现保持不变（读路径不动） |

`src/purely-club/shared/club-new-customer-quota.service.ts`（C 端 4 条建单链路唯一共用入口）：

- `assertAvailableForOrder()` → `return false`
- `consumeWithinOrderTransaction()` / `consumeForOrder()` → 返回 `{ consumed: false, remaining: 0 }`，**不做任何写入、不抛异常**
- 必须核对 4 处调用方（`club-scan-ordering-order-create.flow.ts`、`club-self-ordering-order.gate.service.ts`、`club-voucher-order-draft.service.ts`、`club-order-service-creation.service.ts`）对 `consumed` / `remaining` 的使用，确认关闭期返回值不会破坏建单事务

`src/purely-club/auth/club-auth-quota-gate.service.ts`：

- `assertAvailableForBind()` → `return null`（不拦截、不定位门店）
- `consumeForNewCustomer()` → 直接 return，不扣减
- `getStatus()` → 恒返回 `{ isNewCustomer: false, blocked: false, remaining: 0 }`
- `resolveBoundUserId()` 与 `resolveStoreIdBySessionId()` / `resolveQuotaStoreId()` **保持不动**

`src/purely-club/auth/club-account-merge.service.ts` 的 `migrateQuotaConsumeRecords()`：**原样保留**（表还在，账号合并仍需迁移历史消耗记录，否则将来重开会重复扣减）。

### 4.3 接口层

`src/purely-profit/marketing/marketing-new-customer-quota.controller.ts`：

- `GET overview` / `GET tiers` / `GET logs` / `POST recharge`：关闭期统一抛「功能未开放」语义化异常（建议新增一个轻量 Guard 或在 controller 内统一方法，避免 4 处重复判断）
- `GET recharge-orders/:orderNo`：**保留可用**（只读、无副作用，防止下线瞬间前端轮询拿不到支付状态）
- 类上 `@UseGuards(...)`、`@AllowLegacyOwnerAccess()`、方法级 `@RequirePermissions` / `@BlockSubAccount` / `@Throttle` 全部保留（`access-control-alignment.spec.ts` 依赖这些元数据）

`src/purely-pulse/membership/membership-admin-new-customer-quota.controller.ts`：

- 3 个路由（`stores` / `stores/:storeId/logs` / `stores/:storeId/adjust`）关闭期全部拦截，**`adjust` 必须拦死**

`src/purely-club/auth/club-auth.controller.ts` 的 `GET club/auth/new-customer-quota/check`：

- 路由与 `@Throttle` 保留；关闭期恒返回 `{ isNewCustomer: false, blocked: false, remaining: 0 }`
- ⚠️ 这是跨仓库行为变更，需在交付说明中标注「purelyClub 需同步」

### 4.4 首页概览

`src/purely-profit/dashboard/dashboard-home/dashboard-home.service.ts`：

- `quota` 字段**继续返回**（契约不变，避免破坏 DTO 与前端 mapper）；前端不再消费即可
- `DashboardHomeQuotaDto` 不动

### 4.5 存量余额清零脚本

新增一次性脚本（放 `scripts/` 或 `prisma/scripts/`，按仓库现有脚本约定）：

- 遍历 `store_membership_profiles.new_customer_quota > 0` 的门店，**分批 + 每批独立事务**（禁止单事务全表）
- 每家门店：余额置 0 + 写一条 `store_new_customer_quota_logs`（`type = clear`、`changeAmount = -原余额`、`balanceAfter = 0`、`description = '新客额度功能下线，余额清零'`）
- 幂等：余额已为 0 直接跳过（可直接复用 `writeClear` 的既有语义）
- **不得清零** `new_customer_quota_consumed`（历史累计已服务新客）
- **不得删除** `store_new_customer_quota_consumes` 任何记录（历史新客标记）
- 输出：处理门店数、清零总额、跳过数
- 执行顺序要求：**先开启开关上线 → 观察无异常 → 再执行清零**（避免与在途扣减并发）
- 执行前必须备份 `store_membership_profiles`（至少 `new_customer_quota` / `new_customer_quota_consumed`）与 `store_new_customer_quota_logs` 快照

### 4.6 测试

- `src/purely-profit/member/new-customer-quota/*.spec.ts`：新增「关闭态」用例——闸门放行、零写入、赠送返回 0、`adjustQuota` 抛异常、`clear` 仍可用
- `src/purely-club/auth/club-auth.service.quota.spec.ts`：新增关闭态用例（绑定不被拦、不扣减）
- `test/new-customer-quota-concurrency.e2e-spec.ts`：关闭态下并发扣减语义不成立，需按开关条件跳过或改写
- 逐个核对 `test/club-bind-phone-migration.e2e-spec.ts`、`test/club-merge-after-bind.e2e-spec.ts`、`test/club-rebind-phone.e2e-spec.ts`、`test/marketing-manager-write.e2e-spec.ts` 是否依赖额度闸门，按关闭态调整
- `src/purely-profit/access-control/access-control-alignment.spec.ts`：controller 装饰器元数据未变，应继续通过

## 五、purelyProfit（商家端）改动清单

**原则：入口与文案全部隐藏，页面代码一行不删。** 建议新增/复用一个前端 feature flag 常量，所有隐藏点读同一处，便于将来一处恢复。

1. 路由入口：
   - `src/router/paths.ts` 的 `marketingNewCustomerQuota` 常量**保留**
   - `src/router/definitions.tsx`、`src/router/pages.tsx`：lazy import 定义保留，路由注册由 flag 控制（关闭时不注册）
2. 营销中心入口：
   - `src/pages/main/marketing/marketingCenter/components/MarketingHeroCard/components/HeroQuotaEntryButton/HeroQuotaEntryButton.tsx`
   - `MarketingHeroCard.tsx`（2 处渲染）、`MarketingCenterContent.tsx`（`onGoNewCustomerQuota` 透传）、`marketingCenter.tsx`（`handleGoNewCustomerQuota`）
   - 关闭期不渲染入口按钮（保留组件与回调代码）
3. 首页额度预警：
   - `src/pages/main/dashboard/home/components/HomeHeader/HomeHeader.tsx` 不渲染 `<NewCustomerQuotaBanner />`
   - `home.service.mapper.ts` 中 `needsQuotaWarning` 关闭期恒 `false`（不再往首页动态流插额度预警）；`buildQuotaWarningActivity`、`mapDashboardQuota` 保留
   - `hooks/useHomeQuotaSnapshot.ts`、`home.service.constants.ts`、`home.service.dto.ts` 保留
4. 会员权益对比表（**必改，否则是虚假宣传**）：
   - `src/pages/main/member/member/memberPlans/components/PlanCompareTable/components/planCompareTable.data.tsx`：隐藏「新客额度」行（`QUOTA_BY_PLAN` / `formatNewCustomerQuota` 代码保留）
5. 权限：`src/pages/main/marketing/marketing.access.ts` 的额度充值权限项保留（无入口即不可达）
6. 保留不动：`src/pages/main/marketing/newCustomerQuota/**`（页面 / components / hooks / service / cache / types / `__tests__` 全部保留）、`src/vite-env.d.ts` 的 `VITE_NEW_CUSTOMER_QUOTA_API_PATH`
7. 测试：`__tests__` 中依赖入口可见的用例按 flag 调整或标记跳过

## 六、purelyClub（C 端）改动清单

**后端已恒放行，C 端不改也不会拦截用户**；本端改动只做「省掉无谓请求」与「防误拦」：

1. 新增与后端语义一致的 flag 常量（建议放 `src/hooks/newCustomerQuota.constants.ts` 旁）
2. `src/hooks/useNewCustomerQuotaCheck.ts`：关闭期**不发请求**，`quotaBlocked` 与 `quotaBlockedRef` **恒为 false**（⚠️ 若此处不为 false 会误拦用户下单，属生产事故）
3. `src/pages/loginPkg/bindPhone/hooks/useQuotaCheck.ts`：关闭期不调用 `fetchNewCustomerQuotaCheck`
4. `src/pages/orderPkg/confirmOrder/hooks/useConfirmOrderPage.ts`、`src/pages/orderPkg/selfOrderingConfirmOrder/hooks/useSelfOrderingConfirmOrderPage.ts`、`src/pages/serviceDetailPkg/serviceDetail/hooks/useServiceDetailPage.ts`：关闭期跳过额度预检，`quotaBlockedRef` 恒 false
5. **保留不动**：`src/utils/newCustomerQuota.ts`、`src/utils/http/error-handler.ts` 的 `isQuotaExhaustedError` 分支（防历史错误码）、`src/services/endpoints.ts`、`src/services/authService.ts` / `.mapper.ts` / `.types.ts`、`bindPhone` / `confirmOrder` / `serviceDetail` 中所有 `quotaBlocked` 分支代码
6. 重点回归：4 条下单链路（扫码点餐 / 自助下单 / 团购券 / 服务商品）+ 短信绑定 + 微信一键绑定，确认无任何额度相关拦截与提示

## 七、purelyPulse（平台运营端）改动清单

1. 路由入口：`src/router/paths.ts` 的 `newCustomerQuota` 常量保留；`definitions.tsx`、`pages.tsx` 注册由 flag 控制
2. 首页快捷入口：`src/pages/home/components/HomeQuickNavSection/HomeQuickNavSection.tsx` 的「新客额度」项与 `IconHomeNewCustomerQuota` case 关闭期不渲染（图标组件 `HomeIcons.tsx` 保留）
3. 会员设置弹窗额度文案（**必改，否则运营误判**）：
   - `src/pages/memberDetail/components/MemberDetail/components/modals/SetMembershipModal/SetMembershipModal.constants.ts` 的 `quotaText` / `quotaPerPeriod`
   - `hooks/useMembershipDraft.ts` 的 `confirmQuotaText`
   - `components/SetMembershipConfirmStep/SetMembershipConfirmStep.tsx`、`components/SetMembershipSelectStep/SetMembershipSelectStep.tsx` 的展示
   - 关闭期不展示「赠送 N 位新客 / 新用户额度清零」文案（代码保留）
4. 保留不动：`src/pages/newCustomerQuota/**` 全部文件
5. `src/pages/memberList/memberList.actions.ts`、`src/pages/memberDetail/hooks/useMemberDetailActions.ts` 中的 `submitSubAccountQuota` 属**子账号额度**，与本功能无关，**禁止误改**

## 八、验收标准（逐条自证）

后端（开关 `NEW_CUSTOMER_QUOTA_ENABLED=false`）：

1. 新客（无 `store_new_customer_quota_consumes` 记录）在余额为 0 的门店，仍可正常绑定手机号并完成 4 条链路下单
2. 全程不新增任何 `store_new_customer_quota_logs` / `store_new_customer_quota_consumes` 记录
3. 开通 / 续费会员不再写 `grant` 流水，会员开通主流程不受影响
4. 商家端 overview / tiers / logs / recharge 与 Pulse 端 3 个接口按约定返回「功能未开放」；`recharge-orders/:orderNo` 仍可查询
5. `bizType = new_customer_quota` 的支付单回调与对账补偿仍能正常入账
6. 账号合并仍会迁移历史额度消耗记录

前端：

7. 三个端均无新客额度入口、无首页额度横幅、无首页额度预警动态、无「赠送 N 位新客」文案
8. C 端额度预检请求关闭期不发出，`quotaBlocked` 恒 false

数据：

9. 清零脚本执行后所有门店 `new_customer_quota = 0`，每家原余额 > 0 的门店各有一条 `clear` 流水
10. `new_customer_quota_consumed` 与 `store_new_customer_quota_consumes` 历史数据零改动
11. Prisma schema 与迁移目录零变更

质量门：

12. 所有改动文件 `node scripts/check-f0rest-rules.mjs <文件>` Exit Code = 0
13. 改动文件已 Prettier 格式化、ESLint 无 error、`pnpm build` 通过、相关单测与 e2e 通过

## 九、回滚与遗留问题（必须写进交付说明）

- **回滚**：后端 `NEW_CUSTOMER_QUOTA_ENABLED=true` + 前端 flag 改 true 即可恢复功能。
- **清零不可逆**：余额归零后不会自动恢复，回滚需从备份或 `clear` 流水人工回补，务必先备份再执行。
- **重开前置条件（重要）**：关闭期注册的所有 C 端用户都没有 `store_new_customer_quota_consumes` 记录，
  重新开启后会被**全部判为新客并重新扣额度**。因此服务商费率模式上线、准备重开前，
  必须先决定口径：是否需要一次性把关闭期新增的 club 用户补写消耗记录（标记为「已认证老客」），
  否则会出现「老客被当新客扣费」的账务与体验事故。该项不在本次任务范围，但必须在交付文档中显式留档。

## 十、交付物

1. 四个仓库的改动代码（按上述清单）
2. 清零脚本 + 执行前备份方案 + 执行记录（门店数 / 清零总额）
3. 一份变更说明：开关位置与恢复步骤、关闭期各接口行为、跨仓库影响（尤其 `club/auth/new-customer-quota/check` 语义变更）、重开前置条件
4. 质量门执行结果（check-f0rest-rules / prettier / eslint / build / test）
5. 风险报告：合规 / 架构 / 安全 / 可维护性四类风险

---

## 执行进度

> 状态图例：⬜ 待执行 ｜ 🔄 进行中 ｜ ✅ 已完成 ｜ ⏭️ 已跳过（附原因）

| # | 步骤 | 仓库 | 状态 | 完成时间 | 备注 |
| --- | --- | --- | --- | --- | --- |
| S1 | 新增后端配置开关 `newCustomerQuota.enabled` + `.env.example` / `production.env.example` | server | ✅ | 2026-12-06 | 新建 `src/config/new-customer-quota.configuration.ts`；`configuration.ts` 装配 `newCustomerQuota` 块；两份 env 模板已追加说明。check 两文件均 Exit 0 |
| S2 | `NewCustomerQuotaService` 关闭态短路（闸门 / 扣减 / 赠送 / 调额） | server | ✅ | 2026-12-06 | 注入 `ConfigService` + 私有 `isEnabled()`（fail-closed 到关闭）；闸门放行、扣减零写入、赠送返回 0、调额抛未开放；`clear()` 与读路径保持可用。同步在 `NewCustomerQuotaRechargeService` 拦住**新建充值单**（`settleByOrderNo` / `getRechargeStatus` 保留）。check 4 文件均 Exit 0 |
| S3 | `ClubNewCustomerQuotaService` + `ClubAuthQuotaGateService` 关闭态短路 | server | ✅ | 2026-12-06 | 两个服务均注入 `ConfigService` + `isEnabled()`；闸门恒放行、扣减零写入、绑定前不解析门店、状态查询恒 `{isNewCustomer:false,blocked:false,remaining:0}`。已核对 4 处调用方均不消费返回值。check 2 文件 Exit 0 |
| S4 | 三个 controller 接口层关闭态拦截（商家端 / Pulse / Club check） | server | ✅ | 2026-12-06 | 商家端 overview/tiers/logs/recharge 抛 503（`recharge-orders/:orderNo` 保留）；Pulse 端 3 路由全部拦死；Club `check` 已由 S3 服务层恒返回固定值，controller 无需改动。装饰器元数据未动。check 2 文件 Exit 0 |
| S5 | 后端关闭态测试补齐 + 存量测试核对 + 质量门 | server | ✅ | 2026-12-06 | 新增 14 个关闭态用例（service 5 / recharge 3 / club-auth 4 / e2e 2）；修好 2 个既有失败用例。全量单测 507 passed / 8 failed 与 baseline 完全一致（零新增失败），ESLint Exit 0，tsc 仅剩 3 个既有错误 |
| S6 | 存量余额清零脚本（含备份方案） | server | ✅ | 2026-12-06 | 新建 `prisma/scripts/clear-new-customer-quota.ts`：默认 dry-run、`--apply` 才落库；游标分批（100/批）+ 逐店独立事务 + `FOR UPDATE` 行锁；幂等跳过余额为 0 的门店；不动 `new_customer_quota_consumed`、不删 `store_new_customer_quota_consumes`；文件头含备份命令与执行顺序要求。check / prettier / eslint / 独立 tsc 全绿。⚠️ 脚本**未执行** |
| S7 | purelyProfit 入口 / 横幅 / 预警 / 权益对比表隐藏 | purelyProfit | ✅ | 2026-12-06 | 新建 `src/constants/featureFlags.ts`（`NEW_CUSTOMER_QUOTA_ENABLED = false`）；路由不注册、首页横幅不渲染、营销中心 2 处入口不渲染、首页动态流不再插额度预警、权益对比表隐藏「用户额度」行。页面与组件代码全保留。相关测试 38 文件 / 548 用例全绿（新增关闭态测试文件） |
| S8 | purelyClub 关闭期跳过额度预检、`quotaBlocked` 恒 false | purelyClub | ✅ | 2026-12-06 | 新增 `NEW_CUSTOMER_QUOTA_ENABLED = false`；`useNewCustomerQuotaCheck` / `useQuotaCheck` / `useConfirmOrderPage.refreshQuotaCheck` 关闭期均不发请求且恒未拦截（**最高风险点**）。相关测试 52 文件 / 720 用例全绿（新增 3 个关闭态用例） |
| S9 | purelyPulse 路由 / 快捷入口 / 会员弹窗额度文案隐藏 | purelyPulse | ✅ | 2026-12-06 | 新建 `src/constants/featureFlags.ts`；额度路由不注册、首页快捷入口不展示、会员弹窗不再展示「赠送 N 位新客 / 新用户额度清零」。全量测试 92 文件 / 2037 用例全绿，tsc 无错误 |
| S10 | 全量验收 + 变更说明 + 风险报告 | 全部 | ✅ | 2026-12-06 | 四仓库改动清单核对完毕；后端 `pnpm build` 通过（`TSC Found 0 issues`，1849 文件）；`prisma/schema.prisma` 与 `migrations` 零变更；变更说明与风险报告见下文 |
| S11 | 独立 Code Review 后修复（白屏回归 + 注释口径） | 全部 | ✅ | 2026-12-06 | 审查未发现 Critical；修复 1 条真实回归（关闭期直接访问已下线 URL 白屏 → 改为重定向到首页）、2 处注释口径不准；1 条子代理误报已核实驳回 |
| S12 | 二次审查后修复（清零时序门槛 + E2E 初始化阻塞） | server | ✅ | 2026-12-06 | 清零脚本新增**存量充值单前置门槛**（pending / paid 未入账）与**清零后复核**（余额残留 / 迟到入账）；修复 `marketing-manager-write.e2e-spec.ts` 既有 DI 缺失，15 个用例全绿（含 2 个关闭态断言） |

### 执行日志

- **S12 ✅**（2026-12-06）二次审查后修复：清零时序门槛 + E2E 初始化阻塞。
  **1）高危时序漏洞（已修）——清零后存量充值单仍可能再次增加额度。**
  关闭开关只能拦**新建**充值单；`settleByOrderNo()` 是**刻意保留**的（已付款必须能入账）。
  因此存量支付单在清零后仍可能通过「微信回调」或「对账补偿」再次 `writeRecharge` 把余额加回来，
  违反验收项「所有门店余额为 0」。原脚本只扫当时余额 > 0 的门店，没有任何防护。
  修法（**不关闭回调**，那会违反「已付款必须能入账」）：
  - 新增**前置门槛** `findRiskyRechargeOrders()`：`--apply` 前强制核对两类风险单，任一非空即**拒绝执行**：
    a) `biz_type = 'new_customer_quota' AND status = 'pending'`（可能被回调置为 paid）；
    b) `status = 'paid'` 但**没有对应 `recharge` 流水**（已付款未入账，会被对账补偿补入账，
       用 `LEFT JOIN store_new_customer_quota_logs ON (store_id, order_id) AND type='recharge'` 判定）。
    风险可控且仍要强行清零时，需显式加 `--force`（输出留痕）。
  - 新增**清零后复核** `verifyAfterClear(startedAt)`：输出「仍存在余额的门店数」与
    「清零开始后新增的 `recharge` 流水数（迟到入账）」，任一不为 0 即抛错，
    **不允许把这种情况当作已完成**。
  - dry-run 模式同样执行前置核对并给出预警。
  - 文件头「执行顺序要求」改为四步：开关上线 → **排空存量充值单** → 备份后清零 → 清零后复核。
  **2）E2E 初始化阻塞（已修）——关闭态接口断言此前无法运行验证。**
  `test/marketing-manager-write.e2e-spec.ts` 因 `JwtStrategy` 缺 `AuthValidateContextService` provider
  在 `beforeAll` 就初始化失败，15 个用例全部无法执行（既有问题，与额度改动无关）。
  已补一个把 `load()` 委托回本文件既有 mock（`prismaService.user.findUnique` / `authSessionService`）的桩，
  **只补依赖、不改任何用例断言**。
  结果：`Test Suites: 1 passed / Tests: 15 passed`，其中包含本次新增的 2 个关闭态断言
  （`overview` / `tiers` 返回 503 且不落到额度服务），且原有「店长 POST recharge 返回 403」仍通过。
  **3）数据验收仍未完成（不是代码缺陷）**：清零脚本**未执行**，因此尚无实际清零门店数、
  额度总额与清零后复核结果，需运维按「变更说明 · 第 5 节」执行。
  质量门：脚本与 e2e 均 check-f0rest-rules 合规、prettier 已格式化、eslint 无 error；
  `npx tsc --noEmit` 仅剩 3 个既有错误；额度相关单测 17 suite / 218 用例全绿。

- **S11 ✅**（2026-12-06）独立 Code Review 后的修复（本次会话追加）。
  审查结论：**未发现 Critical 级问题**，6 条红线全部未被违反。
  修复 1 条真实回归 + 2 处注释口径：
  - ⚠️ **【已修 · 真实回归】关闭期直接访问已下线 URL 会白屏**：
    `purelyProfit` 与 `purelyPulse` 的 `routeDefinitions` **均无 `path: '*'` catch-all**，
    `AnimatedRoutes` 的 `<Routes>` 在无任何 route 匹配时渲染 `null`。
    原实现「关闭期不注册路由」会导致收藏过 `/marketing/new-customer-quota`（商家端）
    或 `/new-customer-quota`（平台端）的用户直接打开就是**完全空白页**。
    修法：关闭分支改为注册一条 `<Navigate to={ROUTE_PATHS.home} replace />` 重定向路由
    （`AppRouteDefinition` 已支持 `element` 字段，页面与 lazy 定义仍未删除）。
  - 【已修 · 注释口径】`new-customer-quota.configuration.ts` 原写「不新增任何 logs」过强：
    `clear()` 刻意不加 gate，账号注销 / 降级免费仍会写 `clear` 流水。已改为「不新增
    `recharge` / `grant` / `consume` / `admin_adjust` 四类流水，`clear` 是唯一例外且刻意保留」。
  - 【已修 · 注释口径】`clear()` 原注释「存量余额清零脚本依赖它」与事实不符：
    清零脚本走裸 SQL（`SELECT ... FOR UPDATE` + update + log.create），**不经过** `clear()`。
    已改为显式警示「两套实现流水字段目前一致，改 `writeClear` 口径时必须同步改脚本」。
  - 【误报 · 无需修】CodeReview 提出「`.env.example` 未记录 `NEW_CUSTOMER_QUOTA_ENABLED`」：
    实测 `.env.example:657` 与 `deploy/production.env.example:197` 均已含该开关（`git status` 亦显示已修改），
    属子代理的 `list_session_changes` 漏看根目录文件所致。
  验证：两仓库 `tsc -p tsconfig.app.json` 无错误、check-f0rest-rules 合规、
  purelyProfit 相关测试与 purelyPulse 全量 92 文件 / 2037 用例全绿；后端 check 合规、tsc 仅剩 3 个既有错误。

- **S10 ✅**（2026-12-06）全量验收与交付文档。
  - 四仓库 `git status` 核对：后端 16 改 + 3 新增（配置块 / 清零脚本 / 本文件），purelyProfit 6 改 + 2 新增，
    purelyClub 7 改 + 1 新增，purelyPulse 4 改 + 1 新增。
  - **红线复核**：`prisma/schema.prisma` 与 `prisma/migrations/` **零变更**；`platform-payment-callback.service.ts`、
    `platform-payment-reconcile-settlement.service.ts`、`platform-payment-order.shared.ts`、
    `club-account-merge.service.ts` 的 `migrateQuotaConsumeRecords` **均未改动**。
  - 后端 `pnpm build` 通过（`TSC Found 0 issues`，swc 编译 1849 文件）。
  - 补充本文件的「变更说明」「风险报告」「质量门汇总」三章。

- **S9 ✅**（2026-12-06）purelyPulse 入口与文案隐藏（页面与组件代码一行未删）。
  产出：新建 `src/constants/featureFlags.ts`（`NEW_CUSTOMER_QUOTA_ENABLED = false`）；改动 4 个文件：
  - `src/router/definitions.tsx`：额度路由条件展开（关闭期不注册；`pages.tsx` 的 lazy 定义与 `paths.ts` 常量保留）。
  - `src/pages/home/components/HomeQuickNavSection/HomeQuickNavSection.tsx`：把「新客额度」项提取为带类型的
    `NEW_CUSTOMER_QUOTA_NAV_ITEM` 常量后条件展开（避免条件数组内对象字面量丢失 `tone` 字面量类型导致 tsc 报错）；
    `HomeIcons.tsx` 的 `IconHomeNewCustomerQuota` 与 `case 'newCustomerQuota'` 保留。
  - `.../SetMembershipModal/hooks/useMembershipDraft.ts`：关闭期把 `durationOptions` 的 `quotaText` 置空、
    `confirmQuotaText` 返回空串（`SetMembershipModal.constants.ts` 的 `quotaText` / `quotaPerPeriod` 数据**保持不动**）。
  - `.../SetMembershipModal/components/SetMembershipConfirmStep/SetMembershipConfirmStep.tsx`：确认页「新用户额度」行改为
    `quotaText` 非空才渲染（`SetMembershipSelectStep` 原本已有 `option.quotaText ? ... : null`，无需改动）。
  未误改：`memberList.actions.ts` / `useMemberDetailActions.ts` 的 `submitSubAccountQuota`（属**子账号额度**，与本功能无关）。
  质量门：check-f0rest-rules 3 个文件合规；`useMembershipDraft.ts`（Rule 4）与 `SetMembershipConfirmStep.tsx`（Rule 4 + Rule 7）
  报违规，但已用 `git worktree` 在干净 HEAD 上对照确认**为既有问题且违规数完全一致**（零新增）；
  `npx tsc --noEmit -p tsconfig.app.json` 无错误；全量测试 92 文件 / 2037 用例全绿。

- **S8 ✅**（2026-12-06）purelyClub 关闭期跳过额度预检（**本次最高风险点**）。
  产出：4 个文件改动，均为「加开关 + 短路」，`quotaBlocked` 分支代码全部保留：
  - `src/hooks/newCustomerQuota.constants.ts`：新增 `NEW_CUSTOMER_QUOTA_ENABLED = false`（与后端同口径）。
  - `src/hooks/useNewCustomerQuotaCheck.ts`：关闭期 `refreshQuotaCheck` 直接 `setQuotaBlocked(false)` 并 return，
    **不发请求**；`quotaBlocked` / `quotaBlockedRef` 恒 false（selfOrdering 与 serviceDetail 两条链路共用此 hook）。
  - `src/pages/loginPkg/bindPhone/hooks/useQuotaCheck.ts`：关闭期直接 `onChecked(false)` 并 return。
  - `src/pages/orderPkg/confirmOrder/hooks/useConfirmOrderPage.ts`：`refreshQuotaCheck` 增加开关前置（扫码点餐链路）。
  保留不动：`src/utils/newCustomerQuota.ts`、`src/utils/http/error-handler.ts` 的 `isQuotaExhaustedError` 分支、
  `src/services/endpoints.ts` / `authService.*`、各页面 `quotaBlocked` 分支代码。
  测试：3 个既有额度测试文件显式 `vi.mock` 开关为 `true` 保留全部开启态断言；
  新建 `src/hooks/__tests__/useNewCustomerQuotaCheck.disabled.test.ts`（3 个用例）验证关闭期不发请求、
  即便后端返回 `blocked=true` 也恒为未拦截、手动刷新同样不发请求。
  质量门：check-f0rest-rules 4 个文件均合规（2 条 Rule 4 提醒为既有）；
  `npx tsc --noEmit` 仅剩 2 个**既有问题**（已用 `git worktree` 在干净 HEAD 上对照确认完全一致）；
  相关测试 52 文件 / 720 用例全绿。

- **S7 ✅**（2026-12-06）purelyProfit 入口与文案隐藏（页面 / 组件 / service 代码一行未删）。
  产出：新建 `src/constants/featureFlags.ts`（`NEW_CUSTOMER_QUOTA_ENABLED = false`，与后端 `newCustomerQuota.enabled` 同口径）；改动 5 个文件：
  - `src/router/definitions.tsx`：额度路由改为条件展开（关闭期不注册，`pages.tsx` 的 lazy 定义与 `paths.ts` 常量保留）。
  - `src/pages/main/dashboard/home/components/HomeHeader/HomeHeader.tsx`：`<NewCustomerQuotaBanner />` 条件渲染。
  - `src/pages/main/marketing/marketingCenter/components/MarketingHeroCard/MarketingHeroCard.tsx`：两处 `<HeroQuotaEntryButton />`（已启用 / 未启用邀请码分支）条件渲染；
    `MarketingCenterContent` 的 `onGoNewCustomerQuota` 透传与 `marketingCenter.tsx` 的 `handleGoNewCustomerQuota` 保留。
  - `src/pages/main/member/member/memberPlans/components/PlanCompareTable/components/planCompareTable.data.tsx`：「用户额度」行条件展开
    （**必改**，否则会宣传「赠送 N 位新客」而实际已不赠送）；`QUOTA_BY_PLAN` / `formatNewCustomerQuota` 保留。
  - `src/pages/main/dashboard/home/home.service.mapper.ts`：`needsQuotaWarning` 增加开关前置；`quota` 字段仍按后端契约返回。
  测试：`home.service.mapper.quota.test.ts` 显式 `vi.mock` 开关为 `true` 保留全部开启态断言；
  新建 `home.service.mapper.quotaDisabled.test.ts`（2 个用例）验证关闭期不插预警且 `quota` 字段仍在。
  质量门：check-f0rest-rules 6 个文件均合规（`definitions.tsx` 504 行仅提醒，为既有）；
  `npx tsc --noEmit -p tsconfig.app.json` 无错误；相关测试 38 文件 / 548 用例全绿。

- **S6 ✅**（2026-12-06）存量余额清零脚本。
  产出：新建 `prisma/scripts/clear-new-customer-quota.ts`（沿用 `prisma/scripts/` 现有 backfill 脚本风格与 Prisma 7 适配器写法）。
  关键设计：默认 dry-run（仅统计）、必须 `--apply` 才落库；游标分批（每批 100）+ **逐店独立事务** + `SELECT ... FOR UPDATE` 行锁；
  幂等（余额已为 0 跳过、不写噪音流水）；**不动** `new_customer_quota_consumed`、**不删** `store_new_customer_quota_consumes`；
  文件头写明执行顺序要求（先开关上线观察 → 再清零）、备份命令（`pg_dump` 三张表）与不可逆警告。
  质量门：check-f0rest-rules 合规、prettier 已格式化、eslint 无 error、独立 `tsc --noEmit`（`--ignoreConfig`）无错误。
  ⚠️ 脚本**未执行**（需先上线开关并备份，属运维动作）。

- **S5 ✅**（2026-12-06）关闭态测试补齐 + 全量回归。
  新增关闭态用例（共 14 个）：
  - `new-customer-quota.service.spec.ts`（5）：闸门恒放行不查库 / 扣减零写入（不扣余额、不写消耗记录、不写流水、不加顾问锁）/
    赠送返回 0 不写流水 / 调额抛未开放 / `clear()` 仍可用。
  - `new-customer-quota-recharge.service.spec.ts`（3）：拒绝新建充值单且不落支付单 / **存量支付单回调仍能入账** / 存量支付单状态仍可查询。
  - `club-auth.service.quota.spec.ts`（4）：额度为 0 的新客仍可微信绑定且不解析门店 / 绑定后不扣减 / 短信绑定同样不被拦 / 预检接口恒返回未拦截且不查库。
  - `test/marketing-manager-write.e2e-spec.ts`（2）：关闭态 `overview` / `tiers` 返回 503 且不落到额度服务。
  存量测试适配：三个 spec 均补 `ConfigService` provider 并**默认 `enabled=true`**（保留全部既有断言）；
  `test/new-customer-quota-concurrency.e2e-spec.ts` 显式置 `newCustomerQuota.enabled=true`（并发不变量与功能是否上线无关，将来重开仍需成立）。
  附带修复 2 个既有失败用例（`club-auth.service.quota.spec.ts` 的预检接口用例）：`getOverview` 已改为单条 `$queryRaw`，spec 仍按旧实现 mock `findUnique`，已补 `$queryRaw` 桩。
  质量门结果：
  - `npx tsc --noEmit`：仅剩 3 个**既有问题**（`membership-admin-club-stats` / `sales-stats` spec 未同步 `redisService` 第三参数）。
  - `npx prettier --write`：15 个改动文件已格式化。
  - `npx eslint`：改动文件 Exit 0，无 error。
  - 全量单测：`507 passed / 8 failed（42 用例）`。
  - ✅ **baseline 对照**：用 `git worktree add /tmp/ncq-baseline HEAD` 在干净 HEAD 上跑同样 8 个 suite，
    结果**完全一致**（8 failed / 42 用例，同一批文件）→ 本次改动**零新增失败**。worktree 已清理。

- **S4 ✅**（2026-12-06）接口层关闭态拦截。
  产出：`marketing-new-customer-quota.controller.ts`、`membership-admin-new-customer-quota.controller.ts`（均注入 `ConfigService` + 私有 `assertFeatureEnabled()`，抛 `buildQuotaDisabledException()` 503）。
  商家端：`overview` / `tiers` / `logs` / `recharge` 拦截；**`recharge-orders/:orderNo` 刻意保留可用**（存量支付单只读查询，下线瞬间前端可能仍在轮询）。
  Pulse 端：`stores` / `stores/:storeId/logs` / `stores/:storeId/adjust` 全部拦截（`adjust` 拦死，避免关闭期产生无效调额）。
  Club 端：`GET club/auth/new-customer-quota/check` 路由与 `@Throttle` 未动，关闭期由 S3 的 `ClubAuthQuotaGateService.getStatus` 恒返回固定值。
  类级 `@UseGuards` / `@AllowLegacyOwnerAccess` 与方法级 `@RequirePermissions` / `@BlockSubAccount` / `@Throttle` 均未改动，`access-control-alignment.spec.ts` 依赖的元数据保持原样。
  质量门：check-f0rest-rules 两文件 Exit 0；`npx tsc --noEmit` 无新增错误。

- **S3 ✅**（2026-12-06）C 端两个额度服务关闭态短路（4 条建单链路 + 两条绑定链路的唯一短路点）。
  产出：`club-new-customer-quota.service.ts`、`club-auth-quota-gate.service.ts`（均注入 `ConfigService` + `isEnabled()`）。
  关闭期行为：`assertAvailableForOrder` → `false`；`consumeWithinOrderTransaction` / `consumeForOrder` → `{ consumed: false, remaining: 0 }` 零写入且不占事务连接；
  `assertAvailableForBind` → `null`（不再解析门店，省一次查询）；`consumeForNewCustomer` → 直接 return；`getStatus` → `{ isNewCustomer: false, blocked: false, remaining: 0 }`。
  ✅ 已核对 4 处调用方（`club-scan-ordering-order-create.flow.ts`、`club-self-ordering-order.gate.service.ts`、
  `club-voucher-order-draft.service.ts`、`club-order-service-creation.service.ts`）**均不消费返回值**：
  前三处纯 `await` 丢弃，`club-order-service-creation.service.ts` 的 `settleClubTasksInOrder` 解构为 `[, pricingContext]` 同样丢弃第一个元素。
  因此关闭期返回值不会破坏建单事务；`club-account-merge.service.ts` 的 `migrateQuotaConsumeRecords` 原样保留。
  质量门：check-f0rest-rules 两文件 Exit 0；`npx tsc --noEmit` 无新增错误。

- **S2 ✅**（2026-12-06）服务层关闭态短路，单一短路点。
  产出：`new-customer-quota.constants.ts`（新增 `NEW_CUSTOMER_QUOTA_DISABLED_CODE` / `_MESSAGE`）、
  `new-customer-quota.shared.ts`（新增 `buildQuotaDisabledException()`，503 + 业务码）、
  `new-customer-quota.service.ts`（注入 `ConfigService`、新增私有 `isEnabled()`）、
  `new-customer-quota-recharge.service.ts`（新增 `isEnabled()`，仅拦 `createRechargeOrder`）。
  关闭期行为：`ensureAvailableForNewCustomer` → `false`；`consumeForNewCustomer` → `{ consumed: false, remaining: 0 }` 零写入；
  `grantByPlan` → `0`；`adjustQuota` → 抛未开放；`clear()` / `getOverview` / `getTiers` / `getLogs` / `hasRemaining` / `isNewCustomer` 保持可用。
  ⚠️ 已明确保留：`settleByOrderNo` 与 `getRechargeStatus` 不受开关影响（存量支付单必须能入账与查询）。
  质量门：check-f0rest-rules 四个改动文件均 Exit 0；`npx tsc --noEmit` 无新增错误。

- **S1 ✅**（2026-12-06）新增配置块 `newCustomerQuota`，默认 `enabled=false`（fail-closed 到功能下线）。
  产出：`src/config/new-customer-quota.configuration.ts`（新建）、`src/config/configuration.ts`（`AppConfiguration` + `buildConfiguration` 装配）、
  `.env.example` 与 `deploy/production.env.example`（追加开关说明与恢复/重开注意事项）。
  已确认 `ConfigModule.forRoot({ isGlobal: true })`，业务 service 可直接注入 `ConfigService`，无需在模块 imports 补 `ConfigModule`。
  质量门：`node scripts/check-f0rest-rules.mjs` 两个改动 ts 文件均 Exit 0。

---

## 变更说明（交付文档）

### 1. 开关位置与恢复步骤

| 仓库 | 开关位置 | 当前值 |
| --- | --- | --- |
| `purelyprofit-server` | 环境变量 `NEW_CUSTOMER_QUOTA_ENABLED` → `config.get<boolean>('newCustomerQuota.enabled')` | `false`（默认，缺失/非法值一律按关闭） |
| `purelyProfit` | `src/constants/featureFlags.ts` → `NEW_CUSTOMER_QUOTA_ENABLED` | `false` |
| `purelyClub` | `src/hooks/newCustomerQuota.constants.ts` → `NEW_CUSTOMER_QUOTA_ENABLED` | `false` |
| `purelyPulse` | `src/constants/featureFlags.ts` → `NEW_CUSTOMER_QUOTA_ENABLED` | `false` |

**恢复步骤**：后端设 `NEW_CUSTOMER_QUOTA_ENABLED=true` 并重启进程 + 三个前端常量改为 `true` 重新构建。
⚠️ 恢复前必须先处理「重开前置条件」（见第 4 节）。

### 2. 关闭期各接口行为

| 接口 | 关闭期行为 |
| --- | --- |
| `GET /marketing/new-customer-quota/overview` / `tiers` / `logs` | 503 `NEW_CUSTOMER_QUOTA_DISABLED`（「新客额度功能已下线，暂未开放」） |
| `POST /marketing/new-customer-quota/recharge` | 503（controller + service 双保险，不落任何支付单） |
| `GET /marketing/new-customer-quota/recharge-orders/:orderNo` | **保持可用**（存量支付单只读查询） |
| `GET /pulse/membership/admin/new-customer-quota/stores` / `.../logs` / `.../adjust` | 503（`adjust` 拦死） |
| `GET /club/auth/new-customer-quota/check` | 200，恒返回 `{ isNewCustomer: false, blocked: false, remaining: 0 }` |
| `POST /club/auth/bind-phone` / `bind-phone/by-wechat-code` | 200，不再做额度预检与扣减 |
| 4 条 C 端建单链路（扫码点餐 / 自助下单 / 团购券 / 服务商品） | 200，闸门恒放行、零写入 |
| 微信支付回调 / 对账补偿（`bizType = new_customer_quota`） | **保持可用**（存量支付单必须能入账） |
| 首页概览 `quota` 字段 | **继续返回**（契约不变，前端不消费） |

### 3. 跨仓库影响（需同步认知）

- `GET /club/auth/new-customer-quota/check` 的返回语义在关闭期变为恒定值 —— purelyClub 已同步（关闭期不再发请求）。
- 商家端 / 平台端额度接口新增 503 + `NEW_CUSTOMER_QUOTA_DISABLED` 业务码 —— 前端已无入口，不需要新增错误分支。
- 首页概览 `quota` 字段保留，purelyProfit 的 mapper / DTO 未改，仅停止插入预警动态。

### 4. 重开前置条件（**必须先决策，否则会造成账务事故**）

关闭期注册的所有 C 端用户都没有 `store_new_customer_quota_consumes` 记录，重新开启后会被**全部判为新客并重新扣额度**。
服务商费率模式上线、准备重开前必须先决定：是否一次性把关闭期新增的 club 用户补写消耗记录（标记为「已认证老客」）。
该项**不在本次任务范围**，但必须在重开前完成决策与数据准备。

### 5. 数据处理（待运维执行）

1. 先让开关生效并上线，观察无异常；
2. **排空存量充值单**（脚本会强制核对，不通过则拒绝 `--apply`）：
   - 等 `status = 'pending'` 的 `new_customer_quota` 支付单过期（`expiresAt`）被惰性置为 `closed`；
   - 把对账补偿跑完，让所有 `status = 'paid'` 但未入账的单完成入账；
   - 重跑脚本确认「无存量充值单风险」。
3. 备份三张表（`pg_dump -t store_membership_profiles -t store_new_customer_quota_logs -t store_new_customer_quota_consumes`）；
4. `npx ts-node prisma/scripts/clear-new-customer-quota.ts`（dry-run 核对统计）；
5. 确认无误后 `npx ts-node prisma/scripts/clear-new-customer-quota.ts --apply`；
6. 核对脚本输出的**清零后复核**结果（余额残留门店数 / 迟到 recharge 流水数，均应为 0）；
7. 留存执行记录（扫描门店数 / 清零门店数 / 清零额度合计 / 跳过数 / 复核结果）。

⚠️ 清零**不可逆**，回滚需从备份或 `clear` 流水人工回补。
⚠️ 脚本刻意**不**因清零而关闭支付回调：那会让「已付款必须能入账」失效。
⚠️ 若无法排除迟到入账（例如历史遗留的微信侧延迟回调），必须先明确其处理口径再执行。

---

## 风险报告

| 风险项 | 等级 | 影响 | 建议 |
| --- | --- | --- | --- |
| C 端 `quotaBlocked` 若未恒 false 会误拦用户下单 | S0 | 生产事故：新客无法绑定手机号 / 无法下单 | 已加 3 个关闭态用例锁定「恒 false + 不发请求」；上线前重点回归 4 条下单链路与两条绑定链路 |
| 下线瞬间存在 pending / 已付未入账充值单 | S0 | 商家付了钱没额度 | 支付回调与对账链路**刻意保留**，并有 2 个关闭态用例覆盖（回调仍入账、状态仍可查） |
| 存量余额清零不可逆 | S0 | 商家已充未用额度归零，回滚需人工回补 | 脚本默认 dry-run；必须先备份再 `--apply`；执行顺序要求「先开关上线 → 再清零」 |
| 重开时关闭期用户被全部判为新客 | S0 | 老客被当新客重新扣费（账务 + 体验事故） | 已在变更说明第 4 节留档；重开前必须先做数据准备决策 |
| 关闭期仍有历史 `NEW_CUSTOMER_QUOTA_EXHAUSTED` 错误码返回 | S1 | 前端若已下线提示会出现无文案错误 | purelyClub 保留 `isQuotaExhaustedError` 分支与全局 toast 出口，不受影响 |
| 前后端开关口径不一致（前端开、后端关或反之） | S1 | 前端显示入口但接口 503，或后端拦人而前端无提示 | 四个仓库开关命名与语义统一，默认值统一为「关闭」；恢复时必须四端同步改 |
| 既有问题未修（3 个 tsc 错误 + 8 个失败 suite + 3 处 check 违规） | S2 | 不影响本次交付，但会持续污染 CI | 已全部用 `git worktree` baseline 对照确认为既有问题，建议单独开任务修复 |

---

## 质量门汇总

| 仓库 | check-f0rest-rules | 类型检查 | 格式化 / Lint | 测试 | 构建 |
| --- | --- | --- | --- | --- | --- |
| `purelyprofit-server` | 改动文件全部合规 | `tsc --noEmit` 仅 3 个既有错误 | prettier 已格式化 / eslint Exit 0 | 507 passed / 8 failed（与 baseline 完全一致，零新增） | `pnpm build` 通过（0 issues） |
| `purelyProfit` | 6 文件合规（1 条既有行数提醒） | `tsc -p tsconfig.app.json` 无错误 | — | 相关 38 文件 / 548 用例全绿 | — |
| `purelyClub` | 4 文件合规（2 条既有提醒） | `tsc` 仅 2 个既有错误（baseline 一致） | — | 相关 52 文件 / 720 用例全绿 | — |
| `purelyPulse` | 3 文件合规；2 文件既有违规（baseline 一致，零新增） | `tsc -p tsconfig.app.json` 无错误 | — | 全量 92 文件 / 2037 用例全绿 | — |

**既有问题清单（与本次改动无关，已用干净 HEAD worktree 逐一对照确认）**：

1. `purelyprofit-server`：`membership-admin-club-stats.service.spec.ts`（2 处）、`membership-admin-sales-stats.service.spec.ts`（1 处）
   报 `Expected 3 arguments, but got 2` —— 服务构造函数已含 `redisService` 第三参数，spec 未同步。
2. `purelyprofit-server`：8 个失败 suite / 42 用例（`dashboard-home`、`dashboard-overview`、`session-bootstrap`、
   `club-points-query`、`platform-membership-promo`、`membership.service.admin`、上述两个 stats spec）。
3. `purelyClub`：`useServiceDetailPage.test.ts`（`currentStore?.id` 类型）、`clipboard.test.ts`（`Promised` 类型）。
4. `purelyPulse`：`useMembershipDraft.ts`（Rule 4 safeNum）、`SetMembershipConfirmStep.tsx`（Rule 4 + Rule 7 inline style）。
