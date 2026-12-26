# NestJS 8 核 16GB 单机性能优化实施记录

> 状态标记统一为：`[ ]` 待执行、`[-]` 执行中、`[x]` 已完成并验证、`[!]` 存在阻塞或尚未验证。
> 每完成一个实施步骤并验证后立即更新本记录；未实际执行的验证不会标记为完成。

## 1. 优化背景

- 目标部署：8 核 CPU / 16GB 内存单机，PostgreSQL、Redis、NestJS 同机部署，NestJS 使用 Cluster 多 Worker。
- 本次目标：在保持现有业务口径、金额精度、权限隔离、API 合同与历史数据兼容的前提下，优化已确认的高优先级性能瓶颈：
  1. 利润明细查询中自助下单正向行与抵扣行的配对算法存在跨订单重复扫描。
  2. 销售记录报表在同一批订单上重复计算订单级金额。
  3. 顺带检查与上述两个 P0 模块直接相关的 CSV 流式导出背压/断开处理、数据库查询计划、Redis 缓存与 k6 压测脚本失效问题。
- 约束：不引入 Go、不拆分微服务、不增加服务器与付费云服务；不通过无限增加 Worker / 连接池 / 内存上限 / 缓存时间制造表面提升。

## 2. 当前代码版本与运行环境

检查时间：2026-12-26

- 主仓库路径：`/Users/f0rest/Mac/project/React/purelyprofit-server`
- Git 分支：`main`
- HEAD：`f11ad063`（`fix(membership): 统一 AGES会员展示名称、年度有效期 365 天并补全续费价 DTO 校验`）
- 工作区状态：仅存在未跟踪文件 `.env.bak.20261128`，未覆盖或清理用户现有文件。
- 历史工作树：`/Users/f0rest/.codex/worktrees/b39e/purelyprofit-server` @ `0bbfefef` 仅作历史参考，未合并其部署配置。
- 工具链：
  - Node.js `v26.13.0`
  - pnpm `11.28.9`
  - Prisma `7.8.0`
  - 本机 PostgreSQL `16.14`（localhost:5432，本地开发库 `purelyprofit`，未做破坏性操作）
  - 本机 Redis `8.8.0`（localhost:6379，`maxmemory=0`，未执行 FLUSHALL/FLUSHDB）
  - 本机为 macOS x64 16 逻辑核 / 64GB 内存开发机，**不等同于 8 核 16GB 生产服务器**。
  - 本机无 `k6`、`psql`、`docker` 可执行文件；数据库检查通过 Node `pg` 客户端连本地隔离临时库完成，k6 仅做语法/场景静态验证，实际压测标记为待目标环境执行。
- 第二轮补漏（基于独立复查反馈，2026-12-26）：
  - 修复 CSV 两趟扫描并发退款导致的汇总/明细金额不一致（改为单趟扫描 + 临时文件快照 + (date,id) keyset 续扫）。
  - 修复 k6 小数 `rate` 初始化失败、`handleSummary` 分接口指标恒空、F 场景缓存 Key 重复、capacity 连续爬坡缺少逐档稳定统计；本机仍无 k6 可执行文件，使用真实 k6 v2.4 报错契约 + Node 模拟 k6 运行时对 options/summary/场景执行做验证。
  - 销售报表基准改为直接调用真实 `SalesRecordReportService.getReport` 并交替采样；优化报表聚合为整数分累计、缓存日期格式化、单趟遍历并复用可见行。
  - 补充 event loop delay / utilization 轻量监控指标。
- 生产部署模板配置（未改动）：
  - `deploy/systemd/purelyprofit-server.service`：`CLUSTER_WORKERS=4`，`ExecStart=/usr/bin/node --max-old-space-size=1024 dist/cluster-main.js`
  - `deploy/production.env.example`：`DATABASE_POOL_MAX=12`
  - 连接预算：`4 Worker × 12 = 48 < PostgreSQL max_connections 100`，与上一窗口结论一致。

## 3. 优化前性能基线

见 `scripts/bench-profit-detail.ts` 与 `scripts/bench-sales-report.ts` 运行结果（固定随机种子、2 次预热 + 7 次采样中位数，记录 CPU、RSS、Heap Used 与输出摘要）。

- [x] 利润明细基准（优化前快照：`docs/performance/baseline-profit-detail.json`）
  - 工具：`node -r ts-node/register/transpile-only --expose-gc scripts/bench-profit-detail.ts`
  - 固定种子 `20261226`，2 次预热 + 7 次采样中位数；含 1000 / 6000 / 10000 / 30000 / 100000 行、无抵扣 / 低比例 / 高比例 / 单一超大订单。
  - 代表性基线：30000 行 + 1000 抵扣配对 537.164ms、完整聚合 633.971ms；无抵扣 30000 行聚合 63.189ms。
- [x] 销售报表基准
  - 第一轮快照 `docs/performance/baseline-sales-report.json` 由旧模拟流水线生成，仅作历史参考（口径已废弃）。
  - 第二轮基准改为直接调用真实 `SalesRecordReportService.getReport`，对照组为同轮交替采样的旧 `buildReport` 调用序列（使用生产原语），结果快照 `docs/performance/sales-report-service-snapshot.json`；固定种子 `20261226`，2 预热 + 7 次交替采样（AB/BA）中位数，1000/5000/10000/30000 笔订单（每单 3 行、5% 退款、含团购券/台位费/零金额样本）。

## 4. 已确认的性能瓶颈

- [x] `resolveSelfOrderPairing` 对每个抵扣行扫描整个查询周期全部明细，时间复杂度最坏为 `O(抵扣行数 × 总明细数)`；利润明细查询会拉取整个周期明细后调用。
- [x] `SalesRecordReportService.buildReport` 先对每笔有效订单调用 `resolveSalesRecordAmountsFromOrder`，随后 `accumulateSalesReportCsvSummary(activeOrders)` 再次对同一批订单调用同一金额计算，造成重复金额计算、可见行展开与团购券折损计算。
- [x] 销售记录 CSV 流式导出原先逐行硬写 `reply.write` 无背压等待，客户端断开后导出循环仍继续分页查询数据库。
- [x] 数据库查询计划与 Redis/运行时检查（步骤 8，见 §7.1）：利润明细销售行查询 SQL 实跑 73.92ms / 30k items，Prisma 生成两次 `sale_orders` 关联（orderBy 关系排序 + 过滤）并全表排序；销售报表明细关联加载走 `sale_order_items_pkey` 扫描 90k 行过滤出 25,917 行（21.29ms）。隔离验证候选索引 `(order_id, id)` 后 Planner 仍选择 pkey（18.39ms vs 18.65ms），无收益，未新增索引/迁移。
- [x] k6 压测脚本路由与指标核查（步骤 9，已修复，见 §7.2）：旧脚本 3 个路由已失效、存在 `sleep(1)` 把 VU 当 QPS、200 即成功、waiting 误记为 DB 耗时、全部命中同一缓存 Key 等问题，已重写为到达率模式 + 响应结构校验 + 按接口指标 + 场景档位 A~I。
- [x] CSV 导出并发一致性：原两趟扫描在导出中途发生退款/新增/删除时汇总与明细不是同一快照；已改为单趟扫描写临时文件、扫描完成后再写汇总头并回读文件，且按 (date,id) keyset 续扫避免锚点行删除丢页。
- [x] k6 脚本初始化/统计/容量/缓存场景：rate 必须整数（统一 10s 时间窗），分接口指标从 `data.metrics` 读取，F 场景按 scenario 全局迭代序号生成唯一分钟窗口，capacity 改为预热 + 逐档 constant-arrival-rate 稳定负载并输出每档独立统计。
- [x] 销售报表真实 Service 计算耗时：改单趟遍历、整数分累计、日期格式化缓存、避免重复 Decimal 转换；真实 Service 同轮交替对照下降 21.6%~33.4%。
- [x] Event Loop 监控：`observability` 进程快照新增 event loop delay P95/Max、采样分辨率与 event loop utilization 指标（不引入新依赖/高频日志）。

