// The quality of a call's media: a sample a second, the volumes in between,
// and a warning when a measure crosses its threshold.
//
// The measures, the thresholds, the names of the warnings and the moments
// they are raised and cleared at are those of 's Voice SDK 2.19, so
// that an application reads them as it reads 's.

import { Emitter } from '../emitter.js';
import type { CallSample, WarningData } from '../types.js';
import { meanOpinionScore, readStats } from './stats.js';
import type { MediaStats } from './stats.js';
import { VolumeMeter } from './volume.js';

export interface MediaMonitorEvents {
  sample: (sample: CallSample) => void;
  volume: (inputVolume: number, outputVolume: number) => void;
  warning: (name: string, data: WarningData) => void;
  warningCleared: (name: string) => void;
}

export interface MediaMonitorSource {
  connection: RTCPeerConnection;
  local?: MediaStream | undefined;
  remote?: MediaStream | undefined;
  /** Whether the call is muted: constant silence is expected then. */
  isMuted?: () => boolean;
}

const SAMPLE_INTERVAL_MS = 1_000;
const VOLUME_INTERVAL_MS = 50;
// The first seconds of a call are uneven, and say nothing about the rest.
const WARNINGS_AFTER_MS = 5_000;
const WARNING_LASTS_MS = 5_000;
const SAMPLES_KEPT = 10;

type Measure = 'bytesReceived' | 'bytesSent' | 'jitter' | 'mos' | 'packetsLostFraction' | 'rtt';

// A warning raised when enough of the last samples are past a limit, or
// their average is, and cleared when few enough are.
interface Rule {
  warning: string;
  measure: Measure;
  threshold: { name: 'min' | 'max' | 'maxAverage'; value: number };
  /** How many of the last samples are looked at. */
  of: number;
  /** How many past the limit raise the warning. */
  raise: number;
  /** How many past the limit still allow it to clear. */
  clear: number;
  /** The average at which a warning on the average clears. */
  clearAt?: number;
}

const usual = { of: SAMPLES_KEPT, raise: 3, clear: 0 };

const RULES: readonly Rule[] = [
  { warning: 'low-bytes-received', measure: 'bytesReceived', threshold: { name: 'min', value: 1 }, of: 3, raise: 3, clear: 2 },
  { warning: 'low-bytes-sent', measure: 'bytesSent', threshold: { name: 'min', value: 1 }, of: 3, raise: 3, clear: 2 },
  { warning: 'high-jitter', measure: 'jitter', threshold: { name: 'max', value: 30 }, ...usual },
  { warning: 'low-mos', measure: 'mos', threshold: { name: 'min', value: 3 }, ...usual },
  { warning: 'high-packet-loss', measure: 'packetsLostFraction', threshold: { name: 'max', value: 1 }, ...usual },
  {
    warning: 'high-packets-lost-fraction',
    measure: 'packetsLostFraction',
    threshold: { name: 'maxAverage', value: 3 },
    ...usual,
    of: 7,
    clearAt: 1,
  },
  { warning: 'high-rtt', measure: 'rtt', threshold: { name: 'max', value: 400 }, ...usual },
];

// A microphone whose level hardly moves for ten seconds is one that is not
// picking anything up: one hundredth of the scale.
const CONSTANT_INPUT = 'constant-audio-input-level';
const CONSTANT_DEVIATION = 327.67;

const average = (values: readonly number[]): number =>
  values.length === 0 ? 0 : values.reduce((sum, value) => sum + value, 0) / values.length;

function deviation(values: readonly number[]): number {
  const mean = average(values);
  return Math.sqrt(average(values.map((value) => (value - mean) ** 2)));
}

export class MediaMonitor extends Emitter<MediaMonitorEvents> {
  private source: MediaMonitorSource | undefined;
  private meter: VolumeMeter | undefined;
  private timers: ReturnType<typeof setInterval>[] = [];
  private samples: CallSample[] = [];
  private inputLevels: number[] = [];
  private outputLevels: number[] = [];
  /** The input levels of each of the last seconds. */
  private inputSeconds: number[][] = [];
  private readonly raised = new Map<string, number>();
  private startedAt = 0;
  private reading = false;

  /** Starts measuring a call. Nothing happens if one is being measured. */
  start(source: MediaMonitorSource): void {
    if (this.source) {
      return;
    }

    this.source = source;
    this.startedAt = Date.now();
    this.timers.push(setInterval(() => void this.takeSample(), SAMPLE_INTERVAL_MS));

    this.timers.push(setInterval(() => this.takeVolumes(), VOLUME_INTERVAL_MS));
    this.setStreams(source.local, source.remote);
  }

  /**
   * Measures the volumes of these streams from now on. A meter hears the
   * track a stream had when it was made, so a change of microphone needs a
   * new one, also when the stream is the same.
   */
  setStreams(local: MediaStream | undefined, remote: MediaStream | undefined): void {
    this.meter?.close();
    this.meter = this.source && local && remote ? VolumeMeter.create(local, remote) : undefined;
    this.inputSeconds = [];
  }

  /** Stops measuring, and forgets what was measured. */
  stop(): void {
    for (const timer of this.timers.splice(0)) {
      clearInterval(timer);
    }
    this.meter?.close();
    this.meter = undefined;
    this.source = undefined;
    this.samples = [];
    this.inputLevels = [];
    this.outputLevels = [];
    this.inputSeconds = [];
    this.raised.clear();
  }

