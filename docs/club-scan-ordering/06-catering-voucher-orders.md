# 餐饮固定套餐团购｜开发任务、验收与逐步记录

> 任务文件：`purelyprofit-server/docs/club-scan-ordering/06-catering-voucher-orders.md`。三仓共用本文件，按第 0 节的步骤执行，记录写在第 9 节。每完成一个步骤，立即记录一次，再开始下一步。

请在 `purelyprofit-server`（NestJS / Prisma）、`purelyProfit`（商家端 React）、`purelyClub`（顾客端 Taro 微信小程序）三个仓库完成开发、联调与测试。本次只做固定套餐。本文为独立、完整的执行指令，替代之前的版本。

**三个不可改变的交互约定：**

1. 商家录入页：选择「团购」→ 团购平台选「纯利宝」→ 输入券码 → 点击输入框右侧的「读取」→ 成功后自动回填 → 店员核对并确认才核销。**同一个主按钮默认叫「录入订单」，点击「读取」发起有效查券后立即改为「确认核销并录入订单」。** 输入满 12 位本身不查券、不改名。读取中不能提交，失败恢复默认名称。状态与验收见第 5.2 节。
2. 商家共用订单页：餐饮和非餐饮统一使用 `/voucher-orders`，共用语音设置使用 `/voucher-orders/voice-settings`，迁移原页面，不复制页面。
3. 顾客小程序：餐饮首页保留「扫码点餐」「我的订单」「点餐记录」三张原卡片；底部中间 Tab 名为「团购」，仍切到 `/pages/orders/index`。非餐饮的中间 Tab 仍叫「订单」。

先核对三个仓库的最新工作区、各自 `.agent/instructions.md` 和适用的项目规范，按需追踪实际调用链。用简体中文列出简短实施计划，然后直接修改代码并验证，不要只写方案。保留已有工作，不切换分支，不改 `purelyPulse`，不做无关重构，不提交、不推送、不操作生产库、不发起真实资金交易。

## 0. 执行清单与记录要求

**逐步执行、逐步落盘，不得在任务结束时一次性补写。** 以下 S01–S12 是执行步骤，第 1–8 节是各步骤的需求和验收依据，不是另一个执行顺序。

1. 开始或续接任务时，先读本清单和第 9 节最后一条记录，核实对应仓库的当前改动。从第一个未完成步骤继续，不重做已验证的工作。
2. 每步完成后，先做该步验证，再在本文件中勾选对应步骤，并在第 9 节**单独追加一条**记录，写明时间、步骤编号、改动、验证结果和下一步。保存后才能继续。即使只改了前端，也必须回写本文件；聊天汇报、Git 提交说明不能代替记录。
3. 若拆成子步骤，先列出 `Sxx.a`、`Sxx.b` 等编号，每个子步骤完成后分别记录。禁止把多个步骤合并成一条记录。步骤有阻塞、验证失败或需要暂停时，保持未勾选并记录已做内容、原因和恢复位置；补验或返工另加记录，不覆盖历史。
4. 只有达到该步验收条件才可勾选。未实测的环境单列「未验证」，不得把 mock、推断或文档完成当成功能完成。交付前逐项核对勾选与日志，说明未完成项和上线阻断项。

### 三仓实施步骤

- [x] **S01｜契约与基线**：核对三仓现状、访问权限、接口、状态流转和数据库设计，明确字段、金额单位、兼容策略及待确认的售后边界（§1、§4、§6–7）。
- [x] **S02｜数据模型**：实现套餐明细、购券快照、用途、核销绑定与约束；验证迁移、历史数据兼容与回滚路径（§2、§6.1）。
- [x] **S03｜营销商品后端**：打通餐饮营销商品与分类权限、固定套餐校验、保存及查询；验证跨店隔离、上下架和历史券保护（§2）。
- [x] **S04｜商家商品页**：在原新增、编辑和管理页实现套餐选品、规格、份数和回显，验证餐饮及非餐饮两套表单（§2）。
- [x] **S05｜顾客购券后端**：实现餐饮首页和商品查询、快照与支付发券、退款和自核销限制；验证幂等、过期与库存（§3、§6）。
- [x] **S06｜小程序页面**：实现限时团购、详情、购买、券码与「团购」Tab；验证原扫码订单入口、筛选、切店和返回（§3）。
- [x] **S07｜商家共享券单**：迁移 `/voucher-orders` 及语音设置，打通新旧入口、权限、列表操作、实时通知和返回路径（§4）。
- [x] **S08｜读券与报价接口**：实现只读查券、固定套餐展开、权威报价和错误处理，验证读取无写入副作用（§5、§6.1）。
- [x] **S09｜录入页动态按钮与回填**：完成「团购 → 纯利宝 → 读取」、主按钮文案切换、自动回填、草稿隔离与核对弹窗；逐项验证第 5.2 节状态表（§5、§8）。
- [x] **S10｜核销建单**：实现同一事务绑定券、建单、预留库存与幂等回放；验证并发、失败回滚、退款互斥与成功重置（§6.2）。
- [x] **S11｜履约与账务**：实现并验证接单、出餐、拒单、超时退券、库存恢复、打印、销售与交班，核对无重复计入或重复退款（§7）。
- [x] **S12｜三仓验收和交付**：执行第 8 节的回归与检查，核对各步记录，汇总验证证据、遗留问题、上线与回滚条件（§8–9）。

## 1. 最终要跑通的体验

| 谁   | 操作                                                                      | 必须出现的结果                                                                                   |
| ---- | ------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| 商家 | `/marketing-products` → 新增商品                                          | 在原表单中选择菜单菜品、规格和数量，保存并上架固定套餐                                           |
| 顾客 | 餐饮首页「限时团购」→「查看全部 ›」或点击商品卡                           | 与非餐饮首页「会员专享服务」使用同一组件、同一套样式，进入已有商品列表或详情                     |
| 顾客 | 点击餐饮门店底部「团购」Tab                                               | 通过 `switchTab` 切换至 `/pages/orders/index`，可再次找到自己的券、查看详情并出示券码            |
| 商家 | 扫码点餐或空间管理 →「纯利宝团购」                                        | 进入共享的 `/voucher-orders` 查看本店团购订单，保留筛选、确认、拒绝、通知和语音设置              |
| 店员 | `/scan-ordering/manual-entry` → 团购 → 纯利宝 → 输入券码 → 点右侧「读取」 | 服务端查验成功后自动回填顾客、订单、固定菜品和规格，并自动报价；此时尚未核销                     |
| 店员 | 选好桌台 → 点「确认核销并录入订单」→ 核对弹窗确认                         | 一次提交完成用券与建单，顾客端和商家团购列表同步更新；进入原扫码接单、出餐、打印、销售和交班流程 |

**四个动作不能混淆：** 买券只产生团购券订单；商家确认购券订单只表示已知悉；点击「读取」只查验和回填；只有店员最终确认录入成功才真正核销并生成点餐单。

禁止复制一套团购商品页、券订单管理页、核销页、小程序商城、订单页或支付链路。允许抽取小型共享组件、hook、领域服务和事务方法。非餐饮门店继续走现有空间团购业务。

## 2. purelyProfit：复用商品上架页面配置固定套餐

### 2.1 入口、路由、权限

- 餐饮门店在营销中心使用现有「商品上架」入口进入 `/marketing-products`，扫码点餐已有设置/更多区域可提供同一路由的「团购商品」快捷入口。不要把「团购商品」和「纯利宝团购」订单管理混为同一个入口。
- 复用 `/marketing-product-entry`、`/marketing-category-entry`、`EditMarketingProductModal`，保留现有分类、搜索、分页、编辑回显、库存维护、上下架、删除保护及返回刷新。新增和编辑共用套餐明细编辑器、映射与校验规则。
- 前端检查 `src/router/{paths.ts,definitions.tsx,guards.tsx}`、`withMarketingProductGuard`、`useStoreBusinessCapabilities`、营销中心入口、营销商品 store、`marketingRepository` 及账号能力缓存。后端检查 `StoreBusinessCapabilityService`、`AuthCapabilityService`、`DashboardHomeCapabilityService`、能力 DTO、营销商品与分类 controller/service。现在商品和分类接口受 `@RequireBusinessMode('general')` 限制，只精准开放需要的接口，并保留 `marketing:view`、`marketing:manage`、套餐和子账号限制。不能全局关闭业态守卫。

### 2.2 套餐表单

- 复用 `MarketingProduct.type='voucher'`。餐饮商品类型展示「餐饮团购券」，保留商品名称、分类、封面、售价、划线价、成本价、可售套餐库存、人数、有效天数、限时团购斜标签开关、使用说明及上架状态。隐藏开台计费、台位费、计时单价、倒计时、自动结账等非餐饮字段；服务端同样限制，不能靠隐藏控件。
- 在原表单增加「套餐内容」：从本店扫码点餐菜单搜索并选菜，配置固定规格和数量，支持增删、修改、回显，显示明细原价合计。复用现有菜单、规格选择组件和只读查询能力，不另建菜品库，不因为选品授予菜单修改权限。
- `MarketingProduct` 是售券商品，`ScanOrderingMenuProduct` 是菜单菜品，`Product` 是可能关联的库存商品，三个 ID 不可混用。套餐行建议保存 `menuProductId`、规范化的 `specOptionIds`、`quantity`、排序及必要快照。同菜同规格合并，不同规格分行。校验同店、未删除、分类与商品启用、规格归属、必选组、单选/多选及数量边界。明细为空不允许上架，商品与明细在同一事务保存。
- 一笔购券单允许多份套餐，沿用一单一码，整券一次兑换。购买前校验按份数展开后仍满足原录入单行数和数量上限。固定套餐不支持任选、换菜、补差、找零、拆券、多券、混合收款；额外加菜另开普通单。套餐售价不得高于套餐菜品原价合计，划线价仅用于展示。
- 建立可追溯的套餐版本。在顾客建券单时冻结用途、套餐名称、权益说明、菜品与规格 ID/名称、每份数量、购买份数、单价与金额、人数、有效期规则和定价依据。付款后按原规则生成到期时间。改价、改菜、下架不改变已售券；不可用现售模板重新构造旧券。检查商品库同步菜单、规格重建、软删与硬删路径，保护未履约券引用；缺货或规格不可履约时明确提示，不擅自替换或吞券。

## 3. purelyClub：按现有首页样式增加「限时团购」

### 3.1 首页的视觉和位置

以现有非餐饮首页「会员专享服务」区块为视觉基准。餐饮门店保留现有会员头部、余额、积分、当前活动、扫码点餐、我的订单、点餐记录，在餐饮快捷入口下方增加同款商品区。原首页「我的订单」仍指扫码订单进度，不改成团购列表。不要把非餐饮的「需要帮助？/选择服务」空间入口搬过来。

```text
[现有会员信息、余额、积分]
当前活动                             [现有活动卡]
[扫码点餐    对准桌码，快速进入菜单下单    去扫码]
[我的订单    查看订单进度                   › ]
[点餐记录    查看历史点餐订单                › ]

限时团购                              查看全部 ›
┌──────────────────────────────────────┐
│ [左图/限时团购斜标]  双人套餐      库存 86 │
│                     2 份主食 + 2 杯饮品 │
│                     划线价 ¥128        │
│                     ¥88      立即购买  │
└──────────────────────────────────────┘
[下一张同款商品卡……]

        purelyClub          团购          我的
```

- 直接复用 `src/pages/home/components/HomeServiceSection`、`HomeServiceSection.module.less`、`src/components/ServiceProductCard` 和 `GroupBuyTag`。将写死的标题、空态等改为可传参，默认仍为「会员专享服务」，餐饮传「限时团购」。同一份组件和样式，不要复制一套 JSX/LESS，也不要全局替换非餐饮文案。
- 复用现有标题字号、粗细、左右对齐、右侧「查看全部 ›」、单列白色圆角横向卡片、封面比例、斜标签、库存颜色、描述、划线价、绿色成交价和购买按钮。`showGroupBuyTag` 只控制卡片斜标签，关闭它不隐藏商品、不改变区块标题。截图中的门店、用户、价格和库存不能硬编码。
- `HomeContentRouter` 的餐饮分支渲染该区块。同步修改后端 `ClubHomeService.fetchFeaturedProducts` 当前跳过餐饮的逻辑，以及首页响应、商品查询/映射、前端 `homeService`、store、缓存与渲染比较逻辑。餐饮首页仅取本店已上架餐饮套餐，使用现有首页数量上限。无商品显示「暂无可购买的团购套餐」，售罄禁止购买，加载失败不影响扫码点餐。
- 「查看全部 ›」进入现有 `/pages/serviceListPkg/serviceList/index` 的餐饮团购模式，显示「全部团购」，复用搜索和游标分页。商品卡及「立即购买」进入 `/pages/serviceDetailPkg/serviceDetail/serviceDetail?id=…`，复用详情与购买流程。**查看全部看的是可售商品，不是我的订单。** 扫码点餐菜单页保留轻量的「本店团购」入口，指向同一列表，不把券加入普通购物车；返回保留原桌台、会话和购物车。
- 服务端对首页、全部列表、搜索、详情、bootstrap、预览和下单执行同一门店与用途校验，过滤在分页之前做。前端切店、换号、上下架、模板变更后缓存正确失效，旧响应不能回写当前店。

### 3.2 餐饮底部 Tab 叫「团购」，不要与首页「我的订单」重名

| 门店             | 底部导航从左到右               | 中间 Tab 的目标页     |
| ---------------- | ------------------------------ | --------------------- |
| 餐饮 `catering`  | purelyClub　／　团购　／　我的 | `/pages/orders/index` |
| 非餐饮 `general` | purelyClub　／　订单　／　我的 | `/pages/orders/index` |

- 这是同一个中间 Tab 的业态化显示，不增加第四个 Tab，不建立 `pages/groupBuy`，也不重命名小程序的 `pages/orders/index`。保留 `orders` 内部 key、原图标和切换高亮。点击使用现有 `wx.switchTab` / `Taro.switchTab({ url: '/pages/orders/index' })`，不要用 `navigateTo` 打开 Tab 页。
- 按餐饮首页截图保留三张纵向卡片的顺序、图标、文案、间距和行为。`MyOrderEntry`「我的订单 / 查看订单进度」仍去 `/pages/orderPkg/orderTracking/index`；`OrderHistoryEntry`「点餐记录 / 查看历史点餐订单」仍去 `/pages/orderPkg/orderHistory/index`。两者都不是团购券列表。下面追加「限时团购」商品区，底部「团购」用来看已买的券，不再新增「我的团购券」首页卡片。
- 检查 `src/app.config.ts`、`src/custom-tab-bar/index.wxml`、`index.js`、`sync.ts`、`memberAccountStore` 和各 Tab 的显示同步。当前餐饮隐藏中间项，须改为显示并按业态动态渲染文案，不能把 `app.config.ts` 的静态文案全局替换成「团购」。各 Tab 实例在首次进入、切换、恢复前台、切店和换号时都要同步选中项和正确标题。业态未确认时不能冒用上一家门店的文案，不得用伪造 `general` 的方式控制可见性。
- 复用 `pages/orders/index`、`OrderHeroSection`、`OrderStatusFilter`、`VoucherOrderCard`。餐饮列表页标题用「我的团购」，避免进入后又看到与扫码点餐同名的「我的订单」；非餐饮保留原标题。页内「全部 / 待使用 / 已使用 / 已过期 / 已退款」五个状态 Tab 沿用原逻辑。换筛选从首屏重载，保留下拉刷新、游标分页、失败重试、实时更新和断线回源，旧响应不能覆盖新筛选。本人券单保留原跨门店查询语义，标出实际购券门店，按每张券的用途判断操作。
- 购买成功进入 `/pages/ordersPkg/orderDetail/index`；从购买成功场景返回时切到中间 Tab，使新券可见。普通详情返回保留原筛选。小程序展示名的调整不改变商家路由、后端 API 或扫码点餐订单的含义。

### 3.3 购买与出示

- 详情显示固定套餐内容、规格、份数、人数、使用门店、有效期和「到店出示券码，由店员核销」。沿用 `voucherOrderService`、`/club/voucher-orders` 预计算、幂等建单、微信/余额、会员优惠、积分、零元结算、查单、回调、退款和补偿。支付未决、409 处理中、未支付单重用时保留原购买意图及幂等键，不能重复扣款或发券。
- 服务端确认支付后生成现有 12 位数字券码。`pending` 是已付待用，不是未付。复用 `CouponCodeCard` 展示券码、复制、权益快照、状态和退款入口。餐饮券不显示「立即核销」和「商家开台」，服务端也禁止餐饮券调用 `/club/voucher-orders/:orderNo/verify` 自核销。已核销显示核销时间、门店与对应点餐单号；已退款、过期、退款处理中均不允许使用。非餐饮原自核销和开台规则保持不变。

## 4. purelyProfit：原空间团购订单页迁移为共享的 `/voucher-orders`

### 4.1 一个页面、两个入口、统一路由

商家端路由按业务命名，不再归属于空间管理或扫码点餐。以下为确定的目标名称：

| 功能         | 旧路径（仅兼容旧链接）                    | 新正式路径                       | 新路由常量                               |
| ------------ | ----------------------------------------- | -------------------------------- | ---------------------------------------- |
| 团购订单     | `/space-management/orders`                | `/voucher-orders`                | `ROUTE_PATHS.voucherOrders`              |
| 团购语音设置 | `/space-management/orders/voice-settings` | `/voucher-orders/voice-settings` | `ROUTE_PATHS.voucherOrdersVoiceSettings` |

