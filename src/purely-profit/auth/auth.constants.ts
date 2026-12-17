export const AUTH_TOKEN_VERSION_KEY_PREFIX = 'auth:token-version:';
export const AUTH_PASSWORD_RESET_CODE_KEY_PREFIX = 'auth:password-reset:';
export const AUTH_REGISTER_CODE_KEY_PREFIX = 'auth:register:';
export const AUTH_SMS_SEND_COOLDOWN_KEY_PREFIX = 'auth:sms-cooldown:';
/**
 * 短信通道模式。
 * - `mock`：测试模式，仅打印日志、不真实发送
 * - `live`：真实接通腾讯云短信
 */
export type SmsMode = 'mock' | 'live';
/** 运行期短信通道模式状态 key（仅非生产环境允许写入）。 */
export const AUTH_SMS_MODE_KEY = 'auth:sms-mode';
/**
 * 运行期短信通道模式状态 TTL（秒）：12 小时。
 * 避免开发者切到 live 后长期遗忘，超出 TTL 自动回落为配置默认模式。
 */
export const AUTH_SMS_MODE_TTL_SECONDS = 12 * 60 * 60;
/** 验证码校验尝试次数 key 前缀 */
export const AUTH_CODE_ATTEMPTS_KEY_PREFIX = 'auth:code-attempts:';
/** 验证码最大尝试次数，超过后验证码自动失效 */
export const AUTH_CODE_MAX_ATTEMPTS = 5;
/** 验证码尝试次数锁定 TTL（秒），与验证码 TTL 对齐 */
export const AUTH_CODE_ATTEMPTS_LOCK_TTL_SECONDS = 600;

/** 登录失败计数 key 前缀 */
export const AUTH_LOGIN_FAIL_KEY_PREFIX = 'auth:login-fail:';
/** 登录最大连续失败次数，超过后临时锁定账号 */
export const AUTH_LOGIN_FAIL_MAX_ATTEMPTS = 5;
/** 登录失败达到此次数时，错误消息中附带剩余尝试次数提醒 */
export const AUTH_LOGIN_FAIL_WARNING_THRESHOLD = 2;
/**
 * 登录时序均衡用的虚拟密码哈希（bcrypt，cost 10）。
 * 账号不存在时也执行一次 bcrypt 比较，抹平与「账号存在」的响应时间差异，
 * 避免攻击者通过计时枚举有效账号。
 */
export const AUTH_DUMMY_PASSWORD_HASH =
  '$2b$10$BLWnE2cKWdzMpYDDXkXKnO0TmxdFc8YWQgpqzxbjxF7Qfm.CeBPVW';
/** 登录失败锁定时长（秒） */
export const AUTH_LOGIN_FAIL_LOCK_TTL_SECONDS = 900;
export const AUTH_PASSWORD_RESET_CODE_LENGTH = 6;
export const DEFAULT_PASSWORD_RESET_CODE_TTL_SECONDS = 600;
export const DEFAULT_REGISTER_CODE_TTL_SECONDS = 600;
export const DEFAULT_SMS_SEND_COOLDOWN_SECONDS = 60;
export const AUTH_PASSWORD_SALT_ROUNDS = 10;
export const AUTH_USER_CACHE_KEY_PREFIX = 'auth:user-cache:';
/** JWT validate 中 user 信息缓存的 TTL（秒），与 lastActiveAt 节流窗口对齐 */
export const AUTH_USER_CACHE_TTL_SECONDS = 300;
/** lastActiveAt 同一用户的节流窗口（毫秒），与 user 缓存 TTL 对齐 */
export const AUTH_LAST_ACTIVE_THROTTLE_MS = 5 * 60 * 1000;
/** lastActiveAt 批量落库的刷新间隔（毫秒） */
export const AUTH_LAST_ACTIVE_FLUSH_INTERVAL_MS = 5000;
/** lastActiveAt 单次 updateMany 的最大用户数 */
export const AUTH_LAST_ACTIVE_BATCH_SIZE = 500;
/** JWT validate 链路中 membership rows 缓存的 key 前缀 */
export const AUTH_MEMBERSHIP_ROWS_CACHE_KEY_PREFIX = 'auth:membership-rows:';
/** JWT validate 链路中 membership rows 缓存的 TTL（秒），权限变更时主动失效 + TTL 兆底 */
export const AUTH_MEMBERSHIP_ROWS_CACHE_TTL_SECONDS = 30;
/** JWT validate 链路中用户关联门店 ID 缓存的 key 前缀 */
export const AUTH_USER_RELATED_STORE_IDS_CACHE_KEY_PREFIX =
  'auth:user-related-stores:';
/** JWT validate 链路中用户关联门店 ID 缓存的 TTL（秒），用户加入/退出门店时主动失效 */
export const AUTH_USER_RELATED_STORE_IDS_CACHE_TTL_SECONDS = 300;
/** 遗留店主补齐「该账号无 owner 门店」负缓存的 key 前缀 */
export const AUTH_LEGACY_OWNER_ABSENT_KEY_PREFIX = 'auth:legacy-owner-absent:';
/**
 * 遗留店主补齐负缓存的 TTL（秒）：5 分钟，与 user 缓存对齐。
 *
 * 主要收益来自 C 端会员账号——它们永远不会有 stores.owner_id，但 membership rows
 * 为空时每次鉴权都会跑一次 owner 门店查询。TTL 不能过长：账号获得门店 ownership
 * （账号合并迁移）时只做了主动失效，没有其他兜底路径。
 */
export const AUTH_LEGACY_OWNER_ABSENT_TTL_SECONDS = 300;

export const STORE_PROFILE_KEY_PREFIX = 'stores:profile:';
export const ADMIN_LOGIN_ALIAS = 'admin';
export const ADMIN_LOGIN_PHONE = '13619654020';
export const PULSE_ADMIN_MEMBER_BAN_REASON_KEY_PREFIX =
  'pulse:membership:admin:member:';
/**
 * 封禁原因缓存的 TTL（秒）：30 天。
 *
 * 事实源是 `pulse_member_states`，Redis 只是鉴权热路径的加速层。
 * 设 TTL 而不是永久缓存，是为了让「解封时删除失败」这类脏缓存能自行过期收敛。
 */
export const PULSE_ADMIN_MEMBER_BAN_REASON_TTL_SECONDS = 30 * 24 * 60 * 60;

/** 活跃会话列表 Redis sorted set key 前缀 */
export const AUTH_SESSION_SET_KEY_PREFIX = 'auth:sessions:';
/** 会话 ID → refresh token hash 映射 key 前缀，用于淘汰时精确清理 refresh token */
export const AUTH_SESSION_TOKEN_HASH_KEY_PREFIX = 'auth:session-token-hash:';
/** 会话列表 key 的 TTL（秒）：30 天，与 refresh token 最大有效期对齐 */
export const AUTH_SESSION_SET_TTL_SECONDS = 30 * 24 * 60 * 60;
/** purely_profit 主账号最大并发会话数 */
export const MAX_SESSIONS_PROFIT_MAIN = 3;
/** purely_profit 子账号最大并发会话数 */
export const MAX_SESSIONS_PROFIT_SUB = 1;
/** purely_club 账号最大并发会话数 */
export const MAX_SESSIONS_CLUB = 1;
