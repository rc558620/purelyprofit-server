# 开发任务：非餐饮团购套餐，从商品配置、购券到核销开台和结账

请直接在 `purelyprofit-server`、`purelyProfit`、`purelyClub` 三仓完成以下需求的设计核对、代码实现、数据库迁移、联调、测试和交付记录。不是只给方案，也不是只改前端。用简体中文沟通。下文是本期实施口径，示例商品名、金额、行业不是写死的业务规则。

## 1. 先确定产品行为

**保留原四种开台计费方式，不增加第五种“套餐计费”。** 套餐是顾客已经购买的一组商品、服务和空间权益；计费方式解决本次到店还有哪些钱要收。把两者分开。无券开台、普通团购券、餐饮套餐原流程不变。读到非餐饮套餐券后，在原开台弹窗显示“团购套餐”摘要，自动确定计费，不让收银员再选一次。

一期支持三种内容组合：仅商品、仅服务、商品＋服务。另配一条空间规则。房间、包厢、床位、球台、工位均可作为现有空间，不按行业名称写分支。至少一条商品或服务；仅出售场地时长继续走原团购券。服务项目不等于独立销售的服务商品，也不等于技师提成配置。

| 商家配置的空间规则  | 开台底层                | 到店收费                         | 适用举例                               |
| ------------------- | ----------------------- | -------------------------------- | -------------------------------------- |
| 不收空间费（默认）  | `items`                 | 只收套餐外加购                   | 针灸＋艾灸＋按摩，使用理疗床           |
| 本次免空间费        | `items`                 | 本次开台至结账免空间费，加购另收 | 嘉士伯 20 瓶＋百威啤酒 20 瓶，免包房费 |
| 含 N 分钟，超时另计 | `mixed`＋套餐包含分钟数 | 只收超出部分和加购               | KTV 含 180 分钟，超时 60 元/小时       |
| 空间费另计          | `mixed`＋明确配置的费率 | 按全程计时收空间费，加购另收     | 台球饮料套餐，球台另计                 |

前两种计算相同，展示和权益承诺不同；商品配置页可将它们收在同一个“本次不收费”选项下，用“向顾客展示为免空间费”区分。没有场地费的服务门店不要显示“赠送包房”。这不是开台时让员工再选一套四宫格。含时场景展示剩余时间和超时提示，**不复用普通倒计时的固定台位费、到点自动结账或预付款逻辑**。原 `timed`、`countdown` 连同 `items`、`mixed` 仍完整支持普通开台和原券。套餐不允许收银员改成其他模式、按一口价结算、重置起算时间、自动结账或另走旧续费抵扣；超时继续使用按约定费率计算。新套餐不从售价、服务时长倒推台费或时薪。

**一期边界**：一券一次整单核销，一个会话最多一张，必须在新开台时绑定；已开台后不补绑、不拆券、不跨次消费、不加第二张券、不替换套餐内商品。不做任选 N 选 M、储次卡、排班预约系统、跨店通用券、无空间直接履约或第三方平台套餐接入。纯服务可以只配服务行，不强制绑商品、提成或包房费；实际履约仍选床位/工位等真实空间。无可用空间配置的门店在配置/上架时给明确引导，不能自动造虚拟空间或卖出无法核销的券。

## 2. 工作区与开发方式

- 优先确认用户实际查看的三个 checkout：`/Users/f0rest/Mac/project/React/purelyprofit-server`、`/Users/f0rest/Mac/project/React/purelyProfit`、`/Users/f0rest/Mac/project/React/purelyClub`。核对各自 `pwd`、`git rev-parse --show-toplevel`、`git branch --show-current`、`git rev-parse --short HEAD`、`git status --short --branch` 和 server 的 `git worktree list`。实际路径、任务分支优先，以新窗口现场为准；同 HEAD 的 detached worktree 并不共享文件。无目标目录写权限时先说明并申请，不要只在临时副本里完成就说已交付。
- 先读各仓适用的 `AGENTS.md`（如有）、`.agent/instructions.md`、`CODEBUDDY.md`、项目要求的前后端规范及 `package.json`。不要改 `purelyPulse`，不要覆盖他人改动，不自动切换/重置分支、提交、推送、部署、操作生产数据或发起真实扣款退款。先确认本地隔离数据库与测试支付环境。
- 在实际 server checkout 的 `docs/non-catering-space-package.md` 新建或续写执行文档。先记录基线、业务决策、接口/单位、数据关系、兼容矩阵、验证计划和下方 S01–S12，随后持续实现。**每完成一步就验证一次、立刻勾选并追加一条记录**：时间、步骤、三仓变更文件、命令/证据、结果、阻塞、下一步。不要最后补写。已存在则先读、对照代码续做；未验通过不要勾完成。除真实阻塞或需要改变本期资金/权益规则外，不停在设计文档等确认。

## 3. 先追踪这些现有代码，不从零另建系统

以下是定位线索，开工时按实际代码复核，尤其是 DTO、写库、查询映射和旧端兼容，不要机械依赖文件名。

- **server / 营销**：`prisma/purely-profit/marketing/products.prisma`、`src/purely-profit/marketing/marketing-products.service.ts`、`marketing-products-catering.*`、`marketing-products.billing.ts`、`marketing-package*.ts`。当前 `space` 创建/编辑拒绝套餐明细；餐饮明细依赖 `ScanOrderingMenuProduct` 和餐饮规格，不能只删拒绝逻辑。
- **server / 购券**：`prisma/purely-profit/club/voucher-orders.prisma`、`src/purely-club/products/`、`src/purely-club/voucher-orders/`。检查商品列表、详情/bootstrap、context、package、quote、draft、payment、settlement、query、verify、refund、过期回收。尤其 `club-voucher-order-payment.helper.ts` 目前有套餐快照就写 `usage: 'scan_ordering'`，不能让空间套餐落成餐饮券。不要套用餐饮手工录单专用的上限/规格校验。
- **server / 开台**：`prisma/purely-profit/operations/{spaces,commission,sales-records}.prisma`、`src/purely-profit/operations/{spaces,voucher-orders,commission,sales-record,handover}/`。重点看 `space-session-voucher-read.service.ts`（现读当前营销商品计费）、`space-session-voucher.shared.ts`、`space-session-open.service.ts`、`space-session-write.service.ts`、`space-session-*-preview*`、`space-session-checkout*`、`space-session-settlement*`、`space-session-transfer*`、打印、护理档案。原纯消费券有正向券面行和负向预付抵扣；非纯消费还存在按台位费、券程、券面计算的报表逻辑。不能把新套餐当普通预付券。
- **purelyProfit**：`src/pages/main/marketing/{marketingProductEntry,marketingProducts,shared,services}/`，包括 `MarketingProductFormFields`、编辑弹窗、套餐编辑器、计费字段、类型、表单校验、API 映射；`src/pages/main/operations/{voucherOrders,spaceManagement,commissionConfig}/`，包括 `OpenSessionModal`、`useVoucherRead`、`useSessionCredentialSync`、`useFormValidationAndSubmit`、`BillingModeGrid`、`CheckoutModal`、看板和详情。检查追加商品、销售记录、交班、打印复用路径。
- **purelyClub**：`src/types/service.ts`、`src/services/{productService,voucherOrderService*}.ts`、`src/pages/serviceDetailPkg/serviceDetail/`、`src/pages/orders/`、`src/pages/ordersPkg/orderDetail/`。重点检查 `ProductPackageCard`、`OrderPackageCard`、`OrderDetailHero`、`CouponCodeCard`、报价购买 hooks 和 socket 刷新。当前有“只要有明细就是餐饮”和“仅餐饮显示订单明细”的判断，都要按用途及套餐类型改。

## 4. 三仓共用的数据与接口约定

### 4.1 分类、版本、快照

1. 商家界面提供“团购券 / 团购套餐”，两者仍是 `MarketingProduct.type = 'voucher'`。服务端从门店能力派生 `usage`，禁止客户端自行决定。`space` 且无套餐版本的历史商品/券保持普通券；`space` 且有有效空间套餐版本的是新套餐；`scan_ordering` 仍是餐饮。可统一返回明确的 `packageKind: none | space_fixed | catering_fixed`，由权威数据推导，不能用“有数组＝餐饮”或名称判断。新套餐版本/快照缺失应报错，不能静默退化成普通券。
2. 优先复用 `MarketingProductPackageVersion`、`ClubVoucherOrder`、`packageVersionId`、`packageVersion`、`quoteVersion`、`usedSessionId`。推荐为**空间套餐版本明细、券单冻结明细**增加独立的类型化子表或等价结构；原餐饮明细有必填菜单外键，勿伪造 `menuProductId`、勿破坏既有约束。按需要持久化空间权益、适用空间类型、履约关联及库存来源。可查询、对账和唯一约束所需事实不能只存在备注、缓存或大段 JSON 中。
3. 建议给非餐饮新增独立 `spacePackage` 结构，互斥于餐饮 `packageItems`。包含 `lines`、`spacePolicy`、`applicableSpaceTypeIds`（空表示本店全部）、使用说明。商品行：`kind=goods`、本店 `Product.id`、每份数量；名称/单位/分类/售价/成本从服务器读取。服务行：`kind=service`、门店维护的名称、每份次数、参考单价、可选单次服务分钟、可选 `commissionServiceId`。不要求先开通 `MarketingProduct.type=service`，不接独立服务订单支付。若实际已有适合的可售服务目录则复用并快照，否则使用模板内服务行，不新增一整套服务商品管理系统。`CommissionService` 是可选提成规则，不是服务售价或库存来源。
4. 空间规则采用有约束的联合类型，例如 `no_fee | waived | included_minutes | separately_timed`。含时规则要求正整数分钟及正的超时小时费率，另计要求正的小时费率；其他模式清空无关字段。仅免空间费/含时可填本次包含的空间参考原价，不填按 0，不参与实际收费。适用范围按本店稳定 `SpaceType.id` 判定，同时冻结名称；限制类型被删除不能变成全部可用。
5. 模板保存时由后端校验、规范化、报价：至少 1 行，最多 50 行，数量为正整数，同商品同配置合并后单行及购买展开总量不超过约定上限（建议 999，若下游更严格则三端取共同安全值）；检查同店、启停、删除、可履约性、整数溢出和非法组合。商品原价来自本店商品，服务参考价由商家配置，不能用提成金额。每份参考原价＝商品行合计＋服务行合计＋明确配置的空间参考原价；套餐售价为正且不高于该合计，划线价按现有规则校验。参考原价、营销售价、优惠后实付和现场应收是四个不同值。金额内部用整数分、时长分钟，旧 API 的元字段不改单位；新字段标明单位，前端只做格式化。
6. 一期带“本次免空间费/含 N 分钟”限每单 1 份，避免多份误解成多间房或多段时长；其余允许购买多份，同一空间一次履约，`totalQuantity = quantityPerPack × purchaseQuantity`，空间费只算一次。购买份数、每份商品数量、服务次数、适用人数、实际到店人数分开，不能重复相乘。校验空间容量与实际人数，展示限制及整券一次使用的说明。
7. 修改内容、售价、成本、有效期、适用范围、计费权益等要生成不可变版本；保留 `packageVersionBase` 或等价并发写保护。上架、编辑、复制（如有）、下架、失效、删除都要覆盖。已保存的普通券与套餐不允许原地互转，提示另建；旧客户端漏传套餐字段不能清掉权益或绕过版本。只更新库存/上下架不得用过期整表覆盖售券时的并发扣减。
8. 下单时冻结版本、商品/服务行的稳定 ID 与名称、单份和总数量、价格/成本、服务分钟、提成关联、空间规则、适用范围、有效期、使用说明、定价和支付信息。订单详情、读券、开台、换台、结账、打印及历史报表以订单快照为准，不用现售模板重建。商品改价改名、版本下架不能改变已售权益；拦截仍有未履约引用的实物或受限空间类型删除操作，避免把历史引用映射到同名新实体。明确处理无法履约时的补货、恢复或退款。增量迁移、索引、唯一性、外键、历史兼容、回滚及灰度方案先写入文档再开发。

### 4.2 接口契约与权限

- 沿用现有路由与前缀。覆盖营销商品增改查/上下架、可选商品/服务/空间类型与只读套餐报价；`club/products` 列表/详情/bootstrap；`club/voucher-orders` 预览、创建、支付、查询、自核销、退款；商家 `/profit/voucher-orders`；`POST space-sessions/voucher/read`、`POST spaces/:spaceId/sessions` 和兼容 `POST space-sessions`，以及会话查询、追加、换台、预览与结账。共享业务服务，不建立另一套券码或收款系统。
- 读券可增加目标 `spaceId`，返回券单标识、冻结明细、购买份数、已付、适用性、空间规则、锁定计费、可展示的顾客信息及与券单版本/目标空间绑定的 `openQuoteVersion` 或等价凭证。最终开台只提交必要标识、凭证、幂等键和可编辑信息（实际人数、备注、合法人员分配等）；套餐明细、归属、价格、费率、免单范围、已付金额必须由后端重建。两个开台入口及原 `prepaidGrouponCode` / `prepaidVoucherCode` 兼容字段都要识别真实券单；收到新套餐码而缺少必要确认参数必须拒绝并提示升级/重新读取，不能按普通券、手工券或未知第三方券放行。旧普通券和真正第三方记录口径不变。
- 按会员上下文、门店能力及既有权限校验。读券/开台核对 `operation-entry:create`，看板/商品/库存/成本/手机号/提成按已有权限裁剪（特别是 `commission:view`），没有提成查看权也不能通过摘要读到金额。小程序只返回本人可见的履约信息，禁传成本、提成、完整库存流水和内部备注。使用稳定业务错误码＋中文文案。配置、上架、版本变更、购券、履约、退款后按实际依赖失效商品/库存、券单、会话、看板及统计缓存；列表给摘要，详情取完整快照，批量加载避免逐行查询。同步 DTO、校验、Swagger、类型映射、缓存和接口文档。URL/日志不放完整券码、手机号或支付凭证。

## 5. purelyProfit：对应两个页面的交互

### 5.1 `/marketing-product-entry` 和商品编辑

- 餐饮继续显示“团购套餐＋添加菜品”，不动餐饮菜单、规格、扫码点餐和手工录单；非餐饮在原商品类型位置选择“团购券 / 团购套餐”，默认团购券。普通券继续显示原计费配置。不要放开未完成的独立服务商品类型。
- 选套餐后复用现有视觉、布局和交互组件，下方显示“套餐内容”，按钮“＋添加商品”“＋添加服务”。商品选择器来自本店商品库，支持搜索、分类、单位、数量、可用库存提示；服务支持手动填写和可选关联提成服务。支持修改、删除、合并、空态、校验和编辑回显。区分“套餐可售份数”和“单品实际库存”。显示后端每份参考原价合计，保留名称、分类、售价、有效天数、适用人数、图片、使用说明等。
- 增加“空间费用”和“适用空间类型”，按第 1 节联动。切换草稿类型不提交隐藏字段；有内容时避免误清空。非餐饮不显示“添加菜品”“餐饮规格”。新增、编辑、列表标签、上下架、校验、请求序列化、回填保持一致。配置完成后能预览顾客看到的内容与现场计费规则。

例如配置理疗套餐：针灸 1 次（参考 30 分钟）＋艾灸 1 次（参考 20 分钟）＋按摩 1 次（参考 40 分钟），空间费用选“不收空间费”，适用类型选“理疗床”。现场显示三项及可选的人员分配，不把 90 分钟转成收费倒计时。配置另一份“精油＋推拿”时，只有精油关联实物库存。

### 5.2 `/space-management` 和 `/voucher-orders`

沿用原开台弹窗右上方“纯利宝团购券＋读取”。不要在四宫格旁加第五个选项，也不要增加一个独立套餐开台页面。正常开台仍是原四宫格。读到套餐后，在原计费区域用一张锁定的“团购套餐”卡替代可点选四宫格，新套餐不再重复显示可编辑的预付款。示意：

```text
开台 — A02 · 小包                   [清除套餐]
欢聚套餐 × 1 份                     团购已付 ¥398.00
嘉士伯 × 20 瓶                     套餐已含
百威啤酒 × 20 瓶                   套餐已含
空间权益  本次免包房费 · 仅限小包/中包
现场收费  仅收套餐外加购
                                 [确认核销并开台]
```

- 从 `/voucher-orders` 的“去核销”进入时仍走空间管理、选空间、读券、确认；保留原复制/粘贴或安全的订单上下文，不把进入页面、复制券码、商家“确认接单”当履约。餐饮入口仍去手工录单。商家券单卡片展示类型、内容摘要、份数、已付、履约状态和可追溯会话。
- 只有主动点“读取”才查券，粘贴/输满 12 位不自动提交。未输券码默认“确认开台”；有券码未读、读取中、失败、不适用均不可带码开台，需读取成功或清空；读取中可显示“读取中…”。成功读**新套餐**才显示“确认核销并开台”，核对弹窗再次列明目标空间、商品/服务、权益、超时费率、已付、将扣库存和整券不可拆；最终确认才写入。取消核对不核销。成功清空；超时/断网先按原幂等键查结果，勿换键盲重试。
- 改码、清码、切店、切空间、关闭弹窗、换会员/凭证、读取失败、旧请求晚到均要作废旧结果和凭证，解除 loading，回收券引入的顾客/计费/预付/技师数据，正确恢复读券前草稿，不覆盖新的手填值。禁止把上一会员的卡或余额带给下一顾客。无效券不能静默变成普通开台。
- 服务套餐按具体项目/次数可分配本店有效技师；不配置提成也可履约。使用中的空间卡片显示套餐标识、费用说明、已含/剩余/超时时间和**现场待收**。详情、点单/加单、结账、销售记录、小票及补打分组显示“套餐已含”“额外消费”“空间费用”；套餐项只读，不能删除、改价、改数量，也不能跟同一商品的新加购合并。保留响应式布局、滚动区和可见的底部确认按钮。

## 6. purelyClub：让顾客买到的与到店拿到的一致

- 复用非餐饮现有商品入口、详情、下单、团购订单列表和订单详情。商品卡区分普通券/套餐；详情展示每份内容、商品单位数量、服务次数及参考时长、适用空间、费用规则、使用期限、整券使用限制、超时和加购收费。下单前显著展示“不收/免/另收”的区别；不要出现“菜品”“待录单”等餐饮文案。
- 预览、购买数量、人数、积分切换、会员价、活动、支付渠道使用原团购券流程和后端报价；核对展示模板版本、`quoteVersion`、实付，报价变化刷新并让顾客重新确认。不得错误分流到服务订单或扫码点餐。覆盖余额、微信、积分全抵 0 元、取消、支付结果未知、回调、轮询和同键恢复。禁止仅因请求成功就显示已付款。
- 订单详情展示购券冻结快照和展开总量，不展示改版后的内容；支付成功后展示券码和到店指引。保留既有顾客自核销语义：`pending` 待使用；`used + verifyAt + 未绑会话/扫码单` 显示“已核销，待商家开台”，券码仍可供商家读取，不能划掉或视为已经给货；`usedSessionId` 绑定后显示“已开台使用”，不可再次核销。顾客自核销只记状态，绝不扣实物或生成提成。退款中、过期、已退款正确禁用。现有用户端仅待使用展示退款入口的产品规则不随意放宽，自核销未绑定时保留商家拒绝退款路径，后端复用真实退款资格规则。
- 券状态即使同为 `used`，从未绑定变成已绑定也要刷新。支付、核销开台、退款、拒单的 socket 事件与页面回前台、断线重连、手动刷新均收敛到服务端最新状态；避免跨店、跨账号和旧请求污染缓存。

## 7. purelyprofit-server：库存、核销、提成、结算

### 7.1 两类库存与购券

- `MarketingProduct.stock` 是可售券份数：建单时沿用原子预占，支付成功消费预占，不二扣；未支付关闭/超时及成功退款按原链路恰好恢复一次，积分、余额、赠送积分同步。已付款券到期沿用现有政策，不能当成未支付关单。
- `Product.stock` 是实际商品：**本期购券不长期锁定实物，开台核销时才一次性出库**。配置、上架、报价/购券时检查可履约性，购券时按购买总量预检，明确这是当时的检查，不承诺远期实物已预留。读券只做只读检查。开台按商品聚合、稳定顺序锁行，使用现有严格库存服务（核对 `applyInventoryDeductionsInTransaction`、寄存冻结、扫码预留等可用量），严禁尽力扣到 0。写库存流水并关联券、会话、操作人，结账补齐 `saleOrderId`，不得再扣。服务和空间权益不走商品库存。
- 缺货或不可履约必须指出原因与缺口（按权限展示），整笔开台失败，不建会话、不新增核销、不部分出库、不生成提成。补货后原券可重试，或在有效期及可退状态内走原退款/拒单。其他加购、会员自助点单保持各自库存时点；未开台退券不能回补从未扣过的实物。

### 7.2 最终核销与开台是同一个事务