- 迁移原 `src/pages/main/operations/spaceOrders` 到同层的 `voucherOrders`，复用原组件和样式，而不是复制两份。将页面、路由键、懒加载、`useSpaceOrders`、页面私有服务等空间专属命名调整为 `VoucherOrders`、`voucherOrders`、`useVoucherOrders` 等中性名称；若同名冲突则使用明确的业务名。保留已有通用 `VoucherOrderCard`、筛选组件、hook 和 `features/voucherOrder`。不要批量改写无关空间业务。
- 更新 `src/router/paths.ts`、`pages.tsx`、`definitions.tsx`、`guards.tsx`，同步更新 `useSpaceManagementHeaderActions`、扫码点餐入口、`useVoucherOrderNotifications` 的「去处理」、语音设置入口与返回、路由预加载、权限表、测试与相关文档。所有新跳转统一使用新常量，不保留两套正式导航。旧路径仅作为兼容重定向，用 `replace` 转到对应新路径并保留合法查询参数和 hash；不得先被仅空间门店可用的守卫拦截。最终页面必须经过相同的共享权限检查，不能靠旧路径绕过权限。
- 餐饮从扫码点餐主操作区的「纯利宝团购」进入，接单/桌台两种视图均可达；非餐饮仍从空间管理的「纯利宝团购」入口进入。页面标题沿用「纯利宝团购」。语音设置返回共享订单页，列表优先返回真实来源；刷新、通知或直达无可靠来源时，餐饮回 `/scan-ordering`，非餐饮回 `/space-management`。不允许任意外部返回地址、重定向环或返回旧链接死循环。
- 新增独立的团购订单路由守卫，例如 `withVoucherOrdersGuard`，供上述两条正式路由复用。根据当前门店和账号判定，不能简单沿用 `withSpaceManagementGuard`，也不能直接换成仅餐饮的 `withScanOrderingGuard`。不放开空间管理本身、开台、空间设置等其他功能。
- 本次改名只涉及 **purelyProfit 商家前端页面路由**，不要改后端 `/profit/voucher-orders/*` 和 `/club/voucher-orders/*` 接口前缀，不要改小程序 `/pages/orders/index`。
- 后端复用 `src/purely-profit/operations/voucher-orders` 的 `GET /profit/voucher-orders/manage`、`POST /profit/voucher-orders/:orderNo/confirm`、`POST /profit/voucher-orders/:orderNo/reject`、`GET/PATCH /profit/voucher-orders/voice-settings`。同步核对 controller 的 `general` 限制、service 内 `resolveSingleStoreId`、语音设置服务与权限检查，不能只改路由或者只改装饰器。
- 按真实门店业态选权限：非餐饮保留现有空间权限及操作权限。餐饮列表和订阅基于 `scan-ordering:view`，校验券、录入基于 `scan-ordering:order-process`；确认、拒绝退款、语音配置写入还要满足项目现有对应操作/资金权限，不因能查看或能录单就扩大退款权限。明确给出角色矩阵，账号权限、套餐和门店范围在前后端一致。不要给餐饮账号补发 `space:view`，也不能用跨业态宽泛 OR 放行。

### 4.2 列表、操作与实时通知

- 保留搜索订单号/顾客/券码、状态与日期筛选、游标分页、下拉刷新、券码复制、确认与拒绝记录、通知卡片和语音开关。只展示本店对应场景的有效业务数据，列表与 `total` 过滤条件一致。餐饮卡片展示套餐、份数、实付、顾客、备注、券状态和关联点餐单号；可展开固定明细。不显示「未开台」「去开台」等空间文案。
- 「确认」只记 `confirmedAt` 和操作人，不改 `pending`、不建单、不预占菜品，也不是核销前置条件。未使用券的「拒绝」须二次确认并走原购券退款链路；渠道处理中显示「退款处理中」，不能直接乐观写成已退款。已绑定餐饮点餐单不能再从券列表拒绝退款。检查 `resolveActionVisibility`、`resolveStatusView`、`useVoucherOrderActions`，不能把餐饮 `used + usedSessionId=null` 当作非餐饮的“已核销未开台”。
- 有核销权限时，可从待使用券卡「去核销」跳到原 `/scan-ordering/manual-entry`。只传必要的订单上下文，不在 URL、日志或持久化存储写完整券码/手机号。只预选「团购 → 纯利宝」，不自动读券。店员核对顾客出示的券码，在录入页输入后点击右侧「读取」；若带了订单上下文，券须与目标订单匹配。列表页不能直接完成核销。返回时保留原筛选并刷新变更记录。
- 复用 `src/features/voucherOrder`、`subscribe.voucher-store`、`subscribe.voucher-order` 及现有实时事件。同步修改订阅权限、通知「去处理」跳转、语音配置读写和缓存，按门店/账号隔离。购券成功只触发团购订单通知；核销建单才进入扫码接单通知。断线重连、Tab/页面回到前台时回源，不重复通知或重复打印。

## 5. `/scan-ordering/manual-entry`：选择团购平台，点击右侧「读取」后自动回填

### 5.1 录入页的实际交互

复用原 `src/pages/main/operations/scanOrdering/manualEntry` 的 `OrderInfoForm`、`PaymentMethodField`、`SourceChannelField`、`GrouponCodeField`、`PlatformVoucherFields`、桌台人数、订单面板、移动端草稿栏和确认弹窗。参考空间开台原有券码输入框和「读取」按钮的排列、加载态及 `useVoucherRead` 映射，不要调用空间开台接口或带入计费字段。

```text
就餐方式    ● 堂食/团购到店    ○ 第三方外卖
桌台        [ 请选择桌台 ▾ ]    就餐人数 [ 2 ]
支付方式    ○ 现金  ○ 微信  ○ 支付宝  ○ 刷卡  ● 团购
团购平台    [ 纯利宝                      ▾ ]
团购券码    [ 请输入 12 位团购券码          ] [ 读取 ]
主按钮（默认）        [ 录入订单 ]

点击「读取」后，同一个主按钮改名；下方为读取成功后的状态：
✓ 已读取，尚未核销           [换券]
双人套餐 × 1    原购券订单号：…    有效期：…
顾客信息、人数、备注及菜品自动回填至原表单和原明细区
套餐原价 ¥128.00   团购优惠 ¥40.00   团购已付 ¥88.00
到店应收 ¥0.00
主按钮（已读券）      [ 确认核销并录入订单 ]
```

1. **选择团购**：堂食/团购到店时提供明确的「团购」选择，选中后展示「团购平台」下拉，在原有团购选项中新增「纯利宝」。店员选「团购 → 纯利宝」即可，不用再额外选一次「平台结算」。复用原平台结算数据结构，界面文案与后端枚举分离：纯利宝组合映射为 `diningMode='dineIn'`、`paymentMethod='platform'`、`sourceChannel='chunlibao'`，不要因界面叫「团购」就新增一条独立支付链路。同步扩展前后端类型、DTO、Prisma `ManualEntrySourceChannel` 和销售展示映射。保留原普通平台结算、第三方外卖、自取、美团团购、抖音团购、大众点评等原有入口及规则，不能让第三方录单必须查纯利宝券。
2. **输入框右边必须有「读取」按钮**：只在选中「纯利宝」时显示，输入框占剩余宽度，按钮固定在同一行右侧、与输入框等高。手机窄屏也不换到下一行，不用输入框内的小图标代替文字按钮。按钮为非提交型 `type="button"`。选中渠道后聚焦输入框；可手输、粘贴分组数字或用扫码枪录入，券码按字符串处理，只规范化允许的空白，不截断超长值。
3. **点击才读取**：输入、粘贴、凑满 12 位、失焦、扫码枪回车、从订单卡跳入、页面恢复都不自动请求查券。输入框内回车不能触发表单提交。只在用户主动触发「读取」时校验恰好 12 位数字；无效时就地提示，不发请求。合法时调用一次只读查券接口；读取中显示「读取中…」并防止连点，失败显示原因且允许点击重试。不能靠定时器自动查券，也不能在后台通过预览接口变相查券。
4. **成功自动回填**：一次点击成功后自动填写下表字段，自动展开套餐行、自动预览金额，不需要再点“应用”、手选菜品或手填金额。重复读同一张券以最新结果替换旧快照，不叠加行或份数。显示「已读取，尚未核销」，不要误报「已使用」。只有本次券码已成功读取、报价有效、桌台合法且店员明确确认，才允许发起核销建单。读取、预览、关闭页面或取消均不得核销、扣库存、消耗录单额度、建单或打印。

### 5.2 主按钮动态文案与可提交条件（必验）

只改变金额汇总区**同一个提交主按钮**的文字，不要增加第二个提交按钮。券码右侧「读取」是独立的只读操作；页面标题仍为「录入订单」，移动端 `MobileDraftBar` 的「查看订单」仍只负责定位。不要把这些文字一起替换。

| 当前状态或操作                                                      | 主按钮完整文案     | 点击行为与限制                                                                                 |
| ------------------------------------------------------------------- | ------------------ | ---------------------------------------------------------------------------------------------- |
| 初次进入、普通录单、第三方手填订单                                  | 录入订单           | 沿用现有普通录单校验和核对弹窗                                                                 |
| 仅选择「团购 → 纯利宝」、输入或粘贴券码、未点击读取、格式校验未通过 | 录入订单           | 纯利宝模式未读券不得提交，提示先输入有效券码并读取；不得降级为普通单                           |
| 点击右侧「读取」，格式通过并发出查券请求                            | 确认核销并录入订单 | 立即切换文案，主按钮不可提交；右侧按钮显示「读取中…」并防连点                                  |
| 当前券读取成功并自动回填                                            | 确认核销并录入订单 | 报价未就绪、报价失败或桌台无效时不得提交；条件满足后点击主按钮只打开核对弹窗                   |
| 读取失败、券不可用、改码、清空、换券或切走纯利宝渠道                | 录入订单           | 立即撤销旧券与旧报价、关闭过期弹窗；仍在纯利宝模式时须重新读取。切店、换号、重置表单也恢复默认 |
| 取消核对弹窗且原券仍有效                                            | 确认核销并录入订单 | 保留已读券和草稿，不核销；重新打开时再次核验提交条件                                           |
| 核销建单成功，清空草稿                                              | 录入订单           | 清除本次券、报价和幂等键，下一单从默认状态开始                                                 |

- 在 `manualEntry.tsx` 或对应 hook 从当前门店、账号、平台、规范化券码及读券请求状态派生主按钮文案，经 `OrderPanel` 传给 `AmountSummary`。不要用一个只会置真的点击标记，也不要用文案本身判断订单类型。桌面和手机均须完整显示「确认核销并录入订单」，不省略末尾的「订单」二字，也不使用省略号截断。
- 文案切换不代表可以提交。`useManualEntrySubmit.requestSubmit` 和 `confirmSubmit` 均校验最新券、草稿、桌台与报价。只有 `SubmitConfirmModal` 最终确认才发送建单请求，读取和打开弹窗均不得核销。提交中防重复；结果不明时保留本次请求、草稿与原幂等键，先查明结果或原键重试，不回退成普通单。
- 读券 A 后清空、改成 B 或切走渠道，A 的迟到成功、错误或 `finally` 均不能改变新文案和提交资格。只改桌台或人数且原券仍有效时，保留核销文案并等待最新报价，不因报价刷新闪回默认文案。

### 5.3 读取成功后的自动回填表

| 来源                                            | 页面行为                                                                                                                                        |
| ----------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| 团购用途、平台、`voucherCode`、`orderNo`        | 纯利宝团购、规范化券码、原购券订单号自动显示；自有券不允许手填券面金额和平台单号                                                                |
| `guestName`、`guestPhone`                       | 顾客姓名在券信息区展示；手机号按原权限回填顾客手机号，只有脱敏权限则单独只读展示，不能将 `***` 写入 11 位电话输入框或请求 DTO                   |
| `personCount`                                   | 自动填就餐人数，优先用券单已选的总人数，不再乘购买份数；缺失时才按合法默认值处理。允许店员调整实际人数，但不能改变套餐权益                      |
| `remark`                                        | 自动显示购券备注；原录单备注为空时可带入，不覆盖店员已有备注，不重复拼接；缺失字段不沿用上一张券                                                |
| 套餐名、购买份数、使用门店、有效期、状态        | 自动填入只读券信息卡，清晰显示「已读取，尚未核销」                                                                                              |
| 购买时的套餐明细快照                            | 自动填进原订单明细区，不只展示摘要。每份菜品数量 × 购买份数，展开名称、规格、数量、单价、小计，合并同菜同规格，锁定套餐行，禁止增删替换或改规格 |
| 菜品合计、套餐优惠、`paidAmountFen`、实际应再收 | 自动请求后端报价并更新桌面面板、移动端和确认弹窗；明确显示「团购已支付」及「到店应收 ¥0.00」，零元券不能被当成缺值                              |
| 桌台                                            | 保留店员已选且仍属本店可用的桌台；无可信桌台信息则由店员选择，不能凭券猜桌号、默认第一桌或篡改现有桌台会话                                      |

**目标效果：** 空白录入单在「团购 → 纯利宝」下输入正确券码并点击右侧「读取」成功后，除桌台等确需人工确认的字段外，顾客、人数、备注、菜品、规格、数量、金额都应自动出现，不需要店员重复录入。

### 5.4 防误覆盖与竞态

- 已有普通草稿时先提示是否暂存并切换，拒绝则完整保留原草稿，不把普通菜混进固定套餐。退出团购模式恢复原草稿；清空、换券或读券失败时撤掉旧券带入的字段、菜品、金额与确认状态，保留独立手填值。切店/换号则直接隔离清理，不能恢复其他门店草稿。
- 码从 A 变 B、删掉一位、切渠道/就餐方式、切店、注销时，**在输入变化当下**作废旧结果和提交资格，未再次点击「读取」前，不能使用旧券、触发新查券或提交旧报价。用请求序号和门店、账号、券码、草稿版本校验读券与报价，晚到的成功、失败和 finally 都不能覆盖新状态。切桌台或改人数要更新相关报价/确认，不重复追加套餐行。
- 扩展 `manualEntry.service.ts`、类型、`useManualEntryDraft`、`useManualEntryPreview`、`useManualEntrySubmit`；建议独立抽 `useManualEntryVoucherRead` 及纯映射函数。自动填充与自动报价只触发一次有效更新，不能形成循环。确认弹窗打开后若券失效、退款中、库存或报价变化，阻止提交并提示刷新。

## 6. purelyprofit-server：数据、接口、事务与退款互斥

### 6.1 数据和接口

- 检查 `prisma/purely-profit/{marketing/products.prisma,club/voucher-orders.prisma,operations/schema.prisma,operations/sales-records.prisma}`。建议为营销商品及 `ClubVoucherOrder` 明确用途 `space` / `scan_ordering`，服务端根据本店业态和商品配置校验，历史空间券保持原语义。增加套餐模板明细、订单快照、餐饮核销绑定（如可空唯一 `usedScanOrderId` 关联 `ScanOrders`）、经办人、时间、门店、可追溯的撤销历史。空间 `usedSessionId` 与点餐绑定互斥，不把扫码单 ID 塞进空间字段，不只把券码存进 JSON，不套用普通 `ScanOrderCouponUsage`。给出兼容迁移、索引、唯一/互斥约束与回滚说明。
- 新增只读 `POST /profit/scan-ordering/manual-entry/vouchers/read`，请求示例 `{ "grouponCode": "123456789012" }`。返回足够完成上表的授权字段、套餐快照、按购买份数展开的明细和券版本，明确哪些数量为单份、哪些为总量。绝不返回无关会员资产。校验真实门店、权限、用途、平台、支付状态、有效期、退款占位与绑定；不存在或跨店不泄露其他门店信息。已用、已过期、退款中、已退款、套餐不可履约等给出可操作提示。
- 复用 `POST /profit/scan-ordering/manual-entry/preview` 和 `POST /profit/scan-ordering/manual-entry/orders`。自有券请求带渠道组合、券码、当前预览所需参数；建单另带桌台、人数、备注、报价版本和 `Idempotency-Key`。沿用原必填 `items` 时，只用作核对，服务端对规范化明细与快照精确比对并自行展开，不信任客户端提供的菜品、金额、折扣或顾客归属。自有券不得接受手填 `voucherAmount` / `externalOrderNo` 覆盖事实，不允许验证失败自动降级为普通平台单。
- 查券、含券预览、核销都执行餐饮门店与相应操作权限检查；确认 DTO 在 Nest 运行时真实生效，补 HTTP 契约测试。后端使用整数分和现有 `Money`，原接口的元字段单位保持兼容。报价区分商品合计、优惠、购券已付、履约销售额和到店应收；报价版本绑定门店、券、明细及金额。普通录单原有规则不变。

### 6.2 提交与并发

- 扩展 `src/purely-profit/operations/scan-ordering/manual-entry` 现有 validator、pricing、stock、writer、idempotency 和 order service。先确认账号和门店，再查同一请求的幂等结果，成功回放优先于“券已使用”报错。同键同请求返回原单，同键变参拒绝；不同键、不同店员抢同券也只能有一笔有效单。网络超时或响应丢失复用原键，提交期间防连点，成功才重置，已撤销的旧请求回放不得重新核销。
- 一个 Prisma 事务内完成幂等占位、重验券/报价/桌台与履约能力、预留库存、写 `ScanOrders`/明细/规格/状态历史/取餐号、条件绑定券和幂等结果。核销原子条件包含同店、`chunlibao`、餐饮用途、`pending`、`refundNo=null`、未绑定空间及扫码单、未过期及版本匹配；必须验证影响行数。任一步失败整体回滚，预占的录单额度按原机制归还。只成功一次，不能依赖前端按钮防重。
- 成功写券 `used`、`usedAt`、`usedStoreId`、点餐单关联与操作人，不伪造顾客自核销 `verifyAt`。扫码订单保持 `manualEntry=true`、`pending_acceptance / paid / preparing`，无需再次收款；不伪造扫码会话。以券单归属为准，不用手填手机重新匹配买家。
- 检查 `src/purely-club/voucher-orders` 用户核销、退款资格、占位与终态、回调、补偿、过期任务，商家 `operations/voucher-orders` 的确认/拒绝，以及 `spaces/space-session-voucher.shared.ts` 的读券和开台绑定。已绑定点餐的券绝不可因 `usedSessionId` 为空而再退款或开台。退款和核销的互斥条件必须落到同一券记录的数据库写条件中；微信 `PROCESSING` 不是退款成功。

## 7. 库存、拒单、销售和打印

- 营销套餐库存和实际菜品库存分层。购券沿用营销商品库存/积分预占与结算，读券不动库存，核销建单预留实际菜品及规格，接单转实扣，出餐不二次扣。检查关联 `Product.stock`、菜单有限/无限库存、规格预留及 `salesCount`。按本单实际阶段恢复，不能释放别单预留。不可履约时不核销，允许原券按规则退款。
- **区分两种拒绝**：商家在 `/voucher-orders` 拒绝未使用券，是购券退款，按原渠道和现有积分/券库存规则处理一次；店员核销建单后，扫码订单在出餐前被拒绝或超时关闭，默认撤销履约、退回仍有效的原券，不重复退钱或回补营销商品库存。后者包括待接单和制作中超时，不能沿用普通手工单「请线下退款」提示。按订单状态、版本和当前绑定 ID 原子关闭、恢复库存、解绑、记审计，旧关闭事件不能影响再次核销的新单。若撤销时已超过券有效期，单独列明方案请我确认，不能自行作废、延期或出款；策略未确认前列为上线阻断项。已出餐不允许普通退券/重复退款，关联销售冲销也不能绕过。
- 复用接单/出餐状态机及 `ScanOrderingSaleOrderBridgeService`，出餐按 `scanOrderId` 幂等创建一次 `SaleOrder`，传递团购来源、购券单号、关联点餐单号、操作人、桌台和金额。例：菜品原价 128 元，购券最终实付 88 元，套餐优惠 40 元，现场新增收款 0 元，履约销售 88 元。不能记成 0 元或 176 元。`paidAmountFen` 是整单实付，不乘购买份数，不再扣余额或积分。按分分摊、尾差归平，套餐成本和菜品成本不得重复扣。核对销售记录、交班、现金流、利润、统计与导出，尤其跨日购券和履约。
- 原扫码订单卡、详情、桌台、收银票展示「纯利宝团购」「已支付」「到店无需再收款」；后厨按真实套餐明细和规格打印，不打印完整券码及手机号。购券、商家确认购券、查券均不派发厨房小票。只有建单后的正常履约节点触发原打印流程。事务提交后推送券和点餐两侧状态、失效必要缓存；通知、打印或缓存异常不能将已成功核销报成失败。

