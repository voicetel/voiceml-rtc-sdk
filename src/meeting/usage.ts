// Periodic reporting of received meeting bytes to the signaling contract.
// The dashboard's meter keeps the larger of its nominal rates and these
// client reports, so each report carries the bytes received since the
// previous successful report and the seconds that went with them.

import type { MeetingUsageRequest } from './types.js';

/** How often the subscriber reports received bytes by default. */
export const DEFAULT_USAGE_INTERVAL_MS = 10_000;

// A stream missing from this many successful reports after its last sighting is
// dropped from the baselines. Returning after a shorter gap still counts only
// what it received since its previous baseline; retaining forever would grow
// with every stats object a renegotiation replaces.
const MISSING_STREAM_GRACE_REPORTS = 2;

/** Reads bytesReceived of every inbound-rtp stat in an RTCStatsReport, one counter per stream. */
export function receivedBytesByStream(report: RTCStatsReport | undefined): Map<string, number> {
  const streams = new Map<string, number>();
  if (report === undefined || typeof report.forEach !== 'function') {
    return streams;
  }
  report.forEach((stat: { type?: unknown; ssrc?: unknown; bytesReceived?: unknown }, id: string) => {
    if (stat.type === 'inbound-rtp' && typeof stat.bytesReceived === 'number' && Number.isFinite(stat.bytesReceived)) {
      // A reused id with another SSRC is another stream with its own counter.
      streams.set(`${id}/${String(stat.ssrc)}`, Math.max(0, stat.bytesReceived));
    }
  });
  return streams;
}

export interface UsageReporterOptions {
  getStats(): Promise<RTCStatsReport>;
  report(usage: MeetingUsageRequest): Promise<void>;
  intervalMs?: number;
  now?: () => number;
  onError?: (error: unknown) => void;
}

/** Reports received bytes and elapsed seconds at a fixed interval. */
export class UsageReporter {
  private readonly options: UsageReporterOptions;
  private readonly intervalMs: number;
  private readonly now: () => number;
  private timer: ReturnType<typeof setInterval> | undefined;
  // The last reported counter of every stream seen, by the successful report
  // that last saw it. A stream that left briefly keeps its baseline; one gone
  // for more than the grace period is pruned.
  private readonly lastBytes = new Map<string, number>();
  private readonly lastSeen = new Map<string, number>();
  private reportCount = 0;
  private lastTime = 0;
  private running = false;
  private stopped = false;

  constructor(options: UsageReporterOptions) {
    this.options = options;
    this.intervalMs = options.intervalMs ?? DEFAULT_USAGE_INTERVAL_MS;
    this.now = options.now ?? (() => Date.now());
  }

  /** Starts periodic reports; calling start again is a no-op. */
  start(): void {
    if (this.timer !== undefined || this.stopped) {
      return;
    }
    this.lastTime = this.now();
    this.timer = setInterval(() => {
      void this.tick();
    }, this.intervalMs);
  }

  /** Stops reporting and clears the interval. */
  stop(): void {
    this.stopped = true;
    if (this.timer !== undefined) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  private recordReported(streams: Map<string, number>): void {
    const reportNumber = this.reportCount + 1;
    for (const [stream, bytes] of streams) {
      this.lastBytes.set(stream, bytes);
      this.lastSeen.set(stream, reportNumber);
    }
    for (const stream of this.lastBytes.keys()) {
      if (streams.has(stream)) continue;
      if (reportNumber - (this.lastSeen.get(stream) ?? 0) <= MISSING_STREAM_GRACE_REPORTS) continue;
      this.lastBytes.delete(stream);
      this.lastSeen.delete(stream);
    }
    this.reportCount = reportNumber;
  }

  private receivedSinceLastReport(streams: Map<string, number>): number {
    let received = 0;
    for (const [stream, bytes] of streams) {
      const last = this.lastBytes.get(stream) ?? 0;
      // A counter that fell started again from zero.
      received += bytes >= last ? bytes - last : bytes;
    }
    return received;
  }

  private async tick(): Promise<void> {
    if (this.running || this.stopped) {
      return;
    }
    this.running = true;
    try {
      const report = await this.options.getStats();
      if (this.stopped) {
        return;
      }
      const streams = receivedBytesByStream(report);
      const now = this.now();
      const bytesDelta = this.receivedSinceLastReport(streams);
      const secondsDelta = Math.max(0, (now - this.lastTime) / 1000);
      if (bytesDelta <= 0 && secondsDelta <= 0) {
        return;
      }
      const usage: MeetingUsageRequest = {
        bytesReceived: bytesDelta,
        seconds: Number(secondsDelta.toFixed(3)),
      };
      await this.options.report(usage);
      this.recordReported(streams);
      this.lastTime = now;
    } catch (error) {
      this.options.onError?.(error);
    } finally {
      this.running = false;
    }
  }
}