- 只读查券、报价、弹窗打开、商家确认接单不改变券状态。新套餐仅允许本店、已支付、用途正确、未绑定任一消费凭证、非退款占位、有效期内的 `pending` 或有顾客自核销证据的 `used`。餐饮券不得进空间，空间券不得进餐饮录单。校验空间空闲、类型、容量、预约、会员归属、技师和原开台权限/门店限制。重新核对真实券单，不信任前端回填值。
- 两个开台 API 共用一条服务路径。沿用原开台锁和数据库行锁，统一锁顺序。一次事务完成幂等占位、二次校验、预约履约、创建会话、持久化冻结权益与履约明细、实物扣减及流水、技师分配、最终核销绑定 `usedSessionId/usedAt/usedStoreId` 和操作人、保存成功结果。保留原 `verifyAt`。任一步失败全部回滚，顾客之前自核销的券仍保持原状态。
- 参考 `club-voucher-order-verify.service.ts`：锁定券行后再检查时间，**最终绑定 UPDATE 仍以数据库该语句时间判断有效期**，按项目 UTC 列约定使用同一 `statement_timestamp()` 判过期并写 `usedAt`。同时限定状态、门店、用途、两种绑定均为空、`refundNo` 为空等，影响行数必须为 1。不允许用读券时的 JS 时间、事务开始时间代替。和退款占位、拒单、自核销、另一空间抢同券串行互斥。
- 使用持久化幂等与数据库约束保障一券一会话、一空间一个有效会话、同一明细一次出库。重试应在“此空间已占用/券已用”的普通校验前识别本次成功回放，并校验门店与操作权限；同键同参返回原结果，同键异参拒绝，不同键抢同券仅一笔成功。提交后再通知、失效缓存、触发打印等，失败可补偿，不能因提交后故障引导重复开台或重复打单。校验开台返回及随后详情读到同一组已落库明细。
- 建议套餐履约行与普通可变加单行分开存，或由稳定关联投影。当前追加商品存在对 `SpaceSessionItem` 合并、删除重建的路径；禁止新加购吞掉套餐行、丢来源或覆盖已在线付款行。检查 `club-self-ordering-session-bridge.service.ts`、结账重建、库存流水回填与销售快照。换台仅限原有合法条件且仍符合套餐适用范围，原会话、权益、起算点、明细、库存保持不变。

### 7.3 服务与技师

- 服务名称、次数、时长独立展示，服务时长不自动相加变成场地时长。有关联的项目复用现有技师、提成配置、覆盖金额、权限、结账提成和工资链路，不新建平行提成系统；无关联或未分配不自动计提。同一项目分配给所有服务人员的次数之和不得超过实际购买次数，按“履约行＋人员＋次数”可追溯，拒绝重复计提和与普通手选提成重叠。
- 现有 `CommissionCoreService` 对同技师同服务有去重。多次服务要显式聚合数量或按唯一服务单元关联，不要简单重复塞 `serviceIds`，也不能把两次错误折成一次。开台仅保存分配，结账按配置由后端计算并只落一次。已停用规则不能继续计提，也不能让已买服务消失；提示有权限人员处理或明确确认不计提。护理档案显示真实服务项目和技师，不重复写套餐名、不把酒水或台位费当护理项目。

### 7.4 计费、结账与对账

- 统一后端金额模型，被 `live-preview`、看板、`checkout-preview`、最终结账事务、销售记录、交班、打印/补打、报表和导出复用。套餐原价只展示，已付金额取券单真实 `paidAmountFen`（包括 0 元），不以售价乘份数代替实付。**团购已付只结清套餐，绝不能再抵加购或超时费。** 不能沿用普通团购券的通用预付款抵扣、`min(台位费,券程,券面)` 或 `settlements[kind=voucher]` 再抵一次。可用独立套餐父行和等额已付行表示，或等价分账；商品/服务子行只作已含履约明细，不能二次贡献售价、成本或件数。
- 无空间费/全免：空间应收为 0。含时：`超时毫秒 = max(0, 结账时刻 - 原始开台时刻 - 包含分钟 × 60000)`；另计：包含分钟取 0。`收费分钟 = ceil(超时毫秒 / 60000)`，`空间应收分 = ceil(收费分钟 × 小时费率分 / 60)`，整数安全计算。恰好到点为 0；不要套普通计时最少 1 分钟，不能被预览分钟桶提前算入超时。使用服务端结账锁定时刻、校验 `lockId/lockedAt/expectedPayable` 和最新明细；期间变更则重新确认。
- `现场应收（余额前） = 未支付的套餐外加购 + 空间实际应收`。若普通加购明细已含会员自助在线支付商品，先按来源精确剔除一次。储值余额只用于符合现有规则的剩余应收，余额后再走实际收款渠道。套餐不与会员卡抵扣、第二张团购券、手工预付或旧续费抵扣叠加，前后端都拦。保留会员身份与合法尾款支付；没有加购且无空间费允许 0 元正常结账，不造现金收入或负数退款。
- 营业额、支付渠道、交班实收是不同口径：套餐按实际已付计入一次，已在线支付的部分不再算本班现金；到店加购和超时按实际消费计一次。购券流水与履约销售由同一券单关联，不能相加成两笔收入。分别验证 `grossRevenue/grossProfit/consumptionRevenue`、销售记录列表/详情/聚合 SQL、收款流水、营销会员消费与积分不重复。成本按实际购买份数，不能按实付除以单价猜份数。套餐成本价如明确配置则为整份成本，否则按实物单位成本快照汇总，缺失成本明确提示并按现有缺省处理；不重复扣整包和明细成本，技师提成沿用原统计口径。销售展示、出库数量和提成次数分别可对账。
- 已绑定后不可从原券单直接退、拒单、重新核销；禁止通过删除销售记录、普通销售退款等路径绕开履约事实退掉线上券款、误回补套餐实物。若已有独立可追溯的现场尾款退款，限该笔实际尾款及对应行；无法安全分离的操作明确阻止并提示人工售后。本期不新增已履约整券撤销/部分退款。未绑定退款沿用原微信/余额与积分链路，微信 `PROCESSING` 非成功，保留占位，成功终态才回补；重试、回调和对账只执行一次。

## 8. 必须交付的验收用例

除原有回归，增加可重复运行的自动化测试和跨端验收记录。每个金额例都要核对服务端明细、前端显示与最终持久化，不只测计算函数。

| 用例          | 输入与操作                                                                                                 | 必须得到的结果                                                                                              |
| ------------- | ---------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| 01 酒吧免包房 | 嘉士伯 20 瓶、百威 20 瓶，实付 398 元；读券后取消，再读取并开台                                            | 第一次无写入；开台各扣 20，服务/空间不扣库存。任意正常时长无加购现场收 0，套餐只计 398 元                   |
| 02 同款加点   | 上例另开独立样本，开台后加百威 2 瓶，每瓶 12 元                                                            | 套餐百威 20 和加购 2 分行；百威累计扣 22；现场收 24，消费合计 422，团购 398、现场 24 分列；结账不再扣       |
| 03 含时       | 含 180 分钟，超时 60 元/小时                                                                               | 179 分 59 秒、正好 180 分钟收 0；180 分钟＋1 毫秒收 1 元；210 分钟收 30 元，加购 24 元则应收 54；换台不重置 |
| 04 纯服务     | 针灸、艾灸、按摩各 1 次，实付 199 元，不收空间费，分给两名技师                                             | 无实物出库、无额外收费，三项进入履约详情，提成以配置结账一次，护理档案可追溯；无提成配置也可正常完成        |
| 05 商品＋服务 | 精油 1 瓶＋推拿 1 次，买 2 份，空间另计 60 元/小时，用 30 分钟                                             | 只扣 2 瓶，服务 2 次，允许同技师做 2 次且不多计，空间只收 30 元；受限免房/含时商品购买多份被拒              |
| 06 快照与报价 | 预览后改模板，或购券后改内容、费用、成本、名称并下架                                                       | 旧报价不能下单扣款；已售根据原版履约，历史券不串版本；不具备履约条件不能静默替换权益                        |
| 07 缺货与回滚 | 第二个商品不足、冻结后不足，或扣库后故意让绑定失败                                                         | 无残留会话、流水、提成、预约变更和成功事件；已自核销状态原样保留；补货重试或未绑定退款可完成                |
| 08 并发与重试 | 双击、同键断网重发、同键改参、两台抢一券、同台两券、开台并发退款/拒单、锁等待或最终写前刚过期              | 仅合法的一方成功；无重复扣库、收款、绑定或广播；过期绝不绑定；提交后缓存或通知失败仍能查回原结果            |
| 09 支付和售后 | 微信、余额、积分全抵、取消超时、回调重放、退款处理中/成功、顾客自核销后由商家开台                          | 库存/积分/余额各变动一次，0 元不走假支付，退款中不可用，已绑定不可退；两端状态一致                          |
| 10 计费边界   | 手工加购与会员自助已付同款并存、余额支付尾款、结账预览后又加购、重复结账                                   | 只收未付部分，旧预览失效，唯一销售单，利润/交班/现金流/小票/导出一致，套餐内容不丢失                        |
| 11 交互与权限 | 改码、清码、换会员、换店、关弹窗后旧请求返回；无提成权限、错空间类型、超容量、错误用途、旧版客户端         | 不残留上一次数据，不泄露敏感字段，不误开台；明确提示且可恢复；餐饮和空间不能互用                            |
| 12 兼容性     | 原四种无券开台、普通空间券、会员卡、原倒计时续费与自动结账、第三方手工记录、餐饮固定套餐购买及手工录单核销 | 原接口与行为不变；餐饮订单不进空间会话，空间套餐不生成扫码点餐单；旧商品旧订单可查可用                      |

## 9. 执行步骤与交付标准

- [x] S01 核实三仓基线、实际调用链、现有规则和差异；建立执行文档、数据设计检查表、接口和金额矩阵。
- [x] S02 完成增量 Prisma schema、迁移、约束/索引、历史兼容、开关与回滚设计，隔离库验证。
- [x] S03 实现 server 空间套餐选项、校验、报价、保存/编辑、上下架、版本与引用保护。
- [x] S04 实现 purelyProfit 新增/编辑、列表、类型切换、空间规则、预览和权限。
- [x] S05 实现 server 商品查询、购券取价/创建、订单快照、支付、库存、退款及状态映射。
- [x] S06 实现 purelyClub 展示、购买、券单详情、自核销状态、退款和实时刷新。
- [x] S07 实现 server 商家券单、只读查券、开台核销、唯一关联、事务出库、技师分配及幂等。
- [x] S08 实现 purelyProfit 券单去核销、开台弹窗、清除/回填、二次确认、异常恢复。
- [x] S09 贯通服务端会话读写、加单/自助下单、换台、预览、结账、提成、库存回填和售后边界。
- [x] S10 贯通商家看板、详情、现场收款、销售/交班/打印/护理、统计与跨端通知。
- [x] S11 完成上表自动化、隔离 PostgreSQL 并发与回滚、三仓联调、PC/窄屏/小程序实测或标出阻塞。
- [x] S12 三仓质量检查、差异复核、数据对账、上线/回退与未验证项说明，逐项给出验收结论。

实施中边写边测，别把所有测试推到 S11。按现场 `package.json` 选命令：server 变更 Prisma 后先 `pnpm exec prisma validate`、`pnpm exec prisma generate`，再定向 `pnpm test --runInBand`、`pnpm typecheck`、`pnpm build`；purelyProfit 用 `pnpm exec vitest run`、`pnpm typecheck`、`pnpm build`；purelyClub 用 `pnpm test`、`pnpm exec tsc --noEmit`（按仓库配置核实）、`pnpm build:weapp`。各仓只对相关文件执行适用的格式、ESLint、`node scripts/check-f0rest-rules.mjs <文件绝对路径>` 和 `git diff --check`，不要全仓自动修复。真正的并发验证用隔离数据库、独立连接和同步屏障，核对持久化行、时间戳、库存、资金、事件次数；Mock 通过不能冒充数据库、真实微信或端到端验证。

最后按三仓列出实际路径、分支、改动文件、迁移、接口、验证命令与结果，给出上表逐项通过/未通过/未验证证据、手工验收步骤、剩余风险和恢复位置。发布建议：先兼容迁移及服务端，再发布两端，确认可识别新套餐的版本后才按门店开放新建/销售，不支持套餐的旧端不得按普通券售卖或开台；回滚先关新售，仍保留已售券查询、开台、结账与合法退款能力。未完成的环节明确列出，不能用“已完成闭环”掩盖未验证的关键路径。

---

## 执行记录（实施口径 · 2026-12-20 起）

### 0. 三仓基线（S01 现场核实）

| 仓库 | 实际路径 | 分支 | HEAD | 工作区状态 |
| --- | --- | --- | --- | --- |
| server | `/Users/f0rest/Mac/project/React/purelyprofit-server` | `feat/group-buy-package` | `679480a7` | 仅未跟踪 `docs/non-catering-space-package.md`、`.env.bak.20261128` |
| purelyProfit | `/Users/f0rest/Mac/project/React/purelyProfit` | `feat/group-buy-package` | `f4e2d4d0` | clean |
| purelyClub | `/Users/f0rest/Mac/project/React/purelyClub` | `feat/group-buy-package` | `0fcc2a7` | clean |

- server `git worktree list`：除主 checkout 外均为 `/Users/f0rest/.codex/worktrees/*` 的 detached worktree，不共享文件；本次只改主 checkout。
- 本地数据库：Postgres.app 16 在 `localhost:5432`，`purelyprofit` / `purelyprofit_shadow` 均存在；`prisma validate` 通过；未连接任何生产库。
- 基线代码尚未包含非餐饮团购套餐：`usage=space` 且 `packageVersion=0`（历史商品/券）；`scan_ordering` 为餐饮固定套餐；空间开台仅支持普通券预付抵扣。

### 1. 现有调用链与差异（S01 核实）

- 营销：`marketing-products.service.ts` 在 `usage=space` 时直接拒绝 `packageItems`；餐饮套餐走 `marketing-products-catering.service.ts` + `marketing-package.service.ts`（依赖 `MarketingProductPackageItem` 的 `menuProductId` 必填 FK）。`space` 商品目前没有套餐版本。
- 购券：`club-voucher-order-context.service.ts` 仅在餐饮门店加载 `loadCurrentVoucherPackageSnapshot`；`club-voucher-order-payment.helper.ts` 对任何 `packageSnapshot` 都写 `usage:'scan_ordering'`。空间券购券没有实物库存冻结/扣减，只有 `MarketingProduct.stock` 的券份数预占。
- 开台：`space-session-voucher-read.service.ts` 从当前营销商品读计费配置回填，不读券单快照；`space-session-voucher.shared.ts` 的 `bindVoucherOnOpen` 只处理普通券（通用预付款 `prepaidAmount/prepaidVoucherFaceAmount` 参与抵扣）；`space-session-open.service.ts` 单事务内建会话 + 绑券。
- 结算：`space-session-settlement.shared.ts` 对 `items` 模式用「正向券面消费行 + 负向预付款抵扣行」；非 `items` 模式走 `resolveSpaceTimeBillingOrderItem`（含最少 1 分钟计时与 `unit_price` 一口价）。加项 `space-session-write.service.ts` 会删除重建全部 `SpaceSessionItem`，必须把套餐履约行与可变加购行隔离。
- 前端：purelyProfit 营销新增/编辑在 `marketingProductEntry` + `MarketingProductFormFields`/套餐编辑器；开台在 `operations/spaceManagement` 的 `OpenSessionModal`；“去核销”在 `operations/voucherOrders/components/VoucherOrderCard`。purelyClub 商品详情在 `serviceDetailPkg/serviceDetail/components/ProductPackageCard`，订单详情在 `ordersPkg/orderDetail/components/{OrderPackageCard,OrderDetailHero,CouponCodeCard}`。

### 2. 业务决策（本期实现口径）

1. `MarketingProduct.type='voucher'` 不变；`usage` 由门店业态服务端派生（`space` / `scan_ordering`）。新增统一派生字段 `packageKind: none | space_fixed | catering_fixed`：
   - `usage=scan_ordering` → `catering_fixed`（保持原样）；
   - `usage=space` 且 `packageVersion>0` → `space_fixed`；
   - 其余 → `none`（历史空间券保持普通券）。
   新套餐版本/快照缺失直接报错，不静默退回普通券。
2. 空间套餐独立模型 `spacePackage`，与餐饮 `packageItems` 互斥；餐饮仍只走 `MarketingProductPackageItem`（`menuProductId` 必填 FK 不动）。
3. 空间规则四值：`no_fee | waived | included_minutes | separately_timed`：
   - `no_fee` / `waived`：开台 `billingMode=items`，空间应收 0；`waived` 额外承诺展示「免空间费」。
   - `included_minutes`：`billingMode=mixed` + `packageIncludedMinutes`，`hourlyRateFen` = 超时小时费率。
   - `separately_timed`：`billingMode=mixed` + `packageIncludedMinutes=0`，`hourlyRateFen` = 全程小时费率。
   - `included_minutes` / `separately_timed` 必填正小时费率；`waived`/`included_minutes` 可填空间参考原价（仅展示，默认 0）。
4. 金额口径统一为**整数分**，时长**分钟**；旧接口元字段不改单位。新字段在 DTO 中显式带 `Fen`/`Minutes` 后缀或保持元（旧风格字段）并在 Swagger 说明。
5. 一期限制：`waived` / `included_minutes` 每单限购 1 份；单行/展开总量 ≤ 999；行数 1..50；空间套餐一次整单核销、一券一会话、仅新开台绑定；不对会员卡/第二张券/手工预付/旧续费抵扣叠加。
6. 库存时点：`MarketingProduct.stock` 购券预占同原链路；`Product.stock` 购券只预检、不锁不扣，**开台事务一次性出库**（聚合 + 稳定顺序行锁，使用 `applyInventoryDeductionsInTransaction` 严格模式）。
7. 已付口径：套餐父行 `套餐消费(+paid)` + 等额 `团购套餐已付(-paid)`；已付只结清套餐，不抵加购/超时费；商品/服务子行只作履约明细，不贡献营收/成本/件数。成本取券单冻结的套餐成本（整份成本优先，否则实物行单位成本快照汇总），只在父行扣一次。
8. 空间费：`超时毫秒 = max(0, checkoutAt - startTime - includedMinutes×60000)`；`收费分钟 = ceil(超时毫秒/60000)`；`空间应收分 = ceil(收费分钟 × hourlyRateFen / 60)`（整数安全，恰好到点 0）。
9. 幂等与并发：开台请求持久化幂等（同键同参回放原结果，同键异参拒绝）；数据库唯一约束兜底「一券一会话」「一空间一活跃会话」；券最终绑定 UPDATE 用数据库 `statement_timestamp()` 判有效期并写 `usedAt`，影响行数必须为 1。
10. 兼容：普通券、餐饮券、三种无券开台、倒计时自动结账、会员卡、续费链路行为不变；`space` + 无套餐版本的旧商品/订单继续按普通券读取与核销。空间套餐不生成 `ScanOrders`，餐饮券不得进空间开台。

### 3. 数据设计检查表（S02 前）

| 表 | 语义/关系 | 关键约束/索引 | 删除策略/兼容 |
| --- | --- | --- | --- |
| `MarketingProductPackageVersion`（扩展） | 模板不可变版本；空间套餐在版本行上存 `spacePolicy`/`includedMinutes`/`hourlyRateFen`/`spaceReferencePriceFen`/`usageNotes` | 复用 `qe_marketing_package_versions_product_version` 唯一；`usage` 区分用途 | 随商品级联；已售订单 FK Restrict |
| `MarketingProductSpacePackageLine` | 空间套餐模板行（`kind=goods|service`）；商品行 FK `Product`（Restrict），服务行无商品 FK，可选 `CommissionService` FK（Restrict） | `(versionId, sortOrder)` 索引；行数/数量在应用层校验 | 模板版本删除级联；被 `Product`/`CommissionService` 删除时 Restrict |
| `MarketingProductSpacePackageSpaceType` | 版本限定的适用空间类型（`spaceTypeId` FK Restrict + 名称快照） | `(versionId, spaceTypeId)` 唯一 | `SpaceType` 被引用禁止硬删（当前空间类型实际未提供硬删或需映射错误） |
| `ClubVoucherOrder`（扩展） | 冻结空间规则列：`spacePolicy`/`spaceIncludedMinutes`/`spaceHourlyRateFen`/`spaceReferencePriceFen`/`spacePackageCostFen`/`spaceUsageNotes`；`usedSessionId` 唯一 | `uq_club_voucher_orders_used_session_id` 唯一（NULL 可重复）；`packageVersionId` 现有索引 | 历史券新列为 NULL；与餐饮 `packageItems` 互斥 |
| `ClubVoucherOrderSpacePackageLine` | 购券冻结空间套餐行（单份/购买份数/展开总量/单位原价/成本快照/服务分钟/提成关联） | `(voucherOrderId, sortOrder)` 索引 | 随订单级联；不伪造 `menuProductId` |
| `ClubVoucherOrderSpacePackageSpaceType` | 购券冻结适用空间类型 + 名称快照 | `(voucherOrderId, spaceTypeId)` 唯一 | 随订单级联 |
| `SpaceSession`（扩展） | `voucherOrderId`、`packageSpacePolicy`/`packageIncludedMinutes`/`packageHourlyRateFen`/`packagePaidAmountFen`/`packageCostFen`/`packageNameSnapshot` | `voucherOrderId` 唯一；`ClubVoucherOrder` FK Restrict | 历史会话新列 NULL |
| `SpaceSessionPackageItem` | 会话履约行（来源订单行 `voucherOrderSpaceLineId`，只读，不参与加项合并） | `(sessionId, voucherOrderSpaceLineId)` 唯一；`voucherOrderSpaceLineId` FK Restrict | 随会话级联 |
| `SpaceSessionPackageServiceAssignment` | 服务行人员分配（技师 + 次数） | `(packageItemId, technicianId)` 唯一 | 随履约行级联 |
| `SpaceSessionOpenIdempotency` | 开台请求幂等与结果回放 | `(storeId, idempotencyKey)` 唯一；`requestHash` 比对 | 保留审计；不随会话删除 |

### 4. 接口与单位矩阵