## 8. 必须通过的验收与交付

1. **餐饮首页与底部 Tab**：对照餐饮首页截图检查「扫码点餐」「我的订单」「点餐记录」三张卡片原样保留，下面是同款「限时团购　查看全部 ›」。餐饮底部为「purelyClub / 团购 / 我的」，非餐饮为「purelyClub / 订单 / 我的」。点击「我的订单」进 `orderTracking`，点「点餐记录」进 `orderHistory`，点「查看全部」进商品列表，点「团购」切 `pages/orders/index`，四者不可串。验证五个状态筛选、购买后返回、冷/热启动、切店、换号、高亮和无错误文案闪烁。
2. **共享路由**：扫码点餐、空间管理、通知「去处理」指向同一个 `/voucher-orders`；语音设置使用 `/voucher-orders/voice-settings`。验证旧收藏链接、参数保留、刷新、浏览器返回、无来源兜底、两种业态的权限和返回路径，无 404、重定向循环或权限扩大。筛选、分页、确认、拒绝、语音播报和重连刷新正常。检查店主、店长、收银员、只读和无权限账号，前后端及实时订阅一致。
3. **读取按钮与自动回填**：桌面和手机分别验证「团购 → 纯利宝 → 券码框右侧读取」。输入 11 位点击提示格式，填满 12 位等待、失焦、粘贴、扫码枪回车时查券请求数仍为 0；主动点击后恰好 1 次，读取中连点不重复。成功后自动回填姓名、手机号、人数、备注、订单号、套餐、份数、菜品、规格、数量和金额，保留已选桌台。此时数据库仍未核销、无新点餐单，最终确认后才产生 1 笔。改码即失效，测试读 A、换 B、点读取 B、A 最后返回，不能串券、错报错误或重新启用旧报价。覆盖失败重试、换渠道、切店、退出、普通草稿恢复及第三方手填回归。
4. **动态主按钮**：用延迟响应验证默认和只输入时为「录入订单」→ 点击「读取」发出有效请求后立即变为「确认核销并录入订单」但不可提交 → 回填及报价成功、桌台有效后才能打开核对弹窗 → 弹窗最终确认后仅提交一次 → 建单成功恢复「录入订单」。另测读取失败、改码、换券、切渠道、切店、旧响应迟到、取消弹窗和提交结果不明；断言完整文案、是否可提交及请求次数，不仅看截图。
5. **固定套餐**：每份面×2、饮品×2，购买两份，回填面×4、饮品×4；若整单实付 176 元，履约销售仍是 176 元，到店应收 0 元。固定规格不可改。改模板、改价、删规格、缺货、库存被抢、零元券、过期及退款中均有明确结果。第三方券不触发纯利宝读券。
6. **支付与并发**：覆盖微信、余额、积分、未决重试、支付回调重放、拒绝退款处理中、两台收银机抢同券、核销与退款并发、重复提交、响应丢失、事务失败、提交后通知失败。最多一次有效绑定、一次库存预留、一次销售记录，回放不二次扣款、不重复派单。
7. **售后与回归**：购券拒绝退款和点餐拒单退券分开测，覆盖两阶段超时、退券后二次使用、旧事件重放、跨日对账。普通扫码购物车、外卖、现金/平台手工录单、空间购券、自核销、开台、退款不回归。

请补自动化测试并实际运行。按仓库现有脚本执行规则校验；后端 Prisma validate、类型检查、受影响 Jest 与 HTTP 契约测试；商家端 `pnpm typecheck` 和受影响的 `pnpm exec vitest run`；小程序 `pnpm test`、`pnpm build:weapp`，核对原生 custom-tab-bar 构建产物。涉及扫码路由时，在后端执行 `PURELY_CLUB_ROOT=/Users/f0rest/Mac/project/React/purelyClub node scripts/check-scan-qr-path-contract.mjs`，确认没有跳过。三个仓库分别运行 `git diff --check`。

交付时按仓库列出实际修改、接口请求/响应样例、权限矩阵、券与点餐订单状态变化、迁移与回滚步骤、测试命令和结果。优先用隔离 PostgreSQL 验证并发互斥，用可控延迟验证前端乱序。区分自动化、mock、真实数据库、小程序真机、微信支付和实体打印；没有验证的明确列出。提供餐饮首页与「团购」Tab、商家共享订单页新路径、录入页默认、读取中、成功回填与失败重置时主按钮的实际界面证据，环境不支持时列出人工复验步骤。先部署兼容数据结构及服务端校验，再上线商家核销能力，最后开放顾客购券；回滚先停新售，保障已售券可处理。

## 9. 执行记录（按时间追加）

完成每个步骤后立即在此追加一条记录，使用实际执行时间（Asia/Shanghai）。每条记录按下列格式填写，验证应写明具体命令或手工操作及实际结果，不写空泛的「已验证」。记录中不得包含真实券码、手机号、密钥等敏感信息。

```text
### YYYY-MM-DD HH:mm ｜ Sxx ｜ 步骤名称 ｜ 已完成 / 待验证 / 受阻 / 返工
- 改动：仓库、关键文件、完成的行为或决定。
- 验证：执行的命令或操作、结果、未验证范围。
- 遗留与下一步：阻塞原因、待确认项、下一步编号或恢复位置。
```

### 2026-12-15 ｜ 文档初始化（不计入实施步骤）

- 改动：将固定套餐团购的三仓开发任务写入本文件，明确「读取」与主按钮的职责、动态文案、验收标准及逐步记录要求。
- 核对：已对照商家端 `AmountSummary`、`OrderPanel`、`MobileDraftBar` 和 `useManualEntrySubmit` 的现有职责。文档已通过 Prettier 和 `check-f0rest-rules.mjs` 检查。本条不代表已修改或验证业务功能。
- 下一步：S01。实施时将新记录追加到此处下方。

### 2026-12-15 16:26 ｜ S01 ｜ 契约与基线 ｜ 已完成

- 改动：仅更新本任务文档的 S01 勾选并追加本条记录；三仓均无业务代码改动。核对结果与契约决定如下：
  - **三仓基线**：`purelyprofit-server`、`purelyProfit`、`purelyClub` 均在 `feat/scan-to-order-group-buy`，与 `origin/main` 对齐；三仓 `git diff --check` 均为 0。`purelyprofit-server` 仅有既有未跟踪 `.env.bak.20261128` 与本任务文档；`purelyProfit`、`purelyClub` 工作区干净。
  - **数据模型基线**：`prisma/purely-profit/marketing/products.prisma` 的 `MarketingProduct.type` 现仅 `service|voucher`，金额字段 `price/originalPrice/costPrice` 为分，已有 `validDays/personCount/stock/billingMode/hourlyRate/countdownMinutes/countdownPrice/autoCheckout/showGroupBuyTag/isActive`，**没有**套餐明细、模板版本、用途 `space/scan_ordering` 字段。`club/voucher-orders.prisma` 的 `ClubVoucherOrder` 金额字段均为分（`originalAmountFen/discountAmountFen/paidAmountFen/pointsDeductFen/refundAmountFen` 等），`paidAmountFen` 是整单实付（不乘购买份数）；状态为 `unpaid|pending|used|refunded|expired`，现用 `usedSessionId` 表示空间开台绑定、`verifyAt` 表示用户自核销、`usedStoreId/usedAt` 记录核销，**没有** `usage`、套餐快照/版本、`usedScanOrderId`、核销经办人字段；`refundNo` 是退款占位/幂等键，`refunded` 时保留，微信 `PROCESSING` 不是退款终态。`operations/schema.prisma` 中 `ScanOrders` 已有 `manualEntry/manualEntryMetadata/status/paymentStatus/fulfillmentStatus/version` 等字段，`manualEntryMetadata` 现以 JSON 存 `diningMode/paymentMethod/sourceChannel/externalOrderNo/guestCount/customerPhone/grouponCode/voucherAmount`；`ScanOrderCouponUsage` 专用于普通会员券（`couponId` 唯一占位），不可复用于固定套餐团购券；`ScanOrderItem/Spec` 已有菜品及规格快照。`operations/sales-records.prisma` 中 `SaleOrder` 以 `scanOrderId` 唯一关联扫码单，已有 `manualEntry/diningMode/sourceChannel/externalOrderNo/grouponCode/grouponPlatform/voucherCode/voucherPlatform/voucherFaceAmount` 等字段，金额单位为分；`ManualEntrySourceChannel` 当前为 `meituan/eleme/meituanVoucher/douyin/dianping/other`，缺 `chunlibao`。
  - **用途与快照契约**：为 `MarketingProduct` 与 `ClubVoucherOrder` 增加用途 `usage: space | scan_ordering`；历史及非餐饮券默认 `space`，餐饮固定套餐券为 `scan_ordering`；由服务端按门店业态和商品配置校验，禁止混用；C 端首页、列表、详情、购买、读券、预览、建单统一按用途与门店隔离。`MarketingProduct` 新增固定套餐明细模板（`menuProductId`、规范化 `specOptionIds`、`quantity`、排序及必要快照；同菜同规格合并、不同规格分行）与可追溯版本；`ClubVoucherOrder` 冻结用途、套餐名称/权益说明、菜品与规格 ID/名称、每份数量、购买份数、单价与金额、人数、有效期规则、定价依据与模板版本。改价、改菜、下架不改变已售券，禁止用现售模板重建旧券。
  - **核销绑定契约**：在 `ClubVoucherOrder` 增加可空唯一 `usedScanOrderId`（关联 `ScanOrders`），与既有 `usedSessionId` 互斥：空间券仍走 `usedSessionId`，餐饮券走 `usedScanOrderId`，数据库约束/条件更新共同保证；餐饮核销写 `status=used`、`usedAt`、`usedStoreId`、`usedScanOrderId`、经办人快照与可追溯撤销历史，不伪造 `verifyAt`、不创建扫码会话、不写 `usedSessionId`；不复用 `ScanOrderCouponUsage`。
  - **金额单位契约**：数据库与后端内部计算全部使用整数分并统一走 `Money`；既有 HTTP 口径保持兼容：营销商品 `price/originalPrice/costPrice` 为分、`hourlyRate/countdownPrice` 为元，`/club/voucher-orders` 及团购券响应金额为分，`/profit/scan-ordering/manual-entry` 现有 preview/orders 金额与请求 `voucherAmount` 为元。新增纯利宝读券/含券报价/核销接口的新金额字段统一为整数分并带 `Fen` 后缀，后端权威计算、前端仅展示；报价与销售明确区分商品合计、套餐优惠、购券已付（`paidAmountFen` 为整单实付，不乘份数）、履约销售额（取购券实付，不记 0、不翻倍）与到店应收（固定套餐应为 0）。
  - **接口契约**：不改既有 `/profit/voucher-orders/*`、`/club/voucher-orders/*` 前缀和 `/pages/orders/index`。新增只读 `POST /profit/scan-ordering/manual-entry/vouchers/read`，请求为 `{ "grouponCode": "12位券码" }`，返回完成回填所需的授权字段（用途、平台、券码、原购券订单号、状态、顾客姓名、按手机权限脱敏或回填的手机号、人数、备注、有效期、整单实付、套餐快照、按购买份数展开的明细、券版本、报价/快照版本），并明确单份数量与总量字段；只返回本店本券数据，不返回无关会员资产，跨店不泄露他店信息。扩展 `POST /profit/scan-ordering/manual-entry/preview` 与 `orders`：纯利宝固定套餐组合映射为 `diningMode='dineIn'`、`paymentMethod='platform'`、`sourceChannel='chunlibao'`；建单另带桌台、人数、备注、报价版本与 `Idempotency-Key`。自有券请求携带渠道组合、券码；现有 `items` 仅作核对，服务端按套餐快照精确比对并自行展开，不信任客户端菜品/金额/折扣/顾客归属，不接受手填 `voucherAmount`/`externalOrderNo` 覆盖事实，校验失败不得降级成普通平台单。错误提示需可操作地区分不存在、跨店、已使用、已过期、退款中、已退款、套餐不可履约。
  - **状态流转基线与契约**：`ClubVoucherOrder`：`unpaid → pending`（支付成功生成 12 位数字券码）→ `pending`（商家确认仅记录 `confirmedAt` 与操作人，不改状态）→ `used`（空间开台绑定 `usedSessionId`，或餐饮录入页最终确认绑定 `usedScanOrderId`）；`pending`/`used-未开台` 可走退款 `refunded`（商家拒绝或用户退款，沿用积分/库存规则；`refundNo` 非空期间禁止确认、拒绝、核销与绑定）；`pending → expired`。餐饮券禁止 `POST /club/voucher-orders/:orderNo/verify` 自核销；已绑定 `usedScanOrderId` 的券不可退款、不可开台或再次核销；`used + usedScanOrderId != null` 不得按非餐饮的 `used + usedSessionId=null` 当成「已核销未开台」。核销建单后 `ScanOrders` 保持 `manualEntry=true`、`pending_acceptance/paid/preparing`，不伪造扫码会话；接单/出餐/拒单/超时沿用现有状态机，出餐由 `ScanOrderingSaleOrderBridgeService` 按 `scanOrderId` 幂等创建一次 `SaleOrder`，履约销售额取券实付（如原价 128 元、实付 88 元、套餐优惠 40 元、到店应收 0 元，履约销售记 88 元，不记 0 或 176 元）；接单/拒单/超时按本单实际阶段恢复库存，营销套餐库存与菜品库存分层，不重复退款或回补营销库存。购券、商家确认、读券均不触发厨房打印，打印不输出完整券码与手机号，只有建单后的正常履约节点触发原打印流程。
  - **权限基线与角色矩阵**：现状：`MarketingProductsController`/`MarketingProductCategoriesController` 类级 `@RequireBusinessMode('general')`，读 `marketing:view`、写 `marketing:manage`，前端 `withMarketingProductGuard` 依赖仅非餐饮为真的 `canUseMarketingProductListing`；`VoucherOrdersController` 类级 `@RequireBusinessMode('general')`，列表/语音读 `space:view`，确认/拒绝/语音写 `operation-entry:create`，service 内又以 `resolveSingleStoreId` 二次校验；`ManualEntryController` 类级 `catering`，菜单/预览挂 `scan-ordering:view`、建单挂 `scan-ordering:order-process`（service 内预览与建单均以 `scan-ordering:order-process` 解析门店）。角色基线：owner 为 `*`；餐饮店长有 `marketing:view/manage`、`scan-ordering:view/order-process`、`operation-entry:create`（无 `space:view`）；非餐饮店长有 `space:view`、`operation-entry:create`、`marketing:*`；收银员有 `operation-entry:create`、`scan-ordering:view/order-process`（既有权限集亦含 `space:view`，不得据此给餐饮补发或依赖它）；财务无营销、扫码操作、空间查看权限；普通员工仅营销/空间等只读。S03/S07 只精准开放所需接口与能力，不全局关闭业态守卫：餐饮套餐管理保留 `marketing:view/manage`，选品复用菜单只读查询、不授予菜单修改权限；`/voucher-orders` 按真实业态选权限——非餐饮维持现状，餐饮列表/订阅用 `scan-ordering:view`、读券/录入用 `scan-ordering:order-process`，确认、拒绝退款、语音配置写入还需满足既有对应操作/资金权限（如 `operation-entry:create`），不能因能查看或能录单而扩大退款权限。前端新增独立 `withVoucherOrdersGuard` 按业态与能力校验；旧 `/space-management/orders*` 先用 `replace` 重定向到 `/voucher-orders*` 并保留合法 query/hash，且不得被仅空间可用的 `withSpaceManagementGuard` 提前拦截；新跳转、通知「去处理」、语音设置入口与返回统一使用新常量。
  - **兼容与回滚策略**：schema 只做增量变更（新增 nullable 或带默认值列/表），历史券与营销商品按 `space` 兼容；发布顺序为先部署兼容数据结构与服务端校验，再上线商家核销能力，最后开放顾客购券；回滚先停止新售、保障已售券可处理，不做破坏性字段/接口删除。旧商家路由只做 `replace` 兼容重定向；小程序保留 `pages/orders/index` 与原接口，底部中间 Tab 仍为同一个 key，仅按业态动态显示文案（餐饮「团购」/非餐饮「订单」）。
  - **待确认售后边界（上线阻断项）**：店员核销建单后、出餐前或被拒单/超时关闭时，需撤销履约、恢复实际库存并退回仍有效的原券；但「撤销时券已超过有效期」的策略需求方尚未确认，未确认前禁止自行作废、延期或出款。候选方案：A 不退券、不延期、不退款，仅记审计与提示线下协商；B 恢复为待使用并给予统一确定的宽限/延期规则；C 按原支付渠道发起退款并处理积分/库存/互斥。请在 S11 前明确采用哪种方案。
- 验证：
  - 三仓 `git -C <repo> status --short --branch` 与 `git -C <repo> diff --check` 均确认分支、工作区和空白错误为 0。
  - 阅读核对了后端 `f0rest_backend_conventions.md`、三仓 `.agent/instructions.md`、前后端项目规范，以及上述 schema、controller/service、权限集合与前端路由/Tab/首页/录入页调用链。
  - 后端基线单测 `node --experimental-vm-modules node_modules/jest/bin/jest.js --runInBand src/purely-profit/marketing/marketing-products.business-mode.spec.ts src/purely-profit/operations/scan-ordering/scan-ordering.business-mode.spec.ts src/purely-profit/operations/spaces/space-session-voucher.shared.spec.ts src/purely-profit/operations/voucher-orders/voucher-orders.service.spec.ts src/purely-club/voucher-orders/club-voucher-order-refund.service.spec.ts`：5 suites / 39 tests 通过。
  - 商家端基线单测 `pnpm exec vitest run src/pages/main/operations/spaceOrders/spaceOrders.service.api.test.ts src/pages/main/operations/spaceOrders/components/VoucherOrderCard/voucherOrderCard.utils.test.ts src/router/__tests__/guards.auth.test.tsx`：3 文件 / 93 tests 通过。
  - 顾客端基线单测 `pnpm exec vitest run src/pages/home/__tests__/HomeServiceSection.test.tsx src/components/ServiceProductCard/__tests__/ServiceProductCard.test.tsx src/custom-tab-bar/__tests__/sync.test.ts src/pages/orders/__tests__/OrdersPage.test.tsx`：4 文件 / 47 tests 通过。
  - 文档改动后执行 `pnpm exec prettier --write docs/club-scan-ordering/06-catering-voucher-orders.md`、`node scripts/check-f0rest-rules.mjs docs/club-scan-ordering/06-catering-voucher-orders.md`、`git -C purelyprofit-server diff --check`，均退出码 0。
  - 未验证范围：真实 PostgreSQL 迁移/并发、HTTP 契约测试、小程序真机构建与运行、微信支付、实体打印；S01 仅完成源码/单测/静态基线核对，不代表功能已实现。
