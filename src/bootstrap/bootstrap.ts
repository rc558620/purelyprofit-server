import cluster from 'node:cluster';
import { PassThrough } from 'node:stream';
import { ConfigService } from '@nestjs/config';
import { NestFactory } from '@nestjs/core';
import {
  FastifyAdapter,
  type NestFastifyApplication,
} from '@nestjs/platform-fastify';
import { IoAdapter } from '@nestjs/platform-socket.io';
import type { FastifyRequest, preParsingHookHandler } from 'fastify';
import compress from '@fastify/compress';
import helmet from '@fastify/helmet';
import etag from '@fastify/etag';
import multipart from '@fastify/multipart';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { AppModule } from '../app.module';
import configuration from '../config/configuration';
import { isClusterMode } from '../config/cluster.configuration';
import { setupHttpObservability } from './http-observability';
import { AllExceptionsFilter } from './all-exceptions.filter';
import {
  listenWithPortFallback,
  terminateNodeProcessesInPortRange,
} from './port.utils';
import { validateProductionConfiguration } from './production-config.utils';
import { createRequestIdGenerator } from './request-id.utils';
import { filterSwaggerDocumentForEnvironment } from './swagger.utils';
import { TelemetryValidationPipe } from '../shared/telemetry-validation.pipe';
import { registerScanOrderingNativeWebsocket } from './scan-ordering-native-websocket';
import { registerPrintAgentNativeWebsocket } from './print-agent-native-websocket';
import { registerCustodyNativeWebsocket } from './custody-native-websocket';

function resolveCorsOrigin(corsOrigin: string): true | string[] {
  if (corsOrigin === '*') {
    // 安全约束：credentials: true 时不允许 origin 为 *（浏览器会拒绝）
    // 此处返回 true 仅用于开发环境调试，生产环境配置校验会拦截此情况
    console.warn(
      '[bootstrap] \u26a0\ufe0f CORS origin 配置为 "*"，credentials 模式将被禁用。' +
        '生产环境请配置具体域名白名单。',
    );
    return true;
  }

  return corsOrigin
    .split(',')
    .map((origin) => origin.trim())
    .filter(Boolean);
}

/**
 * 为微信支付回调路由按需注入 rawBody。
 *
 * Fastify 的 content type parser 是全局注册的，无法 per-route。
 * 本函数通过 onRoute hook 拦截路由注册，在微信回调路由上添加 preParsing hook，
 * 在 body 被 content type parser 解析之前，拦截原始数据流并缓存到 request.rawBody，
 * 同时将数据透传给后续的 parser，确保微信签名校验使用的 rawBody 与 HTTP 原始请求体完全一致。
 *
 * 命中的路由：
 *  - /club/payments/wechat/callback — purelyClub C 端订单回调
 *  - /club/payments/wechat/refund-callback — purelyClub C 端退款结果回调
 *  - /marketing/sms/wechat/callback — B 端短信钱包充值回调（独立路由，不复用上面那条）
 *  - /profit/payments/wechat/callback — 平台收款统一回调（会员 / 额度等）
 *
 * ⚠️ 新增任何微信回调路由都必须登记到这里，否则验签会因 rawBody 缺失而必然失败。
 */
function setupRawBodyForWechatCallback(app: NestFastifyApplication): void {
  const WECHAT_CALLBACK_PATHS = [
    '/club/payments/wechat/callback',
    '/club/payments/wechat/refund-callback',
    '/marketing/sms/wechat/callback',
    '/profit/payments/wechat/callback',
  ];

  const fastifyInstance = app.getHttpAdapter().getInstance();
  fastifyInstance.addHook('onRoute', (routeOptions) => {
    const routePath = routeOptions.path ?? '';
    if (
      WECHAT_CALLBACK_PATHS.some((path) => routePath.endsWith(path)) &&
      (routeOptions.method === 'POST' ||
        (Array.isArray(routeOptions.method) &&
          routeOptions.method.includes('POST')))
    ) {
      const existingPreParsing = routeOptions.preParsing ?? [];
      const preParsingHooks = Array.isArray(existingPreParsing)
        ? existingPreParsing
        : [existingPreParsing];

      // preParsing 在 content type parser 之前执行，此时数据尚未被解析。
      // 通过 PassThrough 流拦截原始数据，同时保存到 request.rawBody。

      const rawBodyPreParsing: preParsingHookHandler = (
        request,
        _reply,
        payload,
        done,
      ) => {
        const chunks: Buffer[] = [];
        const passThrough = new PassThrough();

        payload.on('data', (chunk: Buffer) => {
          chunks.push(chunk);
        });
        payload.on('end', () => {
          (request as FastifyRequest & { rawBody?: string }).rawBody =
            Buffer.concat(chunks).toString('utf-8');
        });
        payload.on('error', (err: Error) => {
          done(err);
        });

        // 将原始数据透传给后续的 content type parser
        payload.pipe(passThrough);
        done(null, passThrough);
      };

      routeOptions.preParsing = [...preParsingHooks, rawBodyPreParsing];
    }
  });
}

