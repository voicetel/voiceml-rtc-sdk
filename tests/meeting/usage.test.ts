import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_USAGE_INTERVAL_MS, receivedBytesFromStats, UsageReporter } from '../../src/meeting/usage.js';
import type { MeetingUsageRequest } from '../../src/meeting/types.js';
import { FakeStatsReport } from '../helpers/fake-meeting-receive.js';

function report(entries: Array<[string, Record<string, unknown>]>): RTCStatsReport {
  return new FakeStatsReport(entries) as unknown as RTCStatsReport;
}

afterEach(() => {
  vi.useRealTimers();
});

describe('usage reporting', () => {
  it('sums inbound-rtp bytes and ignores other or invalid stats', () => {
    expect(receivedBytesFromStats(undefined)).toBe(0);
    expect(receivedBytesFromStats({} as RTCStatsReport)).toBe(0);
    expect(receivedBytesFromStats(report([
      ['a', { type: 'inbound-rtp', bytesReceived: 120 }],
      ['b', { type: 'inbound-rtp', bytesReceived: 80 }],
      ['c', { type: 'outbound-rtp', bytesReceived: 999 }],
      ['d', { type: 'inbound-rtp', bytesReceived: -5 }],
      ['e', { type: 'inbound-rtp', bytesReceived: Number.NaN }],
      ['f', { type: 'inbound-rtp', bytesReceived: '100' }],
    ]))).toBe(200);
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