- 遗留与下一步：待用户确认「核销建单后撤销时券已过期」的售后策略（方案 A/B/C，上线阻断项）；其余契约已明确。下一步 S02｜数据模型：落地增量 schema、套餐模板/版本、订单快照、用途与核销绑定、审计历史及兼容/回滚验证。

### 2026-12-15 16:42 ｜ S02 ｜ 数据模型 ｜ 已完成

- 改动：
  - `prisma/purely-profit/marketing/products.prisma`：新增 `VoucherUsage` 枚举（`space` / `scan_ordering`）；`MarketingProduct` 新增 `usage`（默认 `space`）、`packageVersion`（默认 0）及按用途过滤的商品列表索引；新增套餐模板版本 `MarketingProductPackageVersion`、模板明细 `MarketingProductPackageItem`（`menuProductId`、规范化 `specSignature`、每份 `quantity`、基础价/规格加价/单份价/行价、排序，版本内同菜同规格唯一）与规格明细 `MarketingProductPackageItemSpec`（规格名称/组名/加价快照，FK Restrict 保护规格硬删/重建）。
  - `prisma/purely-profit/club/voucher-orders.prisma`：`ClubVoucherOrder` 新增 `usage`（默认 `space`，历史券自动保持空间语义）、套餐冻结字段（`packageVersionId` / `packageVersion` / `packageName` / `rightsDescription` / `validDaysSnapshot` / `pricingBasisSnapshot`）、核销绑定 `usedScanOrderId`（唯一索引，FK Restrict 关联 `ScanOrders`）与经办人快照（`usedByStaffId` / `usedByStaffName` / `usedByStaffRole`）；新增列表用途索引与 `used_by_staff` 等列；新增冻结快照明细行表 `ClubVoucherOrderPackageItem`（单份数量 `quantityPerPack`、购买份数 `purchaseQuantity`、总量 `totalQuantity`、菜品/分类/图片/价格快照）、规格快照表 `ClubVoucherOrderPackageItemSpec`、撤销审计表 `ClubVoucherOrderRevocation`（取消/超时解绑历史、幂等 `dedupeKey`、操作人/原因/前后状态/是否恢复券、扫描点餐单快照）；建立 `packageItems`、`redemptionRevocations`、`saleOrders` 等关系。
  - `prisma/purely-profit/operations/schema.prisma`：补齐逆向关系 `ScanOrders.redeemedVoucherOrder`、`ScanOrderingMenuProduct.packageTemplateItems`、`ScanOrderingSpecOption.packageTemplateSpecs`；模板到菜单菜品/规格采用 `ON DELETE RESTRICT`，历史券快照不依赖现售模板。
  - `prisma/purely-profit/operations/sales-records.prisma`：`SaleOrder` 新增 `voucherOrderId`（FK Restrict 关联券订单）、`voucherOrderNo` 快照与索引；`ManualEntrySourceChannel` 新增 `chunlibao`。
  - `prisma/migrations/20261215164000_add_catering_voucher_package_model/migration.sql`：增量迁移（新枚举/列/表/索引/外键）；手工补充 CHECK：`used_session_id` 与 `used_scan_order_id` 互斥、绑定必须匹配 `usage`、扫码绑定必须 `status=used`，以及模板/快照数量与金额非负、`total_quantity = quantity_per_pack * purchase_quantity` 等不变量；历史数据 `usage=space`、`package_version=0`，无破坏性回填。
  - `prisma/rollback/20261215164000_add_catering_voucher_package_model.rollback.sql`：提供先删约束/新表/新列，再删 `VoucherUsage` 的回滚脚本；注释说明 `chunlibao` 枚举值不可 DROP、优先保留增量结构供旧代码兼容。
  - 因新增 `chunlibao` 枚举值同步扩展后端类型与展示映射（不改变既有业务分支）：`src/purely-profit/operations/scan-ordering/manual-entry/dto/manual-entry.dto.ts`、`src/purely-profit/operations/sales-record/dto/sales-record-response.dto.ts`、`src/purely-profit/operations/sales-record/sales-record-item-preparation.service.ts`、`src/purely-profit/operations/handover/handover.constants.ts`（`纯利宝团购`）、`src/purely-profit/operations/scan-ordering/scan-ordering-order.service.ts`（`纯利宝团购`）。
- 验证：
  - `pnpm exec prisma validate` 通过；`pnpm exec prisma generate` 生成 Prisma Client 成功。
  - `pnpm run typecheck` 通过；`pnpm run build` 通过（1893 files compiled，0 issues）。
  - `bash ./scripts/verify-fresh-migration-chain.sh`：268 条迁移从空库全部重放成功、`Database schema is up to date`；结构差异仅为 7 条既有 trgm `DropIndex` 基线漂移（在 HEAD 267 条迁移的同脚本复核结果中完全相同，非 S02 引入；`scripts/data/fresh-chain-expected-diff.sql` 未改动）。
  - 隔离本机 PostgreSQL 临时库 `purelyprofit_s02_verify` 验证：先重放旧 267 条迁移并写入历史门店/分类/`type=voucher` 营销商品及 pending、used+`used_session_id` 券订单；再执行 `prisma migrate deploy` 应用 S02 迁移。核对：存量商品自动 `usage=space`、`package_version=0`，存量券自动 `usage=space` 且 `used_session_id`/状态/金额保持；`ManualEntrySourceChannel` 已含 `chunlibao`；22 条 CHECK/FK 约束全部创建。
  - 约束行为实测（隔离库）：空间券改 `usage=scan_ordering` 被 CHECK 拒绝；历史 pending 券在 `usage=scan_ordering`、`status=used` 下可绑定扫码单并写入经办人；`used_session_id` 与扫码绑定同时非空被互斥/用途 CHECK 拒绝；重复 `used_scan_order_id` 被唯一索引拒绝；未使用状态写扫码绑定被 CHECK 拒绝；模板明细 `quantity=0`、快照 `total_quantity` 与单份×份数不一致均被 CHECK 拒绝；删除模板引用的菜单商品/规格选项被 FK 拒绝；已关联 `SaleOrder` 的券订单硬删被 FK 拒绝。
  - 回滚实测（同一隔离库执行 rollback SQL 退出码 0）：新枚举类型/表/列/索引全部移除，历史商品与券订单行及旧字段值保留，`ManualEntrySourceChannel` 保留 `chunlibao`；随后已清理临时库。
  - 后端受影响单测：`node --experimental-vm-modules node_modules/jest/bin/jest.js --runInBand src/purely-profit/marketing/marketing-products.business-mode.spec.ts src/purely-profit/operations/scan-ordering/scan-ordering.business-mode.spec.ts src/purely-profit/operations/scan-ordering/scan-ordering-order.service.spec.ts src/purely-profit/operations/spaces/space-session-voucher.shared.spec.ts src/purely-profit/operations/voucher-orders/voucher-orders.service.spec.ts` 5 suites / 47 tests 通过；`sales-record-item-preparation.service.spec.ts`、`sales-record-list.service.spec.ts`、`handover-page-payment.spec.ts`、`handover-page.service.revenue.spec.ts`、`handover-stock-snapshot.spec.ts` 5 suites / 73 tests 通过。
  - 改动 TS 文件 Prettier 格式化后 ESLint 无 error，`node scripts/check-f0rest-rules.mjs <每个文件>` 均通过，`git diff --check` 退出码 0；`purelyProfit`/`purelyClub` 未改动且工作区干净。
  - 未验证范围：真实业务接口调用/并发核销与退款互斥、HTTP 契约、前端类型适配（`chunlibao` 前端枚举后续步骤接入）、小程序与支付/打印均未在本步验证；本步未改动 Service/Controller 业务逻辑。
- 遗留与下一步：仍待用户确认「核销建单后撤销时券已过期」售后策略（方案 A/B/C，上线阻断项）；仓库既有 fresh-chain 基线漂移未在本步处理。下一步 S03｜营销商品后端：基于 `usage` 与套餐版本/明细实现餐饮套餐校验、保存、查询、权限与历史券保护。

### 2026-12-15 17:12 ｜ S03 ｜ 营销商品后端 ｜ 已完成

- 改动：
  - **业态权限**：`business-mode.decorator.ts` / `business-mode.guard.ts` 新增 `@RequireBusinessMode('any')`（餐饮/非餐饮任一已确认业态通过，业态未知仍 403）；`MarketingProductsController`、`MarketingProductCategoriesController` 改为类级 `any`，`calculateTimingPrice` 保持方法级 `general`；`StoreBusinessCapabilityService` 对已确认业态返回 `canUseMarketingProductListing=true`，`DashboardHomeCapabilityService` 同步；`AuthCapabilityService` 仍叠加 `canViewMarketing`，保留 `marketing:view` / `marketing:manage`、套餐与子账号权限限制；`ensureMarketingProductListingAccess` 更新未知业态拦截提示。
  - **套餐契约**：新增 `marketing-product-package.dto.ts`（`MarketingProductPackageItemInputDto`：`menuProductId`、`specOptionIds`、`quantity`、`sortOrder`；响应 `MarketingProductPackageItemDto` / `SpecDto`）；Create/Update DTO 增加 `packageItems` 嵌套校验（最多 50 行、每份数量 1..999、单行规格最多 20 个）；`MarketingProductDto` 新增 `usage`、`packageVersion`、`packageOriginalAmount`、`packageItems`（沿用营销商品响应元口径，全部由后端计算）；mapper/types/domain 支持按用途过滤和套餐回显。
  - **套餐校验与版本保存**：新增 `marketing-package.constants.ts`、`marketing-package.validator.ts`、`marketing-package.service.ts`；实现同菜同规格合并、规格升序去重、排序、跨店/删除/分类与商品启用/规格归属/必选组/单选多选/数量边界校验、负向规格减价与单价非负、购买展开上限 helper、餐饮非套餐字段拒绝；创建/编辑在单事务写商品 + 不可变 `MarketingProductPackageVersion` + 明细/规格快照；编辑仅套餐/定价相关字段生成新版本，历史版本不更新；售价不得超过套餐菜品原价合计，明细为空禁止上架；删除前阻止已有团购券订单的商品；非餐饮保持既有链路且拒绝固定套餐内容。
  - **服务拆分与注入**：新增 `marketing-products-catering.service.ts`、`marketing-products-catering.helpers.ts`；`marketing-products.service.ts` 按业态派生 `usage` 并列表过滤；`marketing.module.ts` 注册 `MarketingPackageService` 与 `MarketingProductsCateringService`；文件均 ≤400 行。
  - **菜单引用保护**：新增 `marketing-package-reference.utils.ts` 检查套餐模板与未履约（`unpaid`/`pending`）餐饮券快照引用；`scan-ordering-menu-product.service.ts` 软删菜品前拦截，`scan-ordering-menu-spec.service.ts` 硬删规格项/组前拦截；`products-scan-ordering-spec-sync.ts` 引用查询扩展至历史订单、套餐模板与券快照（被引用选项停用保留 ID，不物理删除）；`products-scan-ordering-sync.service.ts` + `products.service.ts` 商品库删除前检查菜单宿主引用。
  - **迁移约束修正**：规格加价在商品库 DTO 中允许负向差额，修正 S02 迁移 `prisma/migrations/20261215164000_add_catering_voucher_package_model/migration.sql` 中套餐行/券快照 CHECK：移除 `extra_price_fen` / `spec_extra_amount_fen >= 0`，改为 `unit_price = base + spec_extra`、`line_amount = unit_price × quantity`（券快照为 `unit_original_price × total_quantity` 且 `total_quantity = quantity_per_pack × purchase_quantity`），保留单价与行金额非负。
  - **测试**：新增 `marketing-package.validator.spec.ts`、`marketing-package.service.spec.ts`、`marketing-products.catering.spec.ts`、`scan-ordering-menu-reference.spec.ts`；更新 `marketing-products.business-mode.spec.ts`、`marketing-product.dto.spec.ts`、`store-business-capability.service.spec.ts`、`auth-capability.service.spec.ts`、`products.service.spec.ts`、`products.scan-ordering-status.spec.ts`、`products-scan-ordering-sync.service.spec.ts`。
- 验证：
  - 相关后端单测：16 suites / 185 tests 全部通过（覆盖餐饮套餐校验/版本、业态守卫、能力聚合、跨店分类与菜单校验、上下架/空套餐保护、已售券删除保护、菜单引用保护、商品库规格同步与删除保护、首页能力）；`access-control-alignment.spec.ts` + `marketing-products.catering.spec.ts` 回归 2 suites / 42 tests 通过。
  - `pnpm run typecheck`、`pnpm run build`（1900 files，0 issues）、`pnpm exec prisma validate` 通过。
  - `bash ./scripts/verify-fresh-migration-chain.sh`：268 条迁移全新重放成功、`Database schema is up to date`；脚本仍因既有 7 条 trgm `DropIndex` 基线漂移返回 1（与 HEAD 复现一致）；另在全新隔离库 `purelyprofit_s03_verify` 应用全部迁移并核对修正后的 7 条套餐/快照 CHECK 定义存在。
  - 全部改动 TS 文件 Prettier 格式化、ESLint 无 error、逐文件 `node scripts/check-f0rest-rules.mjs <file>` 全通过；`git diff --check` 通过；`purelyProfit`、`purelyClub` 未改动且工作区干净。
  - 未验证范围：真实 HTTP 契约/接口级跨店与权限请求、真实数据库并发与事务回滚端到端、前端套餐表单接入（S04）、顾客端商品查询/购买与读券核销（S05/S08+）、小程序构建与真机；本步单测使用 mock Prisma，未操作生产库。
- 遗留与下一步：「撤销时券已过期」售后策略仍待用户确认（上线阻断项）；现有 fresh-chain 基线漂移未处理。下一步 S04｜商家商品页：接入套餐选品、规格/份数与回显，验证餐饮/非餐饮两套表单。

### 2026-12-15 17:34 ｜ S04 ｜ 商家商品页 ｜ 已完成

- 改动：
  - **purelyProfit 类型与仓储**：`marketingProduct.types.ts` 增加套餐快照/表单行类型、`MarketingProductPackageItem`、套餐上限常量与 `MarketingProductUpdatePayload`、`MARKETING_PRODUCT_CATERING_TYPE_OPTIONS`；`marketingRepository.dto.product.ts` 增加套餐响应/请求 DTO 与映射（`packageVersion` / `packageOriginalAmount` / `packageItems`）；`marketingRepository.api.write.product.ts` 增加 `buildMarketingPackageItemsRequest`，创建与更新餐饮商品时携带 `packageItems`（数字 ID、规格升序去重、按行序 `sortOrder`），非餐饮不携带；store / 编辑弹窗类型链统一使用更新 payload 类型，缓存 patch 仍只接收商品实体字段。
  - **套餐内容编辑器（仅餐饮团购券）**：新增 `shared/components/MarketingProductPackageEditor/`：`MarketingProductPackageEditor`（订阅表单 `packageItems`、行增删/改数量/修改、后端原价合计展示、同菜同规格合并与数量/行数上限提示）、`MarketingProductPackagePicker`（复用 `ProductGrid`、`SpecOptionGroups`、`useSpecSelection` 与只读菜单 `fetchManualEntryMenu`，支持搜索、分类筛选、规格与每份数量配置、编辑回显）、`MarketingProductPackageProductConfig`、`usePackageMenu`（加载/失败/重试）、`usePackageQuote`（复用 `previewManualEntryAmount` 防抖报价、丢弃过期响应，不在前端计算金额）、`packageEditor.utils.ts`、`MarketingProductPackageEditor.module.less`；提交前将后端报价合计写入隐藏字段，报价未就绪/失败时清空避免旧值干扰；编辑回显兼容原规格下架时的重新选择提示。
  - **新增/编辑表单与校验**：`useMarketingProductCateringMode` 依据能力缓存判定餐饮业态（能力未知按非餐饮处理）；`MarketingProductFormFields` 与 `EditMarketingProductForm` 在餐饮团购券下展示「餐饮团购券」类型与「套餐内容」，隐藏开台计费配置与服务时长，保留名称、分类、封面、售价、划线价、成本价、库存、人数、有效天数、限时团购标签、使用说明等字段；新增 `marketingProductPackageCheck.ts` 校验套餐非空、数量边界与售价不得高于后端原价合计；`useMarketingProductForm` 与 `useEditMarketingProductModalForm` 接入校验与回显，编辑餐饮商品提交 `packageItems` 并省略开台计费/服务时长等禁用字段，非餐饮原链路保持不变；`EditMarketingProductModal.types.ts`、`useMarketingProductsPage.ts`、`marketingProducts.types.ts` 同步 payload 类型。
  - **规格选择复用与说明**：`manualEntry/hooks/useSpecSelection.ts` 支持可选初始已选规格 ID 以回显编辑行；`useStoreBusinessCapabilities.ts`、`router/guards.tsx` 更新营销商品上架能力注释（实际按后端 `canUseMarketingProductListing` 判定，餐饮固定套餐已由 S03 后端开放）。
  - **测试**：新增 `MarketingProductPackageEditor.test.tsx`、`packageEditor.utils.test.ts`、`hooks/__tests__/usePackageQuote.test.ts`、`marketingRepository.productPackage.test.ts`；补充 `MarketingProductFormFields.test.tsx`、`EditMarketingProductForm.test.tsx`、`useMarketingProductForm.test.ts`、`useEditMarketingProductModalForm.test.ts` 的餐饮/非餐饮两套表单、套餐校验、回显与提交用例。
  - 未改动 `purelyprofit-server` 业务代码与 `purelyClub`、`purelyPulse`；仅更新本任务文档。
- 验证：
  - `pnpm run typecheck`（purelyProfit）退出码 0。
  - `pnpm run build`（purelyProfit）构建成功（54.86s，仅有既有 chunk 体积提示）。
  - `pnpm exec vitest run src/pages/main/marketing/marketingProductEntry src/pages/main/marketing/marketingProducts src/pages/main/marketing/shared/components/MarketingProductPackageEditor src/pages/main/marketing/services/__tests__/marketingRepository.productPackage.test.ts src/stores/__tests__/marketingProductStore.pagination.test.ts src/hooks/__tests__/useStoreBusinessCapabilities.test.ts`：18 个文件 / 127 个用例全部通过（含套餐选品、规格份数、同菜同规格合并、编辑回显、报价防抖与旧响应丢弃、仓储请求映射、餐饮与非餐饮表单显隐和提交校验）。
  - 对本次全部改动/新增 TS/TSX 文件执行 `pnpm exec eslint <files>` 无 error；逐文件 `node scripts/check-f0rest-rules.mjs <file>` 均退出码 0；`git diff --check` 退出码 0。
  - 说明：purelyProfit 仓库未安装 `prettier`（`pnpm exec prettier` 报 command not found），本步未执行自动格式化，代码已按项目既有 Prettier 风格人工对齐。
  - 未验证范围：真实浏览器端到端界面操作与截图、真实后端菜单/报价接口联调、餐饮各角色账号（店主/店长/收银/无权限）真实权限组合、移动端窄屏视觉；本步单测使用 mock 能力与接口，未操作真实门店数据。