| 接口 | 新增/变更 | 关键字段（单位） |
| --- | --- | --- |
| `GET /marketing/products`、`POST /marketing/products`、`PATCH /marketing/products/:id`、`PATCH /marketing/products/:id/toggle` | 支持 `spacePackage` 入参与 `packageKind`/`spacePackage` 出参 | 售价等旧字段仍为元；`spacePackage` 输入：`hourlyRate`（元/小时）、`referenceSpacePrice`（元）、`includedMinutes`（分钟）、`lines[].quantity`（正整数）、`lines[].referencePrice`（元）、`lines[].serviceMinutes`（分钟）；出参金额分字段带 `Fen` 后缀或 `…Yuan` 明确 |
| `POST /marketing/products/space-package/quote` | 新增：只读试算（校验+规范化+参考原价合计） | 返回 `originalAmountFen`、`lines[]`、`spacePolicy` 等（分/分钟） |
| `GET /marketing/products/space-package/options` | 新增：本店可选商品/提成服务/空间类型/可用空间提示 | 商品含库存/单位/分类；空间类型含空间数量 |
| `GET /club/products`、`/club/products/:id`、bootstrap | 增加 `packageKind` 与 `spacePackage` 展示字段 | 金额分；规则字段文本化 + 原值 |
| `POST /club/voucher-orders/preview` / `create-or-prepare` / 支付 / 查询 | 空间套餐冻结快照、份数限制、预检库存但不预占 | `quoteVersion` 绑定版本、份数、人数、积分与定价；`quantity` 为购买份数 |
| `POST /space-sessions/voucher/read` | 入参可带 `spaceId`；返回套餐冻结信息、`packageKind`、锁定计费、`openQuoteVersion` | `openQuoteVersion` 绑定券单版本 + 目标空间 |
| `POST /spaces/:spaceId/sessions`、`POST /space-sessions` | 接收 `voucherOrderId`/`openQuoteVersion`/`idempotencyKey`/`packageServiceAssignments`；套餐明细后端重建 | 金额分；开台响应返回 `package` 摘要与履约行 |
| 会话查询/追加/换台/预览/结账 | 套餐会话锁定计费，只读履约行，不叠加卡/券/预付 | `expectedPayable`（元，兼容既有）、`lockId`、`lockedAt`；套餐计费精确到毫秒 |

### 5. 兼容矩阵

| 场景 | 期望 |
| --- | --- |
| 原四种无券开台（items/timed/mixed/countdown） | 不变 |
| 普通空间券（`space` + `packageVersion=0`） | 读券/开台/预付抵扣/正向券面行均不变 |
| 餐饮固定套餐券（`scan_ordering`） | 营销/购券/手工录单不变，空间读券仍拒绝 |
| 会员卡 / 续费 / 倒计时自动结账 / 第三方手工券 | 不变；空间套餐会话显式拒绝与卡/券/预付/续费抵扣叠加 |
| 历史空间商品/订单 | 新列 NULL，查询与开台按普通券处理 |

### 6. 验证计划

- 单元测试：空间套餐校验/报价/版本、空间套餐计费（四种规则，含 179:59 / 180:00 / 180:00.001 / 210min）、结算父行/抵扣行/空间费/毛营收/利润、`openQuoteVersion`。
- 集成/DB：迁移 dry-run + 隔离库 `prisma migrate deploy` 验证；开台事务库存扣减与回滚；自核销保留；幂等回放（尽量用本地 Postgres，不具备时如实标注）。
- 三仓质量门：server `prisma validate/generate`、`pnpm typecheck`、定向 `pnpm test --runInBand`、`pnpm build`、`node scripts/check-f0rest-rules.mjs`；purelyProfit `vitest`/`typecheck`/`build`；purelyClub `pnpm test`/`tsc`/`build:weapp`（按实际可用性记录）。

### S01 记录

- 时间：2026-12-20
- 步骤：S01 核实三仓基线、调用链、规则与差异，建立执行文档、数据设计检查表、接口/金额矩阵与验证计划。
- 变更文件：`purelyprofit-server/docs/non-catering-space-package.md`（本文件）。
- 命令/证据：三仓 `git rev-parse`/`git status`/`git worktree list`；`pnpm exec prisma validate` → `The schemas at prisma are valid`；本地 Postgres 库列表含 `purelyprofit`、`purelyprofit_shadow`；`node scripts/check-f0rest-rules.mjs src/purely-profit/marketing/marketing-products.service.ts` → 合规。
- 结果：通过（基线/设计已记录）。
- 阻塞：无。
- 下一步：S02 增量 Prisma schema + 迁移 + 隔离库验证。

### S02 记录

- 时间：2026-12-20
- 步骤：S02 增量 Prisma schema + 迁移 + 开关与回滚设计，本地隔离库验证。
- 变更文件：
  - `prisma/purely-profit/marketing/products.prisma`（版本空间规则列、`MarketingProductSpacePackageLine`、`MarketingProductSpacePackageSpaceType`）
  - `prisma/purely-profit/club/voucher-orders.prisma`（订单冻结空间规则列、`ClubVoucherOrderSpacePackageLine`、`ClubVoucherOrderSpacePackageSpaceType`、`used_session_id` 唯一约束）
  - `prisma/purely-profit/operations/spaces.prisma`（`SpaceSession` 套餐字段/`voucherOrderId`、`SpaceSessionPackageItem`、`SpaceSessionPackageServiceAssignment`、`SpaceSessionOpenIdempotency`）
  - `prisma/purely-profit/goods/catalog.prisma`、`prisma/purely-profit/operations/commission.prisma`（反向关系，FK Restrict 保护商品/提成服务/空间类型硬删）
  - `prisma/migrations/20261220100000_add_non_catering_space_package/migration.sql`
  - `src/config/space.configuration.ts`、`src/config/configuration.ts`、`.env.example`（`SPACE_PACKAGE_ENABLED` 总开关，默认开启；关闭只拦新售/新建，不拦已售券查询/开台/结账/退款）
- 命令/证据：`prisma validate` 通过；`prisma migrate deploy` 成功应用 `20261220100000_add_non_catering_space_package`；`prisma generate` 成功；再次 `prisma migrate diff` 对新对象/新列无残留差异；规则检查合规、`tsc --noEmit` 无新增报错。
- 结果：通过（本地 Postgres 隔离库已应用迁移；历史数据新列均为 NULL 兼容）。
- 阻塞：无。
- 下一步：S03 server 空间套餐选项/校验/报价/保存编辑/上下架/版本与引用保护。

### S03 记录

- 时间：2026-12-20
- 步骤：S03 server 空间套餐选项、校验、报价、保存/编辑、上下架、版本与引用保护。
- 变更文件：
  - 新增 `src/purely-profit/marketing/marketing-space-package.constants.ts`、`marketing-space-package.validator.ts`、`marketing-space-package.mapper.ts`、`marketing-space-package.service.ts`、`marketing-products-space.helpers.ts`、`marketing-products-space.service.ts`、`dto/marketing-product-space-package.dto.ts`、`marketing-space-package.validator.spec.ts`
  - 修改 `marketing.types.ts`、`marketing-products.mapper.ts`（include 空间套餐行/类型 + `packageKind`/`spacePackage` 映射）、`marketing.mapper.ts`、`dto/marketing-product.response.dto.ts`、`dto/marketing-product-create.dto.ts`、`dto/marketing-product-update.dto.ts`、`marketing-products.service.ts`（space 门店路由：普通券保持原链路，套餐走新服务；普通券不允许原地改套餐；上架复检）、`marketing-products.controller.ts`（`GET space-package/options`、`POST space-package/quote`）、`marketing-products.facade.service.ts`、`marketing.module.ts`
  - 修改 `src/purely-profit/operations/spaces/space-types.service.ts`（空间类型删除前校验团购套餐模板与未履约券单引用）
  - 修改既有测试夹具 `marketing-products.catering.spec.ts`、`marketing-products.calculate-timing-price.spec.ts`
- 命令/证据：`pnpm exec tsc --noEmit` 通过；`pnpm test --runInBand` 运行 `marketing-space-package.validator.spec.ts`（7 项通过）与既有营销回归（`marketing-products.catering.spec.ts`/`calculate-timing-price.spec.ts`/`mapper.spec.ts` 22 项通过）；`node scripts/check-f0rest-rules.mjs` 新文件合规（validator 623 行仅触发普通模式行数提醒）。
- 结果：通过（接口/校验/报价/版本/上下架/删除引用保护已实现；空间套餐商品强制 `type=voucher`、`usage=space`，版本不可变，修改内容/售价/成本/有效期/人数/名称生成新版本并做 `packageVersionBase` 并发保护）。
- 阻塞：无。
- 下一步：S05 server 购券链路（商品查询/上下文/冻结快照/支付/库存预检/退款）。

### S02 补充：第八节《数据库设计检查清单》逐项执行（2026-12-20，用户指出原 S02 仅写了压缩表、未逐条执行 14 项后补做）

> 说明：原 S02 仅记录了「实体/关系/索引」的压缩表，未逐条执行后端规范第八节 14 项即进入 S03，属于流程缺口。本节按 14 项逐条复核，并把复核发现的缺口以新迁移 `20261220110000_space_package_checklist_constraints` 与代码修正补齐（未改业务链路顺序，仍停在 S03 之后、S05 之前）。

1. **实体边界**：模板使用 `MarketingProductPackageVersion`（不可变版本）+ `MarketingProductSpacePackageLine` / `MarketingProductSpacePackageSpaceType`（版本子行）；已售权益使用 `ClubVoucherOrder` + `ClubVoucherOrderSpacePackageLine` / `ClubVoucherOrderSpacePackageSpaceType`（购买时冻结快照）；履约事实使用 `SpaceSession` + `SpaceSessionPackageItem` / `SpaceSessionPackageServiceAssignment`；开台幂等使用 `SpaceSessionOpenIdempotency`。均为稳定业务实体/不可变事实记录，未把单页展示结构直接落成核心表；履约行与可变加购行（`SpaceSessionItem`）物理隔离。
2. **字段语义**：金额统一 `Int` 分（`unitPriceFen`/`lineAmountFen`/`unitCostFen`/`spaceHourlyRateFen`/`spaceReferencePriceFen`/`packagePaidAmountFen`/`packageCostFen` 等均带 `Fen` 或由既有 `*AmountFen` 口径承接）；时长统一 `Int` 分钟（`spaceIncludedMinutes`/`packageIncludedMinutes`/`serviceMinutes`）；数量 `Int`；规则/类型使用 `VarChar(32)`/`VarChar(16)` + 应用层联合类型与 DB CHECK 双重约束；新列全部 nullable 兼容历史；旧接口元字段不改单位。
3. **状态建模**：未新增状态机枚举，复用既有 `ClubVoucherOrderStatus`、`SpaceBillingMode`、`SpaceSessionStatus`；`spacePolicy`（规则）与 `kind`（行类型）是稳定业务分类而非 UI 文案，用受约束字符串 + 应用层白名单 + DB CHECK 表达，避免为文案调整枚举迁移；`SpaceSessionOpenIdempotency` 只记录事实（键/哈希/结果），不承载页面状态。
4. **关系与约束**：模板行 → 版本 `onDelete: Cascade`；模板商品行 → `Product`、模板服务行 → `CommissionService`、模板适用类型 → `SpaceType` 均 `ON DELETE RESTRICT`（配合空间类型删除前的应用层引用校验）；订单快照 → 订单 `Cascade`；会话 → 券单 `Restrict` 且 `space_sessions.voucher_order_id` 唯一（一券一会话）；`club_voucher_orders.used_session_id` 由普通索引升级为唯一（一券只能绑一次）；会话履约行 → 券单冻结行 `Restrict` 且 `(session_id, voucher_order_space_line_id)` 唯一（同一冻结行一次出库）；技师分配 `(package_item_id, technician_id)` 唯一；开台幂等 `(store_id, idempotency_key)` 唯一。**复核补充**：模板行原来仅靠应用层合并保证唯一，现新增 `line_key` 列与 `(version_id, line_key)` 唯一索引，由数据库兜底「同商品/同服务配置同版本仅一行」；并补充关键 CHECK（详见迁移 2）。
5. **删除策略**：商品（`MarketingProduct`）删除沿既有「已售券存在即拒绝硬删，仅可下架」；模板版本随商品级联删除，历史已售券通过 `package_version_id` + 冻结子表保留完整快照；商品库 `Product` 为软删除 + 模板行 FK Restrict（历史引用不会映射到同名新实体）；`CommissionService` 软删除；`SpaceType` 硬删除前新增应用层校验「仍有套餐模板版本或未履约券单引用即拒绝」，DB `Restrict` 兜底；新增表不提供物理删除 API。
6. **查询反推设计**：① 商家列表/详情按 `productId + version` 取当前版本（`(product_id, version)` 唯一）；② C 端商品列表/详情按门店 + `usage/type/isActive/id` 现有复合索引取商品，再批量取最新版本 + 空间行/类型（无逐行 N+1）；③ 读券按 `voucher_code` 唯一 + 门店，开台/详情按券单冻结行 `voucher_order_id + sort_order` 批量读取；④ 会话详情按 `session_id + sort_order` 取履约行，按 `product_id` 对账/汇总（**复核补充** `space_session_package_items(product_id)` 索引）；⑤ 开台重试按 `(store_id, idempotency_key)` 唯一命中回放；⑥ 模板/券单按 `product_id` 追溯（已有索引）；⑦ 对账聚合可直接按 `club_voucher_order_space_package_lines.product_id` / `space_session_package_items.product_id` 汇总，不依赖 JSON 解析。
7. **索引设计**：已建 `idx_marketing_space_package_lines_version_sort`、`..._product`、`..._commission`、`uq_marketing_space_package_types_version_type`、`idx_marketing_space_package_types_space_type`、`idx_club_voucher_order_space_lines_order_sort`、`..._product`、`uq_club_voucher_order_space_types_order_type`、`uq_space_session_package_items_session_line`、`idx_space_session_package_items_session_sort`、`idx_space_session_package_items_product`（新增）、`uq_space_session_package_assignments_item_tech`、`uq_space_session_open_idempotency_store_key`、`idx_space_session_open_idempotency_session`、`uq_club_voucher_orders_used_session_id`、`space_sessions_voucher_order_id_key`；移除被唯一索引覆盖的旧 `club_voucher_orders_used_session_id_idx`，避免重复索引写放大。
8. **分页与排序**：本模块嵌套集合（模板行 ≤50、订单冻结行 ≤50、会话履约行 ≤50、适用类型少）均按 `(sort_order, id)` 稳定排序、一次读取，不分页；商品/券单/会话列表沿用既有 cursor/offset + `(createdAt DESC, id DESC)` 稳定排序口径，未引入新分页协议；幂等回放为唯一键点查。
9. **冗余控制**：快照字段均为**有意冗余**并明确写入来源与不刷新责任边界——模板行名称/单位/售价/成本来自门店 `Product`（服务来自商家配置 + `CommissionService` 名称），只写一次不刷新；券单冻结列/行在购券事务写入，之后不随模板变；会话的 `packagePaidAmountFen/packageCostFen/packageSpacePolicy/...` 在开台时从券单快照复制，此后只读；`SpaceSessionPackageItem` 从券单冻结行复制，结账/报表只读快照，不反查现售模板。`line_key` 为规范化派生键，写入时由后端生成，不参与展示。
10. **审计字段**：所有新增表含 `createdAt`；不可变快照表（模板行、订单冻结行、会话履约行、人员分配）不设 `updatedAt`（无更新路径，避免误导可编辑）；`MarketingProductPackageVersion.createdByStaffId` 记录经办人；券单沿用 `usedByStaffId/Name/Role`、`verifyAt`、`usedAt`、`usedStoreId`；会话沿用 `openOperatorStaffId/NameSnapshot`；幂等表含 `createdAt/updatedAt` 与结果快照。未补齐项：没有对开台请求入参做全量 JSON 留痕（仅 `request_hash` + 结果快照），如后续需要法务级审计可扩展字段。
11. **历史兼容**：迁移全部为**增量**（新增表 + 新增 nullable 列 + 新索引），无回填、无改既有列、无改既有唯一约束语义（`used_session_id` 由索引升级唯一，历史 NULL/单值不冲突）；历史 `space` 商品（`packageVersion=0`）与历史券（新列为 NULL）保持普通券链路；回滚策略：先执行 `SPACE_PACKAGE_ENABLED=false` 关闭新建/上架/购券（已实现读取开关，仅拦新售），保留查询/开台/结账/退款；数据库表与列不随回滚删除（迁移回滚 SQL 仅在新售停止、已售券全部结清/退款后按依赖逆序 DROP，非自动执行）。未建自动 down 脚本，仅文档化回滚顺序。
12. **事务与幂等**：模板保存单事务写商品 + 不可变版本 + 子行，`packageVersionBase` 条件更新防并发覆盖；商品库存更新沿用 `stockBase` 条件；购券沿用既有意图表/幂等键 + `MarketingProduct.stock` 原子预占 + 积分预占；开台规划单事务：空间行锁 → 二次校验 → 券单行锁与 `statement_timestamp()` 最终绑定（影响行数必须为 1）→ 会话/履约行/技师分配 → 严格库存扣减（聚合 + 按 `product_id` 升序行锁）→ 幂等结果落库；`SpaceSessionOpenIdempotency` 唯一键兜底并发同键，同键异参用 `request_hash` 拒绝；数据库唯一约束兜底一券一会话、同一冻结行一次出库、一人一服务行一条分配。
13. **扩展性**：所有新表带 `storeId`（模板经版本/商品关联到门店，订单/会话直接带门店），支持多门店与同门店多版本；`kind`/`spacePolicy` 字符串 + 白名单为后续规则（如更多内容类型、更多空间计费组合）留扩展位；服务行不依赖独立服务商品系统，后续接入可售服务目录时可由快照结构平滑替换来源；`commissionServiceId` 可空且不是计价来源，支持「无提成也可履约」；未写死行业/空间名称分支。
14. **缓存协同**：空间套餐快照只作为数据库事实源，不新增缓存表；计划在 S05/S07/S10 按既有失效机制处理：模板/上下架/版本变化失效商品与 C 端商品缓存（`clubProductCache`、营销商品缓存）、购券支付/退款失效券单缓存与库存、开台/结账/换台失效空间看板与会话缓存（`invalidateSpacesReadCaches`）；已售权益读取一律以券单冻结快照为准，缓存失效失败仅降级性能、不影响权益正确性。具体缓存失效点将在对应步骤实现并验证，本步未改动缓存代码。

**复核后落库修正（迁移 `20261220110000_space_package_checklist_constraints`）**

- 新增 `marketing_product_space_package_lines.line_key` + `uq_marketing_space_package_lines_version_key`，同步 validator 生成 `goods:{productId}` / `service:{sha256}` 键、mapper/service 写入；
- 新增模板行/版本/券单行/券单 CHECK 约束（类型合法、数量/金额正数且与乘积一致、goods 必须有商品且 service 不得有商品、`space_policy` 合法且与含时/费率字段一致）；
- 新增 `idx_space_session_package_items_product` 索引。
- 验证：`prisma validate` 通过；`prisma migrate deploy` 成功应用 `20261220110000_space_package_checklist_constraints`；`prisma generate` 成功；`prisma migrate diff` 对新对象无残留差异；`pnpm exec tsc --noEmit` 通过；`marketing-space-package.validator.spec.ts` 7 项通过。
- 本轮停止点：补齐数据库设计检查清单与 schema 修正后停止，未开始 S05 代码实现；下一步从 S05（C 端商品查询与购券冻结快照）开始，且每个步骤完成后停下记录。

### S04 记录

- 时间：2026-12-20
- 步骤：S04 purelyProfit 营销商品新增/编辑/列表的空间套餐配置（类型切换、空间规则、预览、请求序列化与回填）。
- 三仓变更（本步仅 purelyProfit，分支 `feat/group-buy-package`）：
  - 新增：`src/pages/main/marketing/marketingProducts/marketingSpacePackage.types.ts`
  - 新增：`src/pages/main/marketing/services/marketingRepository.dto.spacePackage.ts`、`marketingRepository.api.spacePackage.ts`、`__tests__/marketingRepository.spacePackage.test.ts`
  - 新增：`src/pages/main/marketing/shared/marketingProductSpacePackageCheck.ts`、`__tests__/marketingProductSpacePackageCheck.test.ts`
  - 新增：`src/pages/main/marketing/shared/components/MarketingSpacePackageEditor/`（`MarketingSpacePackageEditor.tsx`/`.types.ts`/`.module.less`、`MarketingSpacePackagePolicyFields.tsx`、`MarketingSpacePackagePreview.tsx`、`MarketingSpacePackageGoodsPicker.tsx`、`MarketingSpacePackageServiceForm.tsx`、`hooks/useSpacePackageOptions.ts`、`hooks/useSpacePackageQuote.ts`、`spacePackageEditor.utils.ts` 及 2 个测试）
  - 新增：`src/pages/main/marketing/marketingProducts/components/EditMarketingProductModal/hooks/useEditMarketingProductModalForm.spacePackage.ts`、`editMarketingProductForm.helpers.ts`
  - 修改：`marketingProduct.types.ts`（`packageKind`/`spacePackage`/`productMode`/`spacePackage` 载荷、响应模型）、`marketingRepository.dto.product.ts`（响应映射 `packageKind`+`spacePackage`、创建/更新请求字段）、`marketingRepository.dto.ts`、`marketingRepository.api.ts`、`marketingRepository.api.write.product.ts`（套餐模式不提交隐藏计费/时长字段；更新仅在传入 `spacePackage` 时提交）、`marketingProductEntry/components/MarketingProductFormFields/MarketingProductFormFields.tsx` 与 `hooks/useMarketingProductForm.ts`（非餐饮「团购券/团购套餐」模式切换、默认团购券、提交校验、重置恢复默认；套餐模式隐藏时长/单位并把库存标为「套餐可售份数」）、`EditMarketingProductModal.tsx`、`EditMarketingProductForm.tsx`、`useEditMarketingProductModalForm.ts`（回填/冲突不变、普通券与套餐不可原地互转、快照缺失提示、仅变更提交 `spacePackage` + `packageVersionBase`）、`ProductCardSummary.tsx`（列表区分「团购券/团购套餐」标签）
  - 更新既有测试：`MarketingProductFormFields.test.tsx`、`EditMarketingProductForm.test.tsx`、`EditMarketingProductModal.test.tsx`、`useEditMarketingProductModalForm.test.ts`（按新选项与新增 props/回填行为对齐，并补空间套餐回显/提交用例）