async function registerGlobalPlugins(
  app: NestFastifyApplication,
): Promise<void> {
  // 业务接口严格校验；标记为 telemetryReport 的遥测上报 DTO 走宽松分支。
  // 细节见 TelemetryValidationPipe。
  app.useGlobalPipes(new TelemetryValidationPipe());

  // HTTP 安全头：X-Content-Type-Options、X-Frame-Options、Strict-Transport-Security 等
  // 必须在 CORS 和 compress 之前注册，确保所有响应都携带安全头
  // contentSecurityPolicy 关闭：当前 API 服务不提供 HTML 页面，CSP 无实际收益且易误配
  await app.register(helmet, {
    contentSecurityPolicy: false,
  });

  // ETag 必须在 compress 之前注册，以便在压缩前生成内容哈希
  await app.register(etag, { weak: true });
  // threshold 2048：减少 1~2KB 小响应的 zlib CPU 与 libuv 线程池占用，大响应仍正常压缩
  await app.register(compress, {
    encodings: ['gzip', 'deflate'],
    threshold: 2048,
  });

  // multipart/form-data 文件上传支持（头像、商品图等）
  await app.register(multipart, {
    limits: {
      fileSize: 5 * 1024 * 1024, // 5MB
      files: 1,
    },
  });
}

function logBootstrapResult(options: {
  listeningPort: number;
  preferredPort: number;
  isProduction: boolean;
  swaggerEnabled: boolean;
}): void {
  const { listeningPort, preferredPort, isProduction, swaggerEnabled } =
    options;
  const isWorker = !cluster.isPrimary;

  if (listeningPort !== preferredPort) {
    console.warn(
      `[bootstrap] 默认端口 ${preferredPort} 已被占用，服务改为监听 ${listeningPort}`,
    );
  }

  console.log(`Server running on http://localhost:${listeningPort}`);
  if (isWorker) {
    console.log(`[cluster] worker pid=${process.pid} ready`);
  } else if (isProduction) {
    console.warn(
      '[bootstrap] ⚠️ 生产环境建议使用 start:cluster 启动（当前为单进程模式），以充分利用多核 CPU。',
    );
  }
  if (swaggerEnabled) {
    console.log(`Swagger docs at http://localhost:${listeningPort}/api-docs`);
  }
}

