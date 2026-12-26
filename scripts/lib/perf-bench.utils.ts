// 性能基准公共工具：固定种子随机数、采样统计、摘要哈希。
// 仅被 scripts/bench-*.ts 使用，不进入生产代码路径。
import { createHash } from 'node:crypto';

export const createSeededRandom = (seed: number): (() => number) => {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
};

export const median = (values: readonly number[]): number => {
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0
    ? (sorted[middle - 1] + sorted[middle]) / 2
    : sorted[middle];
};

export const hashText = (text: string): string =>
  createHash('sha256').update(text).digest('hex').slice(0, 16);

export interface SampleStats {
  medianMs: number;
  minMs: number;
  maxMs: number;
  medianCpuMs: number;
  medianRssDeltaBytes: number;
  medianHeapUsedDeltaBytes: number;
}

export interface MeasureResult<T> {
  stats: SampleStats;
  result: T;
}

const toMs = (nanoseconds: bigint): number => Number(nanoseconds) / 1e6;

export const measureSync = <T>(
  run: () => T,
  options: { warmups?: number; samples?: number } = {},
): MeasureResult<T> => {
  const warmups = options.warmups ?? 2;
  const samples = options.samples ?? 7;

  for (let index = 0; index < warmups; index += 1) {
    run();
  }

  const durations: number[] = [];
  const cpuTotals: number[] = [];
  const rssDeltas: number[] = [];
  const heapDeltas: number[] = [];
  let lastResult: T | undefined;

  for (let index = 0; index < samples; index += 1) {
    global.gc?.();
    const beforeMemory = process.memoryUsage();
    const beforeCpu = process.cpuUsage();
    const startedAt = process.hrtime.bigint();
    lastResult = run();
    const elapsed = toMs(process.hrtime.bigint() - startedAt);
    const cpu = process.cpuUsage(beforeCpu);
    const afterMemory = process.memoryUsage();

    durations.push(elapsed);
    cpuTotals.push((cpu.user + cpu.system) / 1000);
    rssDeltas.push(afterMemory.rss - beforeMemory.rss);
    heapDeltas.push(afterMemory.heapUsed - beforeMemory.heapUsed);
    // 下一轮 run() 覆盖引用，旧结果自然失去引用可被回收
  }

  return {
    stats: {
      medianMs: median(durations),
      minMs: Math.min(...durations),
      maxMs: Math.max(...durations),
      medianCpuMs: median(cpuTotals),
      medianRssDeltaBytes: median(rssDeltas),
      medianHeapUsedDeltaBytes: median(heapDeltas),
    },
    result: lastResult as T,
  };
};

export const readArg = (
  name: string,
  fallback?: string,
): string | undefined => {
  const prefix = `--${name}=`;
  const matched = process.argv.find((arg) => arg.startsWith(prefix));
  return matched ? matched.slice(prefix.length) : fallback;
};

export const round = (value: number, digits = 3): number => {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
};