- 实现要点：
  - 非餐饮商品类型位置提供「团购券 / 团购套餐」（默认团购券，底层仍 `type=voucher`）；普通券保留原开台计费配置与时长字段；餐饮固定套餐、菜单、规格、手工录单链路未动。
  - 空间套餐编辑器：`＋添加商品`（本店商品库搜索/分类/单位/售价/可用库存提示/数量，购券不锁实物提示）、`＋添加服务`（名称、单位、每份次数、参考单价、可选单次分钟、可选关联提成服务）、修改/删除/同配置合并（数量上限 999、行数上限 50）、后端报价合计与空间参考原价展示、空间费用（本次不收费含「向顾客展示为免空间费」开关，落库区分 `no_fee`/`waived`；含 N 分钟超时另计；空间费另计）、适用空间类型多选（不选=全部，展示各类型空间数，无可用空间显示引导）、使用说明、顾客端内容与现场计费规则预览。
  - 权限沿用 `marketing:manage` / `marketing:view` 路由与页面既有访问控制，未新增越权入口；不改后端字段契约（仅按 S03 已实现接口对接）。
- 命令/证据：
  - `pnpm exec vitest run`（营销入口 + 营销商品 + 共享模块 + 相关仓储测试）→ 23 files / 160 tests passed；新增空间套餐 3 个单测文件 16 tests passed；编辑器组件测试 4 tests passed；编辑 hook 测试 22 tests passed。
  - `pnpm typecheck` 通过；`pnpm build` 构建成功（`✓ built in 58.24s`，仅有现有 chunk 体积提示）。
  - `node scripts/check-f0rest-rules.mjs <改动文件>` 全部 Exit 0（含拆分后的 `useEditMarketingProductModalForm.ts` 388 行内）；`git diff --check` 无输出。
- 结果：通过（新增/编辑/列表标签/类型切换/空间规则/预览/请求序列化与回填已实现并有自动化测试；未做浏览器人工验收，留待 S11）。
- 阻塞/说明：空间套餐可选项与只读报价依赖 S03 已实现的 server 接口；当前商品选择器以文字展示单位/价格/库存（未渲染商品缩略图）；编辑端防止普通券/套餐互转已通过单选项限制，后端亦有兜底拒绝。
- 下一步：S05 server 购券链路（商品查询/上下文/冻结快照/支付/库存预检/退款），完成后停下记录。

### S05 记录

- 时间：2026-12-20
- 步骤：S05 server 商品查询、购券取价/创建、订单快照、支付、库存预检、退款与状态映射（仅 server 仓 `feat/group-buy-package`）。
- 变更文件：
  - 新增：`src/purely-club/shared/club-space-package.utils.ts`（空间规则展示文案、每单最大可购份数）
  - 新增：`src/purely-club/voucher-orders/club-voucher-order-space-package.helper.ts`（空间套餐版本读取、限购校验、参考原价/成本口径、订单冻结行/适用类型构造、订单 `packageKind` 派生）
  - 新增：`src/purely-club/voucher-orders/club-voucher-order-space-package-feasibility.helper.ts`（购券前只读可履约预检：商品启停/删除/归属/库存缺口、适用空间类型与可用空间）
  - 新增：`src/purely-club/voucher-orders/club-voucher-order-space-package.mapper.ts`（订单详情冻结空间套餐 → DTO，拒绝缺失快照）
  - 新增：`src/purely-club/voucher-orders/club-voucher-order-pricing-basis.helper.ts`（餐饮/空间套餐定价依据快照构建）
  - 新增测试：`club-voucher-order-space-package.helper.spec.ts`、`club-voucher-order-space-package-feasibility.helper.spec.ts`
  - 修改：`club-voucher-order-context.service.ts`（`packageKind`/`packageVersionId`/`spacePackageSnapshot`；餐饮门店保持原链路，非餐饮按 `packageVersion>0` 读取空间套餐版本，缺失报错；总开关关闭拦新售；`assertSpacePackageOrderable` 限购+可履约预检）、`club-voucher-order-draft.service.ts`（空间套餐先校验后算价、`quoteVersion`/定价依据快照绑定空间版本）、`club-voucher-order-payment.helper.ts`（建单冻结 `usage=space`、空间规则/明细/适用类型/整单成本/有效期/定价依据；不写餐饮 `packageItems`）、`club-voucher-order-payment.service.ts`（传入空间套餐快照）、`club-voucher-orders.service.ts`（预览前校验限购与可履约、报价凭证绑定版本、响应 `packageKind`）
  - 修改：`club-voucher-order-query.service.ts`（列表/详情查询白名单补齐冻结空间字段与子表，不查成本/提成）、`club-voucher-order-query.helper.ts`（列表/详情返回 `packageKind`；详情返回冻结 `spacePackage`、`usedSessionId`；状态文案：空间自核销待开台「已核销，待商家开台」、已绑会话「已开台使用」、餐饮「已核销，待商家录单」）、`dto/club-voucher-order-response.dto.ts`（预览 `packageKind`；订单条目 `packageKind`；详情 `spacePackage`/`usedSessionId`）、`club-voucher-orders.constants.ts`、`club-voucher-orders.errors.ts`（新增 `RULE_PACKAGE_NOT_FEASIBLE` / `RULE_PACKAGE_PURCHASE_LIMIT` 与总开关关闭文案）
  - 修改：`src/purely-club/products/club-products.types.ts`、`dto/club-product.dto.ts`、`club-products.errors.ts`、`club-product-view.service.ts`、新增 `club-product-space-package.mapper.ts`（C 端商品列表/详情返回 `packageKind` 与 `spacePackage`：规则文案、明细、适用类型、每份参考原价、最大可购份数、整券限制；空间套餐版本缺失报错不退化普通券；不返回成本/提成）
  - 测试更新：`club-voucher-order-context.service.spec.ts`、`club-voucher-order-draft.service.spec.ts`、`club-voucher-order-payment.service.spec.ts`、`club-voucher-order-query.service.spec.ts`、`club-voucher-order-settlement.service.spec.ts`、`club-product-view.service.spec.ts`
- 口径与行为：
  - 空间套餐购券只检查可履约性，不预占 `Product.stock`；`MarketingProduct.stock` 券份数仍沿用原建单原子预占/落账消费/未支付释放/退款回补。实物缺货在预览/建单返回 `CLUB_VOUCHER_RULE_STOCK_NOT_ENOUGH` 并说明原因；其他不可履约返回 `CLUB_VOUCHER_RULE_PACKAGE_NOT_FEASIBLE`。`waived`/`included_minutes` 每单限购 1 份、每行展开总量 ≤ 999，违者返回 `CLUB_VOUCHER_RULE_PACKAGE_PURCHASE_LIMIT`。
  - 订单快照冻结 `packageVersionId/packageVersion/validDaysSnapshot/spacePolicy/spaceIncludedMinutes/spaceHourlyRateFen/spaceReferencePriceFen/spacePackageCostFen/spaceUsageNotes` 及 `club_voucher_order_space_package_lines`/`..._space_types`；`spacePackageCostFen` 为整单成本：`MarketingProduct.costPrice` 优先，否则实物行 `unitCostFen × quantityPerPack` 汇总后 × 购买份数，实物行缺成本返回 null（纯服务未配置按 0）。
  - 支付落账按订单冻结 `validDaysSnapshot` 起算有效期，只消费券份数预留，不触碰实物库存；退款沿用既有资格/占位/幂等/回补：已绑 `usedSessionId`、已核销餐饮非自核销、过期、退款中、已退款均拒绝，未绑定退券只回补券份数、不回补从未扣过的实物。
  - 状态与详情：`packageKind` 由权威字段派生（`scan_ordering`→`catering_fixed`，`space` 且存在套餐版本→`space_fixed`，其余 `none`）；空间套餐快照缺失时详情/商品查询/购券均报错，不静默按普通券；C 端不返回成本、提成、`commissionServiceId` 与内部备注。
- 命令/证据：
  - `pnpm typecheck` → 通过。
  - `pnpm test --runInBand --testPathPatterns="purely-club/(products|voucher-orders)"` → 24 suites / 221 tests passed（基线 22 suites / 187 tests，新增 2 suites / 34 tests 并更新既有断言）。
  - `pnpm build` → 通过（`Found 0 issues`，swc 编译成功）。
  - 对本次 28 个改动/新增文件执行 Prettier → 全部成功；ESLint（定向文件）→ 0 error；`node scripts/check-f0rest-rules.mjs <文件>`（17 个源码文件）→ 全部 Exit 0；`git diff --check` → 无输出。
- 结果：通过（S05 服务端商品查询/购券取价与创建/订单冻结快照/支付/库存预检与券库存/退款兼容/状态映射已实现并通过单元测试、类型检查与构建；未做真实微信支付、真实并发数据库与端到端联调，留待 S11 按隔离 PostgreSQL 验证）。
- 阻塞：无。
- 下一步：S06 purelyClub 展示、购买、券单详情、自核销状态、退款和实时刷新（使用 S05 返回的 `packageKind`/`spacePackage`/状态文案与冻结字段）。

### S06 记录

- 时间：2026-12-20
- 步骤：S06 purelyClub 展示、购买、券单详情、自核销状态、退款和实时刷新（仅 purelyClub 仓 `feat/group-buy-package`；server / purelyProfit 本步未改代码，沿用 S05 已交付接口字段）。
- 变更文件（purelyClub）：
  - 新增：`src/services/productService.mapper.ts`（商品接口空间套餐 `spacePackage` 分→元映射、`packageKind` 归一化与旧响应权威字段兜底）
  - 新增：`src/services/voucherOrderSpacePackage.types.ts`（订单空间套餐展示/原始类型拆分）
  - 新增：`src/utils/spacePackage.utils.ts`（每份数量/展开总量/服务时长/适用空间文案格式化）
  - 新增：`src/pages/serviceDetailPkg/serviceDetail/components/SpacePackageDetailCard/`（空间套餐详情卡：空间费用规则高亮、含时/费率/空间参考原价、每份商品/服务数量、参考时长、适用空间、有效期限、整券与限购限制、使用说明；不出现「菜品」「待录单」）
  - 新增：`src/pages/ordersPkg/orderDetail/components/OrderSpacePackageCard/`（订单详情冻结空间套餐卡：规则、冻结明细与展开总量、适用空间、有效期、使用限制与说明）
  - 新增：`src/pages/ordersPkg/orderDetail/orderDetail.utils.ts`（详情套餐类型归一化、券码提示文案）
  - 修改：`src/types/service.ts`（`ServicePackageKind`/`ServiceSpacePackage` 领域类型）
  - 修改：`src/services/productService.ts`、`src/services/homeService.ts`、`src/services/index.ts`（商品列表/详情/bootstrap/首页聚合统一经 mapper 转换空间套餐金额）
  - 修改：`src/services/voucherOrderService.types.ts`、`src/services/voucherOrderService.mapper.ts`（`packageKind`/`usedSessionId`/`spacePackage` 映射）
  - 修改：`src/components/ServiceProductCard/ServiceProductCard.tsx` + `.module.less`（团购套餐标识与普通券区分）
  - 修改：`src/pages/serviceDetailPkg/serviceDetail/components/ProductPackageCard/ProductPackageCard.tsx`（按 `packageKind` 分流空间套餐/餐饮套餐，缺失空间快照展示不可用提示不静默降级）、`ProductSpecTags.tsx`（团购套餐标签）、`ServiceDetailContent.tsx`（餐饮判定优先 `packageKind`）
  - 修改：`src/pages/serviceDetailPkg/serviceDetail/hooks/useServiceDetailPreview.ts`、`useServiceDetailPurchase.ts`、`serviceDetail.utils.ts`、`serviceDetail.constants.ts`（空间套餐可购数量取库存与 `maxPurchaseQuantity` 最小值，选择器与提交前双拦截）
  - 修改：`src/pages/ordersPkg/orderDetail/index.tsx`、`index.config.ts`、`components/OrderDetailHero/OrderDetailHero.tsx`、`OrderInfoCard/OrderInfoCard.tsx`、`OrderPackageCard/OrderPackageCard.tsx`、`OrderProductCard/OrderProductCard.tsx` + `.module.less`（自核销待开台/已开台使用状态与提示、`usedSessionId` 绑定展示「已开台使用」与开台时间、套餐信号按 `packageKind` 展示、支付后空间套餐到店开台指引、下拉手动刷新与页面回前台回源）
  - 修改：`src/pages/orders/index.tsx`、`components/VoucherOrderCard/VoucherOrderCard.tsx` + `.module.less`（页面回前台静默回源；列表卡片展示团购套餐标识）
  - 修改：`src/pages/home/perf.utils.ts`（首页商品比较器纳入 `packageKind`/`spacePackage`，模板改版后卡片引用刷新）
  - 测试新增/更新：`src/services/__tests__/productService.mapper.test.ts`、`voucherOrderService.mapper.test.ts`、`ServiceProductCard.test.tsx`、`SpacePackageDetailCard.test.tsx`、`ProductSpecTags.test.tsx`、`ServiceDetailContent.test.tsx`、`serviceDetail.utils.test.ts`、`OrderDetailPage.test.tsx`、`src/__tests__/setup.ts`（补 Taro 下拉刷新生命周期 mock）
- 行为与口径：
  - 商品列表/详情/bootstrap 展示 `packageKind` 与 `spacePackage`；普通券不展示套餐卡，空间套餐展示空间费用规则、每份内容与展开口径、适用空间、有效期及整券限制；空间快照缺失给出不可用提示，不静默退化为普通券。
  - 购买仍走既有团购券 preview/create/pay/轮询/同键恢复链路（不误分流服务订单/扫码点餐）；前端数量上限对齐服务端限购与库存，报价版本不一致继续走既有刷新重新确认。
  - 订单详情展示购券冻结 `spacePackage` 与展开总量；`pending` 待使用展示券码到店核销开台指引；`used + verifyAt + 未绑会话/扫码单` 显示「已核销，待商家开台」且券码不划线、无核销/退款按钮；`usedSessionId` 绑定后显示「已开台使用」并划线只读；退款中/过期/已退款/已履约均禁用操作。
  - 实时/回源：保持既有 socket 订阅（含同状态 `used` 再次事件刷新）、断线重连回源、请求序号丢弃旧响应；订单详情新增页面回前台与下拉手动强刷，订单列表页面回前台静默刷新；账号切换缓存清理沿用既有 `registerAccountScopedCacheReset`。

- 命令/证据（purelyClub 仓）：
  - `npx tsc --noEmit`（等价 `pnpm exec tsc --noEmit`）→ 通过。
  - 定向 `pnpm exec vitest run`（映射/商品卡/空间套餐卡/详情/订单详情/utils/useServiceDetailPage/purchase/perf 共 11 文件）→ 11 files / 240 tests passed。
  - `pnpm test`（全量）→ 215 files / 3016 tests passed；2 files / 3 tests failed，均为基线既有失败且本步未改相关文件：`src/custom-tab-bar/__tests__/sync.test.ts`（2 条文案契约：期望中间项固定「团购」）与 `src/pages/orders/__tests__/OrdersPage.test.tsx`（1 条标题期望「我的团购」而基线 `orders/index.tsx` 非餐饮返回「我的订单」）。已确认 HEAD 同样存在此差异。
  - `pnpm build:weapp` → 成功（vite built 23.74s）。
  - `node scripts/check-f0rest-rules.mjs <文件>`（本步 38 个改动/新增 ts/tsx 文件）→ 全部 Exit 0。
  - `pnpm exec eslint`（本步 38 个改动/新增 ts/tsx 文件）→ 0 error。
  - `git diff --check` → 无输出。
  - `pnpm exec stylelint <changed less>` → 受项目既有 stylelint 标准 CSS 配置无法解析 Less 行首 `//` 注释（CssSyntaxError，基线所有 .module.less 同样报错）阻塞，未改全仓样式配置；样式变量/复用按项目现有令牌编写。
- 结果：通过（S06 范围内商品展示/购买限制/券单详情/自核销状态/退款禁用/实时与回源均在 purelyClub 实现并通过定向单测、类型检查与微信小程序构建；全量基线既有 3 条失败已如实列出）。
- 阻塞：无（基线既有测试差异与 stylelint Less 解析配置问题非 S06 引入，未越界修改）。
- 下一步：S07 实现 server 商家券单、只读查券、开台核销、唯一关联、事务出库、技师分配及幂等。

### S07 记录

- 时间：2026-12-20
- 步骤：S07 server 商家券单、只读查券、开台核销、唯一关联、事务出库、技师分配及幂等（仅 server 仓 `feat/group-buy-package`；本步未改 Prisma schema，沿用 S02 已落库模型/迁移）。
- 变更文件（新增）：
  - `src/purely-profit/operations/spaces/space-session-package.errors.ts`（空间套餐稳定错误码 `SPACE_SESSION_PACKAGE_*` + 中文文案）
  - `src/purely-profit/operations/spaces/space-session-package-policy.shared.ts`（四类空间规则 → 锁定计费：`no_fee/waived→items`，`included_minutes/separately_timed→mixed` + 费率/包含分钟，`autoCheckout=false`）
  - `src/purely-profit/operations/spaces/space-session-package.shared.ts`（冻结明细校验、`openQuoteVersion` 绑定券单版本+目标空间、幂等请求哈希、实物需求聚合、技师分配校验）
  - `src/purely-profit/operations/spaces/space-session-package-order.shared.ts`（券单冻结快照 include/行归一/规则解析）
  - `src/purely-profit/operations/spaces/space-session-package-open-validation.helper.ts`（缺失凭证/幂等升级提示、计费锁定校验、叠加会员卡/预付/倒计时/旧手选提成拒绝、空间类型/容量/分配校验）
  - `src/purely-profit/operations/spaces/space-session-package-open.helper.ts`（按券单 ID/券码识别真实套餐券单、事务内锁券行 + 数据库时钟校验 + 凭证重算、本店在职技师校验与姓名快照）
  - `src/purely-profit/operations/spaces/space-session-package-bind.helper.ts`（最终核销绑定：券行 `FOR UPDATE` → 校验 → `UPDATE ... statement_timestamp()` 判有效期并写 `usedAt/usedStoreId/usedSessionId/usedByStaff*`，影响行数必须为 1）
  - `src/purely-profit/operations/spaces/space-session-package-session.helper.ts`（创建套餐会话 + 只读履约行 + 人员分配；聚合商品后稳定顺序锁行、严格库存服务出库并写关联流水；任一步失败事务回滚）
  - `src/purely-profit/operations/spaces/space-session-open-idempotency.helper.ts`（`(storeId, idempotencyKey)` 查回放/拒绝异参、事务内落结果快照）
  - `src/purely-profit/operations/spaces/space-session-voucher-read-package.helper.ts`（读券冻结回填、空间规则文案、目标空间适用性、商品只读可履约缺口、`openQuoteVersion`）
  - `src/purely-profit/operations/spaces/space-session-open-transaction.helper.ts`（开台事务体抽出：空间行锁/复检/预约履约/普通券分支/套餐分支/幂等落库）
  - `src/purely-profit/operations/voucher-orders/dto/voucher-order-space-package-summary.dto.ts`（商家券单列表空间套餐摘要 DTO）
  - `src/purely-profit/operations/voucher-orders/voucher-order-space-package.summary.ts`（`packageKind` 派生与列表摘要构建）
  - `src/purely-profit/operations/voucher-orders/voucher-order-management.cursor.ts`（列表分页工具抽出，保持 helper ≤400 行）
  - 新增测试：`space-session-package.shared.spec.ts`、`space-session-voucher-read.service.spec.ts`、`space-session-open-package.spec.ts`、`voucher-order-space-package.summary.spec.ts`、`voucher-orders.service.space-package.spec.ts`
- 变更文件（修改）：
  - 读券/开台 DTO 与类型：`spaces/dto/space-session-open.request.dto.ts`（`voucherOrderId/openQuoteVersion/idempotencyKey/packageServiceAssignments`）、`spaces/dto/space-session-voucher.dto.ts`（读券可选 `spaceId`；响应 `packageKind/voucherOrderId/orderNo/spacePackage/openQuoteVersion/applicability/feasibility/billingLocked`）、`spaces/dto/space-session-shared.response.dto.ts`（会话响应 `packageKind/voucherOrderId/package` 与履约行/分配）、`spaces/space-sessions.types.ts`、`spaces/space-sessions.mapper.ts`、`spaces/space-session-payload.shared.ts`、`spaces/space-session-voucher.shared.ts`
  - 读券/开台链路：`spaces/space-session-voucher-read.service.ts`（套餐券仅按券单冻结快照回填；普通券/历史券原逻辑不变）、`spaces/space-session-open.service.ts`（幂等回放前置、套餐请求强校验、事务委托、同键唯一冲突回查回放、提交后广播/失效）、`spaces/space-session-open-create.shared.ts`（`autoCheckout` 兼容可空）、`spaces/space-sessions.controller.ts`（读券透传 `spaceId`）
  - 商家券单：`voucher-orders/dto/voucher-order-management.dto.ts`（列表项 `packageKind/spacePackage`）、`voucher-orders/voucher-order-management.helper.ts`（白名单补冻结字段、`toListItem` 映射摘要、分页工具迁移 re-export）、`voucher-orders/voucher-orders.service.ts`（按页内 `space_fixed` 券单一次批量查明细，避免 N+1）、`voucher-orders/voucher-order-operator.helper.ts`（导出角色判定供套餐核销快照使用）
  - 测试夹具同步：`spaces/space-session-open.service.spec.ts`（补 `clubVoucherOrder`/幂等表 mock）、`voucher-orders/voucher-orders.spec-helpers.ts`（补套餐明细 mock）
