/**
 * 空间二维码出图与密钥自检常量（仅服务 space-qr-code 域）。
 *
 * 集中定义的原因：出图尺寸 / 缓存窗口 / 自检阈值同时被 service 与渲染层引用，
 * 分散在各处会让「弹窗图与下载图口径不一致」这类事故难以被静态发现。
 */

/** 二维码纠错等级：M 兼顾容错与图案密度，弹窗图与下载图保持一致 */
export const QR_ERROR_CORRECTION_LEVEL = 'M' as const;

/** 弹窗预览图：512px、静区 0（海报白卡自带 40px 静区，避免叠加留白） */
export const QR_PREVIEW_WIDTH = 512;
export const QR_PREVIEW_MARGIN = 0;

/** 下载图：1024px、静区 2（独立物料需要自带静区保证可扫） */
export const QR_DOWNLOAD_WIDTH = 1024;
export const QR_DOWNLOAD_MARGIN = 2;

/**
 * 二维码图片产物缓存 TTL（秒）。
 *
 * 产物由「token + 尺寸 + 静区」唯一确定，缓存键的版本段是 tokenHash，
 * 轮换后键必然变化，因此 TTL 只承担「回收 Redis 内存」，不承担一致性责任。
 * 取 30 分钟：覆盖一次「批量出海报 + 逐台预览」的操作窗口，同时避免
 * 1024px PNG（base64 约 40~80KB）在 Redis 长期堆积。
 */
export const SPACE_QR_IMAGE_CACHE_TTL_SECONDS = 1800;

/** 提前刷新窗口：命中超过 10 分钟时后台重渲染，摊开失效时刻 */
export const SPACE_QR_IMAGE_CACHE_REFRESH_AFTER_MS = 600_000;

/**
 * 启动期密文自检最多扫描的条数。
 *
 * 按 `id` 升序取最旧的一批：密钥轮换事故总是「旧密文先坏」，先扫旧的命中率最高，
 * 同时把超大表的启动开销钉死在 500 次 AES-GCM 解密（微秒级）。
 */
export const SPACE_QR_KEY_AUDIT_SCAN_LIMIT = 500;

/**
 * 自检项标识：`/healthz`、`/metrics` 与告警规则都按这个名字匹配，发布后不要改名。
 * 状态为 `error` 表示「密钥与历史密文不匹配」，需要人工介入（找回旧密钥或轮换）。
 */
export const SPACE_QR_KEY_HEALTH_CHECK = 'space-qr-encryption-key';

/** 自检复检间隔：运营执行 reencrypt / 轮换后，不必等重启即可恢复绿色。 */
export const SPACE_QR_KEY_AUDIT_REFRESH_MS = 300_000;