## 5. 详细实施计划与 6. 执行状态

| 步骤 | 内容 | 状态 |
| --- | --- | --- |
| 1 | 确认仓库/版本/环境/规范，建立实施记录 | [x] |
| 2 | 编写并运行优化前性能基线脚本（利润明细、销售报表） | [x] |
| 3 | 优化 `resolveSelfOrderPairing` 算法与利润明细调用路径 | [x] |
| 4 | 建立确定性差分验证并验证利润明细业务一致性与性能 | [x] |
| 5 | 优化销售报表重复金额计算（复用订单级金额） | [x] |
| 6 | 优化销售记录 CSV 流式导出背压与断开停止查询 | [x] |
| 7 | 销售报表、CSV 及关联业务回归验证 | [x] |
| 8 | PostgreSQL EXPLAIN 检查、Redis 缓存与 Node.js 运行时检查 | [x] |
| 9 | 修复 k6 压测脚本路由、指标与混合场景（含第二轮 rate/统计/容量/缓存修正） | [x] |
| 10 | 当前环境可执行的性能/负载验证与阻塞记录 | [x] |
| 11 | 独立代码审查、类型检查、构建、规则检查、最终验收报告 | [x] |

### 7.1 数据库 / Redis / Node 检查记录

- **隔离验证方式**：通过 Node `pg` 在本地 PostgreSQL 16 创建临时库 `purelyprofit_perf_iso`（不影响现有 `purelyprofit` 库），执行 `prisma migrate deploy`（278 条迁移全部成功，7.1s），写入 3 门店 × 10,000 订单 × 3 商品行 = 90,000 `sale_order_items`、30,000 `sale_orders`、600 `sale_order_refunds`、6,000 `cost_records`；验证完成后 `DROP DATABASE ... WITH (FORCE)` 清理。
- **实际 SQL 采集**：通过 `PrismaClient` query 事件采集 `fetchProfitRows` / `queryReportOrders` / `querySaleOrdersForCsv` 生成的真实 SQL 并执行 `EXPLAIN (ANALYZE, BUFFERS)`。
- **利润明细 `fetchProfitRows`（单店 30 天 = 30,000 商品行）**：
  - `sale_order_items` 分页查询：Execution 73.92ms（current month 10,000 行，top-N heapsort 2.8MB），Prisma 对 `orderBy: [{ order: { date: 'asc' } }, { id: 'asc' }]` 生成两次 `sale_orders` LEFT JOIN + 一次 `sale_order_refunds` LEFT JOIN，并多次 Seq Scan `sale_orders`（30k 行）。
  - `cost_records`：Execution 2.47ms，命中 `(store_id, date)` 索引。
  - 上一周期 raw SQL：Execution 1.56ms。
- **销售报表 `queryReportOrders`（单店 30 天 = 8,639 订单）**：
  - 订单主查询：Index Scan `sale_orders_store_id_date_id_idx`，Execution 4.40ms。
  - 退款关联：Seq Scan `sale_order_refunds`（600 行，过滤后 172 行），Execution 0.285ms。
  - 商品明细关联：`WHERE order_id IN (8639 参数)` 走 `sale_order_items_pkey` Index Scan，读取 90,000 行过滤出 25,917 行（Rows Removed by Filter: 64,083），Execution 21.29ms，Prisma 端总耗时 65.23ms（大量 IN 参数序列化/规划）。
  - 空间会话关联：Seq Scan `space_sessions`（空表），Execution 0.012ms。
- **销售 CSV 批量查询（500 单/批）**：6 条 SQL，订单主查询 0.30ms（命中 `sale_orders_store_id_date_id_idx`），商品明细 1.21ms（Bitmap Index Scan `sale_order_items_order_id_created_at_idx`），其余关联均 <0.1ms。
- **候选索引实验**：在临时库创建 `(order_id, id)` 索引并 ANALYZE 后重跑报表商品明细查询，Planner 仍走 `sale_order_items_pkey`，18.39ms vs 无新索引 18.65ms，无实际收益，故不新增迁移/索引。
- **结论与后续**：
  - 不新增索引/迁移（无证明有收益的候选；避免增加写放大）。
  - P2 后续优化项：利润明细分页查询由 Prisma 关系 orderBy 产生重复 `sale_orders` 关联；如需进一步优化，应改写为单次 JOIN 的只读原生 SQL 并单独验证时区/Decimal 映射，本轮未在缺少真实规模数据下冒险改写。
  - P2 后续观察项：大周期报表 Prisma 关联加载使用超大 `IN (...)` 参数列表（8k+），Prisma 端反序列化/规划开销高于 SQL 本身；受 60s/120s 缓存与 15/30s 后台刷新保护，建议目标机压测确认是否成为瓶颈后再评估分页聚合或关系加载策略。
- **Redis 检查**：
  - `buildProfitDetailCacheKey` / `buildProfitReportCacheKey` 包含 `storeId + scope(owner/sub_account) + period + year + 日期/区间字段`，`buildSalesReportCacheKey` 包含 `scope + period + year + customDate + rangeStartDate/rangeEndDate`，不同门店、主/子账号、周期与会员历史限制互相隔离。
  - TTL：利润详情/报表 120s、refreshAfter 30s；销售报表 60s、refreshAfter 15s。`RefreshableCacheService.getOrLoadRefreshableJson` 已有同 key inflight 请求合并（promise 复用 + finally 清理）、旧值版本比较写回（`writeRefreshableJsonIfNotNewer`）与 `taskKey` 后台刷新去重；未修改 TTL/策略。
  - 本次未新增或修改 Redis key/TTL/淘汰策略；压测脚本已通过多门店/多周期轮询与 F 场景 custom_range 避免全部命中同一缓存 Key。