- 口径与行为：
  - 读券只读：不写券状态、不预占/扣库存；返回冻结明细、购买份数、已付 `paidAmountFen`、空间规则、锁定计费、可读顾客信息、目标空间适用性（类型/容量）与商品缺口（按 `commission:view` 裁剪关联提成配置，不返回成本）；`openQuoteVersion=spq1_<sha256(storeId:voucherOrderId:packageVersionId:spaceId)>`；套餐快照缺失直接报 `SPACE_SESSION_PACKAGE_RULE_SNAPSHOT_INVALID`，不退化普通券。
  - 开台兼容：`spaces/:spaceId/sessions` 与 `space-sessions` 共用同一服务路径；两个旧字段 `prepaidGrouponCode`/`prepaidVoucherCode` 均按真实券单识别；套餐券缺少 `openQuoteVersion`/`idempotencyKey` 一律返回升级/重新读取提示，不按普通券/手工券放行；普通券与无券开台原链路不变。
  - 套餐开台事务：空间行锁 → 复检/占用 → 预约履约 → 券单行锁 + 数据库时钟校验 + 凭证/适用性/分配重算 → 建会话（锁定 `billingMode/hourlyRate`、`autoCheckout=false`、全部 `prepaid*` 置空、冻结套餐字段）→ 写 `SpaceSessionPackageItem` 与 `SpaceSessionPackageServiceAssignment`（同履约行+技师唯一、行级次数合计 ≤ 购买次数、技师须本店启用未删且 `isTechnician`）→ 商品按 productId 聚合升序加锁、客存冻结/扫码预留可用量校验（不足给出需要/可用缺口）并调用现有严格库存服务出库写流水（`relatedSpaceSessionId=sessionId`、备注含券单号）→ 最终核销 `UPDATE`（条件含状态/门店/用途/`used_session_id`/`used_scan_order_id`/`refund_no`/套餐版本/`verify_at` 自核销证据/`statement_timestamp()` 有效期，影响行数=1，写 `used_at/used_store_id/used_session_id/used_by_staff_*`，保留 `verify_at`）→ 同事务落幂等结果快照；任一步失败整笔回滚。
  - 幂等与唯一：幂等键按门店唯一、同键同参在空间占用/券已用校验前回放原结果（含抢锁失败/唯一键冲突回查），同键异参返回 `SPACE_SESSION_PACKAGE_RULE_IDEMPOTENCY_CONFLICT`；一券一会话由 `space_sessions.voucher_order_id` 唯一 + `club_voucher_orders.used_session_id` 唯一兜底，同一冻结行一次出库由 `(session_id, voucher_order_space_line_id)` 唯一兜底，一空间活跃会话沿用开台分布式锁 + 空间行锁 + 事务内复检。
  - 商家券单列表：`packageKind` 由 `usage+冻结版本` 派生；`space_fixed` 返回 `spacePackage` 摘要（规则/费率/内容行），页面内一次批量查冻结明细；已付/份数/履约状态/`usedSessionId` 沿用既有权威字段。
- 命令/证据：
  - `pnpm exec tsc --noEmit -p tsconfig.json` → 通过。
  - 新增定向测试 `pnpm test --runInBand --testPathPatterns="space-session-package.shared.spec|space-session-voucher-read.service.spec|space-session-open-package.spec|voucher-order-space-package.summary.spec|voucher-orders.service.space-package.spec"` → 5 suites / 28 tests 通过。
  - 回归 `pnpm test --runInBand --testPathPatterns="purely-profit/operations/(spaces|voucher-orders)|purely-profit/marketing/marketing-space-package|purely-club/(products|voucher-orders)"` → 79 suites / 709 tests 通过。
  - `pnpm build` → 通过（`TSC Found 0 issues`，swc 编译成功）。
  - 本次全部改动/新增文件 Prettier 完成；定向 ESLint 0 error；`node scripts/check-f0rest-rules.mjs <本次源码文件>` 全部 Exit 0；`git diff --check` 无输出。
- 结果：通过（S07 服务端商家券单摘要、只读查券、套餐开台核销事务、唯一关联、事务出库与流水、技师分配、幂等回放/异参拒绝已实现并通过定向单测、回归、类型检查与构建；未进行隔离 PostgreSQL 真实并发/回滚端到端验证，按计划留待 S11）。
- 阻塞/风险：无阻塞。已知留待后续步骤：
  - S08 前端对接约定：开台提交 `billingMode` 须与读券返回锁定计费一致（`items` 或 `mixed` + 一致 `hourlyRate`），禁止 `activeCardId/prepaidAmount/prepaidPaymentMethod/countdownMinutes/autoCheckout=true/commissionAssignments`；服务分配用 `packageServiceAssignments[{lineId,technicianId,times}]`，需携带读券返回的 `voucherOrderId`、`openQuoteVersion` 与稳定 `idempotencyKey`。
  - S09/S10：套餐会话的追加/自助下单隔离、换台仍符合适用范围、预览/结账空间费（含时/另计毫秒口径）、已付父行与禁重复抵扣、提成按分配结账一次、护理档案、库存回填/售后边界、续费/自动结账拦截与看板/统计/打印/缓存失效拓展均未在本步实现，按后续步骤推进。
  - 一空间一个活跃会话未新增 DB 部分唯一索引（避免历史脏数据阻塞迁移），当前由开台分布式锁 + `spaces` 行锁 + 事务内 active 复检保证；若 S11 隔离库验证发现并发破口再补约束迁移。
- 下一步：S08 purelyProfit 券单去核销、开台弹窗、清除/回填、二次确认、异常恢复。

### S08 记录

- 时间：2026-12-20
- 步骤：S08 purelyProfit 券单去核销、开台弹窗、清除/回填、二次确认、异常恢复（只改 `purelyProfit`，并同步本执行文档；未改 server DTO/字段/接口，全部沿用 S07 契约；`purelyClub` 未动）。
- 三仓路径 / 分支 / HEAD：
  - server（本执行文档所在）：`/Users/f0rest/Mac/project/React/purelyprofit-server`，`feat/group-buy-package`，`679480a7`（本步仅改 `docs/non-catering-space-package.md`）
  - purelyProfit：`/Users/f0rest/Mac/project/React/purelyProfit`，`feat/group-buy-package`，`f4e2d4d0`（保留 S04 未提交改动，未回退/覆盖；本步新增/修改文件见下）
  - purelyClub：`/Users/f0rest/Mac/project/React/purelyClub`，`feat/group-buy-package`，`0fcc2a7`（本步未改）
- purelyProfit 变更文件（新增）：
  - `src/pages/main/operations/spaceManagement/spaceManagement.voucher-read.types.ts`（读券领域结果：套餐冻结快照/问题项/适用性/可履约/凭证）
  - `src/pages/main/operations/spaceManagement/spaceManagement.voucher-read.mapper.ts`（读券响应 DTO → 领域结果映射：分→元展示、套餐字段守卫、问题项过滤）
  - `src/pages/main/operations/spaceManagement/spaceManagement.open-session-package.normalizer.ts`（套餐开台扩展字段归一化：`voucherOrderId/openQuoteVersion/idempotencyKey/packageServiceAssignments`，同项目同技师去重校验）
  - `src/pages/main/operations/spaceManagement/components/OpenSessionModal/openSession.package.types.ts`（套餐服务分配草稿、确认摘要类型）
  - `src/pages/main/operations/spaceManagement/components/OpenSessionModal/openSession.package.helpers.ts`（服务行提取、分配增删/次数钳制/重复校验、阻断原因、确认摘要、分配展示文案）
  - `src/pages/main/operations/spaceManagement/components/OpenSessionModal/components/PackageVoucherCard/PackageVoucherCard.tsx + .module.less`（锁定“团购套餐”卡：内容/权益/适用类型/现场收费/问题/扣库存/清除套餐）
  - `src/pages/main/operations/spaceManagement/components/OpenSessionModal/components/PackageServiceAssignments/PackageServiceAssignments.tsx + .module.less`（按服务行+技师+次数分配，不依赖提成配置，满次数禁用新增）
  - `src/pages/main/operations/spaceManagement/components/OpenSessionModal/components/PackageOpenConfirm/PackageOpenConfirmModal.tsx + .module.less`（二次确认：目标空间、套餐内容/服务、权益、现场收费/超时费率、已付、技师分配、扣库存、整券不可拆）
  - `src/pages/main/operations/spaceManagement/components/OpenSessionModal/OpenSessionForm/hooks/useOpenSessionFormFields.ts`（表单字段收敛 + 读券回填 + 草稿恢复，原 OpenSessionForm 减负）
  - `src/pages/main/operations/spaceManagement/components/OpenSessionModal/OpenSessionForm/hooks/voucherDraftGuard.ts`（草稿快照与“仅恢复未手改字段”纯函数）
  - `src/pages/main/operations/spaceManagement/components/OpenSessionModal/OpenSessionForm/hooks/useOpenSessionPackageView.ts`（套餐视图派生：服务行/阻断/确认摘要/分配文案）
  - `src/pages/main/operations/spaceManagement/components/OpenSessionModal/OpenSessionForm/openSessionSubmit.helpers.ts`（幂等票据复用规则 + 套餐开台 payload 构建，剔除预付款/会员卡/倒计时/旧手选提成）
  - 新增测试：
    - `spaceManagement.voucher-read.mapper.test.ts`
    - `spaceManagement.open-session-package.normalizer.test.ts`
    - `OpenSessionModal/__tests__/openSession.package.helpers.test.ts`
    - `OpenSessionModal/__tests__/useFormValidationAndSubmit.package.test.ts`
    - `OpenSessionModal/OpenSessionForm/hooks/__tests__/voucherDraftGuard.test.ts`
    - `OpenSessionModal/OpenSessionForm/hooks/__tests__/useOpenSessionFormFields.test.ts`
    - `OpenSessionModal/OpenSessionForm/__tests__/openSessionSubmit.helpers.test.ts`
    - `OpenSessionModal/components/PackageVoucherCard/__tests__/PackageVoucherCard.test.tsx`
    - `OpenSessionModal/components/PackageServiceAssignments/__tests__/PackageServiceAssignments.test.tsx`
    - `OpenSessionModal/components/PackageOpenConfirm/__tests__/PackageOpenConfirmModal.test.tsx`
- purelyProfit 变更文件（修改）：
  - 读券/开台契约层：`spaceManagement.dto.voucher.ts`（`spaceId` 请求 + 套餐响应 DTO）、`spaceManagement.dto.session.ts`（套餐开台请求 DTO）、`spaceManagement.session.types.ts`（`OpenSessionPayload` 套餐字段与服务分配提交值）、`spaceManagement.request-normalizers.ts`（透传套餐扩展字段，普通券保持原 payload）、`spaceManagement.write.service.ts`（`readSpaceVoucher` 可带目标 `spaceId` 并委托 mapper；移除重复映射）
  - 开台弹窗：`OpenSessionForm/OpenSessionForm.tsx`（套餐卡替代四宫格/预付款/旧手选提成；清除、确认文案/禁用、二次确认、切店/改码/换会员/清空恢复）、`useVoucherRead.ts`（读券带 `spaceId`、套餐补丁不写预付款、读取失败/改码解除 loading、`clear`）、`useFormValidationAndSubmit.ts`（套餐二次确认门禁、幂等键复用、分配校验、网络/超时重试提示）、`useCommissionOptions.ts`（无提成服务时仍返回本店有效技师选项）
  - 商家券单：`voucherOrders/types.ts`（`packageKind/spacePackage` 摘要类型）、`voucherOrders.service.api.ts`（映射摘要并剔除成本）、`VoucherOrderCard.tsx + .module.less + voucherOrderCard.utils.ts`（套餐标签/内容摘要/规则说明/关联会话 `#usedSessionId`）、相关测试夹具
- 口径与行为：
  - 读券：`readSpaceVoucher(storeId, code, spaceId)` 携带目标空间；仅 packageKind=space_fixed 才解析/使用套餐字段；套餐快照缺失、适用性不通过、可履约检查缺货均给出阻断原因（客户端只展示后端文案/缺口，不做业务金额计算）。
  - 开台弹窗：未输券码仍显示“确认开台”；有券码未读/读取中/失败/套餐不适用/缺货时确认按钮禁用（读取中按钮与确认区文案显示“读取中…”）；成功读空间套餐后原计费区替换为锁定套餐卡，隐藏原计费四宫格、倒计时/自动结账、可编辑预付款与旧提成分配；仅套餐读成功显示“确认核销并开台”。
  - 首次点击只生成提交 payload（含 `voucherOrderId/openQuoteVersion/idempotencyKey/锁定计费/服务分配`，剔除 `prepaid*`、`activeCardId`、`countdown*`、`autoCheckout`、`commissionAssignments`）并打开二次确认；取消不调用接口；确认后才 POST 开台。
  - 幂等与异常恢复：以内容指纹绑定 `OpenSessionTicket`，同内容重试复用同一 `idempotencyKey`，改参后换新键；网络/超时失败 Toast 提示可直接重试且会复用幂等键；成功后清空票据。二次确认取消保留表单与票据；读取/提交中防重复点击（`inFlightRef`）。
  - 改码/清码/读取失败/切店/换手机号/重新识别会员/切换凭证/关闭弹窗均作废旧券结果与在途读取（token 递增并解除 loading）；读券回填前捕获草稿，失效时仅恢复读券写入且未被用户手改的字段，保留手填新值；回收套餐服务分配并清理由券引入的会员/凭证（手机号恢复时回调清会员与已选卡），禁止上一会员卡/余额带到下一顾客；无效券在有码未读/失败时不能静默普通开台。
  - 套餐服务分配：按服务行展示购买次数/已分配次数，可添加本店有效技师并分配次数；同项目同技师不可重复、同项目合计不超过购买次数；未配置提成服务也显示/可选技师（选项端点返回技师即保留），不分配技师也可正常履约。
  - 商家券单卡片：展示“团购套餐”标签、冻结内容摘要行（服务含参考分钟）、空间规则/费用说明、份数、实付、状态徽标、关联会话 `#usedSessionId`；非空间套餐/餐饮保持原展示；“去核销”仍沿用原复制券码 + 跳转空间管理/餐饮手工录单，进入页面/复制/商家确认不触发核销。
- 命令/证据：
  - 新增/定向测试：`pnpm exec vitest run <17 个 S08 相关测试文件>` → 17 suites / 117 tests 通过。
  - 范围回归：`pnpm exec vitest run src/pages/main/operations/spaceManagement src/pages/main/operations/voucherOrders` → 68 suites / 1005 tests 通过（该次在最终抽离 `useOpenSessionPackageView` 前执行；抽离为纯渲染期派生，抽离后已重跑 17 个 S08 定向文件并绿）。
  - `pnpm typecheck` → 通过；`pnpm build` → 通过（vite build 成功，仅存量 chunk >500kB 提醒）。
  - 本次改动/新增 TS/TSX 文件定向 `pnpm exec eslint <files>` → 0 error；`node scripts/check-f0rest-rules.mjs <绝对路径>` 全部 Exit 0；`git diff --check` 无输出。
  - 说明：purelyProfit 未安装 prettier（`pnpm exec prettier` 不存在），本步按项目现有风格手写并完成 ESLint/规则校验，未做全仓自动修复。
- 结果：通过（S08 空间套餐只读回填/锁定弹窗/服务分配/清除与草稿恢复/二次确认/幂等重试与失败提示/商家券单摘要展示已实现并通过定向单测、组件测试、范围回归、类型检查与构建；未做真实浏览器点选 E2E 与真实后端联调，留待 S11）。
- 阻塞/风险：无阻塞。已知留待后续/风险：
  - 真实浏览器/窄屏交互与真实后端接口联调未在本步执行（S11），当前验证基于 vitest/jsdom 与构建；联调时重点核对 `readSpaceVoucher` 的 `spaceId` 入参、套餐 open 响应字段（`packageKind/voucherOrderId/package`）与后端实际返回一致。
  - 套餐会话的追加/自助下单隔离、换台/预览/结账/销售/打印/护理档案展示与“使用中的空间卡片显示套餐标识/已含剩余超时”等属于 S09/S10，未在本步实现；本步仅前端开台弹窗与券单页。
  - 无券/普通券开台 payload 未加 `idempotencyKey`（仅套餐启用幂等票据），普通券链路保持 S07 原行为；若后续希望普通开台也幂等，可复用同一票据策略但会改变既有请求体，需确认。
  - 依赖 `refreshOpenSessionCommissionOptions` 返回技师列表；若该接口对某些门店权限/配置不返回技师，套餐服务分配会显示暂无技师但仍可无分配履约。
- 下一步：S09 贯通服务端会话读写、加单/自助下单、换台、预览、结账、提成、库存回填和售后边界（并补两端有配套消费）。

### S09 记录

- 时间：2026-12-20
- 步骤：S09 贯通服务端会话读写、加单/自助下单、换台、预览、结账、提成、库存回填和售后边界（仅改 `purelyprofit-server` 仓 `feat/group-buy-package`；本步未改 Prisma schema/迁移，未改 `purelyProfit`/`purelyClub`）。
- 变更文件（新增）：
  - `src/purely-profit/operations/spaces/space-session-package-settlement.shared.ts`（套餐结算纯逻辑：空间费毫秒口径 `calcSpacePackageFeeFen`、套餐消费父行/已付行/空间费行构建、套餐结账互斥校验 `assertSpacePackageCheckoutPayload`）
  - `src/purely-profit/operations/spaces/space-session-settlement-core.shared.ts`（从 `space-session-settlement.shared.ts` 拆出的结算核心与费用模式解析：套餐固定 timed、忽略一口价、跳过旧续费/预付/券面通用抵扣）
  - `src/purely-profit/operations/spaces/space-session-package-include.shared.ts`（套餐履约行 + 技师分配统一 include）
  - `src/purely-profit/operations/spaces/space-session-package-transfer.shared.ts`（套餐换台适用空间类型快照校验）
  - 新增测试：`space-session-package-settlement.shared.spec.ts`、`space-session-settlement-commission.shared.spec.ts`、`space-session-settlement-package.service.spec.ts`
- 变更文件（修改）：
  - 结算/系统行口径：`commerce/commerce.sales-item.utils.ts`、`commerce/commerce.utils.ts`（新增 `SYS_PACKAGE_CONSUMPTION` 消费父行后缀/分类、`PACKAGE_PAID_PRODUCT_NAME='团购套餐已付'`、`SPACE_FEE_NAME_RE`；读取侧抵扣/不计件数/净额识别纳入套餐已付、套餐父行与空间费行）、`dashboard/profit-detail/profit-detail.query.ts`（上期对比 SQL 抵扣行排除补「团购套餐已付」）
  - 会话结算：`spaces/space-session-settlement-system-item.shared.ts`、`space-session-settlement.shared.ts`、`space-session-settlement-core.shared.ts`、`space-session-settlement.service.ts`、`space-sessions.types.ts`（`packageConsumption` 字段）、`space-session-settlement-commission.shared.ts`、`spaces/__tests__/space-session-settlement.shared.spec.ts`
  - 会话读写/加单/换台/续费/预览/结账：`spaces/space-sessions.query.ts`、`space-sessions.mapper.ts`、`space-session-write.service.ts`、`space-session-items.shared.ts`、`space-session-settlement-order.shared.ts`、`space-session-transfer.service.ts`、`space-session-renew.service.ts`、`space-session-live-preview.shared.ts`、`space-session-preview.service.ts`、`space-session-checkout.service.ts`、`dto/space-session-preview.response.dto.ts`、`dto/space-session-checkout.response.dto.ts`、`dto/space-session-shared.response.dto.ts`、`space-care-record-snapshot.shared.ts`、`space-session-package.errors.ts`（新增 conflict 构造）、`space-session.spec-helpers.ts`
  - 提成口径：`operations/commission/commission.types.ts`、`commission.utils.ts`（`serviceQuantities` 可选字段沿用聚合次数）
  - 销售/售后边界：`operations/sales-record/sales-record-item-preparation.service.ts`（`preserveCallerPrices` 时手动/系统行保留调用方利润，保证套餐父行「已付-成本」口径）、`sales-record-write.service.ts`（禁止删除已履约套餐销售单）、`sales-record-refund.service.ts`（禁止对已履约套餐销售单整单退款）
  - 券核销：`purely-club/voucher-orders/club-voucher-order-verify.service.ts`（已绑定会话/扫码单的 used 券再次核销直接拒绝；最终 UPDATE 补 `used_session_id IS NULL`）
  - 既有测试夹具修复：`marketing/marketing.service.test-setup.ts` 补齐 S03 新增的 `MarketingSpacePackageService`/`MarketingProductsSpaceService` mock provider（修复 7 个既有营销测试夹具失败，非 S09 业务改动）
  - 测试更新/新增：`space-session-preview.service.spec.ts`、`space-session-checkout.service.spec.ts`、`space-session-transfer.service.spec.ts`、`space-sessions.mapper.spec.ts`、`space-care-record-snapshot.shared.spec.ts`、`sales-record-write.service.spec.ts`、`sales-record-refund.service.spec.ts`、`sales-record-item-preparation.service.spec.ts`、`club-voucher-order-verify.service.spec.ts`