- 遗留与下一步：「核销建单后撤销时券已过期」售后策略仍待用户确认（上线阻断项）；`prettier` 缺失的自动格式化可在补充依赖后复跑。下一步 S05｜顾客购券后端：实现餐饮首页和商品查询、快照与支付发券、退款和自核销限制。

### 2026-12-15 17:54 ｜ S05 ｜ 顾客购券后端 ｜ 已完成

- 改动：
  - **商品目录按业态与用途隔离**：新增 `src/purely-club/products/club-product-scope.ts`（餐饮 `usage=scan_ordering + type=voucher`，非餐饮 `usage=space`、不限类型）；`ClubProductQueryService` 将 `usage/type` 下推到列表/搜索/详情 SQL `where`（分页前过滤），缓存 key 与详情缓存 key 纳入作用域；`ClubProductCacheService` / `club-cache-keys.ts` 同步缓存作用域。`ClubProductsService` 首页、全部列表、搜索、详情统一使用目录作用域；`ClubOrderServiceContextService` 服务预览/下单同时校验当前门店业态 `usage=space` 且仅允许 `type=service`，餐饮目录固定套餐券无法绕道服务订单。
  - **餐饮首页与商品快照映射**：`ClubHomeService.fetchFeaturedProducts` 移除餐饮跳过逻辑，餐饮与通用门店均走同一商品查询（由目录作用域收敛为餐饮固定套餐，沿用 `CLUB_FEATURED_PRODUCT_LIMIT`）；`clubProductSelect` 读取当前套餐版本及明细/规格快照；`ClubProductDto` / `ClubProductViewService` 输出 `usage`、`validDays`、`packageVersion`、`packageName`、`rightsDescription`、`packageOriginalAmount`、`packageItems`（金额元，与商品 DTO 口径一致）；并同步扩展 `bootstrap` 复用同一详情/预览口径。
  - **购券冻结套餐快照**：新增 `club-voucher-order-package.helper.ts`：按商品当前 `packageVersion` 读取 `MarketingProductPackageVersion` 快照，校验当前菜单仍可履约（菜品/分类启用未删除、规格归属与必选/单选/多选规则），按购买份数生成订单快照创建数据（`quantityPerPack` / `purchaseQuantity` / `totalQuantity`、单份/行原价、规格快照）。`ClubVoucherOrderContextService` 校验商品 `usage` 与门店目录一致；餐饮门店冻结套餐快照（人数/有效期取版本快照），模板缺失或不可履约给出明确文案；`ClubVoucherOrderDraftService` 购买前执行 `assertExpandedPackageWithinManualEntryLimits`（展开后行数 50、单行数量 999 上限）并生成 `pricingBasisSnapshot`（定价依据）；`club-voucher-order-payment.helper.ts` / `ClubVoucherOrderPaymentService` 在创建订单同事务写入 `usage=scan_ordering`、`packageVersionId/packageVersion/packageName/rightsDescription/validDaysSnapshot/pricingBasisSnapshot` 及 `packageItems` 明细快照。
  - **支付发券有效期与查询回显**：`ClubVoucherOrderSettlementService` 有效期改用订单冻结的 `validDaysSnapshot`（历史/非套餐单兜底商品 `validDays`），改价/改菜/下架不影响已建订单快照；券码仍生成 12 位纯数字。`ClubVoucherOrderQueryService` 列表返回 `usage`；详情返回 `usage`、`packageVersion/packageName/rightsDescription/validDaysSnapshot/packageOriginalAmountFen/packageItems`（单份与展开总量分开）、`usedScanOrderId/usedScanOrderNo/usedByStaffName/usedStoreName`，明确快照口径；`ClubVoucherOrderResponseDto` / query helper 同步 DTO 字段。
  - **退款与自核销限制**：`ClubVoucherOrderVerifyService` 对 `usage=scan_ordering` 一律拒绝顾客自核销（含已使用幂等调用），并给出「需到店由店员核销」提示；空间券条件更新增加 `usage=space`、`usedScanOrderId=null` 数据库互斥条件。`assertVoucherRefundable` 禁止 `usedScanOrderId` 非空或餐饮已使用券退款（不再因 `usedSessionId` 为空误放行），`club-voucher-order-refund-settlement.helper.ts` 占位/终态更新条件加入 `usedScanOrderId: null`；商家拒绝复用同一退款资格与条件。`space-session-voucher.shared.ts` 的读券与开台绑定拒绝餐饮套餐券，条件更新增加 `usage=space` 与 `usedScanOrderId: null`。
  - **测试**：新增 `club-product-query.service.spec.ts`、`club-voucher-order-package.helper.spec.ts`、`club-voucher-order-verify.service.spec.ts`、`club-voucher-order-refund-eligibility.helper.spec.ts`；补充 `club-product-view.service.spec.ts`、`club-products.service.spec.ts`、`club-home.service.spec.ts`、`club-home.seed.spec.ts`、`club-voucher-order-context.service.spec.ts`、`club-voucher-order-draft.service.spec.ts`、`club-voucher-order-payment.service.spec.ts`、`club-voucher-order-settlement.service.spec.ts`、`club-voucher-order-query.service.spec.ts`、`club-voucher-order-refund-settlement.helper.spec.ts`、`space-session-voucher.shared.spec.ts`。
  - 未改动 `prisma/schema.prisma` / 迁移（复用 S02 已落结构）、`purelyProfit`、`purelyClub`、`purelyPulse`。
- 验证：
  - `pnpm exec prisma validate`：schemas valid。
  - `pnpm run typecheck`：退出码 0。
  - `pnpm run build`：成功，TSC 0 issues，SWC 编译 1902 files。
  - 受影响 Jest：`node --experimental-vm-modules node_modules/jest/bin/jest.js --runInBand src/purely-club/voucher-orders src/purely-club/products src/purely-club/home src/purely-club/orders src/purely-profit/operations/voucher-orders/voucher-orders.service.spec.ts src/purely-club/payments/club-payment-callback-dispatch.service.spec.ts src/purely-profit/operations/spaces/space-session-voucher.shared.spec.ts src/queue/club-voucher-order-expiry.service.spec.ts`：35 suites / 255 tests 全部通过（覆盖餐饮首页与目录作用域/缓存 key、商品快照映射、套餐冻结与展开上限、售罄/库存预留与回滚、幂等建单、快照有效期结算、列表/详情回显、餐饮禁止自核销、绑定后禁止退款、空间读券/开台拒绝餐饮券、过期券拦截与过期任务）。
  - 全部 S05 改动 TS 文件 Prettier 格式化；`pnpm exec eslint <files>` 无 error；逐文件 `node scripts/check-f0rest-rules.mjs <file>` 均退出码 0；`git diff --check` 退出码 0。
  - 未验证范围：真实 PostgreSQL 并发抢券/建单/退款互斥端到端、真实微信支付回调与退款资金链路、HTTP 契约级请求、小程序前端联调（S06+）；本步单测使用 mock Prisma，未操作真实门店数据与生产库。S05 未涉及扫码路由，未运行 `check-scan-qr-path-contract.mjs`。
- 遗留与下一步：「撤销时券已过期」售后策略仍待用户确认（上线阻断项）；`club-product-view.service.ts`、`club-voucher-order-query.helper.ts` 等文件因历史与本次新增略超 400 行（规则脚本仅建议不阻断）。下一步 S06｜小程序页面：实现限时团购、详情、购买、券码与「团购」Tab。

### 2026-12-15 18:44 ｜ S06 ｜ 小程序页面 ｜ 已完成

- 改动：
  - **餐饮首页「限时团购」**：`HomeServiceSection` 将标题、空态改为可选参数（默认仍为「会员专享服务」「当前门店暂无可购买服务」），复用同一 JSX/LESS 与 `ServiceProductCard`/`GroupBuyTag`；`HomeContentRouter` 餐饮分支在三张原快捷入口（扫码点餐/我的订单/点餐记录，入口与目标页保持不变）下方渲染「限时团购」区块，无商品显示「暂无可购买的团购套餐」。`HomePage.handleGoServiceList` 按业态跳转 `/pages/serviceListPkg/serviceList/index`（餐饮追加 `usage=scan_ordering`）；`ServiceProductCard` 对库存 ≤0 展示「已售罄」并阻止进入详情/购买，`showGroupBuyTag` 开关只控制斜标签不隐藏商品；`homeService`/`types/service.ts`、`perf.utils.ts` 补齐 `usage/validDays/package*` 类型与套餐渲染字段比较，`useTaroPageRequestCache` 在请求在飞期间检测到切店时静默丢弃旧店响应且不写缓存/不弹错。
  - **列表、详情与购买**：`serviceList` 支持 `usage=scan_ordering` 进入「全部团购」模式（同一页面与搜索/游标分页，标题、搜索占位、空态、分页文案按模式切换）；`ServiceDetailContent` 接入套餐内容卡（套餐权益、菜品规格、每份数量、人数、使用门店、有效期、常规原价、到店核销指引），`useServiceDetailData` 并行取当前门店名称并降级处理，`serviceDetail.purchase` 增加餐饮套餐售罄的提交前拦截与按钮「已售罄」态，复用既有 `/club/voucher-orders` 预计算、幂等建单、微信/余额支付、支付未决/409/复用提示和购买成功跳详情流程；新增 `ProductPackageCard` 组件与样式。
  - **订单详情与券码**：`voucherOrderService.types/mapper` 映射 `usage`、套餐快照（分转元）、`usedScanOrderId/usedScanOrderNo/usedByStaffName/usedStoreName` 等字段；餐饮券复用 `CouponCodeCard` 展示券码/复制/退款，但不显示「立即核销」「商家开台」且 `handleVerify` 对非餐饮券兜底拦截（`showVerify` 仅空间券展示）；新增 `OrderPackageCard` 展示冻结套餐明细；`OrderInfoCard` 对餐饮券展示使用门店、核销时间、核销店员、点餐单号，`OrderDetailHero` 的已使用细分兼容餐饮「已核销」；非餐饮空间券原自核销/开台/退款分支保持不变。购买成功 `from=purchase` 返回仍切中间 Tab，普通详情返回保留列表原筛选。
  - **底部「团购」Tab 与同步**：`custom-tab-bar/index.wxml` 中间 Tab 始终显示并按 `businessMode === 'catering'` 渲染「团购」，否则保留 `app.config.ts` 静态文案「订单」；`index.js` 挂载不再读本地存储，未知态用中性默认文案；`sync.ts` 每次同步选中项都带当前已确认业态并支持订阅，新增 `useTabBarBusinessMode`/`refreshTabBarBusinessMode`，`orders` 页按业态显示「我的团购」/「我的订单」并在未知时回源当前门店确认，`profile`/`orders` 页 `onShow` 同步；移除 `allowTabBarOrdersOnFailure` 伪造 `general` 逻辑；`memberAccountStore` 注释同步，首页成功落盘时门店上下文存在即写入业态（修复会员账户降级时 Tab 文案不更新）。
  - **扫码菜单入口**：`pages/orderPkg/menu/index.tsx` 导航栏右侧新增轻量「本店团购」入口，跳转同一服务列表页的 `usage=scan_ordering` 模式，不触碰桌台会话、普通购物车；返回保留原页面状态。
  - **测试**：新增 `useTabBarBusinessMode.test.ts`、`voucherOrderService.mapper.test.ts`、`serviceList.constants.test.ts`、`OrderDetailPage.test.tsx`；补充 `ServiceProductCard`、`HomeServiceSection`、`HomeContentRouter`、`HomePage`、`useHomePageController`、`useTaroPageRequestCache`、`home.perf.utils`、`ServiceDetailContent`、`OrdersPage`、`MenuPage`、`sync.test.ts` 用例，覆盖售罄、套餐字段、旧筛选/旧店响应丢弃、原扫码入口与 Tab 文案。
  - 仅修改 `purelyClub` 与更新本任务文档；未改动 `purelyProfit`、`purelyPulse`、`purelyprofit-server` 业务代码。
- 验证：
  - `pnpm exec vitest run`（`purelyClub` 全量）：`215 passed (215)`，`2966 passed (2966)`；其中新增/补充用例覆盖限时团购渲染、查看全部餐饮/非餐饮跳转、扫码菜单入口、售罄禁用购买、服务详情套餐内容与售罄拦截、餐饮券详情套餐快照/核销绑定回显/禁止自核销、订单筛选迟到响应不覆盖新筛选、切店在飞响应不写回缓存、TabBar 同步及原生组件契约。
  - `pnpm build:weapp`（清理旧 `dist` 后）退出码 0，`✓ built in 22.57s`；核对 `dist/app.json` 的 tabBar 仍为 `purelyClub / 订单 / 我的`，`dist/custom-tab-bar/index.wxml` 无 `wx:if` 隐藏且按 `businessMode` 切换「团购/订单」，`dist/custom-tab-bar/index.js` 无 `wx.getStorageSync`，构建产物包含「全部团购」「我的团购」「限时团购」「本店团购」「到店出示券码，由店员核销」及餐饮列表 `usage=scan_ordering` 链接。
  - 全部改动/新增 TS/TSX 文件逐文件执行 `node scripts/check-f0rest-rules.mjs <file>` 均退出码 0；改动源文件逐文件 `pnpm exec eslint <file>` 无 error；三仓 `git diff --check` 退出码 0。
  - 说明：`pnpm exec tsc --noEmit` 仍报告仓库既有 2 处测试类型错误（`src/pages/serviceDetailPkg/serviceDetail/__tests__/useServiceDetailPage.test.ts:79` 的 `currentStore?.id` 与 `src/utils/__tests__/clipboard.test.ts:15` 的 `setClipboardData` payload 类型），均非 S06 改动引入；未验证范围：真实微信开发者工具/真机界面点击与视觉截图、真实后端 HTTP 联调、真实微信/余额支付、真实账号切店/换号与真机多实例 TabBar 生命周期；本步单测使用 mock，未操作真实门店数据、生产库或发起真实资金交易。
- 遗留与下一步：「撤销时券已过期」售后策略仍待用户确认（上线阻断项）；`pnpm build:weapp` 前需确认无残留 `--watch` 进程占用/半成品 `dist`（本次清理旧 `dist` 后正常）。下一步 S07｜商家共享券单：迁移 `/voucher-orders` 及语音设置，打通新旧入口、权限、列表操作、实时通知和返回路径。

### 2026-12-15 19:03 ｜ S07 ｜ 商家共享券单 ｜ 已完成

- 改动：
  - **后端权限与用途隔离**：新增 `voucher-order-access.service.ts`（按门店真实业态选择权限组合：餐饮列表/语音读取/订阅 `scan-ordering:view`，餐饮确认/拒绝/语音写入 `scan-ordering:view + operation-entry:create`，非餐饮保持 `space:view` 与 `operation-entry:create`；返回门店 ID 与 `usage`）。`CommerceAccessService` 新增 `resolveSingleStoreIdWithAllPermissions` 支持 AND 权限校验。`VoucherOrdersController` 改为 `@RequireBusinessMode('any')` 并移除静态空间权限装饰器，由 service 按业态裁决；`VoucherOrdersService` 列表/确认/拒绝/重查与 `VoucherOrderVoiceSettingsService` 读写统一走访问裁决且写入 `usage` 条件。列表按门店业态过滤 `usage`（餐饮 `scan_ordering` / 非餐饮 `space`），`VOUCHER_ORDER_MANAGE_LIST_SELECT`/DTO 映射补齐 `usage`、`packageName`、套餐明细快照（菜品/规格/每份数量/购买份数/总量/原价）、`usedScanOrderId/usedScanOrderNo/usedAt/usedByStaffName`。
  - **实时订阅权限**：`scan-ordering-subscription.service.ts` 的 `subscribe.voucher-store` 按门店 `businessMode` 选择权限（餐饮仅 `scan-ordering:view`，非餐饮保持 `space:view / operation-entry:create`；业态空值拒绝）。
  - **purelyProfit 页面迁移**：`spaceOrders` 目录整体迁移为 `voucherOrders`（页面/服务/hook/图标与 `useVoucherOrders`、`voucherOrders.service.api`、`voucherOrders.query` 等命名中性化），保留原有筛选、游标分页、下拉刷新、复制、确认/拒绝二次确认、退款处理中展示、实时事件回源与语音设置。新增 `ROUTE_PATHS.voucherOrders`、`voucherOrdersVoiceSettings` 与 `legacySpaceOrders*`（仅兼容重定向）。`pages.tsx`、`definitions.tsx` 切换懒加载与路由；新增 `LegacyRedirect`（`replace` 保留 query/hash，不套空间守卫）。新增独立 `withVoucherOrdersGuard`：餐饮要求主账号或 `scan-ordering:view`，非餐饮沿用空间账号+业态校验，未知业态拒绝；旧路径不绕过新守卫。空间管理入口、扫码点餐头部（接单/桌台均可达的「纯利宝团购」+ 图标）、通知「去处理」、通知订阅权限（按 `store.businessMode` 选择）与语音设置入口/返回全部指向新路由；列表返回只接受入口 state 白名单来源，否则按业态兜底 `/scan-ordering` 或 `/space-management`；语音配置缓存按门店 ID 读写；筛选态按账号+门店内存保留（不落盘），返回后恢复并重新拉取。
  - **餐饮卡片交互**：`VoucherOrderCard` 餐饮展示套餐名/数量/实付/顾客/备注/状态/关联点餐单号，支持展开冻结套餐明细，不显示「已核销未开台」空间文案；`resolveActionVisibility` 修正餐饮 `used+usedScanOrderId` 不可拒绝且不当作空间未开台；有 `scan-ordering:order-process` 权限时待使用券显示「去核销」，跳转 `/scan-ordering/manual-entry` 仅通过路由 state 携带 `{ orderNo, platform: 'chunlibao' }`（不含券码/手机号，不自动读券，供 S09 读取预选与匹配校验）。
  - **测试**：后端新增 `voucher-order-access.service.spec.ts`（权限组合、真实角色矩阵、业态未知拒绝）、`scan-ordering-subscription.voucher-store.spec.ts`，补充 `voucher-orders.service.spec.ts` 餐饮列表/确认用途隔离与字段映射；前端新增/补充 `voucherOrders.utils.test.ts`、`LegacyRedirect.test.tsx`、守卫餐饮/非餐饮/未知业态用例、通知订阅权限用例、卡片餐饮可见性/去核销/标题用例、API 餐饮字段映射用例、空间管理入口跳转用例、扫码点餐头部入口用例，并更新迁移后的测试夹具。
