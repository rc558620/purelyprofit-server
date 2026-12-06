export interface RefreshableCachePayload<T> {
  generatedAt: number;
  refreshAt: number;
  data: T;
}

export interface RefreshableCacheLoadOptions<T> {
  cacheKey: string;
  taskKey: string;
  ttlSeconds: number;
  refreshAfterMs: number;
  loadValue: () => Promise<T>;
  refreshValue?: () => Promise<T>;
  /**
   * 可选版本键：读取时先 GET 版本号，再拼到 cacheKey 末尾。
   *
   * 写操作只需 `INCR` 版本键即可让整族缓存失效，避免 `delByPattern` 遍历
   * 整个 keyspace；旧版本键不再被读取，随 TTL 自然过期。
   * 不传时行为与原先完全一致（额外开销为零）。
   */
  versionKey?: string;
}