- **Node.js 运行时**：
  - `src/observability/*` 覆盖进程 CPU、RSS、heapUsed/heapTotal、HTTP 路由耗时/慢请求、SQL 慢查询、Redis 慢命令、缓存预热慢 key 与健康检查。
  - 第二轮新增 `src/observability/event-loop-metrics.ts`（`perf_hooks.monitorEventLoopDelay` resolution=20ms + `performance.eventLoopUtilization`），在 `getHealthSnapshot()` / runtime metrics 的 `process` 中输出 `eventLoopDelayP95Ms`、`eventLoopDelayMaxMs`、`eventLoopDelayResolutionMs`、`eventLoopUtilizationPercent`。注意 delay 原始直方图读数空闲基线约为 resolution，告警应按相对增量判断；指标按读取窗口 reset，读取开销固定、无日志。
- **Prisma 连接池**：`src/prisma/prisma.service.ts` 的 `resolveEffectivePoolMax` 已按 `min(floor(pgMax/workers)-2, configuredPoolMax)` 收敛；当前 4 worker × 12 = 48 连接，PG max_connections=100，余量 52。未调整。

### 7.2 k6 压测脚本修复记录

- 已核对真实 Controller 路由（`src/purely-profit/.../*.controller.ts`、`src/purely-club/.../*.controller.ts`、`src/purely-pulse/.../*.controller.ts`）与 DTO：
  - 修复 `/profit/business-analysis/overview` → `/api/business-analysis`
  - 修复 `/club/member/snapshot` → `/api/club/member/account`
  - 修复 `/club/orders` → `/api/club/scan-ordering/orders?limit=20`
  - 新增真实路由：`/sales/orders`、`/sales/orders/report`、`/profit-detail`、`/profit-detail/report`、`/products`、`/spaces`、`/business-analysis`、`/club/scan-ordering/menu?sessionId=`、`/club/member/account`、`/club/scan-ordering/orders`、`/pulse/dashboard/home`、两个 CSV 导出接口。
- 指标修复：移除 `sleep(1)` 与 `ramping-vus` 造成的 VU=QPS 假象，改用 `constant-arrival-rate`；校验 HTTP 200 + JSON/CSV 响应结构与业务字段；按接口拆分 `duration_* / ttfb_* / requests_* / errors_*` 指标；全局 `errors` 与 `http_req_failed` 双阈值；`res.timings.waiting` 仅记为 TTFB，不再标为 DB 耗时。
- 第二轮修正：
  - k6 arrival `rate` 仅接受整数：统一用 `rate = round(QPS × 10)` + `timeUnit: '10s'`，保留 0.1 QPS 精度，修复 exports/individual/D 模式初始化报错。
  - `handleSummary` 改为从 `data.metrics['requests_*'/'duration_*'/'ttfb_*'/'errors_*']` 读取，修复 `byEndpoint` 恒为空；`config.targetRps` 输出实际注册的 scenario 配置。
  - capacity：预热档（默认 10 QPS/60s，可 `LOADTEST_WARMUP_RPS=0` 关闭）+ 每档 `constant-arrival-rate` 顺序稳定运行（默认档位 30/50/100/150/200 QPS，每档 120s），新增 `runCapacityTier` 与逐档指标，`capacityTiers` 输出每档 target/实际 QPS、P50/P95/P99、错误率与 warmup 标记。
  - F 缓存未命中场景：用 `exec.scenario.iterationInTest` 生成 30 天 × 1440 分钟=43200 个不重复时间窗（`custom_range` 1 小时窗口），避免同一 VU/不同 VU 重复命中旧 Key。
  - 本机无 k6 可执行文件；已用 Node ESM + k6 API 模拟运行时验证：mixed/individual/exports/capacity 四种模式初始化成功、所有 `rate` 为整数、capacity 生成 6 个顺序稳定档位、F 场景 60 次请求产生 60 个唯一 URL、`handleSummary` 的 `byEndpoint`/`capacityTiers`/`targetRps` 非空且结构正确、缺 token 场景正确跳过。真实 k6 运行仍需目标机执行。
- 缺失鉴权/会话数据的场景在初始化阶段跳过并在报告中列出，不发送无效请求。
- 支持 `LOADTEST_PROFILE=A~I`（A 日常、B 多店经营分析/月报、C 高峰普通+大周期利润、D 普通+CSV 导出、E 缓存命中、F 缓存未命中 custom_range、G 同店同周期并发报表、H 多店多周期报表、I 长时间持续负载）、`LOADTEST_MODE=mixed|individual|capacity|exports`、环境变量覆盖门店列表/周期/目标 QPS/持续时长/速率档位/导出 QPS/VU/阈值/摘要输出路径。
- 默认混合权重：扫码菜单 25%、销售记录列表 20%、会员账户 10%、用户扫码订单列表 10%、商品查询 5%、空间查询 5%、经营分析 8%、利润明细 7%、销售报表 5%、Pulse 首页 5%（合计 100%）。
- **未实际执行 k6**：本机没有 k6 可执行文件（`which k6` 为空），已完成 ESM 语法检查（`node --check`）；实际混合负载与 10~200 QPS 分档在目标 8 核 16GB 服务器执行，命令见 §14。

## 7. 实际修改文件