- 验证：
  - 后端：`pnpm exec prisma validate` 通过；`pnpm run typecheck` 通过；`pnpm run build` 通过（TSC 0 issues，SWC 1903 files）；`node --experimental-vm-modules node_modules/jest/bin/jest.js --runInBand src/purely-profit/operations/voucher-orders src/purely-club/scan-ordering/scan-ordering-subscription.voucher-store.spec.ts src/purely-club/scan-ordering/scan-ordering.gateway.spec.ts`：5 suites / 52 tests 通过；`PURELY_CLUB_ROOT=/Users/f0rest/Mac/project/React/purelyClub node scripts/check-scan-qr-path-contract.mjs` 前后端扫码路径契约一致。
  - 前端：`pnpm run typecheck` 通过；`pnpm exec vitest run src/pages/main/operations/voucherOrders src/features/voucherOrder src/features/selfServiceOrder/useSelfServiceOrderNotifications.test.ts src/pages/main/operations/spaceManagement/hooks/__tests__/useSpaceManagementHeaderActions.test.ts src/pages/main/operations/scanOrdering/components/ScanOrderingHeader/ScanOrderingHeader.test.tsx src/router/__tests__ src/pages/main/operations/scanOrdering/scanOrdering.test.tsx`：15 files / 173 tests 通过（覆盖路由守卫与旧链接重定向、权限隔离、餐饮卡片与返回路径、实时订阅权限、语音缓存按店读写与头部入口）。
  - 规范：后端改动文件 `pnpm exec prettier --write` 后 `pnpm exec eslint` 无 error、逐文件 `node scripts/check-f0rest-rules.mjs` 退出码 0；前端改动文件逐文件 `pnpm exec eslint` 无 error、`node scripts/check-f0rest-rules.mjs` 退出码 0（purelyProfit 未安装 prettier，沿用现状未自动格式化）；三仓 `git diff --check` 退出码 0；本文档 Prettier 与规则检查后追加。
  - 未验证范围：真实浏览器桌面/手机端点击与截图、真实 PostgreSQL/HTTP 接口联调、真实餐饮/非餐饮各账号（店主/店长/收银员/财务/无权限）线下联调、真机语音播报与两窗并发；本步单测均使用 mock，未操作生产库或发起真实资金交易。`/scan-ordering/manual-entry` 对订单上下文的预选与匹配校验由 S09 实现。
- 遗留与下一步：「核销建单后撤销时券已过期」售后策略仍待用户确认（上线阻断项）。下一步 S08｜读券与报价接口：实现只读查券、固定套餐展开、权威报价与错误处理并验证读取无写入副作用。

### 2026-12-15 19:30 ｜ S08 ｜ 读券与报价接口 ｜ 已完成

- 改动：
  - **只读查券接口**：`manual-entry.controller.ts` 新增 `POST /profit/scan-ordering/manual-entry/vouchers/read`（`scan-ordering:order-process` + 类级 `catering` 守卫，service 内再次校验餐饮业态与权限）；修复 controller 使用 `import type` 引入 DTO 导致运行时 `design:paramtypes` 退化为 `Object`、全局 `ValidationPipe` 未真实生效的问题，改为运行时导入 DTO。新增 `ReadManualEntryVoucherDto`（`@Transform` 规范化分组空白、严格 12 位数字、超长不截断）与 `manual-entry-voucher.service.ts`：按券码只读查询 `ClubVoucherOrder`（白名单字段），依次校验门店归属（跨店只返回归属不符，不查询/回显他店信息）、平台、`scan_ordering` 用途、未支付/已退款/退款中/已使用或已绑定/已过期、套餐快照完整性与当前菜单可履约（复用 `validatePackageItemsAgainstMenu`，只读查询）。返回回填授权字段、冻结套餐快照及按购买份数展开明细（单份 `quantityPerPack`、购买份数 `purchaseQuantity`、总量 `totalQuantity`、规格/单价/行价）、`voucherVersion`、套餐原价/优惠/购券已付/到店应收（分）；手机号按 `members:view` 权限决定 `guestPhone` 是否回填，并另返 `guestPhoneMasked` 与 `phoneAccess`（无权限不返回完整号码、不返回 `***`）；不返回会员余额、积分、用户/顾客 ID 等无关资产。整个读券链路无 update/create/delete/事务写入。
  - **固定套餐权威报价**：`manual-entry-voucher.helper.ts` 实现套餐展开、请求明细规范化（同菜同规格合并）后与快照精确逐键逐量比对、`Money` 金额计算（商品合计 = 券快照菜品原价合计；优惠 = max(0, 商品合计 − 购券已付)；履约销售额 = 购券已付；到店应收 = max(0, 商品合计 − 优惠 − 购券已付)，固定套餐为 0；零元券保留显式 0）、`voucherVersion` 与确定性 sha256 `quoteVersion`（绑定门店、券 ID/订单号/券码、套餐模板版本、购买份数、规范化明细与全部金额）。`ManualEntryPreviewDto` 扩展可选 `diningMode`/`sourceChannel`/`grouponCode`/`externalOrderNo`，`CreateManualEntryOrderDto` 增加可选 `quoteVersion`；预览响应保留既有元字段 `itemsTotal`/`discountAmount`/`payableAmount` 兼容原口径，新增 `voucherQuote`（含 `quoteVersion` 与各分字段）。`ManualEntryOrderService.preview` 在 `sourceChannel=chunlibao` 时路由到券报价（校验必须 `diningMode=dineIn` + `paymentMethod=platform`，拒绝 `voucherAmount`/`externalOrderNo` 覆盖，拒绝明细与快照不一致，不降级普通平台单）；普通录单预览原链路不变。`ManualEntryOrderService.create` 在核销建单步骤完成前拦截 `sourceChannel=chunlibao`（`MANUAL_ENTRY_VOUCHER_REDEMPTION_UNAVAILABLE`），并拒绝手填金额/平台单号，避免未核销券降级成普通平台单（S10 接管）。
  - **错误码与文案**：新增 `manual-entry-voucher.errors.ts`（`MANUAL_ENTRY_VOUCHER_*` 稳定业务码），区分券码格式、不存在（404）、跨店、用途不符、平台不支持、未支付、已退款（优先于退款占位）、退款中、已使用/已绑定、已过期、套餐缺失、套餐不可履约（保留具体菜品/规格原因）、明细不一致、渠道组合不合法、手填字段覆盖与建单暂不可用。
  - **测试**：新增 `manual-entry-voucher-read.service.spec.ts`、`manual-entry-voucher-quote.service.spec.ts`、`manual-entry-order.service.spec.ts` 与测试夹具 `manual-entry-voucher.test-helpers.ts`（覆盖查询字段/手机权限/格式/不存在/跨店/用途/状态矩阵/套餐缺失与不可履约/无写入副作用/套餐展开/规范化明细核对/元口径与分口径报价/零元券/报价版本绑定/渠道与字段覆盖拒绝/建单防降级路由）；新增 HTTP 契约测试 `test/manual-entry-voucher.e2e-spec.ts`（真实 Nest 控制器/守卫/DTO 校验与 `TelemetryValidationPipe`，mock Prisma + 真实 `AccessControlService`/`CommerceAccessService`/`StoreBusinessCapabilityService`/`ManualEntryVoucherService`/`ManualEntryOrderService`；覆盖 201 响应字段、餐饮店长子账号脱敏手机号、11 位券码 400、未知字段 whitelist 400、缺权限与非法业态 403、含券报价 201、手填金额 400 业务码、明细不一致 400 与无写入副作用）。
  - 未改动 `prisma/schema.prisma`、迁移、`purelyProfit`、`purelyClub`、`purelyPulse`。
- 验证：
  - `pnpm exec prisma validate`：schemas valid。
  - `pnpm run typecheck`：退出码 0；`pnpm run build`：成功（TSC 0 issues，SWC 编译 1907 files）。
  - 受影响 Jest：`node --experimental-vm-modules node_modules/jest/bin/jest.js --runInBand src/purely-profit/operations/scan-ordering/manual-entry src/purely-profit/operations/scan-ordering/scan-ordering.business-mode.spec.ts src/purely-profit/access-control/access-control-alignment.spec.ts src/purely-profit/operations/scan-ordering/scan-ordering-order.service.spec.ts src/purely-profit/operations/spaces/space-session-voucher.shared.spec.ts`：7 suites / 88 tests 通过。
  - HTTP 契约 E2E：`node --experimental-vm-modules node_modules/jest/bin/jest.js --config ./test/jest-e2e.json --runInBand manual-entry-voucher`：1 suite / 10 tests 通过。
  - 本次改动 TS 文件 Prettier 格式化后 `pnpm exec eslint <files>` 无 error；逐文件 `node scripts/check-f0rest-rules.mjs <file>` 退出码 0；`git diff --check`（server）退出码 0；本条记录写入后对文档执行 Prettier、规则校验与三仓 `git diff --check`。
  - 未验证范围：真实 PostgreSQL 数据与并发/事务回滚、真实 HTTP 全链路鉴权（JWT 签发/解析）与真实门店数据、真实前端录入页联调（S09）、移动端界面与截图；本步单测/E2E 均使用 mock Prisma 与守卫覆盖用户态注入，未操作生产库、未发起真实资金交易。手机号权限 E2E 中 `AccessControlService` 真实执行但 membership 由测试构造，未经过真实登录态解析。
- 遗留与下一步：「核销建单后撤销时券已过期」售后策略仍待用户确认（上线阻断项）。`sourceChannel=chunlibao` 的建单当前返回 `MANUAL_ENTRY_VOUCHER_REDEMPTION_UNAVAILABLE`（防降级），由 S10 替换为同事务核销绑定与幂等回放。下一步 S09｜录入页动态按钮与回填：在 `/scan-ordering/manual-entry` 接入「团购 → 纯利宝 → 读取」、主按钮文案切换、自动回填、草稿隔离与核对弹窗，逐项验证第 5.2 节状态表。

### 2026-12-15 19:58 ｜ S09 ｜ 录入页动态按钮与回填 ｜ 已完成

- 改动（仅 `purelyProfit`，以及本任务文档）：
  - **接口层与纯逻辑**：`manualEntry.types.ts` 扩展 `ManualEntrySourceChannel` 增加 `chunlibao`，新增券读结果/套餐快照/权威报价/订单上下文/字段快照类型与草稿行 `locked`；`manualEntry.service.ts` 扩展预览请求字段（`diningMode`/`sourceChannel`/`grouponCode`/`externalOrderNo`）、建单 `quoteVersion`，新增 `readManualEntryVoucher`（`POST /profit/scan-ordering/manual-entry/vouchers/read`）与响应映射，原始 DTO/映射拆分至 `manualEntry.service.mapper.ts`。`manualEntry.utils.ts` 实现行键、券码规范化/12 位校验、主按钮文案派生、套餐展开为锁定草稿行、表单回填补丁（完整手机号才回填、脱敏值不写入、人数优先券单总人数、空备注才带入）、券带入字段对比还原、桌台可用性判定与提交前置校验。
  - **读取与流程编排**：新增 `hooks/useManualEntryVoucherRead.ts`（只在主动 `read` 时调用一次只读查券；格式非法就地提示不发请求；`readingRef` 防连点；请求序号 + 卸载清理丢弃迟到响应；携带订单上下文时校验返回订单号并提示核对；失败保留原因可重试；`invalidate` 立即作废）。新增 `hooks/useManualEntryVoucherFlow.ts` 编排纯利宝流程：进入模式时暂存原草稿并清空明细、退出模式恢复原草稿与手填字段；已有普通草稿切换先弹确认「暂存并切换 / 保留当前草稿」，拒绝不改变草稿与渠道；改码/切渠道/切渠道支付/就餐方式/清空/换券立即作废券与报价、关闭过期弹窗；读取成功一次性回填字段 + 规范化券码 + 锁定套餐行；动态派生主按钮文案；提供建单成功后的券状态重置。`hooks/useManualEntryDraft.ts` 支持初始表单覆盖、整表替换、批量补丁与锁定行保护（禁止增删/移除/改规格/混入普通菜品）；`hooks/useManualEntryPreview.ts` 支持纯利宝组合预览（仅发送组合渠道与规范化券码、不发送手填券面金额/平台单号），返回并校验 `voucherQuote`，首个竞态点在防抖前递增请求序号、卸载/依赖变化清理旧请求，`quoteRefreshKey` 在切桌台或改人数时触发最新报价，旧响应不覆盖新状态；`hooks/useManualEntrySubmit.ts` 增加纯利宝提交前校验（未读/读取中/改码/渠道、桌台、报价未就绪或失败、报价版本失配均阻止），`requestSubmit` 与 `confirmSubmit` 均复核最新券与报价，纯利宝请求组装仅带 `diningMode=dineIn`、`paymentMethod=platform`、`sourceChannel=chunlibao`、`grouponCode`、`quoteVersion`、桌台/人数/合法完整手机号/备注与展开明细（不传 `voucherAmount`/`externalOrderNo`/脱敏手机号），失败保持弹窗、草稿与原幂等键，成功才清理草稿/表单/券与幂等键；普通录单校验与请求结构不变。
  - **页面与组件**：`manualEntry.tsx` 按账号+门店 `key` 隔离工作区（切店/换号重挂载清理），从路由 `voucherOrderContext` 进入只预选「团购 → 纯利宝」并聚焦输入框、不自动读券；对纯利宝流程接入上述 Hook。`PaymentMethodField` 在堂食/团购到店时将 `platform` 文案显示为「团购」（后端枚举不变）；`SourceChannelField` 按就餐方式切团购平台/来源渠道选项并新增「纯利宝」；`GrouponCodeField` 纯利宝模式输入框占剩余宽度 + 右侧等高「读取/读取中…」按钮同行不换行、回车阻止提交、就地展示格式/接口错误、不截断超长券码；新增 `VoucherInfoCard` 只读券信息卡展示「已读取，尚未核销」、换券、套餐×份数、原购券订单号、有效期、使用门店、顾客/脱敏手机号、购券备注与权益；`OrderInfoForm` 纯利宝模式隐藏手填券面金额/平台单号并将团购平台与券码各占整行；`DraftItemList` 套餐行隐藏步进器/删除并展示规格、单价×数量与小计；`AmountSummary` 纯利宝模式展示套餐原价/团购优惠/团购已支付/到店应收（零元显式 ¥0.00），同一个主按钮按动态文案完整展示不截断；`SubmitConfirmModal` 增加纯利宝报价行（团购优惠、团购已支付、到店应收）；`MobileDraftBar` 在纯利宝模式展示到店应收与「团购已支付」。
  - **测试**：新增 `manualEntry.utils.test.ts`（主按钮状态表、券码规范化、套餐展开与锁定、完整/脱敏手机号与备注回填、字段还原保留店员修改、桌台可用性、提交前置校验各项）、`hooks/useManualEntryVoucherRead.test.ts`（非法格式不发请求、合法规范化单次请求与防连点、订单不匹配、失败重试、A/B 迟到响应丢弃）、`hooks/useManualEntryPreview.voucher.test.ts`（组合渠道请求字段/不传手填金额、报价与行小计映射、缺报价/券码不符失败、空草稿清空、切桌台重报与旧响应丢弃）、`manualEntry.voucher.test.tsx`（从券订单卡预选不自动读券、读取回填/自动报价/未选桌台不可提交/核对弹窗取消保留/最终确认才提交一次且 payload 完整/成功重置、读取失败恢复文案并可重试、未读点击提示不降级、改码作废旧券与迟到 A 不生效、脱敏仅展示不写输入框与请求 DTO、普通录单回归、普通草稿暂存切换拒绝保留与退出恢复）。
- 验证：
  - `pnpm run typecheck`（purelyProfit）：退出码 0（含 `tsconfig.app.json` / `tsconfig.node.json`）。
  - 受影响 vitest：`pnpm exec vitest run src/pages/main/operations/scanOrdering/manualEntry src/pages/main/marketing/marketingProductEntry src/pages/main/marketing/marketingProducts src/pages/main/marketing/shared/components/MarketingProductPackageEditor src/pages/main/marketing/services/__tests__/marketingRepository.productPackage.test.ts src/pages/main/operations/scanOrdering/scanOrdering.test.tsx`：21 files / 148 tests 通过；其中录入页新增/回归 4 文件 / 26 tests 通过（含 12 项纯逻辑、5 项读券 Hook、4 项含券预览 Hook、5 项页面集成）。
  - 本次改动目录逐文件 `pnpm exec eslint <file>` 无 error；逐文件 `node scripts/check-f0rest-rules.mjs <file>` 退出码 0；三仓 `git diff --check` 退出码 0；purelyProfit 未安装 `prettier`，未执行自动格式化（代码按项目既有风格对齐）。
  - 未验证范围：真实浏览器桌面/手机端界面点击、主按钮实际渲染宽度与截图、真实后端 HTTP 联调（当前后端 S08 对 `sourceChannel=chunlibao` 建单返回 `MANUAL_ENTRY_VOUCHER_REDEMPTION_UNAVAILABLE`，S10 接入同事务核销后才可真实提交）、真实数据库并发/库存/退款互斥、真实登录态切店/换号与移动端真机；页面测试对 `TableGuestFields`/`SourceChannelField` 等做了轻量替身，其余录入表单/面板/核对弹窗使用真实组件；本步未操作生产库、未发起真实资金交易。
- 遗留与下一步：「核销建单后撤销时券已过期」售后策略仍待用户确认（上线阻断项）。`manualEntry.voucher.test.tsx` 文件 523 行（规则脚本仅提醒未阻断）。下一步 S10｜核销建单：在 `manual-entry-order.service.ts` 替换当前建单防降级守卫，实现同一事务内券原子条件绑定、建单、库存预留、幂等占位/回放与失败回滚，并验证并发抢券与退款互斥。

### 2026-12-15 20:13 ｜ S10 ｜ 核销建单 ｜ 已完成

