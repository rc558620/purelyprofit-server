export type ObservabilityProcessSnapshot = {
  pid: number;
  nodeVersion: string;
  uptimeSeconds: number;
  cpuUsedMs: number;
  approxCpuUtilizationPercent: number;
  rssMb: number;
  heapUsedMb: number;
  heapTotalMb: number;
  externalMb: number;
  /** 采样窗口 event loop delay P95（毫秒，原始直方图读数，空闲基线约为 eventLoopDelayResolutionMs） */
  eventLoopDelayP95Ms?: number;
  /** 采样窗口 event loop delay 最大值（毫秒） */
  eventLoopDelayMaxMs?: number;
  /** event loop delay 采样分辨率（毫秒） */
  eventLoopDelayResolutionMs?: number;
  /** 距上次采样的 event loop 活跃时间占比（0~100） */
  eventLoopUtilizationPercent?: number;
};

export type HealthStatus = 'ok';

export type HealthCountersSnapshot = {
  httpRequests: number;
  sqlQueries: number;
  redisCalls: number;
};

/**
 * 启动期 / 周期性自检项的状态。
 *
 * - `ok`：本次检查执行通过；
 * - `error`：检查执行了且发现异常（需要告警）；
 * - `unknown`：检查没能执行完（依赖不可用等），不等于正常，也不能当成异常结论。
 */
export type HealthCheckStatus = 'ok' | 'error' | 'unknown';

/** 可告警的自检项快照：只描述「最近一次检查结论」，不做趋势聚合。 */
export type HealthCheckSnapshot = {
  /** 稳定标识，告警规则按它匹配，禁止随意改名。 */
  name: string;
  status: HealthCheckStatus;
  /** 最近一次检查时间（ISO 8601）。 */
  checkedAt: string;
  /** 供人工排查的摘要；不含密钥、token 等敏感值。 */
  details?: string;
};

export type HealthSnapshot = {
  status: HealthStatus;
  generatedAt: string;
  process: ObservabilityProcessSnapshot;
  counters: HealthCountersSnapshot;
  /** 各模块登记的启动自检项；进程存活不代表这些检查都通过，告警需按项判定。 */
  checks: HealthCheckSnapshot[];
};

export type ReadinessDependencyName = 'database' | 'redis' | 'realtime';

export type ReadinessDependencyStatus = 'up' | 'down';

export type ReadinessDependencySnapshot = {
  name: ReadinessDependencyName;
  status: ReadinessDependencyStatus;
  latencyMs: number;
  details?: string;
};

export type ReadinessStatus = 'ok' | 'error';

export type ReadinessSnapshot = {
  status: ReadinessStatus;
  generatedAt: string;
  dependencies: ReadinessDependencySnapshot[];
};