| 文件路径 | 修改内容 | 修改原因 |
| --- | --- | --- |
| `src/purely-profit/commerce/sales-item-pairing.utils.ts` | 重写 `resolveSelfOrderPairing`：按「订单桶 / 商品名（含规格前缀）/ 行金额」建过滤索引，惰性游标选择最小下标候选，保持精确利润优先/首个兜底语义；新增可选 `getOrderId` 读取器；无抵扣行快速路径 | 消除 `O(抵扣行数 × 总明细数)` 跨订单扫描与临时映射对象 |
| `src/purely-profit/dashboard/profit-detail/profit-detail.domain.ts` | `resolveSelfOrderExcludedIndexes` 直接传查询行 + `order.id` 读取器，合并排除下标不再复制数组/重建 Set | 去除 30k 级临时对象与集合拷贝 |
| `src/purely-profit/operations/sales-record/sales-record-report-csv.ts` | `accumulateSalesReportCsvSummary` 支持传入 `amountsByOrderId` 复用订单级金额；新增带背压的 `writeSalesReportCsvRowsAsync` | 消除报表金额重复计算；CSV 批量写入等待 drain |
| `src/purely-profit/operations/sales-record/sales-record-report.service.ts` | `buildReport` 复用同一份金额结果与单次件数累加；CSV 两趟扫描增加断开检查与背压等待、关闭连接保护 | 消除重复金额计算，客户端断开后停止查询数据库 |
| `src/shared/stream-export.utils.ts` | 导出 `writeCsvChunk` 背压写入能力供销售报表 CSV 复用 | 复用现有可靠流式工具，不重复实现 |
| `src/purely-profit/operations/sales-record/sales-record-report.service.spec.ts` | 新增金额计算调用次数、客户端断开不查库、backpressure drain 测试 | 锁定重复计算已消除与流式资源释放 |
| `src/purely-profit/commerce/sales-item-pairing.differential.spec.ts` | 新增确定性差分验证（内嵌优化前参考实现 + 固定种子随机数据） | 证明新旧实现逐条配对结果等价 |
| `scripts/bench-profit-detail.ts` / `scripts/bench-sales-report.ts` / `scripts/lib/perf-bench.utils.ts` | 可重复性能基准与基线快照对比工具 | 建立可量化、可复现的优化前后证据 |
| `scripts/loadtest-k6.js` | 重写 k6 压测脚本（真实路由、到达率 QPS、响应结构校验、分接口指标、A~I 场景/容量/导出档位、跳过无效场景） | 修复失效路由与错误指标，建立真实业务混合压测能力 |
| `docs/performance/baseline-profit-detail.json` / `docs/performance/baseline-sales-report.json` | 优化前基准快照 | 与优化后同口径对比 |
| `src/purely-profit/operations/sales-record/sales-record-report-aggregation.ts` | 新增 `createSalesReportRowsAccumulator`：内部行值改整数分累计、日期标签缓存、排序直接用 dayStart、可见行/金额复用 | 报表真实 Service 计算耗时降低约 30% |
| `src/purely-profit/operations/sales-record/sales-record-report-csv.ts` | 新增 `createSalesReportCsvSummaryBuilder`（整数分累计）、`serializeSalesReportCsvRows`，`buildCsvRowFromOrder` 接受预计算金额 | 汇总结算复用同一金额且避免逐单 Decimal 转换 |
| `src/purely-profit/operations/sales-record/sales-record-report.service.ts` | 报表单趟遍历复用可见行/金额；CSV 单趟扫描 + 临时文件 + 回读流式写出 + `(date,id)` keyset 续扫 + 断连清理 | 修复并发快照不一致，继续有界内存/背压 |
| `src/purely-profit/operations/sales-record/sales-record-export.query.ts` | CSV 分页由 Prisma `cursor+skip` 改为 `(date,id)` keyset where 下推 | 锚点订单被删除时不再漏页 |
| `src/purely-profit/operations/sales-record/sales-record-item-aggregation.ts` | `buildVisibleSalesRecordRows` 改单次循环构建 | 去掉每单多余中间数组/对象 |
| `src/purely-profit/operations/sales-record/sales-record.domain.ts` | 新增 `resolveSalesRecordAmountsWithRowsFromOrder` 返回金额+可见行 | 供报表/CSV 复用同一份可见行 |
| `src/observability/event-loop-metrics.ts`、`observability.protocol.ts`、`runtime-metrics.snapshots.ts` | 新增 event loop delay/utilization 指标，模块加载即启动采样 | 目标机容量压测可观察事件循环阻塞 |
| `src/bootstrap/all-exceptions.filter.ts` | 响应已发出/销毁时跳过二次响应写回并兜底捕获写回异常 | 防止流式响应异常触发 ERR_HTTP_HEADERS_SENT / unhandledRejection |
| `src/shared/streaming-csv-reply.fastify.spec.ts` | 真实 Fastify/Nest 流式生命周期与客户端取消集成测试（5 用例） | 验证 hijack/过滤器/背压断连修复 |
| `scripts/bench-sales-report.ts` | 基准改为真实 Service `getReport` + 旧调用序列交替采样；输出快照 `docs/performance/sales-report-service-snapshot.json` | 消除基准与实际实现偏差，降低采样顺序偏差 |
| `src/purely-profit/operations/sales-record/sales-record-report-temp-file.ts` | 临时 CSV 顺序写入、校验后按块回读（FileHandle + StringDecoder） | 缩小 service 文件体积，集中管理有界内存回读 |
| `docs/performance/sales-report-service-snapshot.json` | 真实 Service 基准快照（含 JSON/CSV 摘要） | 供 `--compare` 校验输出一致与性能回归 |
| `docs/performance/nestjs-8c16g-optimization.md` | 本次实施记录（含第三轮补漏） | 记录基线、改动、验证、阻塞与上线/回滚方式 |

## 8. 优化前后对比

### 8.1 利润明细配对与聚合（本机 macOS x64 16 逻辑核开发机，2 预热 + 7 次中位数）

优化前数据来自 `docs/performance/baseline-profit-detail.json`；优化后为最终复测（`--skip-legacy-timing --compare=...`）。同机不同时间 CPU 频率有波动，首轮优化后复测（30000 行 + 1000 抵扣：配对 20.724ms / 聚合 69.287ms，对比基线 25.92× / 9.15×）与最终复测均已远高于验收线。

| 数据量 | 抵扣数量 | 配对优化前(ms) | 配对优化后(ms) | 配对提升 | 聚合优化前(ms) | 聚合优化后(ms) | 输出一致 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 1000 | 0 | 0.144 | 0.145 | 0.99× | 4.420 | 2.372 | 一致 |
| 1000 | 50 | 1.631 | 0.630 | 2.59× | 7.241 | 2.558 | 一致 |
| 1000 | 300 | 12.591 | 0.942 | 13.37× | 20.103 | 1.868 | 一致 |
| 6000 | 0 | 0.257 | 0.249 | 1.03× | 20.265 | 9.295 | 一致 |
| 6000 | 300 | 35.850 | 1.705 | 21.03× | 58.605 | 9.482 | 一致 |
| 6000 | 1800 | 333.655 | 3.037 | 109.85× | 379.373 | 7.795 | 一致 |
| 6000 单一超大订单 | 300 | 61.770 | 2.081 | 29.68× | 67.344 | 9.580 | 一致 |
| 10000 | 0 | 0.468 | 0.265 | 1.77× | 33.076 | 13.561 | 一致 |
| 10000 | 500 | 92.285 | 3.036 | 30.40× | 125.921 | 14.825 | 一致 |
| 10000 | 3000 | 1025.538 | 5.643 | 181.72× | 1066.527 | 13.817 | 一致 |
| 30000 | 0 | 1.295 | 0.753 | 1.72× | 63.189 | 18.884 | 一致 |
| 30000 | 1000 | 537.164 | 10.841 | 49.55× | 633.971 | 23.750 | 一致 |
| 30000 单一超大订单 | 1000 | 1041.702 | 9.773 | 106.59× | 876.892 | 31.229 | 一致 |
| 30000 | 9000 | 10574.431 | 20.169 | 524.30× | 10778.884 | 31.955 | 一致 |
| 100000 | 0 | 5.523 | 1.683 | 3.28× | 314.923 | 49.240 | 一致 |
| 100000 | 1000 | 1908.169 | 38.730 | 49.27× | 2677.786 | 120.734 | 一致（聚合 22.18×） |