export async function bootstrap(): Promise<void> {
  // 必须把 configuration() 的结果喂给 ConfigService：
  // 裸 `new ConfigService()` 只能读到进程环境变量里同名的小写键（如 nodeEnv），
  // 而运行环境注入的是大写的 NODE_ENV，导致这里恒为 development，
  // 生产配置校验（validateProductionConfiguration）会被整体跳过。
  const bootstrapConfigService = new ConfigService(configuration());
  const isProduction =
    (bootstrapConfigService.get<string>('nodeEnv') ?? 'development') ===
    'production';
  const loggerEnabled =
    bootstrapConfigService.get<boolean>('app.logEnabled') ?? !isProduction;
  const bodyLimit =
    bootstrapConfigService.get<number>('app.httpBodyLimitBytes') ??
    5 * 1024 * 1024;
  const keepAliveTimeout =
    bootstrapConfigService.get<number>('app.httpKeepAliveTimeoutMs') ?? 65_000;
  const requestTimeout =
    bootstrapConfigService.get<number>('app.httpRequestTimeoutMs') ?? 15_000;

  const app = await NestFactory.create<NestFastifyApplication>(
    AppModule,
    new FastifyAdapter({
      logger: loggerEnabled,
      bodyLimit,
      keepAliveTimeout,
      requestTimeout,
      // 如果在 nginx/ALB 后面，获取真实 IP 和 HTTPS 标记
      trustProxy: true,
      // Fastify v5: ignoreTrailingSlash 移至 routerOptions
      routerOptions: {
        // 避免 /api/users/ → /api/users 的 302 重定向
        ignoreTrailingSlash: true,
      },
      // 空闲连接超时关闭，释放资源
      connectionTimeout: 5_000,
      // 请求 ID 生成：优先使用上游传入的 X-Request-Id，否则生成 UUID
      genReqId: createRequestIdGenerator(),
    }),
    // rawBody 全局关闭：仅微信支付回调路由需要原始请求体用于签名校验，
    // 通过 setupRawBodyForWechatCallback() 在该路由上按需注入，
    // 避免所有请求都保留 rawBody buffer 的内存开销。
    { rawBody: false },
  );

  // 仅对微信支付回调路由注入 rawBody（签名校验需要原始请求体）
  setupRawBodyForWechatCallback(app);

  // 不再注册全局自定义 replySerializer。
  //
  // Fastify 默认的序列化路径（fast-json-stringify / JSON.stringify）
  // 在不传入 replacer 函数时可获得 V8 原生优化。
  //
  // 数据层已确保所有 BigInt/Decimal 在到达响应层前被显式转为
  // number/string（参见 Money.fromDbCents().toOutputYuan() 等），
  // 因此无需全局 replacer 兆底。
  //
  // 若后续新增接口遗漏了 Decimal 转换，将抛出 TypeError，
  // 应在数据层而非序列化层修复。
  await registerGlobalPlugins(app);

  // Socket.IO 的 IoAdapter 接受 Nest 的 HTTP adapter，而不是 Fastify 的底层
  // Node HTTP server。传入底层 server 会让 Socket.IO 以错误的参数创建实例，
  // 导致 Engine.IO 的升级请求被原生 WebSocket handler 当作无效帧处理。
  app.useWebSocketAdapter(new IoAdapter(app));

  // 修复 DELETE/GET 请求因 Content-Type + 空 body 导致 Fastify 报错的问题
  // 微信小程序 SDK 会自动为 DELETE 请求添加 Content-Type，即使没有 body
  const fastify = app.getHttpAdapter().getInstance();
  fastify.addHook('onRequest', (request, _reply, done) => {
    const method = request.method.toUpperCase();
    if (method === 'DELETE' || method === 'GET') {
      delete request.headers['content-type'];
      delete request.headers['Content-Type'];
    }
    done();
  });

  // 全局异常过滤器：统一错误响应格式，生产环境隐藏内部堆栈信息
  app.useGlobalFilters(new AllExceptionsFilter(isProduction));

  const configService = app.get(ConfigService);
  if (isProduction) {
    validateProductionConfiguration(configService);
  } else {
    // 非生产环境也检查关键安全配置，防止误连生产数据库时使用默认密钥
    const jwtSecret = (configService.get<string>('jwt.secret') ?? '').trim();
    if (!jwtSecret || jwtSecret === 'secret') {
      console.warn(
        '[bootstrap] ⚠️ jwt.secret 仍在使用默认值 "secret"，任何知道该值的人都可以伪造 JWT token。' +
          '请尽快在 .env 中设置 JWT_SECRET 为强随机字符串。',
      );
    }
  }
  const rsaPublicKey = (
    configService.get<string>('auth.rsaPublicKey') ?? ''
  ).trim();
  const rsaPrivateKey = (
    configService.get<string>('auth.rsaPrivateKey') ?? ''
  ).trim();
  if (!rsaPublicKey || !rsaPrivateKey) {
    console.warn(
      '[bootstrap] ⚠️ 未配置 AUTH_RSA_PUBLIC_KEY / AUTH_RSA_PRIVATE_KEY：' +
        '单进程与集群模式（start:cluster）会自动生成/共享密钥对，重启后轮换；' +
        '多实例（多服务器负载均衡）部署必须显式配置相同的密钥对，否则登录会间歇性失败。',
    );
  }

  app.setGlobalPrefix('api');
  await registerScanOrderingNativeWebsocket(app);
  registerPrintAgentNativeWebsocket(app);
  // 客存 C 端原生 WebSocket：必须在上面的 websocket 插件注册之后，
  // 且不能重复 register 插件（见函数内注释）
  registerCustodyNativeWebsocket(app);

  const corsOrigin = configService.get<string>('app.corsOrigin') ?? '*';
  const resolvedOrigin = resolveCorsOrigin(corsOrigin);
  // 安全约束：origin 为 * 时禁用 credentials（浏览器规范不允许此组合）
  const allowCredentials = resolvedOrigin !== true;
  app.enableCors({
    origin: resolvedOrigin,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'],
    allowedHeaders: [
      'Content-Type',
      'Authorization',
      'X-Request-Id',
      'X-Requested-With',
      'Wechatpay-Timestamp',
      'Wechatpay-Nonce',
      'Wechatpay-Signature',
      'Wechatpay-Serial',
      'Wechatpay-Signature-Type',
      // dev-only 短信通道开关接口的访问令牌头（仅非生产环境使用）
      'x-sms-dev-token',
      // dev-only 支付模式开关接口的访问令牌头（仅非生产环境使用）
      'x-payment-dev-token',
    ],
    credentials: allowCredentials,
  });

  const slowRequestLogEnabled =
    configService.get<boolean>('app.slowRequestLogEnabled') ?? true;
  const slowRequestThresholdMs =
    configService.get<number>('app.slowRequestThresholdMs') ?? 800;
  setupHttpObservability(app, slowRequestLogEnabled, slowRequestThresholdMs);

  const swaggerEnabled =
    configService.get<boolean>('app.swaggerEnabled') ?? (!isProduction && true); // 生产环境默认禁用，开发环境默认启用
  if (swaggerEnabled) {
    const config = new DocumentBuilder()
      .setTitle('PurelyProfit API')
      .setDescription('PurelyProfit 后端接口文档')
      .setVersion('1.0')
      .addBearerAuth()
      .build();

    const document = SwaggerModule.createDocument(app, config);
    const manualConfirmPaidEnabled =
      configService.get<boolean>('club.manualConfirmPaidEnabled') ??
      !isProduction;
    // 支付模式调试开关只在非生产环境且已打开切换开关时暴露到文档；
    // 生产环境必须隐藏，避免对外暴露「可以切换支付模式」的入口。
    // club / profit 两侧独立裁决：(1) 只开一侧时另一侧仍必须剔除；
    // (2) 任一侧开关打开都不能把另一侧的入口顺带留在文档里
    const clubPaymentModeDebugVisible =
      !isProduction &&
      (configService.get<boolean>('club.paymentModeSwitchEnabled') ?? false);
    const profitPaymentModeDebugVisible =
      !isProduction &&
      (configService.get<boolean>('profit.paymentModeSwitchEnabled') ?? false);
    filterSwaggerDocumentForEnvironment(document, {
      manualConfirmPaidEnabled,
      clubPaymentModeDebugVisible,
      profitPaymentModeDebugVisible,
    });
    SwaggerModule.setup('api-docs', app, document);
  }

  const preferredPort = configService.get<number>('port') ?? 3000;
  const clusterMode = isClusterMode();
  const portAutoTerminateEnabled =
    !clusterMode &&
    (configService.get<boolean>('app.portAutoTerminateEnabled') ??
      !isProduction);
  const portAutoShiftEnabled =
    !clusterMode &&
    (configService.get<boolean>('app.portAutoShiftEnabled') ?? !isProduction);
  const portAutoShiftMaxOffset =
    configService.get<number>('app.portAutoShiftMaxOffset') ?? 20;

  if (portAutoTerminateEnabled) {
    await terminateNodeProcessesInPortRange(
      preferredPort,
      preferredPort + Math.max(0, portAutoShiftMaxOffset),
    );
  }

  // Cluster 由主进程共享监听句柄，仍需绑定 0.0.0.0 以允许局域网真机和小程序访问。
  const listenHost = '0.0.0.0';
  const listeningPort = await listenWithPortFallback(
    app,
    preferredPort,
    listenHost,
    portAutoTerminateEnabled,
    portAutoShiftEnabled,
    portAutoShiftMaxOffset,
  );

  // 启用优雅关闭：监听 SIGTERM/SIGINT，等待活跃请求完成后再退出
  app.enableShutdownHooks();

  logBootstrapResult({
    listeningPort,
    preferredPort,
    isProduction,
    swaggerEnabled,
  });
}
