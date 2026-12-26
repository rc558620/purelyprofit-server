import { monitorEventLoopDelay, performance } from 'node:perf_hooks';

type DelayHistogram = ReturnType<typeof monitorEventLoopDelay>;

/** event loop 采样分辨率（毫秒）；直方图读数包含该分辨率基线，阈值需按相对增量判断 */
export const EVENT_LOOP_DELAY_RESOLUTION_MS = 20;

let delayHistogram: DelayHistogram | null = null;
let previousUtilization: ReturnType<
  typeof performance.eventLoopUtilization
> | null = null;

function getDelayHistogram(): DelayHistogram {
  if (!delayHistogram) {
    delayHistogram = monitorEventLoopDelay({
      resolution: EVENT_LOOP_DELAY_RESOLUTION_MS,
    });
    delayHistogram.enable();
  }
  return delayHistogram;
}

/** 进程启动时主动启动采样（可在启动流程显式调用） */
export function startEventLoopMetrics(): void {
  getDelayHistogram();
}

export interface EventLoopMetricsSnapshot {
  /** 采样窗口内 event loop delay P95（毫秒，原始直方图读数，空闲时约为 resolution） */
  eventLoopDelayP95Ms: number;
  /** 采样窗口内 event loop delay 最大值（毫秒） */
  eventLoopDelayMaxMs: number;
  /** 距上次采样的 event loop 活跃时间占比（0~100） */
  eventLoopUtilizationPercent: number;
}

const roundMetric = (value: number): number =>
  Number.isFinite(value) ? Math.round(value * 100) / 100 : 0;

/** 读取并重置本次采样窗口，开销固定且不产生日志 */
export function readEventLoopMetrics(): EventLoopMetricsSnapshot {
  const histogram = getDelayHistogram();
  const count = histogram.count;
  const p95Ms = count > 0 ? histogram.percentile(95) / 1e6 : 0;
  const maxMs = count > 0 ? histogram.max / 1e6 : 0;
  histogram.reset();

  const currentUtilization = performance.eventLoopUtilization();
  let utilizationPercent = currentUtilization.utilization * 100;
  if (previousUtilization) {
    const delta = performance.eventLoopUtilization(
      previousUtilization,
      currentUtilization,
    );
    utilizationPercent = delta.utilization * 100;
  }
  previousUtilization = currentUtilization;

  return {
    eventLoopDelayP95Ms: roundMetric(p95Ms),
    eventLoopDelayMaxMs: roundMetric(maxMs),
    eventLoopUtilizationPercent: roundMetric(
      Math.min(100, Math.max(0, utilizationPercent)),
    ),
  };
}

// 模块加载（应用启动）即开始采样，避免首次读取时监控窗口为空
startEventLoopMetrics();
