import {
  CallHandler,
  ExecutionContext,
  Injectable,
  NestInterceptor,
  StreamableFile,
} from '@nestjs/common';
import { Observable, map } from 'rxjs';

/**
 * 需要脱敏的敏感字段列表
 *
 * 响应中如果包含这些字段，将自动从输出中移除。
 * 即使 Prisma select 意外包含了 password，也不会泄漏到客户端。
 */
const SENSITIVE_FIELDS = new Set([
  'password',
  'hashedPassword',
  'secret',
  'secretKey',
  'privateKey',
  'apiKey',
  'token', // 仅对嵌套对象中的 token 字段脱敏，顶层 access_token/refresh_token 由业务控制
]);

/** 顶层保留的 token 字段：由业务自行控制生命周期，不属于脱敏范围 */
const PRESERVED_TOKEN_FIELDS = new Set([
  'access_token',
  'refresh_token',
  'expires_in',
]);

/**
 * 跳过确定无业务字段语义的非普通对象（尤其 Buffer/TypedArray 含数千个字节下标，遍历代价极高）；
 * 普通对象与自定义 class 实例仍需检查自有可枚举属性，避免 class 实例携带 password 绕过脱敏。
 */
function isOpaqueObject(value: object): boolean {
  return (
    ArrayBuffer.isView(value) ||
    value instanceof Date ||
    value instanceof RegExp ||
    value instanceof Map ||
    value instanceof Set
  );
}

/**
 * 全局响应数据脱敏拦截器
 *
 * - 自动移除响应中的敏感字段（password、secret 等）
 * - 递归处理嵌套对象和数组
 * - 不影响顶层 token 字段（access_token、refresh_token）
 *
 * 与 ClassSerializerInterceptor 的区别：
 * - 本拦截器基于黑名单机制，不依赖 @Exclude() 装饰器
 * - 适用于 Prisma 返回的 plain object，也兼容普通 class 实例的自有字段
 * - 仅在确实命中敏感字段时才重建对象，干净响应直接原样透传
 */
@Injectable()
export class ResponseSanitizerInterceptor implements NestInterceptor {
  intercept(
    _context: ExecutionContext,
    next: CallHandler,
  ): Observable<unknown> {
    // 先探测是否真的含敏感字段：绝大多数响应都不含，
    // 探测只遍历不重建对象，可省掉整棵响应树的一次全量分配。
    return next
      .handle()
      .pipe(
        map((data) =>
          this.containsSensitiveField(data) ? this.sanitize(data) : data,
        ),
      );
  }

  /**
   * 探测响应树中是否存在敏感字段（只读遍历，不分配对象）。
   *
   * 若整个响应都是干净的，直接返回原始对象，避免「无条件深拷贝每个响应」
   * 带来的对象分配与 GC 压力——在菜单、订单历史、流水这类大响应上，
   * 原实现的开销会随响应体线性增长。
   */
  private containsSensitiveField(
    data: unknown,
    seen: WeakSet<object> = new WeakSet(),
  ): boolean {
    if (data === null || typeof data !== 'object') return false;
    // 流式响应（文件下载等）与不透明内建对象保持原样，不参与脱敏遍历
    if (data instanceof StreamableFile || isOpaqueObject(data)) return false;
    if (seen.has(data)) return false;
    seen.add(data);

    if (Array.isArray(data)) {
      for (let index = 0; index < data.length; index += 1) {
        if (this.containsSensitiveField(data[index], seen)) return true;
      }
      return false;
    }

    const obj = data as Record<string, unknown>;
    for (const key in obj) {
      if (!Object.prototype.hasOwnProperty.call(obj, key)) continue;
      if (PRESERVED_TOKEN_FIELDS.has(key)) continue;
      if (SENSITIVE_FIELDS.has(key)) return true;
      if (this.containsSensitiveField(obj[key], seen)) return true;
    }
    return false;
  }

  private sanitize(
    data: unknown,
    seen: WeakMap<object, unknown> = new WeakMap(),
  ): unknown {
    if (data === null || typeof data !== 'object') return data;
    // 流式响应（文件下载等）保持原样：实例一旦被重建为普通对象，
    // 框架将无法识别为流而退化为 JSON 序列化（下载接口会返回元数据 JSON）。
    if (data instanceof StreamableFile || isOpaqueObject(data)) return data;

    const cached = seen.get(data);
    if (cached !== undefined) return cached;

    if (Array.isArray(data)) {
      const cleanedItems: unknown[] = [];
      seen.set(data, cleanedItems);
      for (let index = 0; index < data.length; index += 1) {
        cleanedItems.push(this.sanitize(data[index], seen));
      }
      return cleanedItems;
    }

    const obj = data as Record<string, unknown>;
    const cleaned: Record<string, unknown> = {};
    seen.set(data, cleaned);

    for (const key in obj) {
      if (!Object.prototype.hasOwnProperty.call(obj, key)) continue;
      // 保留顶层 token 字段（access_token、refresh_token、expires_in）
      if (PRESERVED_TOKEN_FIELDS.has(key)) {
        cleaned[key] = obj[key];
        continue;
      }
      if (SENSITIVE_FIELDS.has(key)) continue;
      cleaned[key] = this.sanitize(obj[key], seen);
    }

    return cleaned;
  }
}
