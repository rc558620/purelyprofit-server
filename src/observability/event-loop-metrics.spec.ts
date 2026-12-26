import {
  EVENT_LOOP_DELAY_RESOLUTION_MS,
  readEventLoopMetrics,
} from './event-loop-metrics';

describe('readEventLoopMetrics', () => {
  it('返回非负的 event loop delay 与 0~100 的利用率指标', async () => {
    await new Promise((resolve) => setTimeout(resolve, 60));
    const snapshot = readEventLoopMetrics();

    expect(EVENT_LOOP_DELAY_RESOLUTION_MS).toBeGreaterThan(0);
    expect(Number.isFinite(snapshot.eventLoopDelayP95Ms)).toBe(true);
    expect(snapshot.eventLoopDelayP95Ms).toBeGreaterThanOrEqual(0);
    expect(Number.isFinite(snapshot.eventLoopDelayMaxMs)).toBe(true);
    expect(snapshot.eventLoopDelayMaxMs).toBeGreaterThanOrEqual(0);
    expect(snapshot.eventLoopUtilizationPercent).toBeGreaterThanOrEqual(0);
    expect(snapshot.eventLoopUtilizationPercent).toBeLessThanOrEqual(100);
  });
});
