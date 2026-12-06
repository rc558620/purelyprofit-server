/**
 * 缓存键共享工具函数
 *
 * 跨业务域复用的基础工具，消除各 cache-keys 文件中的重复定义。
 */

export function toCacheSegment(
  value: string | number | null | undefined,
): string {
  return encodeURIComponent(String(value ?? 'na'));
}

export function buildCacheRefreshTaskKey(cacheKey: string): string {
  return `refresh:${cacheKey}`;
}

/**
 * 版本号缓存键的统一拼接口径。
 *
 * 读路径先 `GET <versionKey>` 再拼 `:ver:<n>`；写路径只 `INCR <versionKey>`。
 * 拼接口径集中在这里，避免「版本键缓存服务」与直接读 Redis 的服务各自拼出
 * 不同格式的键、导致失效一半生效。
 */
export function buildVersionedCacheKey(
  cacheKey: string,
  rawVersion: string | null | undefined,
): string {
  const version = rawVersion?.trim() || '0';
  return `${cacheKey}:ver:${version}`;
}
