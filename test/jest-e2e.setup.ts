/**
 * E2E 全局环境兜底：在任何测试模块（含 import 全量 AppModule 的用例）加载前执行。
 *
 * CI 工作区没有 .env，而生产配置校验要求 JWT_SECRET 必须显式配置：
 * `club-wechat-register.e2e-spec.ts` 会直接装配 AppModule，缺少该变量时
 * JwtStrategy 构造即抛错，导致整个套件在 compile 阶段失败。
 * 这里只补测试运行所需的非生产占位值，不覆盖已有配置。
 */
process.env.JWT_SECRET ??= 'e2e-test-jwt-secret-not-for-production';
// 微信登录链路（club-wechat-register）会校验这两个配置项；
// 用例用全局 fetch mock 拦截真实外呼，这里只需提供非空占位值
process.env.WECHAT_APP_ID ??= 'wx-e2e-test-appid';
process.env.WECHAT_APP_SECRET ??= 'e2e-test-app-secret';
