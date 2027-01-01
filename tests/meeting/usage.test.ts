import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_USAGE_INTERVAL_MS, receivedBytesByStream, UsageReporter } from '../../src/meeting/usage.js';
import type { MeetingUsageRequest } from '../../src/meeting/types.js';
import { FakeStatsReport } from '../helpers/fake-meeting-receive.js';

function report(entries: Array<[string, Record<string, unknown>]>): RTCStatsReport {
  return new FakeStatsReport(entries) as unknown as RTCStatsReport;
}

afterEach(() => {
  vi.useRealTimers();
});

describe('usage reporting', () => {
  it('reads inbound-rtp bytes per stream and ignores other or invalid stats', () => {
    expect(receivedBytesByStream(undefined).size).toBe(0);
    expect(receivedBytesByStream({} as RTCStatsReport).size).toBe(0);
    expect([...receivedBytesByStream(report([
      ['a', { type: 'inbound-rtp', ssrc: 1, bytesReceived: 120 }],
      ['b', { type: 'inbound-rtp', ssrc: 2, bytesReceived: 80 }],
      ['c', { type: 'outbound-rtp', bytesReceived: 999 }],
      ['d', { type: 'inbound-rtp', bytesReceived: -5 }],
      ['e', { type: 'inbound-rtp', bytesReceived: Number.NaN }],
      ['f', { type: 'inbound-rtp', bytesReceived: '100' }],
    ])).values()]).toEqual([120, 80, 0]);
  });

  it('reports only what each stream received when streams leave, return, join or are replaced', async () => {
    vi.useFakeTimers();
    let streams: Array<[string, number, number]> = [];
    const reports: number[] = [];
    let failReport = false;
    const reporter = new UsageReporter({
      intervalMs: 1000,
      getStats: async () => report(streams.map(([id, ssrc, bytesReceived]) =>
        [id, { type: 'inbound-rtp', ssrc, bytesReceived }])),
      report: async (usage) => {
        if (failReport) throw new Error('report failed');
        reports.push(usage.bytesReceived);
      },
    });
    const next = async (...now: Array<[string, number, number]>): Promise<number | undefined> => {
      streams = now;
      await vi.advanceTimersByTimeAsync(1000);
      return reports.at(-1);
    };
    reporter.start();
    expect(await next(['video', 1, 4000], ['audio', 2, 60])).toBe(4060);
    // The audio stream leaves while the video grows by less than its counter.
    expect(await next(['video', 1, 4010])).toBe(10);
    // It returns with its old counter plus what it received since.
    expect(await next(['video', 1, 4020], ['audio', 2, 65])).toBe(15);
    // It leaves while the video grows by more than its counter.
    expect(await next(['video', 1, 4520])).toBe(500);
    // A new stream counts from zero, once.
    expect(await next(['video', 1, 4530], ['late', 3, 300])).toBe(310);
    expect(await next(['video', 1, 4530], ['late', 3, 300])).toBe(0);
    // The same id with another SSRC is another stream.
    expect(await next(['video', 9, 5000], ['late', 3, 300])).toBe(5000);
    // A failed report moves no stream's baseline.
    failReport = true;
    await next(['video', 9, 5100], ['late', 3, 320]);
    failReport = false;
    expect(await next(['video', 9, 5150], ['late', 3, 330])).toBe(180);
    reporter.stop();
  });

  it('prunes departed streams after the grace period while keeping briefly absent ones', async () => {
    vi.useFakeTimers();
    let streams: Array<[string, number, number]> = [];
    const reports: number[] = [];
    const reporter = new UsageReporter({
      intervalMs: 1000,
      getStats: async () => report(streams.map(([id, ssrc, bytesReceived]) =>
        [id, { type: 'inbound-rtp', ssrc, bytesReceived }])),
      report: async (usage) => { reports.push(usage.bytesReceived); },
    });
    const internal = reporter as unknown as {
      lastBytes: Map<string, number>;
      lastSeen: Map<string, number>;
    };
    const next = async (...now: Array<[string, number, number]>): Promise<number | undefined> => {
      streams = now;
      await vi.advanceTimersByTimeAsync(1000);
      return reports.at(-1);
    };
    reporter.start();
    expect(await next(['gone', 1, 100])).toBe(100);
    // Absent for two successful reports: its baseline is still retained.
    expect(await next(['live', 2, 50])).toBe(50);
    expect(await next(['live', 2, 70])).toBe(20);
    expect(internal.lastBytes.get('gone/1')).toBe(100);
    // Absent for a third: pruned with its sighting record.
    expect(await next(['live', 2, 90])).toBe(20);
    expect(internal.lastBytes.has('gone/1')).toBe(false);
    expect(internal.lastSeen.has('gone/1')).toBe(false);
    // A returning stream beyond the grace period counts from zero again.
    expect(await next(['live', 2, 100], ['gone', 1, 600])).toBe(610);

    // Many distinct stats objects over a long meeting do not accumulate.
    for (let i = 0; i < 50; i++) {
      streams = [[`stream-${i}`, i, 100]];
      await vi.advanceTimersByTimeAsync(1000);
    }
    expect(internal.lastBytes.size).toBeLessThanOrEqual(3);
    expect(internal.lastSeen.size).toBe(internal.lastBytes.size);
    reporter.stop();
  });

  it('reports deltas periodically, handles counter resets and keeps baselines on failure', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-26T12:00:00Z'));
    let bytes = 1000;
    let failStats = false;
    let failReport = false;
    const reports: MeetingUsageRequest[] = [];
    const errors: unknown[] = [];
    const reporter = new UsageReporter({
      intervalMs: 1000,
      getStats: async () => {
        if (failStats) throw new Error('stats failed');
        return report([['a', { type: 'inbound-rtp', bytesReceived: bytes }]]);
      },
      report: async (usage) => {
        if (failReport) throw new Error('report failed');
        reports.push(usage);
      },
      onError: (error) => errors.push(error),
    });

    reporter.start();
    reporter.start();
    await vi.advanceTimersByTimeAsync(1000);
    expect(reports).toEqual([{ bytesReceived: 1000, seconds: 1 }]);

    bytes = 1500;
    await vi.advanceTimersByTimeAsync(1000);
    expect(reports.at(-1)).toEqual({ bytesReceived: 500, seconds: 1 });

    // A failed report leaves the baseline in place; the next success includes both intervals.
    failReport = true;
    bytes = 2000;
    await vi.advanceTimersByTimeAsync(1000);
    expect(errors).toHaveLength(1);
    expect(reports).toHaveLength(2);
    failReport = false;
    bytes = 2600;
    await vi.advanceTimersByTimeAsync(1000);
    expect(reports.at(-1)).toEqual({ bytesReceived: 1100, seconds: 2 });

    // A counter reset reports the new total from zero.
    bytes = 300;
    await vi.advanceTimersByTimeAsync(1000);
    expect(reports.at(-1)).toEqual({ bytesReceived: 300, seconds: 1 });

    // A failed getStats does not move the baseline.
    failStats = true;
    await vi.advanceTimersByTimeAsync(1000);
    expect(errors.length).toBeGreaterThanOrEqual(2);
    expect(reports.at(-1)?.bytesReceived).toBe(300);
    failStats = false;
    bytes = 500;
    await vi.advanceTimersByTimeAsync(1000);
    expect(reports.at(-1)).toEqual({ bytesReceived: 200, seconds: 2 });

    reporter.stop();
    reporter.stop();
    const count = reports.length;
    await vi.advanceTimersByTimeAsync(5000);
    expect(reports).toHaveLength(count);
    reporter.start();
    await vi.advanceTimersByTimeAsync(1000);
    expect(reports).toHaveLength(count);
  });

  it('skips overlapping ticks and stops quietly during a pending getStats', async () => {
    vi.useFakeTimers();
    let resolveStats!: (value: RTCStatsReport) => void;
    const pending = new Promise<RTCStatsReport>((resolve) => { resolveStats = resolve; });
    const reports: MeetingUsageRequest[] = [];
    const reporter = new UsageReporter({
      intervalMs: 1000,
      now: () => 5000,
      getStats: () => pending,
      report: async (usage) => { reports.push(usage); },
    });
    reporter.start();
    await vi.advanceTimersByTimeAsync(1000);
    await vi.advanceTimersByTimeAsync(1000);
    resolveStats(report([['a', { type: 'inbound-rtp', bytesReceived: 50 }]]));
    await Promise.resolve();
    expect(reports).toEqual([{ bytesReceived: 50, seconds: 0 }]);
    expect(DEFAULT_USAGE_INTERVAL_MS).toBe(10_000);
    reporter.stop();

    let resolveSecond!: (value: RTCStatsReport) => void;
    const second = new Promise<RTCStatsReport>((resolve) => { resolveSecond = resolve; });
    const stopped = new UsageReporter({
      intervalMs: 1000,
      getStats: () => second,
      report: async () => undefined,
      onError: () => undefined,
    });
    stopped.start();
    await vi.advanceTimersByTimeAsync(1000);
    stopped.stop();
    resolveSecond(report([['a', { type: 'inbound-rtp', bytesReceived: 10 }]]));
    await Promise.resolve();
    expect(vi.getTimerCount()).toBe(0);
  });
});