- 改动：
  - **核销纯逻辑与事务绑定**：新增 `src/purely-profit/operations/scan-ordering/manual-entry/manual-entry-voucher-redemption.helper.ts`。新增纯入参守卫 `assertManualEntryVoucherCreateFields`（保持堂食/团购到店 + 平台结算 + `chunlibao` 组合，拒绝手填 `voucherAmount`/`externalOrderNo`）、报价版本守卫 `assertManualEntryVoucherQuoteVersion`（区分缺失 `QUOTE_VERSION_REQUIRED` 与失效 `QUOTE_VERSION_INVALID`）、冻结套餐快照映射 `toManualEntryVoucherPricedItems`（规格按 ID 升序对齐名称与加价、保留排序/图片/总量）与订单金额映射 `toManualEntryVoucherOrderAmounts`（商品合计=套餐原价、订单优惠=套餐优惠、应付/已付=扣减优惠后的到店结算额）、核销元数据快照（`voucherOrderId/No`、`voucherVersion`、套餐版本、原价/优惠/券实付/履约销售额/到店应收）。新增 `redeemManualEntryVoucherInTransaction`：在同一事务内以 `updateMany` 条件更新券记录（`id`、`voucherCode`、同店、`chunlibao`、`usage=scan_ordering`、`status=pending`、`refundNo=null`、`usedSessionId=null`、`usedScanOrderId=null`、套餐版本匹配、有效期 `null` 或 `> now`），成功写 `status=used`、`usedAt`、`usedStoreId`、`usedScanOrderId`、`usedByStaffId/Name/Role`，不写 `verifyAt` 与 `usedSessionId`；以影响行数判定并发抢占，失败后在同一事务内回读最新券行并映射 `USED/REFUNDED/REFUNDING/EXPIRED/UNPAID/QUOTE_VERSION_INVALID/STORE_MISMATCH/NOT_FOUND` 等准确错误码。
  - **核销服务与经办人快照**：新增 `manual-entry-voucher-redemption.service.ts`（`assertVoucherCreateFields`、`resolveOperator`、事务内 `prepare` 重验券/套餐可履约/明细精确比对/报价版本并生成权威明细与金额、事务内 `redeem` 绑定）；新增 `src/purely-profit/operations/voucher-orders/voucher-order-operator.helper.ts` 抽取员工 ID/姓名/角色快照解析（主账号/店长/收银员口径不变），`voucher-orders.service.ts` 复用该 helper，未改变确认/拒绝业务逻辑。
  - **建单编排**：`manual-entry-order.service.ts` 替换原 `MANUAL_ENTRY_VOUCHER_REDEMPTION_UNAVAILABLE` 防降级守卫。建单顺序改为幂等键校验 → 先确认账号与门店（`ensureCateringStore` + `resolveSingleStoreId`）→ 再查幂等结果（成功回放优先于「券已使用」，同键同请求返回原单、同键变参 409，已撤销旧请求回放不重新核销）→ 纯利宝入参守卫 → 预占录单额度。纯利宝路径在一个 Prisma 事务（15s 超时）内按序完成幂等占位 → `prepare` 重验券/明细/报价版本 → 事务内重验表单与桌台 → 预留库存 → 写 `ScanOrders`/明细/规格/状态历史/取餐号与幂等成功结果 → 条件绑定券；任一步失败整体回滚、在 catch 归还预占录单额度并按幂等记录回放或抛出原错误。事务提交后再推送 `order.created` 与券侧 `voucher_order.status_changed(used)`（fire-and-forget），通知异常不影响成功结果。普通录单流程保持不变（仅同步事务超时与先门店后幂等顺序）。
  - **表单/明细/落库扩展**：`manual-entry-order-validator.service.ts` 的 `validate` 支持传入事务客户端以在核销事务内重验桌台；`manual-entry-pricing.service.ts` 的 `ManualEntryPricedItem` 扩展可选券快照字段（`categoryId`/`categoryName` 可空、`imageUrl`、`sortOrder`、`specExtraPricesCents`）；`manual-entry-scan-order-writer.service.ts` 支持写入核销元数据（`sourceChannel=chunlibao`、规范化券码、团购券订单号/版本/套餐/金额快照；不使用手填手机号作为买家归属或写入 `customerPhone`），明细写入快照图片/分类/排序及规格加价，同时保持 `manualEntry=true`、`pending_acceptance`、`payment_status=paid`、`fulfillmentStatus=preparing`、`sessionId=null`、`payableAmount=paidAmount`（无到店应收/无需再次收款）。`manual-entry-voucher.service.ts` 的 `loadReadableVoucher` 支持事务客户端并在核销事务内复用；`manual-entry.module.ts` 注册新服务。
  - **退款/核销互斥核对**：复核 S05 已落地的 `club-voucher-order-refund-eligibility.helper.ts`、`club-voucher-order-refund-settlement.helper.ts`、`club-voucher-order-verify.service.ts`、`space-session-voucher.shared.ts` 与过期任务/中断退款编排：餐饮已绑定扫码单（`usedScanOrderId` 非空或 `usage=scan_ordering && status=used`）不可退款/不可开台，退款占位与终态条件均带 `usedSessionId=null`、`usedScanOrderId=null`、`refundNo` 条件，与核销条件在同一券记录写条件层互斥；微信 `PROCESSING` 仍只保留占位等待核对，不视为退款成功。
  - **测试**：新增 `manual-entry-voucher-redemption.service.spec.ts`（入参守卫、事务内重验/映射、报价版本、绑定条件与数据字段不含 `verifyAt/usedSessionId`、并发抢占失败各状态错误码、经办人快照）、`manual-entry-scan-order-writer.service.spec.ts`（券核销元数据、明细/规格快照、状态历史、取餐号与幂等成功写入）、`test/manual-entry-voucher-redeem.e2e-spec.ts`（12 个 HTTP 契约用例）；更新 `manual-entry-order.service.spec.ts`（先门店后幂等、成功回放优先于券已使用、同键变参、同事务顺序、失败归还额度且不推送、并发同键撞键回放、普通录单回归）与既有 e2e provider。
  - 未改动 `prisma/schema.prisma`/迁移、`purelyProfit`、`purelyClub`、`purelyPulse`；`purelyClub` 仅保留 S06 既有未提交改动，本步未触碰。
- 验证：
  - `pnpm exec prisma validate`：`The schemas at prisma are valid`（本步未改 schema）。
  - `pnpm run typecheck`：退出码 0；`pnpm run build`：TSC 0 issues，SWC 编译 1910 files。
  - 受影响单测：`node --experimental-vm-modules node_modules/jest/bin/jest.js --runInBand src/purely-profit/operations/scan-ordering/manual-entry src/purely-profit/operations/voucher-orders src/purely-club/voucher-orders/club-voucher-order-refund-eligibility.helper.spec.ts src/purely-club/voucher-orders/club-voucher-order-refund-settlement.helper.spec.ts src/purely-club/voucher-orders/club-voucher-order-verify.service.spec.ts src/purely-profit/operations/spaces/space-session-voucher.shared.spec.ts`：12 suites / 105 tests 通过（覆盖核销建单事务顺序、幂等回放/变参/并发撞键、绑定条件与错误码、归属/状态/过期/版本校验、退款资格与占位互斥、餐饮禁止自核销、空间开台拒绝餐饮券）；更广回归同一目录模式 26 suites / 228 tests 通过（含 `voucher-orders` 全量与 `purely-club/voucher-orders` 全量）。
  - HTTP 契约 E2E：`node --experimental-vm-modules node_modules/jest/bin/jest.js --config ./test/jest-e2e.json --runInBand manual-entry-voucher`：2 suites / 22 tests 通过（新增 `manual-entry-voucher-redeem.e2e-spec.ts` 12 用例，覆盖 201 建单与券绑定字段/条件、同键重放优先于「券已使用」、同键变参 409、缺幂等键 409、手填金额 400、缺报价版本归还额度、明细不一致、并发抢占失败、权限 403、非餐饮 403、whitelist 400、子账号经办人快照）。
  - 前端成功重置回归：`purelyProfit` 执行 `pnpm exec vitest run src/pages/main/operations/scanOrdering/manualEntry`：4 files / 26 tests 通过（含核对确认仅提交一次、建单成功后清空草稿/券状态/报价/幂等键并恢复默认主按钮、失败保持草稿与可重试）。
  - 规范：本次改动文件 `pnpm exec prettier --write` 后 `pnpm exec eslint <files>` 无 error；逐文件 `node scripts/check-f0rest-rules.mjs <file>` 均退出码 0（`manual-entry-order.service.ts` 399 行）；`git diff --check` 在 `purelyprofit-server`、`purelyProfit`、`purelyClub` 均退出码 0；本条文档写入后复跑 Prettier 与规则校验。
  - 未验证范围：真实 PostgreSQL 并发抢券/事务回滚/退款互斥端到端、真实 HTTP 全链路 JWT 鉴权与真实门店数据、前端与后端真实联调（当前已可真实调用建单接口）、微信支付/退款 `PROCESSING` 实盘、通知/打印实际链路；本步单测/E2E 使用 mock Prisma 与守卫覆盖用户态，未操作生产库或发起真实资金交易。本步未改动扫码路由，未运行 `check-scan-qr-path-contract.mjs`（留待 S12 统一回归）。
- 遗留与下一步：「核销建单后撤销时券已过期」售后策略仍待用户确认（上线阻断项）。`sourceChannel=chunlibao` 建单已替换为同事务核销绑定；S11 需继续实现拒单/超时撤销履约退券、按阶段恢复库存、出餐 `ScanOrderingSaleOrderBridgeService` 关联 `voucherOrderId/No` 与履约销售额（`manualEntryMetadata.fulfillmentSalesFen`/`voucherPaidAmountFen`）、打印与交班对账。下一步 S11｜履约与账务。

### 2026-12-15 21:03 ｜ S11 ｜ 履约与账务 ｜ 已完成

- 改动：
  - **待确认售后策略已确认**：用户确认核销建单后、出餐前被拒单/超时撤销履约且原券已超过有效期时采用 **方案 C｜原路退款**（按购券原支付渠道退款并处理积分/营销库存/绑定互斥，不自行作废或延期，也不沿用普通手工单「请线下退款」文案）；撤销时仍有效的券恢复待使用，不重复退钱、不回补营销库存。上线阻断项解除，真实支付渠道退款仍需 S12/上线前实测。
  - **核销撤销与审计**：新增 `src/purely-profit/operations/scan-ordering/scan-ordering-voucher-revocation.helper.ts` 与 `scan-ordering-voucher-revocation.service.ts`。事务内按当前绑定 ID（`usedScanOrderId=扫码单ID`）+ 同店 + `chunlibao` + `usage=scan_ordering` + `status=used` + `usedSessionId=null` + `refundNo=null` 条件更新券记录：未过期则清空绑定/经办人字段并回 `pending`（`voucherRestored=true`）；已过期则在同一原子更新中解绑、回 `pending` 并写入确定性 `refundNo=RF{voucherOrderNo}`（`voucherRestored=false`），随后按原支付渠道续跑退款。同事务写 `ClubVoucherOrderRevocation`（`reason=scan_order_rejected/scan_order_timeout`、`dedupeKey=reason:scanOrderId`、前后状态、`voucherRestored`、`refundNo`、操作人/角色、扫描单/券单号快照、过期与退款策略快照）；影响行数非 1 时整体回滚抛 409。`scan-ordering-order-reject.service.ts` 的 `closeManualEntryOrder`（商家拒单与系统待接单/制作中超时共用）在关闭事务内查询当前绑定券并接入撤销；事务后广播券状态（退券 `pending`；过期退款由退款链路广播 `refunding/refunded`）、失效营销衍生缓存，异常只记录日志不把已提交关单报成失败。普通手工单与普通扫码单拒单流程保持不变。
  - **过期券原路退款续跑**：`purely-club/voucher-orders/club-voucher-order-refund.service.ts` 新增 `continueRevokedExpiredRefund`：复用已占位 `refundNo`，余额渠道直接走 `settleRefundTerminal`（回补余额/积分/营销商品库存并落 `refunded`），微信渠道复用新增 `startWechatRefundWithClaimedSlot`（不发第二次占位），`PROCESSING/ABNORMAL/UNKNOWN` 保留占位等待中断退款补偿，`CLOSED/NOT_FOUND` 释放占位；完成后广播退款结果。`club-voucher-order-wechat-refund.helper.ts` 抽出已占位续跑入口，原 `startWechatRefund` 行为不变。
  - **库存按阶段恢复与预留口径修正**：`scan-ordering-refund-stock-restore.service.ts` 改为按订单 `acceptedAt/servedAt/completedAt` 判断阶段：未接单（待接单拒单）只释放本单 `reservedQuantity`，不触碰实际库存/销量/共用 `Product.stock`；已接单（制作中超时/退款闭环）按接单实扣恢复 `stockQuantity`、`salesCount`、关联 `Product.stock` 与规格库存，绝不再用「预留量是否充足」误释放别单预留。`manual-entry/manual-entry-stock.service.ts` 预留阶段不再累计 `salesCount`，且对未售罄的有限/无限库存商品统一占用 `reservedQuantity` + 乐观锁 `version`，接单时才由状态机累计销量与实际扣减，避免「预占+接单」双记销量；新增 `manual-entry-stock.service.spec.ts` 覆盖预留、合并、售罄、并发、无限库存与规格预留。
  - **出餐销售、交班与账务**：`scan-ordering-sale-order-bridge.service.ts` 的手工补录分支读取 `manualEntryMetadata` 的券快照，`CreateSalesRecordOptions` / `sales-record-create-flow.service.ts` 写入 `SaleOrder.voucherOrderId`、`voucherOrderNo`，并传递 `diningTableId`、`scanOrderId`、操作人、`sourceChannel=chunlibao`、`grouponPlatform=chunlibao`、`customerPaymentMethod=groupon_voucher`、`grouponCode`；销售金额仍按订单 `payableAmount`（券实付 88 元）逐分分摊、尾差归末行，履约销售记 88 元而非 0 或 176 元，成本按菜品/规格销售行由标准销售成本口径推导、不额外叠加套餐成本；交班来源标签与退款行沿用既有 `纯利宝团购` 映射。`scan-ordering-order-transition.service.ts` 出餐与 `scan-ordering-order-refund.service.ts` 退款完成后的销售缓存失效改为非致命（失败只记日志），避免缓存异常把已提交结果报失败。
  - **订单展示与打印字段**：商家扫码订单列表/详情/桌台手工单响应补充 `paymentStatus`、`manualEntry`、`sourceChannel`、`voucherOrderNo`（`scan-ordering.types.ts`、订单 mapper、列表查询、`manual-entry-order-detail.service.ts`、`scan-ordering-table-manual-orders.query.ts`、桌台查询），不输出完整券码/手机号；`scan-ordering-print-data.service.ts`、云打印、USB/ESC-POS 打印结构与浏览器打印快照补充 `sourceChannel/paymentStatus/voucherOrderNo/noFurtherPayment`，纯利宝核销单收银票输出「来源：纯利宝团购」「支付状态：已支付」「到店无需再收款」，后厨按真实套餐明细与规格打印，不含完整券码/手机号；购券、商家确认、读券不派发厨房小票，只有建单后的正常履约节点沿用原打印流程。
  - **purelyProfit 展示**：`scanOrdering.service.api.dto.ts`、`scanOrdering.types.ts`、API mapper、订单卡 `OrderMetaRow`、详情概览卡 `OrderOverviewCard`、桌台抽屉 `ScanOrderingDrawer`、收银小票 `ScanOrderReceiptPrintView` 与 `scanOrderingPrint.utils.ts` 接入新字段；纯利宝核销单在卡片/详情/桌台/收银票展示「纯利宝团购」「已支付」「到店无需再收款」（详情另展示购券单号），普通订单不展示这些提示。新增 `OrderMetaRow.test.tsx`、`OrderOverviewCard.test.tsx`、`scanOrderingPrint.utils.test.ts` 并补充 API 映射用例。
  - **测试**：新增 `scan-ordering-voucher-revocation.service.spec.ts`（过期判定、关闭原因、退券/过期退款原子更新与审计、条件失败回滚、旧事件不影响新绑定、提交后广播/退款续跑与异常隔离）、`manual-entry-stock.service.spec.ts`，补充 `scan-ordering-order-reject.service.spec.ts`（有效券退券/过期退款/旧关闭事件回滚）、`scan-ordering-refund-stock-restore.service.spec.ts`（按阶段恢复与不误释放别单预留）、`scan-ordering-sale-order-bridge.service.spec.ts`（核销单来源/购券单号/桌台/88 元分摊/不采用手填手机号）、`club-voucher-order-refund.service.spec.ts`（过期撤销退款微信/余额/占位不匹配/PROCESSING 保留占位）、打印字段与云打印票据内容用例；更新 `test/scan-ordering-club-bridge.e2e-spec.ts` 注入新服务并将测试环境读取改为 `ConfigService`（未执行真实数据库用例）。
  - 本步未改动 `prisma/schema.prisma`/迁移、`purelyClub`、`purelyPulse`；`purelyClub` 仅保留 S06 既有未提交改动，本步未触碰。
- 验证：
  - `pnpm exec prisma validate`：`The schemas at prisma are valid`（本步未改 schema）。
  - 后端 `pnpm run typecheck`：退出码 0；`pnpm run build`：TSC 0 issues，SWC 编译 1912 files。
  - 后端受影响单测：`node --experimental-vm-modules node_modules/jest/bin/jest.js --runInBand src/purely-profit/operations/scan-ordering src/purely-profit/operations/voucher-orders src/purely-profit/operations/sales-record src/purely-profit/operations/handover src/purely-club/voucher-orders src/purely-club/scan-ordering`：114 suites / 1144 tests 通过（覆盖核销撤销审计、过期券原路退款续跑、阶段化库存恢复与预留口径、出餐销售桥接与金额分摊、打印字段与内容、交班/销售映射回归）；新增/调整核心 5 个单测文件定向复跑 47 tests 通过。
  - HTTP 契约 E2E：`node --experimental-vm-modules node_modules/jest/bin/jest.js --config ./test/jest-e2e.json --runInBand manual-entry-voucher`：2 suites / 22 tests 通过（S10 读券/报价/核销建单契约回归）。
  - 商家端 `pnpm run typecheck`：退出码 0；`pnpm exec vitest run src/pages/main/operations/scanOrdering`：17 files / 170 tests 通过（含新增卡片/概览卡/打印快照/API 映射用例）；定向复跑新增/调整 4 files / 31 tests 通过。
  - 规范：后端本次改动文件 `pnpm exec prettier --write` 后 `pnpm exec eslint <files>` 无 error；逐文件 `node scripts/check-f0rest-rules.mjs <file>` 均退出码 0；`git diff --check` 在 `purelyprofit-server`、`purelyProfit`、`purelyClub`、`purelyPulse` 均退出码 0；purelyProfit 未安装 `prettier`，沿用现状未自动格式化。`purelyClub`、`purelyPulse` 无业务改动。
  - 未验证范围：真实 PostgreSQL 并发抢券/事务回滚/库存阶段恢复/退款与核销互斥端到端（`test/scan-ordering-club-bridge.e2e-spec.ts` 真实数据库用例未运行）、真实微信支付与退款/余额原路退款链路、真实打印设备与云/USB 通道、真实前端与后端接口联调及视觉截图、小程序真机/微信开发者工具交互；本步测试均使用 mock Prisma/微信服务或组件单测，未操作生产库、未发起真实资金交易。本步未改动扫码路由，未运行 `check-scan-qr-path-contract.mjs`（留待 S12 统一回归）。