- 无抵扣场景：全部 5 档配对与聚合均未退化（快速路径只做一次线性扫描，不建索引）；30000 行最终聚合 18.884ms，基线 63.189ms。首轮曾出现 30000 无抵扣聚合单次抖动（71.597ms），最终复测与其余档位均稳定更快。
- 内存：`baseline-profit-detail.json` 与基准输出中的内存指标是每次函数执行前后的 `rss / heapUsed` 差值（非进程峰值）；初版全量索引在 100000 行 + 1000 抵扣时堆增量 90.96MB，按抵扣行所需「基础商品名 + 金额」过滤候选后降至约 25MB（RSS 增量 0.88MB），30000 行低抵扣场景未观察到明显增长。
- 正确性：16 个数据集的配对下标、聚合收入/利润/商品成本、日趋势、商品排行摘要哈希与基线完全一致；差分测试覆盖 100 组固定种子随机数据 + 边界场景。

### 8.2 销售记录报表（真实 Service 交替采样，2 预热 + 7 次中位数）

第二轮基准直接调用真实 `SalesRecordReportService.getReport`，对照组为隔离的旧版 buildReport 调用序列；两者交替执行 AB/BA 采样（消除固定先后顺序的 CPU/JIT 偏差）。输出摘要摘要比对一致。

| 订单数量 | 真实 Service(ms) | 旧调用序列参考(ms) | 耗时下降 | 输出一致 | 说明 |
| --- | --- | --- | --- | --- | --- |
| 1000 | 8.40 | 10.72 | 21.6% | 一致 | |
| 5000 | 26.05 | 39.11 | 33.4% | 一致 | |
| 10000 | 44.16 | 64.00 | 31.0% | 一致 | 前一次独立复测 37.87 vs 57.29（33.9%） |
| 30000 | 146.46 | 201.50 | 27.3% | 一致 | 前一次独立复测 102.02 vs 164.63（38.0%） |

- 第二轮优化内容：单趟遍历复用可见行与订单金额、聚合累计改整数分（去掉逐项 `Money.fromInputYuan` Decimal 转换）、日期标签缓存、排序使用 dayStart、`buildVisibleSalesRecordRows` 单次循环构建。
- 对照组使用当前已优化的共享金额/聚合原语，因此是保守对照；真实收益（相对第一轮写入的旧模拟基准 10k 282ms/30k 825ms）更大，但二者测试口径/机器状态不同，仅作量级参考。
- 旧的 `docs/performance/baseline-sales-report.json` 由第一轮模拟基准生成（10k legacy 282.09ms），现已标记为历史参考；新快照为 `docs/performance/sales-report-service-snapshot.json`。
- CSV 行渲染单趟（含订单金额计算）基准：10000 单约 74~82ms，30000 单约 195~389ms（GC/机器状态波动较大，仅作参考）。
- 调用次数证据：报表与 CSV 导出均每笔有效订单只计算一次金额；单测断言 3 笔有效订单调用 3 次（旧实现 6 次），CSV 2 笔订单调用 2 次。

## 9. 执行过的验证命令与结果

| 命令 | 结果 |
| --- | --- |
| `node -r ts-node/register/transpile-only --expose-gc scripts/bench-profit-detail.ts --save=docs/performance/baseline-profit-detail.json` | 通过，生成优化前基线快照 |
| `node -r ts-node/register/transpile-only --expose-gc scripts/bench-profit-detail.ts --skip-legacy-timing --compare=docs/performance/baseline-profit-detail.json` | 通过，16 个数据集输出摘要与配对结果一致 |
| `node -r ts-node/register/transpile-only --expose-gc scripts/bench-sales-report.ts --save=docs/performance/sales-report-service-snapshot.json` | 通过，真实 Service 与旧调用序列交替采样，输出摘要一致；快照已保存 |
| `node --experimental-vm-modules node_modules/jest/bin/jest.js --runInBand src/purely-profit/commerce src/purely-profit/dashboard/profit-detail src/purely-profit/operations/sales-record src/purely-profit/operations/handover src/observability src/shared src/app.controller.spec.ts src/redis/keys/profit-detail.cache-keys.spec.ts src/purely-profit/operations/costs src/purely-profit/operations/commission src/purely-profit/finance src/purely-profit/goods/inventory src/purely-profit/staff/employees` | **108 suites / 1074 tests 全部通过**（含真实 Fastify 生命周期、错误过滤器、全部 CSV 控制器关联测试） |
| `pnpm run typecheck` | 通过，无类型错误 |
| `pnpm run build` | 通过，TSC 0 issues，SWC 编译成功 |
| `pnpm exec prettier --write <本次修改文件>` | 通过 |
| `pnpm exec eslint <本次修改的 TS 文件>` | 通过，0 error / 0 warning |
| `node scripts/check-f0rest-rules.mjs <本次修改的生产 TS 文件>` | 通过，全部合规 |
| `node --check`（`scripts/loadtest-k6.js` 复制为 `.mjs` 后 ESM 语法检查） | 通过 |
| Node 模拟 k6 运行时验证（`/tmp/k6mock`，stub `k6/http`、`k6/metrics`、`k6/execution`） | 通过：mixed/individual/exports/capacity 初始化成功；所有 arrival `rate` 为整数；分类延迟阈值/吞吐阈值/dropped_iterations 阈值已生成；capacity 6 档稳定场景；F 单场景 60 URL 唯一、capacity 3 档共 30 URL 唯一；多门店 storeId 与 Token 一一对应；单 Token 多店只保留首店并跳过其余；完整 CSV 通过、截断 CSV 判错；`byEndpoint`/`capacityTiers`/`scenarioThroughput`/`targetRps` 非空 |
| 本地 PostgreSQL 16 临时库 `purelyprofit_perf_iso`：`CREATE DATABASE` → `prisma migrate deploy`（278 迁移）→ 写入 90k 商品行/30k 订单 → `EXPLAIN (ANALYZE, BUFFERS)` → 候选索引实验 → `DROP DATABASE ... WITH (FORCE)` | 通过，迁移 7.1s；临时库已删除，未修改现有 `purelyprofit` 库 |
| 隔离临时库 `purelyprofit_perf_seed_iso`：278 迁移后依次执行 `seed-loadtest-{stores,members,orders,finance}.mjs --yes` | 全部真实写入成功（1 门店/1 用户/1 Staff/10 员工/10 分类/200 商品/2 会员/400 订单/1600 明细/30 流水）；验证后已删除临时库 |
| `git diff --check` | 通过 |
| 真实 `k6` 可执行文件压测 / 完整全仓 `pnpm test` / E2E | 未执行：本机无 k6（`which k6` 为空且外网下载不可用），无目标 8 核 16GB 服务器与隔离业务数据；历史全仓测试存在 Mock 不一致/内存溢出风险 |

## 10. 测试结果