- 口径与行为：
  - 结算模型：套餐会话固定按会话冻结字段重建结算，不信任前端回填；空间费 `超时毫秒=max(0,结账时刻-开台时刻-包含分钟×60000)`、`收费分钟=ceil(毫秒/60000)`、`空间应收分=ceil(收费分钟×小时费率分/60)`（整数运算、恰好到点 0、不套普通计时最少 1 分钟）；`no_fee/waived` 空间费恒 0；`separately_timed` 包含分钟按 0。
  - 明细行：独立 `SYS_PACKAGE_CONSUMPTION` 父行（套餐名+`（团购套餐）`，金额=券单真实已付含 0 元，利润=已付-整包成本）+ 等额 `SYS_PACKAGE_PAID` 已付抵扣行（已付 0 时不落空行）+ `SYS_PACKAGE_SPACE_FEE` 空间费用行；套餐父行/已付行/空间费均不计真实商品件数，商品/服务子行只作履约明细；`grossRevenue/grossProfit` 计入 `packageConsumption` 一次，`totalAmount` 仅剩未付加购+空间费，`consumptionRevenue` 保持不含套餐已付（与既有券面口径一致），成本只扣整包一次。
  - 会话读写：所有会话读取/加单/换台/结账响应 include 套餐履约行与技师分配；无 `commission:view` 权限时摘要裁掉提成服务关联字段（缓存命中后同样裁剪），不返回成本/提成金额；加单/结账重写保留 `sourceChannel` 且自助下单行按来源订单/行/渠道独立不合并，套餐行所在子表不受加单删除重建影响。
  - 预览：结账预览返回 `packageConsumption`；套餐会话禁止 `timeFeeMode=unit_price`/`countdownFeeMode=fixed`；实时预览对套餐会话绕过分钟桶缓存，按 `Date.now()` 毫秒精确计算，避免整点边界提前 1 分钟计超时；续费预览对套餐返回无效。
  - 结账事务：事务内重读最新套餐冻结字段、复检请求（禁止会员卡/第二张团购券/手工预付/平台券元数据/绑定卡、禁止 `source=auto`、禁止已有续费记录抵扣），储值余额仍可用于剩余应收；`expectedPayable`/锁单按既有逻辑校验；销售单创建后依然通过 `relatedSpaceSessionId` 回填开台套餐出库与追加点单库存流水的 `saleOrderId`，结账不再额外扣库存；销售行准备在可信服务端 `preserveCallerPrices` 下保留父行利润，读取侧（可见行/净额/退款金额）与结算口径一致。
  - 提成：套餐服务行按「履约行 + 技师 + 次数」计算后按「技师 + 服务」聚合（同服务多次累计次数 `serviceQuantities` 与金额，唯一 `serviceIds`，每技师一条提成记录）；已停用/软删提成规则不再计提并告警但不阻断结账，未关联提成/未分配技师可正常结账不生成记录；与普通手选提成互斥不重复计提。
  - 护理档案：套餐会话仅从履约行中 `kind=service` 取真实服务项目、从技师分配取姓名（多技师以「、」连接），不写套餐名、不把酒水/空间费用/台费行当护理项目；纯实物套餐兜底「场地结账」。
  - 换台：保留原有门店/空闲/同类型/脏房/自动结账设置校验，额外按券单冻结的 `spacePackageSpaceTypes` 校验目标空间类型（空=全部），事务内复核；更新只改 `spaceId` 并清预约绑定，起算时间/套餐权益/履约行/库存不变。
  - 续费/自动结账拦截：套餐会话续费接口直接返回 409 稳定错误码，自动结账调度不会被套餐（`autoCheckout=false`/`countdownMinutes=null`）选中，结算事务也对 `source=auto` 拒绝。
  - 售后边界：已绑定空间套餐券单的销售单禁止删除（避免回滚套餐实物出库/抹掉履约事实）与整单退款（本期不提供已履约整券撤销/按行部分退款，提示人工售后）；券单退款/拒单沿用既有资格规则（绑定会话 `usedSessionId` 后不可退），券自核销接口对已绑定会话/扫码单的 used 券不再幂等返回「核销成功」。
- 命令/证据：
  - `pnpm typecheck` → 通过。
  - 新增/定向测试：`space-session-package-settlement.shared.spec`、`space-session-settlement-commission.shared.spec`、`space-session-settlement-package.service.spec`、`space-session-preview.service.spec`、`space-session-transfer.service.spec`、`space-session-checkout.service.spec`、`space-sessions.mapper.spec`、`space-care-record-snapshot.shared.spec`、`__tests__/space-session-settlement.shared.spec`、`sales-record-refund.service.spec`、`sales-record-write.service.spec`、`sales-record-item-preparation.service.spec`、`club-voucher-order-verify.service.spec` 均通过。
  - 范围回归 `pnpm test --runInBand --testPathPatterns="purely-profit/operations/(spaces|sales-record|commission)|purely-club/voucher-orders|purely-club/self-ordering|purely-profit/marketing"` → 134 suites / 1290 tests passed（含营销夹具修复后 8 suites / 58 tests 全绿）。
  - `pnpm build` → 通过（`TSC Found 0 issues`，swc 编译成功）。
  - 本次全部改动文件 Prettier 完成；定向 ESLint 0 error；`node scripts/check-f0rest-rules.mjs <本次源码文件>` 全部 Exit 0；`git diff --check` 无输出。
- 结果：通过（S09 服务端套餐结算核心、会话读写/加单/换台/预览/结账、套餐提成聚合、护理档案、库存流水回填、券核销与销售售后边界已实现并通过定向与范围单测、类型检查、规则检查与构建；未执行真实 PostgreSQL 并发/回滚与 HTTP 端到端联调，按计划留待 S11）。
- 阻塞/风险：无阻塞。已知留待 S10/S11：
  - S10 需处理套餐口径的**收款事件/交班实收/财务现金流拆分**：当前销售单 `grossRevenue` 已计入套餐已付一次，但 `sales-record-payment-events.domain` 与 `sales-record-create-flow` 仍按整单结账方式/毛额生成收款事件与现金流水，尚未把「套餐在线已付」与「现场加购/超时尾款」分列为不同支付口径；交班现金实收需排除套餐在线已付部分。
  - S10 需更新小票/打印分组（`space-print-receipt.shared` 当前把套餐父行视为商品行、「团购套餐已付」回退映射到预付抵扣分栏），按「套餐已含/额外消费/空间费用」分组展示；补打同源使用结账销售单快照。
  - S10 需在看板/经营分析/商品排行等统计中按权限与口径处理套餐父行/空间费用行（避免把套餐父行当成普通商品排行；金额按 `grossRevenue/grossProfit` 保持一次计入）。
  - 两端消费：服务端新增/变更返回字段 `packageConsumption`、`serviceQuantities` 与套餐结算行名称需由 purelyProfit（结账预览/详情/现场待收）在 S10 对接；purelyClub 本步未改（S06 已交付字段不变）。
  - 套餐实时预览为保证毫秒口径不走分钟桶缓存，每次轮询会查询完整会话行，性能影响留待 S11 实测评估。
  - 本步未新增/修改数据库迁移，S11 仍需在隔离 PostgreSQL 上验证并发开台/结账/退款、事务回滚与持久化行一致性。
- 下一步：S10 贯通商家看板、详情、现场收款、销售/交班/打印/护理、统计与跨端通知。

### S10 记录

- 时间：2026-12-20
- 步骤：S10 贯通商家看板、详情、现场收款、销售/交班/打印/护理、统计与跨端通知（仅改 `purelyprofit-server` 仓 `feat/group-buy-package`；本步未改 Prisma schema/迁移，未改 `purelyProfit`/`purelyClub`）。
- 变更文件（修改）：
  - 销售/统计口径：`src/purely-profit/operations/sales-record/sales-record.query.ts`（`aggregateOrderStats` SQL 排除「团购套餐已付」；列表 `spaceSession` select 补套餐冻结字段）、`sales-record.domain.ts`（`SaleOrderWithItems.spaceSession` select 补 `voucherOrderId/packageSpacePolicy/packagePaidAmountFen/packageNameSnapshot`）、`sales-record-report.query.ts`（报表查询同补套餐字段）、`sales-record-create-flow.service.ts`（套餐已付按 `platform` 渠道单独落财务现金流，现场加购+空间费按结账支付方式落账；select 补套餐字段）、`src/purely-profit/dashboard/business-analysis/business-analysis.query.ts`（两处 SQL 排除「团购套餐已付」；排行/品类跳过套餐父行与空间费用行）、`business-analysis.domain.ts`（排行同样跳过）、`src/purely-profit/dashboard/profit-detail/profit-detail.domain.ts`（商品排行跳过套餐父行与空间费用行，金额汇总保留）
  - 收款事件：`src/purely-profit/operations/sales-record/sales-record-payment-events.domain.ts`（空间套餐已付记 `open_voucher`（`groupon_voucher` / `chunlibao`），现场加购/超时只记 `checkout_due`，0 元套餐不造空/负事件）、`dto/sales-record-response.dto.ts`（`paymentEvents` 说明同步）
  - 交班：`handover-page-query.builders.ts`（两个明细 select 补 `categoryName`；`SETTLED_SPACE_SESSION_SELECT` 补 `packagePaidAmountFen/voucherOrderId/packageNameSnapshot`）、`handover-order-row.types.ts`（对应类型补可选字段）、`handover-revenue.loaders.ts`（空间营收聚合与内存累加纳入 `packagePaidAmountFen`）、`handover-records-revenue.service.ts`、`handover-records-revenue-batch.ts`（批量 SQL 纳入 `package_paid_amount_fen`）、`handover-space-session-payment.ts`（套餐父行/已付标记不占用结账资金，空间费与加购参与冲抵）、`handover-page-payment.ts`（套餐父行归团购桶、跳过套餐已付抵扣标记，避免 398 重复计入）、`handover.constants.ts`（套餐父行/已付标记为开台项、空间费用为结账项）、`handover-order-item.mapper.ts`（套餐父行与已付标记显示纯利宝团购、抵扣行取绝对值）
  - 看板/活跃会话摘要：`src/purely-profit/operations/spaces/dto/space.response.dto.ts`（`SpaceDashboardActiveSessionSummaryDto` 新增套餐标识/规则/含时/费率/已付/已用/剩余/超时分钟/空间费/现场待收）、`space-dashboard-summary.service.ts`（查询补套餐字段与会话明细来源；按毫秒口径实时算空间费与现场待收）
  - 小票打印/补打：`space-print-receipt.shared.ts`（新增套餐/套餐已付/空间费用分桶、套餐已含明细类型、`SpacePrintOrder` 套餐字段与 `resolveSpaceFeeLabel`）、`space-print-receipt.mapper.ts`（include 套餐履约行；合计口径新增套餐已付相消与空间费用计入；输出套餐名称/已含明细/已付/空间费/标签）、`space-print-data.service.ts`（查单 include `packageItems`）、`space-print-ticket.shared.ts`（云打印新增「套餐已含/额外消费/空间费用」分组、套餐已付与套餐已付抵扣行、套餐单费率标签改「空间费率」）、`src/purely-profit/operations/scan-ordering/escpos-ticket.types.ts`、`escpos-ticket.builder.ts`（ESC/POS 同口径分组）
  - 测试夹具同步：`sales-record-report.service.spec.ts`、`handover-records-revenue.service.spec.ts`、`space-print-data.service.spec.ts`、`space-dashboard-summary.service.spec.ts`（select/聚合断言随字段同步，并新增套餐用例）
- 变更文件（新增测试）：
  - `src/purely-profit/operations/spaces/space-print-receipt.package.spec.ts`（套餐小票映射/云打印/ESC-POS 分组断言）
  - `src/purely-profit/operations/handover/handover-space-package.spec.ts`（交班支付汇总、资金归属索引、明细支付显示、本班营收、时间分类）
  - `src/purely-profit/operations/sales-record/sales-record-payment-events.domain.spec.ts`（套餐已付与现场补差分列、0 元套餐）
  - `src/purely-profit/operations/sales-record/sales-record-create-flow.service.spec.ts`（套餐已付按平台落账、现场尾款按结账方式落账）
- 口径与行为：
  - 收款事件：套餐会话 `open_voucher`（纯利宝团购）金额=券单真实已付（含 0 元时省略），`checkout_due`=现场加购+空间费−余额等现场收款，Σ事件=payableAmount；不再把套餐已付混入结账补差或普通预付。
  - 财务现金流：套餐已付单独记 `income/sales`（`payment=platform`，标题含「空间套餐已付」）；现场加购与空间费才按结账支付方式落账，交班支付汇总不再把套餐已付算成本班现金；0 元且无加购无空间费时不造现金流。
  - 交班：空间营收 = `timeCost + itemsCost + packagePaidAmountFen`（含时/另计空间费 + 加购 + 套餐已付一次）；支付汇总套餐已付归「团购」桶、现场尾款按结账方式；套餐已付抵扣行只展示不重复计入；套餐父行/已付标记为开台项，空间费用为结账项。
  - 统计：`aggregateOrderStats`、经营分析/毛利明细 SQL 与商品排行排除「团购套餐已付」及套餐父行/空间费用行（金额仍按 grossRevenue/grossProfit 记为一次）；销售列表/报表/CSV/收款事件复用同一套餐行口径。
  - 看板卡片摘要：新增 `packageKind/packageName/packageSpacePolicy/packageIncludedMinutes/packageHourlyRate/packagePaidAmount/packageElapsedMinutes/packageRemainingMinutes/packageOvertimeMinutes/spaceFee/onSitePayable`；已用分钟按不足 1 分钟进 1 分钟，含时恰好到点超时 0，另计按全程分钟，现场待收 = 未支付的套餐外加购（剔除自助已付）+ 当前空间费（套餐已付不抵现场应收）。
  - 小票/补打：套餐单展示套餐名与套餐内容（与普通商品同格式、不带价格，不显示「套餐已含」标签及逐项后缀）/「额外消费」（加购）/「空间费用」（含时规则未超时显示「含N分钟」0 元、超时显示「含N分钟·超时 xxx」；减免规则显示「空间费用（减免）：¥0.00」）；展示「套餐已付」，不展示「套餐已付抵扣」，合计只含现场未付部分；费率标题改「空间费率」；补打与结账共用同一销售单快照与 `packageItems` 数据源。
  - 跨端通知：套餐开台核销沿用 `voucher_order.status_changed (used)` 广播（`usedAt` 由 `statement_timestamp` 返回），purelyClub/purelyProfit 实时刷新；结账沿用 `space_session.settled` 广播。
- 命令/证据：
  - `pnpm typecheck` → 通过。
  - 新增/定向测试：`sales-record-payment-events.domain.spec`、`sales-record-create-flow.service.spec`、`handover-space-package.spec`、`space-print-receipt.package.spec`、`space-dashboard-summary.service.spec`、`sales-record-report.service.spec`、`handover-records-revenue.service.spec`、`space-print-data.service.spec` 均通过。
  - 范围回归 `pnpm test --runInBand --testPathPatterns="purely-profit/operations/(spaces|sales-record|handover|scan-ordering|commission)|purely-profit/dashboard|purely-profit/marketing|purely-club/voucher-orders|purely-club/self-ordering"` → 206 suites / 2024 tests passed。
  - `pnpm build` → 通过（`TSC Found 0 issues`，swc 编译成功）。
  - 本次全部改动文件 Prettier 完成；定向 ESLint 0 error；`node scripts/check-f0rest-rules.mjs <本次源码文件>` 全部 Exit 0；`git diff --check` 无输出。
- 结果：通过（S10 服务端销售收款事件/现金流拆分、交班营收与支付汇总、看板活跃会话套餐摘要与现场待收、小票/补打分组、经营分析与毛利统计排除口径已实现并通过定向与范围单测、类型检查、规则检查与构建；raw SQL 统计与看板/小票的跨端联调未在真实环境执行，留待 S11）。
- 阻塞/风险：无阻塞。已知留待 S11 与前端同步：
  - purelyProfit 前端需消费新增/变更字段：看板 `activeSessionSummary` 的套餐字段与 `onSitePayable`；小票/补打 `SpacePrintOrder` 新字段（`packageName/packageItems/packagePaid/spaceFee/spaceFeeLabel`）及「套餐已含/额外消费/空间费用」分组（浏览器本地模板渲染需同步）；销售记录收款事件中套餐已付以 `open_voucher`（`groupon_voucher`/`chunlibao`）呈现；交班明细/支付汇总的新分组展示；`space-print-receipt.shared` 新增的 `packagePaid` 抵扣分栏。
  - purelyClub 本步无字段变更，已交付的券单详情/实时刷新语义不变；跨端通知复用既有事件，无需新事件。
  - 看板摘要新增 `sessionItems` 轻量投影（活跃会话数很小）；套餐实时预览仍绕过分钟桶缓存，性能影响留待 S11 实测。
  - `aggregateOrderStats`、经营分析/毛利明细的 raw SQL 排除与批量交班营收 SQL 仅经类型检查与逻辑单测，未在隔离 PostgreSQL 实测；S11 需按文档验收用例 03/10/12 核对真实 SQL 与持久化行、金额、交班、打印、现金流一致。
  - 本步未新增/修改数据库迁移，S11 仍需在隔离 PostgreSQL 上验证并发开台/结账/退款、事务回滚与持久化行一致性。
- 下一步：S11 完成上表自动化、隔离 PostgreSQL 并发与回滚、三仓联调、PC/窄屏/小程序实测或标出阻塞。

### S11 记录

- 时间：2026-12-20
- 步骤：S11 完成第 8 节 12 条验收用例的真实库自动化、隔离 PostgreSQL 并发与回滚验证、三仓联调与质量门；PC/窄屏/小程序实测按环境条件标出阻塞与手工步骤。
- 三仓仓库 / 分支 / HEAD：
  - server（本执行文档所在）：`/Users/f0rest/Mac/project/React/purelyprofit-server`，`feat/group-buy-package`，`679480a7`（保留 S02–S10 未提交改动；本步新增/改动见下，提交未执行）
  - purelyProfit：`/Users/f0rest/Mac/project/React/purelyProfit`，`feat/group-buy-package`，`f4e2d4d0`（本步未改代码）
  - purelyClub：`/Users/f0rest/Mac/project/React/purelyClub`，`feat/group-buy-package`，`0fcc2a7`（本步未改代码）
- 变更文件（purelyprofit-server）：
  - 新增：`prisma/migrations/20261220120000_allow_multiple_cash_flows_per_sale_order/migration.sql`（销售单允许「套餐已付（platform）+ 现场尾款（结账方式）」多条现金流；回滚 SQL 见迁移注释）
  - 修改：`prisma/purely-profit/finance/cash-flows.prisma`（`sale_order_id` 去唯一、补普通索引）、`prisma/purely-profit/operations/sales-records.prisma`（`SaleOrder.cashFlowRecords` 一对多）
  - 修改：`src/purely-profit/operations/spaces/space-session-open.service.ts`（同键并发/等行锁期间首请求已提交时，占用或券已用校验失败后回查幂等记录：同参回放、异参仍冲突）
  - 修改：`test/scan-ordering-club-bridge.e2e-spec.ts`（`financeCashFlowRecord.findUniqueOrThrow({saleOrderId})` → `findFirstOrThrow`，适配迁移）
  - 新增测试/夹具/脚本：`test/s11-space-package.fixtures.ts`（真实 Prisma 造数、复用生产券单冻结构造器）、`test/s11-space-package.harness.ts`（真实业务服务 + 内存 Redis/锁桩 + 访问控制/退款 etc. 最小桩）、`test/s11-space-package-flow.real-db.e2e-spec.ts`、`test/s11-space-package-snapshot-rollback.real-db.e2e-spec.ts`、`test/s11-space-package-after-sales.real-db.e2e-spec.ts`、`test/s11-space-package-compat-permission.real-db.e2e-spec.ts`、`test/s11-space-package-concurrency.real-db.e2e-spec.ts`、`scripts/s11-space-package-db-tests.sh`（重建隔离库 → `prisma migrate deploy` → 跑全部 S11 真实库用例）
  - 修改：本执行文档
- 真实库验证中发现并修复的缺陷：
  1. **双现金流唯一约束冲突**：`finance_cash_flow_records.sale_order_id` 唯一索引导致「套餐已付 + 现场加购/超时」结账在写入第二条现金流时触发 P2002，整笔结账失败。新增增量迁移将唯一索引改为普通索引并建立 `SaleOrder.cashFlowRecords` 一对多关系；既有删除销售单的 `deleteMany`/退款流水逻辑不受影响（grep + `pnpm typecheck` + 211 个相关测试套件回归确认）。
  2. **同键并发开台未回放**：同键同参并发（双击/等行锁）时后请求先撞「空间当前使用中」而失败，未按幂等回放原结果。`openSession` 捕获失败后统一回查幂等记录（同键同参返回首次结果，同键异参仍抛 `SPACE_SESSION_PACKAGE_RULE_IDEMPOTENCY_CONFLICT`）；真实库并发用例验证仅一次库存扣减/绑定/广播。
  3. 既有 e2e `scan-ordering-club-bridge` 对现金流唯一性的查询断言随迁移改为 `findFirstOrThrow`。