- 遗留与下一步：S11 功能与自动化验证已完成；下一步 S12｜三仓验收和交付：执行第 8 节回归与检查（含三仓构建、路由契约、遗留「过期撤销策略」文档口径已确认但仍需真实支付/数据库联调与人工界面证据），核对各步记录，汇总上线与回滚条件。

### 2026-12-15 21:35 ｜ S12 ｜ 三仓验收和交付 ｜ 已完成

- 改动：
  - **S12 唯一代码修复**：`src/purely-profit/marketing/marketing.service.test-setup.ts` 为 `MarketingProductsService` 在 S03 新增的构造依赖补齐测试夹具——注入 `StoreBusinessCapabilityService`（固定返回非餐饮 general 业态能力）与 `MarketingProductsCateringService`（mock 写操作与上架校验），使 7 个通用营销服务测试恢复；无业务逻辑改动。
  - **S01–S12 清单核对**：全部 12 步已勾选；各步记录与实际代码、测试命令一致。`purelyPulse` 工作区干净、无任何改动；`purelyprofit-server`、`purelyProfit`、`purelyClub` 仍在 `feat/scan-to-order-group-buy`，均未提交、未推送，未改 `prisma/schema.prisma`/迁移（S02 之后未再改 schema）。
  - **交付摘要（按仓库）**：
    - `purelyprofit-server`：S02 增量 schema/迁移与回滚脚本（`prisma/migrations/20261215164000_add_catering_voucher_package_model/`、`prisma/rollback/...rollback.sql`）；S03 餐饮套餐商品与分类权限、套餐模板版本、跨店隔离与历史券保护；S05 顾客购券餐饮目录作用域/首页商品/冻结套餐快照/支付发券/有效期/退款与禁止自核销；S07 商家共享券单权限与 `usage` 隔离、实时订阅；S08 `POST /profit/scan-ordering/manual-entry/vouchers/read` 只读查券与含券权威报价/报价版本/业务错误码；S10 同事务原子核销绑定、建单、库存预留、幂等占位/回放与事务回滚；S11 拒单/超时撤销履约退券、过期券方案 C 原路退款续跑与审计、阶段式库存恢复/预留口径修正、出餐销售桥接（`voucherOrderId/No`、88 元履约销售）、打印字段与订单展示字段。
    - `purelyProfit`：S04 餐饮固定套餐商品编辑器与表单/校验；S07 `/voucher-orders` 与 `/voucher-orders/voice-settings` 迁移、旧路径 `replace` 兼容重定向、`withVoucherOrdersGuard`、入口/通知/返回；S09 录入页「团购 → 纯利宝 → 读取」、动态主按钮、自动回填、草稿隔离与核对弹窗；S11 订单卡/详情概览/桌台抽屉/收银票的「纯利宝团购/已支付/到店无需再收款」展示。
    - `purelyClub`：S06 首页「限时团购」与三张原卡片、服务列表 `usage=scan_ordering` 模式、服务详情套餐内容与购买、餐饮券详情与冻结套餐、底部「团购」Tab 业态化显示、扫码菜单「本店团购」入口。
    - `purelyPulse`：无改动。
  - **接口请求/响应样例（脱敏）**：
    - 只读查券：`POST /profit/scan-ordering/manual-entry/vouchers/read`，Body `{"grouponCode":"123456 789012"}` → 201 `{usage:'scan_ordering',platform:'chunlibao',voucherCode:'123456789012',orderNo:'VO...',status:'pending',voucherVersion:'v1:501:9:2',guestPhone:'138****8000'/null,phoneAccess:'full'|'masked',personCount:2,packageName:'双人套餐',purchaseQuantity:2,packageOriginalAmountFen:12800,packageDiscountAmountFen:4000,paidAmountFen:8800,inStoreReceivableFen:0,packageItems:[...]}`；非法券码 400、缺权限/非餐饮 403、不存在 404。
    - 含券预览：`POST /profit/scan-ordering/manual-entry/preview`，Body `{items:[...],paymentMethod:'platform',diningMode:'dineIn',sourceChannel:'chunlibao',grouponCode:'123456789012'}` → 201 含 `voucherQuote:{quoteVersion:'v1:<sha256>',itemsTotalFen:12800,discountAmountFen:4000,paidAmountFen:8800,fulfillmentSalesFen:8800,inStoreReceivableFen:0}`。
    - 核销建单：`POST /profit/scan-ordering/manual-entry/orders`，Header `Idempotency-Key`，Body `{items:[...],diningMode:'dineIn',paymentMethod:'platform',sourceChannel:'chunlibao',grouponCode:'123456789012',quoteVersion:'v1:<sha256>',tableId,guestCount,remark}` → 201 `{orderId,orderNo:'#M-YYYYMMDD-NNN',payableAmount:88,createdAt}`；同键同请求回放原单，同键变参/缺幂等键 409，手填金额/明细不一致/券已使用/过期/退款中等 400 业务码。
    - 商家共享券单：`GET /profit/voucher-orders/manage`、`POST /profit/voucher-orders/:orderNo/confirm|reject`、`GET|PATCH /profit/voucher-orders/voice-settings`；C 端 `/club/voucher-orders/*` 前缀与小程序 `/pages/orders/index` 均未改。
  - **权限矩阵**：餐饮门店 `scan-ordering:view`：团购券订单列表/语音读取/实时订阅；`scan-ordering:view + operation-entry:create`：确认/拒绝/语音写入；`scan-ordering:order-process`：查券读券/含券预览/核销建单/扫码接单出餐拒单（controller + service 双重校验 + `@RequireBusinessMode('catering')`）。非餐饮门店：`space:view`（列表/语音读/订阅）、`operation-entry:create`（确认/拒绝/语音写）。业态未知一律拒绝；餐饮不补发/不依赖 `space:view`。营销商品/分类：`marketing:view`/`marketing:manage` 按端点开放给餐饮与非餐饮，选品复用只读菜单查询，不授予菜单修改权限；不关闭业态守卫。C 端餐饮券禁止 `/club/voucher-orders/:orderNo/verify` 自核销，开台/退款链路拒绝餐饮券。
  - **状态变化**：`ClubVoucherOrder`：`unpaid → pending`（支付成功生成 12 位券码）→ `pending`（商家确认仅记录 `confirmedAt` 与经办人）→ `pending`（店员读券未核销不写库）→ `used`（核销建单同事务绑定 `usedScanOrderId`、`usedAt/usedStoreId/usedByStaffName/Role`，不写 `verifyAt/usedSessionId`）→ 出餐前拒单/超时：未过期撤销并解绑回 `pending` 并记录 `ClubVoucherOrderRevocation`，已过期按方案 C 解绑回 `pending` 同时占位 `refundNo` 并续跑原路退款至 `refunded`（余额/微信 `PROCESSING/ABNORMAL/UNKNOWN` 保留占位交补偿，`CLOSED/NOT_FOUND` 释放占位清拒单归因）。`ScanOrders`：核销建单 `manualEntry=true`、`pending_acceptance/paid/preparing`、`sessionId=null`，沿用接单→`preparing/paid`、出餐→`served/served`（幂等创建一次 `SaleOrder`，写 `voucherOrderId/No`、履约销售 88 元）、完成→`completed/closed`；拒单/超时按订单阶段恢复预留/实扣库存并冲销销售，已绑定券不可退款/不可开台/不可二次核销。
  - **迁移与回滚**：增量迁移文件 `prisma/migrations/20261215164000_add_catering_voucher_package_model/migration.sql`（新枚举值/可空列/新表/索引/外键/CHECK 互斥约束，历史数据 `usage=space`、`package_version=0`）；回滚脚本 `prisma/rollback/20261215164000_add_catering_voucher_package_model.rollback.sql`（先删约束/新表/新列，`chunlibao` 枚举值不直接 DROP，优先保留增量结构供旧代码兼容）。发布顺序：先部署兼容数据结构与服务端校验 → 再上线商家核销能力 → 最后开放顾客购券；回滚先停新售并用兼容逻辑保障已售券可处理，不做破坏性字段/接口删除。本步未对任何真实数据库执行迁移。
  - **上线前人工复验步骤（环境不支持自动截图/真机，需补证据）**：① 小程序微信开发者工具打开餐饮门店，核对首页三张卡片与「限时团购」、底部「purelyClub / 团购 / 我的」（非餐饮为「订单」）、点击「我的订单/点餐记录/查看全部/团购」互不串页、五个筛选、购买后返回与切店换号；② 商家端登录餐饮店主/店长/收银员/只读/无权限账号验证 `/voucher-orders`、`/voucher-orders/voice-settings`、旧 `/space-management/orders*` 重定向、筛选/确认/拒绝/语音/实时刷新及返回路径；③ 录入页验证默认「录入订单」→ 点击「读取」后「确认核销并录入订单」（延迟响应下不可提交）→ 回填与报价成功、选桌台后可打开核对弹窗 → 最终确认仅提交一次 → 成功后恢复默认；另测读取失败、改码竞态、切渠道、取消弹窗；④ 实体云/USB 打印收银票与后厨单核对文案与明细、无完整券码/手机号。
- 验证：
  - 后端：`pnpm exec prisma validate` 通过；`pnpm run typecheck` 退出码 0；`pnpm run build` 成功（TSC 0 issues，SWC 编译 1912 files）；`PURELY_CLUB_ROOT=/Users/f0rest/Mac/project/React/purelyClub node scripts/check-scan-qr-path-contract.mjs` 退出码 0（扫码路径段/桌码与空间码 token 形态/进店码入口全部一致，未跳过）；HTTP 契约 E2E `--config ./test/jest-e2e.json --runInBand manual-entry-voucher`：2 suites / 22 tests 通过。
  - 后端受影响 Jest：`node --experimental-vm-modules node_modules/jest/bin/jest.js --runInBand src/purely-profit/marketing src/purely-profit/goods/products src/purely-profit/access-control src/purely-profit/auth src/purely-profit/commerce src/purely-profit/stores src/purely-profit/dashboard src/purely-profit/operations/scan-ordering src/purely-profit/operations/voucher-orders src/purely-profit/operations/sales-record src/purely-profit/operations/handover src/purely-club/voucher-orders src/purely-club/scan-ordering src/purely-club/home src/purely-club/products src/purely-club/orders src/purely-club/payments src/queue`：首次 239 suites 中 232 通过 / 7 失败（均为 7 个通用营销服务套件因测试夹具缺少 S03 新增依赖，43 tests）；修复 `marketing.service.test-setup.ts` 后 `--onlyFailures` 重跑 7 suites / 43 tests 全部通过（合计 239 suites / 2404 tests 通过）；另核心 5 单测文件定向复跑 47 tests 通过。
  - 商家端 `purelyProfit`：`pnpm run typecheck` 退出码 0；`pnpm run build` 成功（`✓ built in 1m 23s`，仅既有 chunk >500kB 提示；首次构建因运行环境沙箱代理 `ECONNREFUSED /tmp/workbuddy-sandbox-broker-*.sock` 在 rendering chunks 阶段中断，无代码错误，重跑成功）；受影响 vitest 完整并行跑过两次（211 files / 2819 tests），两次均有 1–3 个重渲染文件触发 15s 单测超时或默认 `waitFor` 1s 超时（断言失败集中在慢机上渲染等待，非业务断言），分块复跑 `src/pages/main/marketing` 94/95 files 通过、`src/pages/main/operations/scanOrdering src/features/voucherOrder src/features/selfServiceOrder src/pages/main/operations/voucherOrders src/router src/hooks src/stores src/pages/main/operations/spaceManagement` 115/116 files 通过；两个超时文件 `MarketingProductPackageEditor.test.tsx`、`manualEntry.voucher.test.tsx` 单独复跑 2 files / 10 tests 全部通过（5.5s / 9.2s），合并 211 files 全部用例通过。`purelyProfit` 未安装 `prettier`，沿用现状未自动格式化。
  - 小程序 `purelyClub`：`pnpm test`：215 files / 2966 tests 全部通过（611s）；`rm -rf dist && pnpm build:weapp`：`✓ built in 1m 14s`；产物核对：`dist/app.json` tabBar 静态列表仍为 `purelyClub / 订单 / 我的`（custom:true，中间 `pagePath`=`pages/orders/index`）；`dist/custom-tab-bar/index.wxml` 无 `wx:if` 且含「团购/订单」条件文案；`dist/custom-tab-bar/index.js` 无 `getStorageSync`；`dist` 含「全部团购」「我的团购」「限时团购」「本店团购」「到店出示券码，由店员核销」及 `usage=scan_ordering`（构建后中文为 `\uXXXX` 转义，经解码核对命中）。
  - 规范：`marketing.service.test-setup.ts` 经 Prettier、ESLint 无 error、`node scripts/check-f0rest-rules.mjs` 退出码 0（427 行仅 Rule 10 提醒）；四仓 `git diff --check` 全部退出码 0；`purelyPulse` 无改动；文档 Prettier 与规则校验退出码 0。
  - 未验证范围（上线前必须补齐）：真实 PostgreSQL 迁移执行/回滚、并发抢券与事务回滚、退款与核销互斥、`test/scan-ordering-club-bridge.e2e-spec.ts` 真实数据库用例；真实微信支付/退款与余额退款、`PROCESSING/ABNORMAL` 补偿实盘；真实 HTTP 全链路 JWT 与门店/角色/套餐账号矩阵；实体云/USB 打印与打印代理；真实浏览器桌面/手机界面与小程序真机/微信开发者工具交互及截图证据。本步未操作生产库、未发起真实资金交易。
- 遗留与下一步：S01–S12 全部完成。上线前：按上述人工步骤补齐界面与打印/支付/数据库真实环境证据；上线按「兼容数据结构 → 服务端校验 → 商家核销 → 顾客购券」顺序，回滚先停新售并保留增量结构；S11 已修正预留阶段不累计 `salesCount`，历史旧录入单若存在 `salesCount` 双计需单独评估是否回填，不在本次自动处理。后续无剩余开发步骤。

### 2026-12-15 21:38 ｜ S11 返工 ｜ 核销撤销服务运行期依赖注入修复 ｜ 已完成

- 改动：`src/purely-profit/operations/scan-ordering/scan-ordering-voucher-revocation.service.ts` 将构造函数首参 `CommerceAccessService` 由 `import type` 改为运行时 `import`（此前为消除未使用导入误将其改为 type import，导致 tsc 元数据 `design:paramtypes[0]` 退化为 `Object`，Nest 启动报 `UnknownDependenciesException`）。其余注入项未变，无业务逻辑改动。
- 验证：`pnpm run build` 成功后核对构建产物 `dist/src/.../scan-ordering-voucher-revocation.service.js` 的 `design:paramtypes` 已为 `CommerceAccessService / ScanOrderingRealtimeService / ClubVoucherOrderRefundService / CacheInvalidatorService` 类引用；`pnpm run typecheck` 退出码 0、Prettier/ESLint/规则校验通过；受影响单测 `scan-ordering-voucher-revocation.service.spec.ts`、`scan-ordering-order-reject.service.spec.ts` 2 suites / 23 tests 通过；`git diff --check` 通过。未做真实数据库/支付/打印验证。
- 遗留与下一步：启动期 DI 报错已消除；重启后端进程确认应用正常监听即可，无剩余开发步骤。

### 2026-12-15 21:39 ｜ 环境修复 ｜ 本地开发库应用增量迁移 ｜ 已完成

- 改动：无代码改动。本地开发库（`localhost:5432/purelyprofit`，非生产）执行 `pnpm exec prisma migrate deploy`，应用 `20261215164000_add_catering_voucher_package_model` 增量迁移。
- 验证：`pnpm exec prisma migrate status` 输出 `Database schema is up to date!`；查询 `information_schema` 确认 `club_voucher_orders.usage`、`used_scan_order_id`、`package_version_id` 列及 `marketing_product_package_versions`、`club_voucher_order_package_items`、`club_voucher_order_revocations` 表已存在。修复了 `/api/profit/voucher-orders/manage` 报 `column club_voucher_orders.usage does not exist` 的 500 错误。未操作生产库。
- 遗留与下一步：后端开发进程需重启（此前已因 DI 错误退出）后重新验证接口；部署到其他环境前同样需要先执行该迁移。

### 2026-12-15 21:50 ｜ S09 调整 ｜ 团购券码默认显示「读取」按钮 ｜ 已完成

- 改动：`purelyProfit` 按用户要求将录入页「读取」按钮改为默认显示：`GrouponCodeField` 始终渲染输入框 + 右侧等高「读取」按钮（`readable` 仅控制纯利宝 12 位数字输入语义与错误提示），`OrderInfoForm` 团购平台与团购券码统一为整行纵向布局；`useManualEntryVoucherFlow.handleReadVoucher` 增加非纯利宝渠道守卫，点击仅提示「请选择纯利宝团购平台后再读取」，不发起查券请求，保持第三方券不触发纯利宝读券。更新 `manualEntry.voucher.test.tsx` 普通草稿/切换渠道断言并新增非纯利宝默认展示读取按钮用例。
- 验证：`pnpm run typecheck` 退出码 0；`pnpm exec vitest run src/pages/main/operations/scanOrdering` 17 files / 171 tests 通过；修改文件 ESLint、`check-f0rest-rules.mjs`、`git diff --check` 均通过。未做真实浏览器视觉截图验证。
- 遗留与下一步：无代码遗留；界面视觉可在浏览器刷新 `/scan-ordering/manual-entry` 复核。

### 2026-12-15 22:05 ｜ S04 返工 ｜ 营销中心餐饮门店「商品上架」入口权限刷新 ｜ 已完成

- 改动：`purelyProfit/src/hooks/useStoreBusinessCapabilities.ts` 在首次消费门店能力时强制调用 `ensureAuthCapability({ forceRefresh: true })`（每页面加载最多一次，动态引入避免影响局部 mock 测试），修复既有登录会话的 sessionStorage 仍缓存旧版 `canUseMarketingProductListing=false` 导致餐饮门店营销中心不显示「商品上架」入口的问题；后端 S03 能力已对已确认业态返回 true。响应写入缓存后 `useCachedAuthCapability` 订阅自动重渲染入口。
- 验证：`pnpm run typecheck` 通过；`pnpm exec vitest run src/pages/main/marketing/marketingCenter/components/MarketingEntryGrid/__tests__/MarketingEntryGrid.test.tsx src/hooks/__tests__/useStoreBusinessCapabilities.test.ts`：2 files / 28 tests 通过；ESLint、规则校验、`git diff --check` 通过。未做真实浏览器截图验证。
- 遗留与下一步：浏览器刷新页面后入口会回源刷新并显示；若后端未更新或当前账号无 `marketing:view` 仍需确认。
