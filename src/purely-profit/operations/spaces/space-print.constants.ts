/**
 * 空间小票打印业务常量（通道隔离，仅服务 space-print 域）。
 */

/** 补打去重窗口：30 秒内同一订单视为重复提交，直接复用已有任务。 */
export const REPRINT_DEDUPE_WINDOW_MS = 30_000;

/**
 * 提交占位租约：下发前先原子占位，避免「查不到已有任务 → 两个请求同时下发」。
 * 与补打去重窗口对齐；下发明确失败时主动释放，允许立即重试。
 */
export const SUBMIT_LOCK_TTL_SECONDS = 30;

/** 空间小票的业务票种：代理端 target 统一落 cashier（Go 代理只区分 kitchen）。 */
export const SPACE_PRINT_TARGET = 'cashier';

/**
 * 代理自动补打窗口：台账停在 submitted 说明代理已落盘等待补打，
 * 窗口内再创建新任务会与自动补打开出的票重复；超窗视为链路异常，放行人工补打。
 *
 * 必须 ≥ 代理端 `printRetryMaxAgeMin`：代理超龄即丢弃任务并回执 failed，
 * 台账落定后这里自然放行；若本窗口短于代理有效期，就会出现「人工已补打、
 * 代理随后又把旧任务补出来」的双份票。
 *
 * 代理侧已把有效期硬钳在 `config.MaxRetryMaxAgeMin`（9 分钟，见 print-agent），
 * 配置写多大都超不过它，因此这里的 10 分钟恒大于代理有效期。改任一侧都必须同步另一侧。
 */
export const REPRINT_AUTO_RETRY_BLOCK_MS = 10 * 60 * 1000;