- 隔离库与自动化执行：
  - 隔离库：`purelyprofit_s11`（`postgresql://f0rest@localhost:5432/purelyprofit_s11`），`prisma validate` 通过、`prisma migrate deploy` 全量迁移成功、`prisma migrate diff --from-config-datasource --to-migrations prisma/migrations --exit-code` → `No difference detected`；开发库 `purelyprofit` 同步应用 `20261220120000_allow_multiple_cash_flows_per_sale_order`；`prisma generate` 成功。
  - 一键入口：`bash scripts/s11-space-package-db-tests.sh`（自动重建隔离库、迁移、运行全部 S11 真实库用例；库名强制含 `s11` 防误连）→ 5 suites / 19 tests passed。
  - 真实库自动化（真实 Prisma + 真实业务服务，仅 Redis/锁/实时广播/访问控制/微信退款出款为最小桩；每例核对持久化行、金额、库存、流水、提成、护理档案、小票/看板）：
    - 用例 01（flow）：读券+取消 0 写入；开台嘉士伯/百威各扣 20、无其他扣减、券 `used` 绑定会话且 `verifyAt` 保持 null；任意时长无加购预览/结账现场收 0、`sale_orders` 营收 398、利润 98、仅 1 条 `platform` 现金流 398、小票套餐已付 398/合计 0。
    - 用例 02（flow）：套餐百威 20 与加购 2 分行（履约行/加购行隔离），累计扣 22；现场收 24、消费合计 422、利润 106；现金流 `platform 398 + cash 24`；结账回填全部库存流水 `saleOrderId` 且不再扣库；小票额外消费 2 瓶、合计 24。
    - 用例 03（flow）：`calcSpacePackageFeeFen` 179:59/180:00 → 0、180:00.001 → 100 分、210:00 → 3000 分；真实库含时套餐（180 分钟/60 元小时）拨至约 210 分钟 + 加购 24 → 预览 30+24=54、利润/现金流正确；换台后起算时间/权益/履约行/库存不变，结账仍 54。
    - 用例 04（flow）：纯服务三项无实物出库/无流水；按服务行+技师分配写 3 条分配；提成按配置每技师一条（王强 1000+1500=2500、李丽 800）、`serviceQuantities` 落会话快照；护理档案 `针灸、艾灸、按摩`/`王强、李丽`/199 元；无提成配置/无分配套餐也可正常结账且不生成提成。
    - 用例 05（flow）：买 2 份仅扣精油 2 瓶、服务展开 2 次；同技师分配 2 次聚合一条提成 `serviceCommissions [3000]`、`serviceQuantities [2]`；另计 60 元/小时用约 30 分钟收 30 元、总营收 346、利润 226；`waived/included_minutes` 买 2 份被 `assertSpacePackagePurchaseQuantity` 拒绝。
    - 用例 06（snapshot-rollback）：改模板生成 v2 且 v1 不可变；旧报价版本与新版本不同、`assertVoucherOrderQuoteVersion(old,new)` 报「商品价格或套餐已变化」；已售 v1 券读券/开台按 v1 权益扣饮品A、新购 v2 券按 v2 权益扣精酿B；商品下架后已售 v1 券仍可履约；实物商品停用后读券返回 `goods_inactive` 缺口、开台拒绝且券保持 `pending`，不静默替换权益。
    - 用例 07（snapshot-rollback）：第二商品缺口读券返回 `goods_stock_shortage`（需要 5/可用 3）且只读；开台整笔失败无会话/履约行/流水/幂等/广播，补货同键重试成功；自核销（`used+verifyAt`）冻结后不足失败保留原状，补货后开台保留 `verifyAt`；通过隔离库 `BEFORE UPDATE RETURN NULL` 触发器故意让最终绑定影响 0 行，确认库存/流水/会话/履约行/提成/幂等/预约/广播全部回滚，撤触发器同键重试成功并可正常结账。
    - 用例 08（concurrency，真实同步屏障 + 行锁 + 独立连接）：同键同参并发双击两请求返回同一会话，1 会话/1 幂等记录/1 次扣库/1 次广播；同键异参/跨空间同键拒绝；两台抢一券仅一台成功、另一台「已使用」，1 会话/券唯一绑定/单次扣库；同台两券仅一张成功、另一张 `pending`；等券行锁期间跨过有效期后恢复 → 拒绝且永不绑定；等锁期间写入 `refund_no` → 开台拒绝无任何写入；并发结账双击仅成功一笔、唯一销售单/现金流、流水只回填一次。
    - 用例 09（after-sales 实库部分）：余额渠道退款落终态一次（`refunded`/`refundNo`/`refundAmountFen`/`refundChannel=balance`），余额+2000、积分 +100-50、券份数 +1 各一次且重复退款幂等不重复回补；0 元订单不调用微信退款、本地落终态并回补券份数；顾客自核销 `used+verifyAt` 商家可开台且保留 `verifyAt`、写入 `usedAt/usedSessionId`，绑定后再次核销/用户退款/商家拒单均拒绝；`refund_no` 占位（退款中）读券与开台均拒绝且无写入；C 端详情状态文案「已核销，待商家开台」→「已开台使用」且不返回成本/提成字段。
    - 用例 10（flow）：手工加购 2 瓶与会员自助已付同款 2 瓶分行不合并；首次预览只收未付手工 24（自助 24 由抵扣行相消）；预览后再加购 1 瓶 → 旧锁单报「会话内容已变化，请重新预览」；重新预览 36 元并由储值余额一次扣 36（余额 100-36=64）；唯一销售单（营收 234、利润 50、`balancePaidAmount=3600`），销售明细含套餐父行/已付行/手工行/自助行/自助抵扣行且套餐履约行保留；重复结账拒绝；现金流平台 198 + 现场 60；小票套餐已付 198/合计 36；看板今日已结账 1 笔。
    - 用例 11（compat-permission）：无 `commission:view` 时读券/开台响应裁剪 `commissionServiceId/Name`（有权限时可见）、C 端详情不含提成/成本；错空间类型读券 `space_type_not_applicable`、开台拒绝；超容量读券 `capacity_exceeded`、开台拒绝；旧版客户端缺 `openQuoteVersion`/幂等键/伪造凭证/叠加手工预付分别被拒且无会话/库存写入；餐饮券（`usage=scan_ordering`）读券与开台两种入口均拒绝，空间套餐券伪造旧字段/`voucherOrderId` 也拒绝；交互态（改码/清码/换会员/关弹窗作废旧请求与草稿恢复）由 S08 purelyProfit 自动化派生/组件用例覆盖（本步复跑通过）。
    - 用例 12（compat-permission）：原无券纯计时开台+预览/结账（60 分钟 30 元、营收 30/利润 30）行为不变；`usage=space && packageVersion=0` 普通空间券读券 `packageKind=none`、按旧 `prepaidVoucherCode + chunlibao` 开台并绑定 `usedSessionId/usedAt`；第三方手工券（美团平台码）不命中券单走原记录流程且不新增核销广播；餐饮券经旧字段开台被拒绝且回滚无会话/无绑定；会员卡/倒计时续费与自动结账/餐饮手工录单等原链路由 S07–S10 范围回归（211 suites/2067 tests）覆盖。
- 三仓质量门与联调证据：
  - server：`pnpm typecheck` 通过；`pnpm build` 通过（`TSC Found 0 issues`，swc 编译成功）；定向真实库 `bash scripts/s11-space-package-db-tests.sh` → 5 suites / 19 tests passed；范围回归 `pnpm test --runInBand --testPathPatterns="purely-profit/operations/(spaces|sales-record|handover|commission|scan-ordering)|purely-profit/dashboard|purely-profit/marketing|purely-club/(voucher-orders|products|self-ordering)"` → 211 suites / 2067 tests passed；本次改动/新增 TS 文件 Prettier 完成、定向 ESLint 0 error、`node scripts/check-f0rest-rules.mjs <文件>` 全部 Exit 0、`git diff --check` 无输出。
  - purelyProfit（`feat/group-buy-package`）：`pnpm exec vitest run src/pages/main/marketing src/pages/main/operations/spaceManagement src/pages/main/operations/voucherOrders` → 170 files / 2307 tests 中 169 files / 2306 passed；既有餐饮编辑器用例 `MarketingProductPackageEditor.test.tsx` 1 条在并发高负载下超时，单独重跑 8/8 passed（非本步改动、非失败缺陷）；`pnpm typecheck` 通过；`pnpm build` 通过（仅 chunk >500kB 存量提示）。
  - purelyClub（`feat/group-buy-package`）：`pnpm exec vitest run src/services/__tests__ src/pages/serviceDetailPkg/serviceDetail/__tests__ src/pages/ordersPkg/orderDetail/__tests__ src/components/ServiceProductCard src/pages/home/__tests__` → 44 files / 727 tests passed；`pnpm exec tsc --noEmit` 通过；`pnpm build:weapp` 成功（vite built 21.97s）。S06 已记录的 2 文件/3 条全量基线失败（`custom-tab-bar/sync.test.ts`、`orders/OrdersPage.test.tsx` 文案契约）本步未改相关文件。
  - 三仓契约联调：server 真实库响应字段（`packageKind/spacePackage/openQuoteVersion/billing/packageConsumption/usedSessionId/verifyAt/statusLabel` 等）与 purelyProfit 映射/组件用例（`marketingRepository.spacePackage.test.ts`、`spaceManagement.voucher-read.mapper.test.ts`、`openSessionSubmit.helpers.test.ts`、`PackageVoucherCard.test.tsx` 等）及 purelyClub 映射/组件用例（`productService.mapper.test.ts`、`voucherOrderService.mapper.test.ts`、`SpacePackageDetailCard.test.tsx`、`OrderDetailPage.test.tsx` 等）全部在同批运行中通过。
- 未执行/阻塞项（如实标注，不冒充已验证）：
  - **真实浏览器 PC/窄屏点选实测**：未执行。需启动完整 dev 后端（本地登录/SMS 开发验证码/完整会话 Redis）+ purelyProfit `pnpm dev`；本步未在当前会话做交互式浏览器登录与造数。现有 Chrome/Playwright 环境可用（已检测到系统 Chrome 与 playwright chromium），可在后续按下列手工步骤补测；当前仅以 jsdom 组件测试 + 类型检查 + 生产构建作为 UI 自动化证据。
  - **微信小程序真机/开发者工具实测**：未执行。已检测到 `/Applications/wechatwebdevtools.app` 存在，但 `miniprogram-automator` 需要开发者工具开启服务端口、真实 `wx.login`/微信后台与后端联通和相应门店/C 端测试账号数据；当前未开启/未造数。当前以 vitest 组件/映射测试 + `tsc --noEmit` + `build:weapp` 作为小程序侧证据。
  - **真实微信支付/回调/退款出款**：未执行（本步用余额/0 元/退款占位与单测 mock 覆盖；真实 `PROCESSING→SUCCESS`、回调重放、微信退款出款仍需测试商户环境联调）。
  - **`SpaceSessionOpenIdempotency` 与 `club_voucher_orders` 条件更新在真实高并发下的长时间压测**：仅用同步屏障做了确定性并发用例，未做长稳压测。
- 手工验收步骤（补齐阻塞项）：
  1. `cd purelyprofit-server && bash scripts/s11-space-package-db-tests.sh`（重置隔离库并跑全部 19 条真实库用例）。
  2. 用隔离库或测试环境启动后端（注意 Redis DB 隔离与 `SPACE_PACKAGE_ENABLED=true`），分别以 `purelyProfit` 商家账号创建非餐饮商品（团购套餐：商品/服务行、空间规则）→ 配置空间类型 → 上架；在 purelyClub 商品详情核对规则文案、购买 1 份并支付（余额/0 元优先）→ 订单详情。
  3. 在 purelyProfit `/voucher-orders` 点击去核销 → 空间管理选空间 → 读取券码（确认不自动提交）→ 确认核销并开台（二次确认；检查弹窗阻断/清除/改码/关弹窗恢复）；在空间卡片/结账/小票核对套餐已含、额外消费、空间费与现场待收。
  4. PC 与窄屏（≤375px）分别在商品编辑页、开台弹窗、核对弹窗、券单卡片、订单详情检查无遮挡/可滚动/按钮可见；小程序用微信开发者工具打开 `purelyClub/dist`，按 `serviceDetail/orders/orderDetail` 路径实测购买→券码→自核销→待开台→已开台刷新，并切账号/断网重连验证缓存隔离。
- 结果：通过（第 8 节 12 条验收用例已完成真实隔离库自动化/并发/回滚验证，发现的 2 个服务端缺陷已修复并回归；三仓类型检查/构建/单测/规则检查通过；真实浏览器、小程序真机与真实微信支付/退款出款按上文明确标为未执行阻塞项并提供手工验收步骤）。
- 阻塞/风险：无阻塞交付；已知风险与遗留：
  - 迁移放宽了现金流 `sale_order_id` 唯一约束，若上线前存在依赖一对一关系的下游工具需同步核对；回滚前需确认无一单多条现金流。
  - `sale_orders.total_quantity` 沿用既有「销售明细行数量合计」口径（套餐父行/已付行各计 1，DB CHECK `>0`），与结算层 `totalQuantity`（不含系统行）口径不同，后续如改展示口径需同步调整并补迁移约束评估。
  - 真实微信支付/退款与大并发长稳压测、UI 真机实测留待测试环境/人工完成（S12 汇总未验证项）。
  - 测试夹具文件行数超 400（Rule 10 普通模式提醒级别）、真实库脚本依赖本地 PostgreSQL/Prisma 迁移链。
- 下一步：S12 三仓质量检查、差异复核、数据对账、上线/回退与未验证项说明，逐项给出验收结论。

### S12 记录

- 时间：2026-12-20
- 步骤：S12 三仓质量检查、差异复核、隔离库数据对账、回滚开关验证、上线/回退与未验证项说明，逐项给出验收结论。
- 三仓现场（未切换分支、未提交/推送、未改 purelyPulse）：
  - purelyprofit-server：`/Users/f0rest/Mac/project/React/purelyprofit-server`，分支 `feat/group-buy-package`，HEAD `679480a7`，工作区共 136 个已跟踪文件修改（S02–S12 未提交）+ 未跟踪新增文件；无对工作区外写入。
  - purelyProfit：`/Users/f0rest/Mac/project/React/purelyProfit`，分支 `feat/group-buy-package`，HEAD `f4e2d4d0`，33 个已跟踪文件修改 + 未跟踪新增；本步未改代码。
  - purelyClub：`/Users/f0rest/Mac/project/React/purelyClub`，分支 `feat/group-buy-package`，HEAD `0fcc2a7`，33 个已跟踪文件修改 + 未跟踪新增；本步未改代码。
- S12 本步改动文件（purelyprofit-server）：
  - 口径统一基础设施（新增）：`src/purely-profit/commerce/sales-item-sql.ts`（销售明细 SQL 金额/利润/成本/件数与抵扣行排除片段）、`src/purely-profit/commerce/sales-item-pairing.utils.ts`（同订单+同名+金额的自助下单正/抵行精确配对）、`src/purely-profit/commerce/sales-item-pairing.utils.spec.ts`
  - 统计/看板 SQL 漏洞修复：`src/purely-profit/dashboard/dashboard-home/{dashboard-home.query.ts,dashboard-home.query.helpers.ts,dashboard-home.activities.query.ts}`（补排除「团购套餐已付」并统一自助下单净额）、`src/purely-profit/dashboard/business-analysis/{business-analysis.query.ts,business-analysis.query.helpers.ts,business-analysis.domain.ts}`（当期/对比期/排行 SQL 与虚拟行过滤）、`src/purely-profit/dashboard/profit-detail/{profit-detail.query.ts,profit-detail.domain.ts}`（上一期 SQL 与当期 JS 聚合配对一致）、`src/purely-profit/operations/sales-record/sales-record.query.ts`（`aggregateOrderStats` 别名与净额片段）
  - 销售/现金流/交班口径修复：`src/purely-profit/operations/sales-record/{sales-record.domain.ts,sales-record-report-aggregation.ts,sales-record-create-flow.service.ts}`（同名手动加购与自助已付精确配对；报表明细自助抵扣行归一为负向；建单现金流不再把自助已付计入本班现场现金流）、`src/purely-profit/operations/handover/{handover-page-query.builders.ts,handover-revenue.loaders.ts,handover-records-revenue.query.ts,handover-records-revenue.service.ts,handover-records-revenue-batch.ts,handover-page-payment.ts,handover-space-session-payment.ts,handover-space-package.spec.ts,handover-records-revenue.service.spec.ts}`（交班空间营收/支付汇总扣除 `SYS_SELF_ORDER_DEDUCTION` 已在线支付部分；支付来源索引与汇总按配对精确排除）
  - 测试更新/新增：`test/s11-space-package-reconcile.real-db.e2e-spec.ts`（S12 真实库数据对账）、`test/s11-space-package-rollback-switch.real-db.e2e-spec.ts`（`SPACE_PACKAGE_ENABLED=false` 回滚开关）、`test/s11-space-package-flow.real-db.e2e-spec.ts`（测试 10 现金流断言修正为 `[19800 platform, 3600 cash]` 并断言 `todayRevenue=234`）
  - 修改：本执行文档
- S01–S12 累计改动、迁移与接口（供发布核对）：
  - server 累计改动按域：营销空间套餐（`src/purely-profit/marketing/*space*`、`marketing-products-space.service.ts`、`marketing-space-package.service/validator/mapper/constants`、DTO/控制器/门面）；C 端购券（`src/purely-club/products/*space*`、`voucher-orders/*spacePackage*`、context/draft/payment/query/verify/refund/settlement/helper）；空间会话与结算（`src/purely-profit/operations/spaces/space-session-package-*`、open/read/voucher/write/preview/checkout/settlement/transfer/renew/print/care/dashboard）；商家券单（`src/purely-profit/operations/voucher-orders/*space-package*`）；财务/统计/看板/交班（`sales-record/*`、`dashboard/*`、`handover/*`、`finance/cash-flows.prisma`）；配置开关 `src/config/space.configuration.ts`/`configuration.ts`/`.env.example`（`SPACE_PACKAGE_ENABLED`）；Prisma schema（`marketing/products.prisma`、`club/voucher-orders.prisma`、`operations/spaces.prisma`、`operations/sales-records.prisma`、`finance/cash-flows.prisma`、`goods/catalog.prisma`、`operations/commission.prisma`）；S11/S12 验证脚本与夹具（`test/s11-space-package*`、`scripts/s11-space-package-db-tests.sh`、`test/scan-ordering-club-bridge.e2e-spec.ts` 适配）
  - purelyProfit 累计改动（S04/S08 已交付，本步未改）：营销商品入口/列表/编辑表单/空间套餐编辑器/类型与 API 映射；空间管理开台弹窗（读券回填、锁定计费卡、二次确认、服务分配、草稿保护、提交幂等）与券单卡片/去核销；配套测试
  - purelyClub 累计改动（S06 已交付，本步未改）：商品与服务详情（`SpacePackageDetailCard`、`ProductSpecTags`、hooks、`productService.mapper`）、团购券订单/订单详情（`OrderSpacePackageCard`、`VoucherOrderCard`、`OrderDetailHero`、自核销/待开台/已开台文案、退款/轮询/实时刷新、`voucherOrderService.mapper/types`）、类型与工具
  - 迁移（3 个，均为增量兼容；回滚 SQL 见各 migration.sql 注释）：
    1. `prisma/migrations/20261220100000_add_non_catering_space_package/migration.sql`：空间套餐版本/明细/适用类型/订单冻结/会话履约与幂等表、订单 `used_session_id` 唯一约束、相关索引
    2. `prisma/migrations/20261220110000_space_package_checklist_constraints/migration.sql`：S02 补充的数据库设计检查约束/索引
    3. `prisma/migrations/20261220120000_allow_multiple_cash_flows_per_sale_order/migration.sql`：现金流 `sale_order_id` 唯一改普通索引（支持一单「套餐已付 + 现场尾款」双流水），附回滚 SQL 注释
  - 接口（最终契约以第 4 节矩阵与以下路由为准，无新增第二套券码/收款系统）：
    - `GET/POST/PATCH /marketing/products`、`PATCH /marketing/products/:id/toggle`、`DELETE /marketing/products/:id`、`GET /marketing/products/space-package/options`、`POST /marketing/products/space-package/quote`、`POST /marketing/products/calculate-timing-price`
    - `GET /club/products`、`GET /club/products/:id`（bootstrap 同步补 `packageKind/spacePackage`）
    - `POST /club/voucher-orders/preview`、`POST /club/voucher-orders`（create-or-prepare）、`GET /club/voucher-orders`、`GET /club/voucher-orders/by-idempotency-key`、`POST /club/voucher-orders/terminate-intent`、`GET /club/voucher-orders/:orderNo`、`POST /club/voucher-orders/:orderNo/cancel|verify|refund|confirm-paid`
    - `GET /profit/voucher-orders/manage`、`POST /profit/voucher-orders/:orderNo/confirm|reject`
    - `POST /space-sessions/voucher/read`、`POST /spaces/:spaceId/sessions`、`POST /space-sessions`、会话查询/追加/续费/换台/`live-preview`/`renew-preview`/`checkout-preview`/`checkout`
    - 响应新增/变更字段：`packageKind`、`spacePackage`、`openQuoteVersion`、`billingLocked`、`voucherOrderId`、`packageSpacePolicy/packageIncludedMinutes/packageHourlyRateFen/packagePaidAmountFen/packageNameSnapshot`、履约行与技师分配、结算 `packageConsumption/selfOrderDeduction`、看板摘要 `package*/spaceFee/onSitePayable`、小票 `packageName/packageItems/packagePaid/spaceFee/spaceFeeLabel`；未改旧接口金额元单位与既有普通券/餐饮语义