  private takeVolumes(): void {
    if (!this.meter?.running) {
      return;
    }

    const { input, output, inputLevel, outputLevel } = this.meter.read();
    this.inputLevels.push(inputLevel);
    this.outputLevels.push(outputLevel);
    this.emit('volume', input, output);
  }

  private async takeSample(): Promise<void> {
    const { source } = this;
    if (!source || this.reading) {
      return;
    }

    let stats: MediaStats;
    this.reading = true;
    try {
      stats = await readStats(source.connection);
    } catch {
      // A connection that has no statistics has none later either. The call
      // goes on without samples.
      if (source === this.source) {
        this.stop();
      }
      return;
    } finally {
      this.reading = false;
    }

    // The call may have ended while the browser gathered them.
    if (source !== this.source) {
      return;
    }

    const sample = this.sampleOf(stats);
    this.samples = [...this.samples, sample].slice(-SAMPLES_KEPT);
    this.emit('sample', sample);

    if (source === this.source && Date.now() - this.startedAt > WARNINGS_AFTER_MS) {
      RULES.forEach((rule) => this.apply(rule));
      this.checkConstantInput();
    }
  }

  // What changed since the last sample. The totals are the browser's.
  private sampleOf(stats: MediaStats): CallSample {
    const last = this.samples.at(-1);
    const since = (total: 'bytesReceived' | 'bytesSent' | 'packetsReceived' | 'packetsSent' | 'packetsLost'): number =>
      stats[total] - (last?.totals[total] ?? 0);
    const percentLost = (lost: number, received: number): number =>
      lost + received > 0 ? (lost / (lost + received)) * 100 : 0;

    const packetsLost = since('packetsLost');
    const packetsReceived = since('packetsReceived');
    const packetsLostFraction = percentLost(packetsLost, packetsReceived);
    const rtt = stats.rtt ?? last?.rtt;

    const inputLevels = this.inputLevels.splice(0);
    if (inputLevels.length > 0) {
      this.inputSeconds = [...this.inputSeconds, inputLevels].slice(-SAMPLES_KEPT);
    }

    return {
      timestamp: stats.timestamp,
      audioInputLevel: Math.round(average(inputLevels)),
      audioOutputLevel: Math.round(average(this.outputLevels.splice(0))),
      bytesReceived: since('bytesReceived'),
      bytesSent: since('bytesSent'),
      packetsLost,
      packetsLostFraction,
      packetsReceived,
      packetsSent: since('packetsSent'),
      codecName: stats.codecName,
      jitter: stats.jitter,
      mos: last ? meanOpinionScore(rtt, stats.jitter, packetsLostFraction) : null,
      rtt,
      totals: {
        bytesReceived: stats.bytesReceived,
        bytesSent: stats.bytesSent,
        packetsLost: stats.packetsLost,
        packetsLostFraction: percentLost(stats.packetsLost, stats.packetsReceived),
        packetsReceived: stats.packetsReceived,
        packetsSent: stats.packetsSent,
      },
    };
  }

  private apply(rule: Rule): void {
    const samples = this.samples.slice(-rule.of);
    const values = samples.map((sample) => sample[rule.measure]);
    // A measure the browser did not give neither raises nor clears.
    if (!values.every((value) => typeof value === 'number')) {
      return;
    }

    const { name, value: limit } = rule.threshold;
    let raise: boolean;
    let clear: boolean;
    if (name === 'maxAverage') {
      const mean = average(values);
      raise = values.length >= rule.of && mean > limit;
      clear = values.length >= rule.of && mean <= (rule.clearAt ?? limit);
    } else {
      const past = values.filter((value) => (name === 'max' ? value > limit : value < limit)).length;
      raise = past >= rule.raise;
      clear = past <= rule.clear;
    }

    if (raise) {
      this.raise(rule.warning, { name: rule.measure, values, samples, threshold: rule.threshold });
    } else if (clear) {
      this.clear(rule.warning);
    }
  }

  private checkConstantInput(): void {
    if (this.source?.isMuted?.()) {
      // What was heard before does not count towards what follows.
      this.inputSeconds = [];
      return;
    }

    if (this.inputSeconds.length < SAMPLES_KEPT) {
      return;
    }

    const value = deviation(this.inputSeconds.flat());
    if (value < CONSTANT_DEVIATION) {
      this.raise(CONSTANT_INPUT, {
        name: 'audioInputLevel',
        value,
        values: [],
        samples: [...this.samples],
        threshold: { name: 'minStandardDeviation', value: CONSTANT_DEVIATION },
      });
    } else {
      this.clear(CONSTANT_INPUT);
    }
  }

  private raise(warning: string, data: WarningData): void {
    if (!this.raised.has(warning)) {
      this.raised.set(warning, Date.now());
      this.emit('warning', warning, data);
    }
  }

  private clear(warning: string): void {
    const since = this.raised.get(warning);
    if (since !== undefined && Date.now() - since >= WARNING_LASTS_MS) {
      this.raised.delete(warning);
      this.emit('warningCleared', warning);
    }
  }
}
