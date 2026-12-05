import type {
  HealthCheckSnapshot,
  HealthCheckStatus,
} from './observability.protocol';

/**
 * 自检项注册表（进程内单例）。
 *
 * 为什么需要它：有些故障不会让进程挂掉，也不会让依赖探活失败 —— 例如加密密钥
 * 轮换后历史密文解不开，扫码照常、进程健康，只有「重新出图」这一条读路径 500。
 * 这类状态只能由业务模块自己登记，才能被 /healthz、/metrics 与告警规则看到。
 *
 * 约定：
 * - `name` 是告警规则的匹配键，发布后不要改名；
 * - 同名项只保留最近一次结论，不做历史聚合（趋势归运行时指标）；
 * - `details` 只放排查摘要，禁止写入密钥、token、手机号等敏感值。
 */
const healthChecks = new Map<string, HealthCheckSnapshot>();

/** 登记（或覆盖）一项自检结论。 */
export function recordHealthCheck(input: {
  name: string;
  status: HealthCheckStatus;
  details?: string;
}): void {
  healthChecks.set(input.name, {
    name: input.name,
    status: input.status,
    checkedAt: new Date().toISOString(),
    ...(input.details ? { details: input.details } : {}),
  });
}

/** 读取全部自检项（按 name 排序，保证快照稳定可断言）。 */
export function getHealthChecks(): HealthCheckSnapshot[] {
  return [...healthChecks.values()].sort((left, right) =>
    left.name.localeCompare(right.name),
  );
}

/** 仅供测试：清空注册表，避免用例间互相污染。 */
export function resetHealthChecks(): void {
  healthChecks.clear();
}