- 差异复核结论：
  - 三仓扫描调试残留（`console.log/debugger/.only/fdescribe` 等）无真实命中（仅 `deriveProductProfit(` 函数名子串误报）；无 working tree 外写入；未改 `purelyPulse`；未执行分支切换/提交/推送/部署/生产数据操作。
  - 既有本地开发库 `purelyprofit` 与隔离库 `purelyprofit_s11` 均应用全部迁移；`prisma validate` 通过；`prisma migrate status` 开发库 `Database schema is up to date!`（272 个迁移）；隔离库 `prisma migrate diff --from-config-datasource --to-migrations prisma/migrations --exit-code` → `No difference detected`。
- 数据对账（隔离 PostgreSQL）：
  - 新增真实库用例 `test/s11-space-package-reconcile.real-db.e2e-spec.ts`：构造「套餐 198 + 手工加购 36 + 会员自助已付同款 24」结账单，核对 9 个出口全部一致为营业额 234 / 利润 50：持久化 `sale_orders` 与明细行、现金流（`platform 198 + cash 36`，合计 234）、`resolveSalesRecordAmountsFromOrder`、报表聚合/CSV、`aggregateOrderStats`、首页看板（`loadDashboardHomeStatsData`/趋势/近期日营收）、经营分析（当期/对比期 SQL）、毛利明细（当期 JS 与上一期 SQL 均 23400/5000/成本 18400）、交班（单班/批量/详情会话营收与支付汇总 `groupon 198 + cash 36`）、空间看板今日统计。通过。
  - 对隔离库全部 S11/S12 验收数据执行 19 项跨表对账 SQL，违规数均为 0：券单↔会话双向绑定/一券一会话；单空间唯一活跃会话；已绑定券无退款占位且 `expiresAt > usedAt`；已结账套餐会话销售单 `total_revenue = 现金流合计`；套餐父行/已付行与 `package_paid_amount_fen` 一致；库存流水链 `delta=after-before`、最新 `after_stock=products.stock`、结账回填 `sale_order_id` 无缺失；套餐服务分配次数不超购、实物行无分配；提成快照与服务端记录数一致、同技师无重复；护理档案仅已结账会话（唯一会话）；开台幂等目标/门店一致；会话/空间/销售单跨门店一致。
  - 回滚开关真实库用例 `test/s11-space-package-rollback-switch.real-db.e2e-spec.ts`：`spacePackage.enabled=false` 时商家新建/编辑空间套餐与 C 端报价/购券均被拦截；已售券读券→开台→结账正常完成，已售未绑定余额券可退款（不调微信、余额回补一次）。通过。
  - S12 对账发现并修复的 4 处口径缺陷（均已回归验证）：
    1. 首页看板趋势/汇总、经营分析对比期与商品排行、部分统计 SQL 遗漏排除「团购套餐已付」，导致套餐已付重复计入营业额/利润；新增共享 SQL 片段统一所有看板/统计/报表 SQL 的排除与自助下单净额表达式。
    2. 自助下单抵扣行落库为正数，但销售记录仅按商品名配对会误排除同名手动加购行；报表明细把正数抵扣行当正收入；毛利明细当期 JS 未成对排除；交班支付汇总把正数抵扣行再计入现金；建单现金流把自助已付 24 元计入本班现场现金。新增精确配对工具统一接入上述链路并修正断言（原 S11 测试 10 现金流期望 6000 已修正为 3600，新增 `todayRevenue=234`）。
    3. 交班本班空间营收 `timeCost+itemsCost+packagePaid` 未扣除 `itemsCost` 中的自助下单已付部分；loader/批量 SQL/详情/单班计算统一扣除 `SYS_SELF_ORDER_DEDUCTION` 后与销售单一致。
    4. 交班支付来源索引按商品名排除自助下单会连带排除同名手动加购行，改为按「同订单+同名+金额」配对下标排除。
- 三仓质量门与验证命令/结果（S12 复跑）：
  - server：
    - `pnpm exec prisma validate` → valid；`pnpm exec prisma migrate status`（开发库）→ 272 migrations, schema up to date；隔离库 `prisma migrate diff --exit-code` → No difference detected；`pnpm exec prisma generate` 已执行
    - `pnpm typecheck` 通过；`pnpm build` 通过（TSC 0 issues，swc 1952 files）
    - `bash scripts/s11-space-package-db-tests.sh`（重建隔离库 + 全部迁移 + 7 suites）→ 7 suites / 21 tests passed（含 5 个 S11 suite 19 条 + S12 对账 1 条 + 回滚开关 1 条）
    - 兼容性既有 e2e（隔离库）：`manual-entry-voucher.e2e-spec.ts`、`manual-entry-voucher-redeem.e2e-spec.ts`、`space-session-open-delete.concurrent-real-db.e2e-spec.ts` → 3 suites / 24 tests passed
    - 定向单元回归：`pnpm test --runInBand --testPathPatterns="operations/(sales-record|handover)|dashboard/(dashboard-home|business-analysis|profit-detail)|operations/spaces|purely-club/(voucher-orders|products)|club-self-ordering"` → 134 suites / 1272 tests passed；新增/更新配对与交班单测 → 2 suites / 9 tests passed
    - 本次改动文件经 Prettier 格式化；`pnpm exec eslint <改动文件>` 0 error；`node scripts/check-f0rest-rules.mjs <改动文件>` 全部 Exit 0；`git diff --check` 干净
  - purelyProfit（本步未改代码）：`pnpm typecheck` 通过；`pnpm build` 通过（仅 chunk >500kB 存量提示）；S11 定向 vitest 结果保持（169/170 文件通过，唯一超时用例单独重跑 8/8 通过）
  - purelyClub（本步未改代码）：`pnpm exec tsc --noEmit` 通过；`pnpm build:weapp` 成功（20.70s）；S11 定向 vitest 44 文件 / 727 tests 通过；S06 已知 2 文件/3 条基线失败状态未变
- 第 8 节验收用例逐项结论（结合真实库、隔离库对账与两端单测）：
  | 用例 | 结论 | 证据与边界 |
  | --- | --- | --- |
  | 01 酒吧免包房 | 通过 | 真实库 flow 01：读券取消 0 写入；各扣 20；现场 0；营收 398/利润 98；平台现金流 398；小票一致 |
  | 02 同款加点 | 通过 | 真实库 flow 02：套餐/加购分行；累计扣 22；现场 24/合计 422；现金流 398+24；流水回填且不再扣库 |
  | 03 含时 | 通过 | 真实库 flow 03 + 结算边界单测：179:59/180:00 收 0、180:00.001 收 1 元、210 分钟+加购 24 收 54；换台不重置；前端规则展示由 purelyProfit 单测覆盖 |
  | 04 纯服务 | 通过 | 真实库 flow 04：无出库；三项履约详情；按配置每技师一条提成；护理档案可追溯；无提成配置也可完成 |
  | 05 商品＋服务 | 通过 | 真实库 flow 05：买 2 份只扣 2 瓶、服务 2 次同技师聚合一条提成次数 2；另计 30 分钟收 30；受限规则多份被拒 |
  | 06 快照与报价 | 通过 | 真实库 snapshot-rollback 06：v1 不可变、报价版本变化拒绝旧报价、已售按 v1 履约、新购 v2、下架仍可履约、停用不静默替换 |
  | 07 缺货与回滚 | 通过 | 真实库 snapshot-rollback 07：缺口原因、整笔失败无残留、自核销保留、触发器注入扣库后绑定失败整笔回滚并可重试 |
  | 08 并发与重试 | 通过 | 真实库 concurrency 6 例（独立连接+同步屏障+行锁）：双击同键回放、异参拒绝、两台抢券、同台两券、等锁后过期不绑定、并发退款占位拒绝、结账双击唯一 |
  | 09 支付和售后 | 部分通过（微信真实渠道未验证） | 真实库已验证余额/0 元退款终态与回补一次、自核销→开台保留 verifyAt、已绑定不可退/不可核销、退款占位互斥、重复退款幂等；真实微信支付下单/回调重放/`PROCESSING→SUCCESS`/退款出款未在测试商户环境实测（见未验证项） |
  | 10 计费边界 | 通过 | 真实库 flow 10 + S12 reconcile：手工加购与自助已付同款并存只收未付、旧预览失效、唯一销售单；销售单/列表/报表/CSV/销售统计/首页看板/经营分析/毛利/交班/现金流全部 234/50 一致；sale_order_items 行结构与 S11 修复后小票/展示字段通过 |
  | 11 交互与权限 | 部分通过（真机/真浏览器交互未验证） | 服务端真实库：无提成权限裁剪、错空间类型/超容量、旧客户端缺凭证拒绝、餐饮/空间用途互斥；前端改码/清码/换会员/关弹窗旧请求作废与草稿恢复由 S08 purelyProfit 组件/派生单测覆盖，PC/窄屏真浏览器交互未实测 |
  | 12 兼容性 | 通过（服务端与契约回归） | 真实库：原无券开台结账、普通空间券读券/开台/核销、第三方手工券原记录、餐饮券拒绝；单元/契约：manual-entry-voucher 读券/核销 e2e 24 tests、开台 vs 删除空间真实库并发、范围内 134 suites/1272 tests（含会员卡/续费/自动结账/餐饮手工录单相关单测）；未对倒计时自动结账做真实库专项复测（依赖既有回归） |
- 发布顺序、回退方案与恢复位置：
  - 发布顺序：① 先备份数据库并执行增量兼容迁移（`prisma migrate deploy`，3 个迁移均向后兼容；重点确认下游无「销售单↔现金流一对一」假设，因为 `20261220120000` 放宽唯一约束）；② 发布 server（建议初始 `SPACE_PACKAGE_ENABLED=false` 或先仅验证门店开启）；③ 发布 purelyProfit 与 purelyClub 新版本，确认两端可识别 `packageKind/spacePackage` 与开台凭证；④ 确认识别新套餐的版本已覆盖后，再开启 `SPACE_PACKAGE_ENABLED=true` 并按门店开放新建/销售；不支持套餐的旧端不得按普通券售卖或开台（服务端对缺 `openQuoteVersion/idempotencyKey`、错误用途、餐饮券已强制拒绝，但发布流程仍应强制先升级两端）。
  - 回滚：① 先设 `SPACE_PACKAGE_ENABLED=false` 关闭新建/编辑与新售；已售券的查询、读券、开台、结账、合法退款保持可用（已用 `test/s11-space-package-rollback-switch.real-db.e2e-spec.ts` 真实验证）；② 如需回滚前端，保留 server 当前版本与已生成数据；旧端不得将套餐券按普通券核销或售卖（服务端拒绝缺凭证/用途错误）；③ 数据库迁移回滚不优先执行；如必须回滚 `20261220120000`，先确认无一单多现金流再执行迁移注释中的恢复唯一索引 SQL；回滚新增表/列前需确认无已售套餐数据并保留备份。本次业务资金/权益规则本期未新增已履约整券撤销/部分退款，售后按 S07/S12 边界走人工。
  - 恢复位置：三仓均停留在任务分支 `feat/group-buy-package`，所有改动未提交；任务前基线分别为 server `679480a7` / purelyProfit `f4e2d4d0` / purelyClub `0fcc2a7`。发布前需人工审阅并提交、打版本 tag；回退 S12 口径修复可按上列文件 `git diff` 定位，完整回退到基线需清理未跟踪新增文件（含本执行文档与 S11/S12 测试/脚本；建议提交后再发布）。
- 未验证项 / 手工验收步骤（与 S11 同样如实保留）：
  1. 真实浏览器 PC/窄屏实测：未执行（需启动隔离库完整后端登录/SMS 开发验证码/Redis 会话与 purelyProfit `pnpm dev`；已检测 Chrome/Playwright 可用）。当前以 jsdom 组件单测 + 类型检查 + 生产构建为 UI 证据。手工步骤：按 S11 记录第 1–4 步（启动隔离后端→建非餐饮套餐→C 端购买→商家去核销/开台/结账→PC/窄屏检查布局与改码/关弹窗恢复）。
  2. 微信小程序开发者工具/真机实测：未执行（需微信开发者工具开启服务端口、真实 `wx.login`/后端联通、测试门店与 C 端账号；已检测 `/Applications/wechatwebdevtools.app`）。当前以 vitest 组件/映射 + `tsc --noEmit` + `build:weapp` 为证据。手工步骤：微信开发者工具打开 `purelyClub/dist`，按 `serviceDetail`→下单支付→`orders`→`orderDetail`（含自核销→待商家开台→已开台）路径实测，并断网重连/切换账号核对 socket 刷新与缓存隔离。
  3. 真实微信支付/回调/退款出款：未执行（本步以余额/0 元/退款占位与单测 mock 覆盖；需测试商户号环境验证下单、支付结果未知、回调重放、`PROCESSING→SUCCESS`、退款出款与对账）。
  4. 长期高并发压测（如持续并发开台/结账/退款）未做，仅做确定性同步屏障并发用例。
- 结果：通过（三仓质量门/差异复核/隔离库 19 项数据对账与 7 suites 21 tests 真实库回归全部通过；S12 发现并修复 4 处 S10/S11 统计与交班口径缺陷，第 8 节 12 条用例中 10 条通过、2 条部分通过[09 真实微信支付/退款出款未实测、11 PC/窄屏与小程序真机交互未实测]；12 号兼容回归通过，其中倒计时自动结账为既有单测回归、未做真实库专项复测；无未解决代码阻塞）。
- 阻塞/风险与遗留：
  - 真实浏览器/小程序真机交互与真实微信支付/退款出款仍未实测，发布前需按上文手工验收步骤补证；不能把单测/构建等同于端到端实测通过。
  - 迁移放宽现金流 `sale_order_id` 唯一约束，发布前需确认无下游一对一假设；`sale_orders.total_quantity` 沿用明细行合计（含系统行）口径，与结算层件数口径不同；真实库脚本依赖本地 PostgreSQL 与完整迁移链；测试夹具/部分测试文件超 400 行（Rule 10 提醒级）。
  - 本次修复统一了看板/统计/报表/交班中自助下单与套餐已付口径，但未新增真实浏览器展示回归截图；前端展示字段仍以 S08/S06 组件单测与类型检查为当前证据。
- 下一步：无编码步骤剩余（S01–S12 已全部完成并勾选）；发布前由用户审阅三仓未提交改动、提交并打 tag，按发布/回退顺序执行，并在测试环境补齐真实微信支付、PC/窄屏与小程序真机验收证据。

---

# 截图问题修复记录（2026-12-20）

> 本段为独立追加记录，不覆盖上方 S01–S12 历史记录。三仓均保留原有未提交改动，未自动提交/推送/操作生产数据，未发起真实扣款或退款。

## A. P0 支付被错误拦截

- 根因：`ClubProductViewService.toClubProduct` 仅在 `catering_fixed` 分支写入顶层 `packageVersion`，`space_fixed` 只返回 `spacePackage`，导致 C 端 `product.packageVersion=undefined`；而券报价接口返回真实模板版本号（如 2）和非空 `quoteVersion`。小程序 `isVoucherQuoteAligned` 用缺失版本按 0 比较，判为不一致，在创建订单前刷新详情+报价并弹出“套餐或价格已更新，请确认最新内容后再支付”，重试仍拿到相同缺失版本而一直无法支付。
- 修复：`src/purely-club/products/club-product-view.service.ts` 为 `space_fixed` 顶层返回当前模板快照的 `packageVersion.version`（正整数模板版本号，不是版本行 ID、不是 `quoteVersion`）；普通券/餐饮/独立服务口径不变，不混入餐饮 `packageItems`。补充 `club-product-view.service.spec.ts` 契约断言（修复前失败、修复后通过），并在 `purelyClub` 补充 `productService.mapper` 保留 `packageVersion`、`isVoucherQuoteAligned` 缺版本拦截与规格映射断言；购买锁、幂等键、未知结果查原单与真实报价校验未放宽。
- 验证：server 定向 Jest（club-product-view、validator、voucher-order-space-package helper/feasibility）通过；purelyClub 定向 Vitest（mapper、serviceDetail.utils、详情卡/订单页）通过；server typecheck、purelyClub tsc 与 `pnpm build:weapp` 通过。
- 剩余阻塞：真实微信支付、余额/积分/0 元端到端与真机/浏览器交互需在具备测试环境后复测；本次未执行真实扣款。

## B. 两端显示套餐子商品缩略图

- 根因：server 的 options/模板/券单快照链路已带图片字段（`imageUrlSnapshot` → `imageUrl`），但 `purelyProfit` 商品候选/已选行/修改回显/预览未渲染图片；`purelyClub` `SpacePackageDetailCard` 与 `OrderSpacePackageCard` 明细行为纯文字，未渲染每行自己的 `imageUrl`。
- 修复：`purelyProfit` 复用 `ProductAvatar`（自带加载失败回退占位）在候选（`MarketingSpacePackageGoodsPicker`）、已选明细、编辑回显行（`MarketingSpacePackageEditor`）与预览（`MarketingSpacePackagePreview`）展示子商品缩略图，补充“多规格”标识与相关样式，未改动原有搜索/分类/库存/数量/选中态/底部保存；`purelyClub` 新增 `SpacePackageLineThumb`（复用 `resolveImageSrc`，`Image` 失败或无图时降级占位，换图重置失败态），接入详情卡与订单冻结快照卡，保持左图/中间名称规格数量/右侧参考价布局，不能用套餐封面冒充，也不逐行请求接口。
- 验证：purelyProfit 编辑器测试断言候选图片 URL 与规格保存；purelyClub 详情卡测试断言仅渲染有图行的 `img`、无图服务行降级；订单详情测试断言冻结规格展示；均通过。
- 剩余阻塞：未在真实小程序/浏览器检查小程序可访问域名与对象存储图片实际加载；如生产图片为相对路径或未配置业务域名，仍需按部署环境核对（本次未新增图片存储）。

## C. 非餐饮固定套餐支持规格商品

- 根因：`GET marketing/products/space-package/options` 未返回 `specGroups` 且使用 `take: 500` 本地过滤；`marketing-space-package.validator.ts` 按 `goods:{productId}` 合并与建行键，完全忽略规格；模板/券单/会话履约未保存规格快照。
- 修复（server）：
  - Prisma 增量兼容迁移 `20261220130000_add_space_package_spec_snapshot`：模板行/券单冻结行补充 `spec_signature`、`base_price_fen`、`spec_extra_amount_fen`，新增 `marketing_product_space_package_line_specs`、`club_voucher_order_space_package_line_specs` 快照表（保存选项 ID、组/选项名称、加价、排序），会话履约行补充 `spec_signature`、`specs_snapshot`；旧无规格行以默认空签名/零加价保留并回填 `base_price_fen = 原单价`。
  - 复用商品未删除规格宿主 `ScanOrderingMenuProduct`（含 `isActive=false` 的幽灵宿主），过滤停用规格组/选项，校验归属/必选/单选/多选/最少/最多；每份行参考价按整数分 `(商品基础价 + 合法加价合计) × 每份数量` 计算；行键按商品 ID + 规范化规格签名（选项升序去重，顺序不同合并、不同组合分行，无规格兼容 `goods:{productId}`）；保存/报价/新增更新 DTO/上架复检全链路生效，规格删除或停用后新售复检拒绝，已售快照不替换。
  - 券单冻结行、读券、开台会话履约、商家券单摘要、小票映射/云打印/ESCPOS 打印明细同步规格快照；库存聚合仍按 `Product.id` 汇总（同商品不同规格行共享库存，不重扣）。
  - `space-package/options` 增加服务端 `keyword/categoryName/cursor/limit` 游标分页并返回 `nextCursor` 与过滤后的 `specGroups`，前端循环拉取全量分页，不再依赖单页截断，未调大上限、未因查规格过滤无规格商品。
- 修复（purelyProfit）：表单类型/请求 DTO/响应映射/报价签名/编辑回填/脏检查同步 `specOptionIds`；商品选择器复用 `SpecOptionGroups`、`useSpecSelection` 支持默认项、必选/单选/多选/上限、停用项、规格加价与编辑回显，失效组合显式提示并保持空选择不静默套默认项；切换商品重置选择；已选行/预览显示具体规格名而非分类名；仅改规格也会改变签名并触发新版本与重新报价。
- 修复（purelyClub）：商品详情与券单详情类型/mapper 映射冻结 `specs`/`specNames`，两张卡展示冻结规格名，订单以购买快照为准。
- 验证：
  - `prisma validate`/`prisma generate` 通过；隔离库 `purelyprofit_fix_verify` 全迁移链 `prisma migrate deploy` 通过；隔离旧库插入旧无规格行后执行新迁移，回填结果 `base_price_fen=1000`、`spec_extra_amount_fen=0`、`spec_signature=''`，行金额保持不变（临时库已清理）。
  - server 新增/更新单测覆盖：同商品基础价 10 元小份×2/大份+3 元×1 每份 33 元；买 2 份快照数量 4/2、行金额 4000/2600；共享库存聚合 6 件；选项顺序变化合并、不同组合分行；必选/单选/多选上限/停用项拒绝；无规格行兼容；订单快照冻结规格；以上通过。
  - 前端新增/更新单测覆盖：规格行键/合并/回显/签名；候选图+多规格选择保存；失效回显提示；options 分页与规格映射；纯利宝详情卡/订单详情规格与缩略图；均通过。
- 剩余阻塞：真实浏览器/小程序真机交互、真实测试环境从点击→建单→确认支付→生成券码→订单详情链路未执行（需隔离后端/测试门店/测试支付环境）；三张原始截图文件未出现在提供目录中，界面复现依据任务文字描述，未产出修复前后截图；真机需复核图片域名与规格弹窗窄屏布局。