- 相关自动化测试：**108 suites / 1074 tests 全部通过**（扩围覆盖全部 CSV 流式控制器及关联模块；含真实 Fastify/Nest 流式生命周期 5 个用例、Excel/CSV 断连与异常用例）。
- 新增/更新测试：
  - `sales-item-pairing.differential.spec.ts`：7 个用例覆盖空数组、纯抵扣、多对多、跨订单隔离、利润优先级、规格后缀、缺失/混合 orderId、Decimal/number/string、超 10000 行、超大单订单、高抵扣比例、100 组随机差分、getOrderId 路径。
  - `sales-record-report.service.spec.ts`（19 tests）：订单金额单次计算调用次数（报表 3 次 vs 旧 6 次；CSV 2 笔订单 2 次）、客户端断开不查库、write 返回 false 时等待 drain、批次间退款时汇总/明细同快照自洽、游标锚点订单删除后按 `(date,id)` keyset 续扫不漏单、单趟扫描查询次数（500+20 单 2 次查询）。
  - `observability/event-loop-metrics.spec.ts`：event loop delay p95/max 非负、利用率 0~100、采样分辨率有效。
- 临时 CSV 文件清理验证：跑完测试后 `/var/folders/.../purelyprofit-sales-report-*` 残留数为 0。
- 未通过的验证项：无新增失败；真实 k6 / 目标机容量与全仓 E2E 因环境限制未执行。

## 11. 发现的问题及修复结果

| 优先级 | 问题 | 状态 | 证据/位置 |
| --- | --- | --- | --- |
| P0 | 自助下单配对 `O(抵扣行 × 总行数)` | 已修复 | `sales-item-pairing.utils.ts`；30000 行 + 1000 抵扣配对 537.164ms → 10.841ms |
| P0 | 销售报表同批订单重复计算订单级金额 | 已修复 | `sales-record-report.service.ts`；调用次数测试 3 vs 6，CSV 2 vs 2 |
| P1 | CSV 导出两趟扫描并发退款导致汇总与明细金额不一致（原两趟查询非同一快照；游标锚点删除还会丢页） | 已修复 | 单趟扫描 + FileHandle 临时文件 + 回读流式写出 + `(date,id)` keyset；新增批次退款与锚点删除测试；无临时文件残留 |
| P1 | k6 小数 `rate`（0.5/2.29）导致 exports/individual/D 模式初始化失败 | 已修复 | 统一 `rate = round(QPS×10)` + `timeUnit:'10s'`，rate 恒为整数；模拟 k6 运行时校验通过 |
| P1 | `handleSummary` 从初始化 Metric 对象读取导致 `byEndpoint` 恒为空、目标速率为空 | 已修复 | 改从 `data.metrics['duration_*'/'requests_*'/'errors_*'/'ttfb_*']` 读取；`config.targetRps`/`capacityTiers` 输出注册配置；模拟验证非空 |
| P1 | F 缓存未命中场景 30 天窗口重复、容量模式连续爬坡无双档稳定统计 | 已修复 | F 使用 `iterationInTest` 分钟级唯一窗口（60 次请求 60 唯一 URL）；capacity 改为预热 + 每档独立 constant-arrival-rate 场景与逐档指标 |
| P1 | 销售报表真实 Service 性能提升随采样波动、旧基准为自模拟流程 | 已修复/已验证 | 基准改为真实 `SalesRecordReportService.getReport` + AB/BA 交替采样；单趟聚合/整数分/日期缓存后 10k 约 44.16 vs 64.00ms（下降 31.0%），30k 146.46 vs 201.50ms（下降 27.3%） |
| P1 | observability 缺少 event loop delay/utilization | 已修复 | `src/observability/event-loop-metrics.ts` 接入 `process` 快照；单测通过 |
| P1 | CSV 流式响应在 Fastify 下销毁/结束后框架二次 send 触发 ERR_HTTP_HEADERS_SENT 导致 Worker 退出；客户端取消时背压等待挂起/句柄泄漏 | 已修复 | `runStreamingCsvReply` hijack + 全 CSV 控制器接入 + 过滤器守卫 + `writeCsvChunk`/`readTempCsvText` 关闭竞态处理；真实 Fastify 生命周期 5 用例通过 |
| P1 | k6 CSV 校验空数据预期值提前返回漏判、备注换行误计行数 | 已修复 | RFC4180 解析引号/嵌入 CRLF；精确预期校验提前；mock 覆盖空数据预期520判错、备注换行通过、未闭合引号判错 |
| P1 | k6 E/G 场景多门店账号仍轮询导致压测访存分散 | 已修复 | `profile.rotate=false` 固定首账号；mock 验证 E/G 12 次请求全部同门店同 Token |
| P2 | k6 capacity 模式 + D 场景未注册 CSV 导出 | 已修复 | capacity 分支补充导出场景与阈值；mock 验证场景/阈值存在 |
| P1 | CSV 临时文件回读失败时响应已发头部，客户端可能拿到残缺 CSV | 已修复 | 写响应头前校验文件大小/可读性；头部发出后回读失败 `reply.destroy()` 中断连接并记录日志；新增 2 个失败场景单测；k6 增加 CSV 结构/明细完整性校验 |
| P1 | k6 多门店共用单 Token 产生大量 403 | 已修复 | 新增 `LOADTEST_MERCHANT_ACCOUNTS` / `LOADTEST_CLUB_ACCOUNTS`；单 Token 仅回退首门店并跳过其余；mock 验证 storeId 与 Token 对应 |
| P1 | `seed-loadtest-stores.mjs` 使用不存在的 User.phone 字段导致真实写入失败 | 已修复 | 改为 `wechatPhone`；隔离临时库真实 `--yes` 执行 4 个种子脚本全部成功（临时库已删除） |
| P1 | k6 吞吐不足/丢弃迭代仍判定通过；全局延迟阈值掩盖导出与普通接口差异 | 已修复 | 每场景请求计数阈值 `count>=floor(目标×秒数×0.95)`、`dropped_iterations count<1`；按普通/报表/导出分类设置 `duration_*` 阈值与 capacity 每档阈值；输出 `scenarioThroughput`/`droppedRate` |
| P2 | F 缓存未命中在 capacity 多档之间重复 Key；默认日期窗口与种子数据错位 | 已修复 | `scenarioIndex×150000+iterationInTest` 秒级唯一窗口，落在最近 1~29 天；mock 验证跨 3 档 30 请求 30 唯一 URL |
| P2 | Event Loop 指标文档路径错误、首次读取窗口为空 | 已修复 | 文档改为 `/api/healthz`、`/api/metrics` 并说明 Worker 独立采集；模块加载即启动采样 |
| P2 | 销售报表基准 `--compare` 未校验 JSON 摘要且缺失/不一致不失败 | 已修复 | 同时校验 JSON+CSV 摘要，缺失/不一致输出 FAILED 并设置非零退出码；利润明细基准同步修复 |
| P2 | 利润明细分页 SQL 因 Prisma 关系 orderBy 产生重复 `sale_orders` 关联（隔离库 30k items 实测 73.92ms） | 记录未改 | 隔离临时库 `EXPLAIN`；改写原生 SQL 涉及时区/Decimal 映射验证，超出当前低风险改动范围 |
| P2 | 报表关联加载使用超大 `IN (...)` 参数列表（8639 个参数），Prisma 端 65ms / SQL 21ms | 记录观察 | 隔离临时库 `queryReportOrders` query 事件；受 60s/120s 缓存保护，需目标机压测确认后再决定分页聚合策略 |
| P2 | 真实 8 核 16GB HTTP 混合压测与容量分档未执行 | 待目标机验证 | 本机无 k6/无目标机；脚本与配置已修复并通过模拟运行时校验，命令见 §14 |

## 12. 尚未验证的项目

- 真实 8 核 16GB 服务器上的 k6 混合负载与分档容量验证（本机无 k6 可执行文件且外网下载不可用；独立复查环境已完成隔离 PG/Redis/NestJS/k6 短时联调，但目标机稳定 QPS、长稳与容量结论仍待实测）。
- 目标机长时间持续负载（场景 I）、真实登录鉴权全链路、各 Worker event loop/CPU/RSS 长期稳定性：需用更新后的脚本在目标机实测。
- 未执行完整全仓 `pnpm test` / E2E；已执行覆盖本次改动及关联链路的定向测试（见 §10）。

### 12.1 第三轮补漏修复记录（基于复查反馈）

- **CSV 下载完整性**：
  - 临时文件写入改为记录精确字节数，写响应头前重新打开读取句柄并校验 `stat.size === writtenBytes`；校验失败抛错由全局异常过滤器返回 JSON 错误，不会输出残缺 CSV。
  - 响应头发出后回读失败/字节数不一致：记录错误日志并 `reply.destroy()` 中断连接（不再正常 `end()`），客户端看到传输中断而非成功下载。
  - 新增单测：响应头前校验失败不写任何响应体；响应头后回读失败调用 `destroy` 且不调用 `end`；正常导出仍 `end` 一次；测试结束临时文件残留数 0。
  - k6 销售 CSV 校验新增完整性检查：BOM、`【统计汇总】`、`【订单明细】`、汇总 orderCount>0 时明细行数不得少于 orderCount；支持 `LOADTEST_CSV_EXPECT_ORDER_COUNT` / `LOADTEST_CSV_EXPECT_DETAIL_ROWS` 已知数据精确校验；利润 CSV 校验表头/结尾/可选行数；已用 mock 验证完整 CSV 通过、截断 CSV 被判定业务错误。
- **k6 多门店身份**：新增 `LOADTEST_MERCHANT_ACCOUNTS`（按门店配置 `storeId + token + 可选 periods`）与 `LOADTEST_CLUB_ACCOUNTS`（`token + 可选 sessionId`）；单 `LOADTEST_B_TOKEN` 回退仅用于第一个门店，其余门店记入 `skippedScenarios` 不再产生大量 403。mock 验证多门店请求 URL 的 storeId 与 Bearer Token 一一对应。
- **压测数据种子脚本**：`scripts/seed-loadtest-stores.mjs` 创建 `User` 改为 `wechatPhone`（`Staff.phone` 保留）；在隔离临时库执行 4 个种子脚本真实 `--yes` 写入成功（1 门店/1 用户/1 Staff/10 员工/10 分类/200 商品/2 会员/400 订单/1600 明细/30 流水），验证后临时库已删除。
- **k6 达标判定**：
  - 新增 `MIN_RPS_RATIO`（默认 0.95）、`MAX_DROPPED_ITERATIONS`（默认 0）与每场景请求计数阈值（`count>=floor(目标RPS×计划秒数×比例)`）、`dropped_iterations: count<1`；`handleSummary` 输出 `scenarioThroughput`（target/actual/required/passed）与 `droppedRate`，目标 100 QPS 实际 9 QPS 会被阈值判失败。
  - 分类延迟阈值：普通接口 `duration_*` 默认 P95<300/P99<500，复杂报表 P95<500/P99<800，CSV 导出 P95<5000/P99<10000；capacity 每档另有 `duration_<tier>` 阈值（默认 P95<500/P99<800）。不再使用会互相掩盖的全局 `http_req_duration` 阈值。
- **F 缓存未命中跨档位重复**：时间窗改为 `scenarioIndex × 150000 + iterationInTest`（秒级窗口，落在最近 1~29 天，匹配种子数据范围）；mock 验证单场景 60 次请求 60 个唯一 URL，capacity 3 个档位 ×10 次请求 30 个唯一 URL。
- **Event Loop 监控**：
  - 模块加载即启动 `monitorEventLoopDelay` 采样（另有 `startEventLoopMetrics()` 显式调用），避免首次读取窗口为空；每次 `readEventLoopMetrics()` 读取并重置窗口；每个 Worker 进程独立采集，需通过 `/api/healthz` 或 `/api/metrics` 逐 Worker 采集/聚合，监控轮询频率建议低于压测指标读取频率，避免窗口过短。
- **基准快照校验**：`bench-sales-report.ts --compare` 同时校验 JSON 摘要与 CSV 摘要，快照缺项或不一致输出 `FAILED` 并以非零退出码结束；`bench-profit-detail.ts --compare` 同步增加缺项/摘要不一致失败退出。

### 12.2 第四轮补漏修复记录（Fastify 生命周期与 k6 验收）

- **CSV 流式响应 Fastify/Nest 生命周期（P0）**：
  - `src/shared/stream-export.utils.ts` 新增 `runStreamingCsvReply(reply, stream)`：导出成功后调用 `reply.hijack()` 阻止 Nest/Fastify 再次 `send`；响应头已发出后的异常先 hijack 再抛出；响应头前异常保持正常抛出由全局过滤器返回 JSON。
  - 所有 CSV 流式导出 Controller（销售记录 2 个报表路由、利润明细、经营分析、成本、提成、财务、库存、工资报表）改为通过 `runStreamingCsvReply` 执行并返回 `undefined`，不再 `return reply` 触发二次响应。
  - `AllExceptionsFilter` 增加响应已发出/已结束/已销毁判断，跳过二次 JSON 写回并捕获写回异常，避免 `ERR_HTTP_HEADERS_SENT` 变成 unhandledRejection。
  - `writeCsvChunk` 写入前/写入后检查 `destroyed/writableEnded`，写入异常安全返回，背压等待同时监听 `drain/close/error` 防竞态挂起；`readTempCsvText` 在读取返回后也检查中断标志，确保客户端取消下载时及时关闭 FileHandle 并删除临时文件。
  - 新增真实 Fastify + Nest 生命周期测试 `src/shared/streaming-csv-reply.fastify.spec.ts`（5 用例）：正常导出、响应头前异常返回 JSON 500、响应头后连接失败中断、响应头后抛错无 unhandledRejection、客户端取消时背压写入解除等待并结束处理；全部通过。
- **k6 CSV 完整性解析（P1）**：
  - 改为按 RFC4180 解析引号/转义与字段内嵌入的 CRLF，不再用换行符计数；未闭合引号或末条记录未终止判为截断。
  - `LOADTEST_CSV_EXPECT_ORDER_COUNT` / `LOADTEST_CSV_EXPECT_DETAIL_ROWS` 精确校验提前到结构判断之前：空数据与预期 520 单时判失败；备注含合法换行的订单不再被误判。
- **k6 固定门店场景（P1）**：`pickMerchantAccount` / `pickClubAccount` 在 `profile.rotate === false`（E/G）时固定首个账号/门店，不再轮询多门店 Token；mock 验证 G/E 多门店账号下请求均落门店 1 + Token m1。
- **k6 capacity + D（P2）**：capacity 模式在注册分档场景后，若 `profile.includeExport` 或 `LOADTEST_INCLUDE_EXPORT=true`，并行注册 CSV 导出场景并纳入分类延迟/吞吐阈值；mock 验证 capacity + D 包含 `export_sales_csv`、`export_profit_csv` 与对应阈值。

## 13. 最终资源预算（基于现有配置与已验证事实）

| 项目 | 建议/现状 | 依据与状态 |
| --- | --- | --- |
| NestJS Worker | 保持 `CLUSTER_WORKERS=4`（8 核留 4 核余量给 PG/Redis/Nginx/系统） | 部署模板现状；未在目标机压测前不调大 |
| 每 Worker 数据库连接池 | 保持 `DATABASE_POOL_MAX=12`，集群模式有效值 `min(auto, configured)` | 代码已按此逻辑；4×12=48 |
| PostgreSQL 最大连接 | 100（应用占用 48，余量 52） | 配置核算；隔离库迁移/检测未修改 PG 参数 |
| V8 老生代堆上限 | 每 Worker `--max-old-space-size=1024`，4 Worker 合计 ≤4GB | systemd 模板现状；配对索引优化后 100k 行函数执行前后 heapUsed 差值从 90.96MB 降至约 25MB（非进程峰值）；仍建议目标机观察 RSS |
| Redis 内存 | 参考既有部署文档 maxmemory=1GB；本轮不调整 | 本机 Redis `maxmemory=0` 为开发默认；缓存键/TTL 未改 |
| PostgreSQL 内存 | 参考既有文档 shared_buffers≈3GB、work_mem=8MB 等；本轮不调整 | 未在目标机验证前不做新参数承诺 |
| 系统/突发预留 | 16GB 中建议保留 ≥3.5GB 余量给 OS/Nginx/突发 | 与既有容量文档一致；需目标机实测确认 |
| 参数验证状态 | 代码级提升（算法/重复计算/背压）已验证；Worker、连接池、Heap、Redis 内存参数未在目标机 8 核 16GB 上做容量压测 | 不将开发机结果宣称为生产容量结论 |

## 14. 上线验收方式

1. 代码验证（任意环境）：
   - `pnpm run typecheck && pnpm run build`
   - `node scripts/check-f0rest-rules.mjs <修改文件>`
   - `pnpm exec jest --runInBand` 针对相关 suites（见 §9 命令）
   - 基准复测：`node -r ts-node/register/transpile-only --expose-gc scripts/bench-profit-detail.ts --skip-legacy-timing --compare=docs/performance/baseline-profit-detail.json` 与 `scripts/bench-sales-report.ts --compare=docs/performance/sales-report-service-snapshot.json`（真实 Service 与同轮旧调用序列交替对照，摘要必须一致）
2. 隔离压测数据：仅对独立测试库/测试环境执行 `seed-loadtest-*.mjs`，先 `dry-run` 核对，再 `--yes`；禁止对生产库执行；如需清临时缓存仅清理隔离环境对应 key，禁止 FLUSHALL/FLUSHDB。
3. k6 场景执行（目标 8 核 16GB 机器，先预热缓存）：
   - 日常混合：`k6 run -e LOADTEST_B_TOKEN=... -e LOADTEST_C_TOKEN=... -e LOADTEST_SESSION_ID=... -e LOADTEST_PULSE_TOKEN=... -e LOADTEST_STORE_IDS=1,2,3 -e LOADTEST_TARGET_RPS=30 -e LOADTEST_DURATION=120s scripts/loadtest-k6.js`
   - 分场景 A~I：通过 `LOADTEST_PROFILE=A|B|C|D|E|F|G|H|I` 切换；E 固定门店/周期验证缓存命中；F 通过 `LOADTEST_CACHE_BASE_MS` 提供基准日验证缓存未命中；G 同店同周期并发；H 多店多周期；I 配 `LOADTEST_DURATION=600s` 观察内存/连接池。
   - 逐接口分项：`LOADTEST_MODE=individual`；容量分档：`LOADTEST_MODE=capacity -e LOADTEST_WARMUP_RPS=10 -e LOADTEST_WARMUP_DURATION=60s -e LOADTEST_RATES=30,50,100,150,200 -e LOADTEST_STAGE_DURATION=120s`（逐档稳定负载，输出 `capacityTiers` 每档实际 QPS/P50/P95/P99/错误率）；导出：`LOADTEST_MODE=exports -e LOADTEST_EXPORT_RPS=1` 或 `LOADTEST_INCLUDE_EXPORT=true` 叠加到混合场景。
   - 缺少 token/session 的场景会被跳过并列在输出 `skippedScenarios`，不能视为压测通过；注意 arrival `rate` 为「每 10s 请求数」整数，脚本内部已换算，targetRps 从 `config.targetRps` 查看。
4. 观察指标：k6 输出的实际 QPS、每接口 P50/P95/P99、错误率、dropped_iterations、maxVus、capacityTiers；服务端 CPU/各 Worker RSS/heap、`/api/healthz` 或 `/api/metrics` 中的 `eventLoopDelayP95Ms`/`eventLoopDelayMaxMs`/`eventLoopUtilizationPercent`、PostgreSQL active 连接/锁等待/慢 SQL、Redis 内存/命中率与磁盘 I/O；普通接口目标 P95<300ms、P99<500ms、失败率<0.1%，导出与复杂报表单独看 TTFB/总耗时/吞吐量及对普通接口的影响。
5. 判断是否性能回退：对比同一机器同一数据集下优化前后基准摘要（必须输出一致）、相同 k6 档位错误率/QPS/延迟，若 P95/P99 或错误率显著上升且资源未饱和，则回滚。

## 15. 回滚方式

- 本次未新增 Prisma migration、未修改 Redis 配置/缓存 TTL/key 规则、未修改部署配置与依赖清单。
- 回滚代码：按 §7 文件清单执行 `git checkout -- <files>`（并删除新增基准脚本/文档/spec 如不需要），重新 `pnpm install`（无需新增依赖时可不执行）、`pnpm run build` 并重启服务。
- 数据回滚：无需数据库/Redis 数据回滚；临时验证库 `purelyprofit_perf_iso` 已删除。
- 回滚后验证：重新运行 `pnpm run typecheck && pnpm run build` 与相关 Jest suites，确认接口与金额口径恢复正常。
