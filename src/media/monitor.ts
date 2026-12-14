// The quality of a call's media: a sample a second, the volumes in between,
// and a warning when a measure crosses its threshold.
//
// The measures, the thresholds and the moments they are raised and cleared
// at are those of 's Voice SDK 2.19. The warning names are 's
// public ones: `network-quality-*` for the network measures and
// `audio-level-*` for the constant audio levels, so that an application
// reads them as it reads 's.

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
  /** The browser could not give its statistics. Measuring goes on, and answers again once it can. */
  error: (error: unknown) => void;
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
  { measure: 'bytesReceived', threshold: { name: 'min', value: 1 }, of: 3, raise: 3, clear: 2 },
  { measure: 'bytesSent', threshold: { name: 'min', value: 1 }, of: 3, raise: 3, clear: 2 },
  { measure: 'jitter', threshold: { name: 'max', value: 30 }, ...usual },
  { measure: 'mos', threshold: { name: 'min', value: 3 }, ...usual },
  { measure: 'packetsLostFraction', threshold: { name: 'max', value: 1 }, ...usual },
  {
    measure: 'packetsLostFraction',
    threshold: { name: 'maxAverage', value: 3 },
    ...usual,
    of: 7,
    clearAt: 1,
  },
  { measure: 'rtt', threshold: { name: 'max', value: 400 }, ...usual },
];

// 's public warning names, built the way its Call._reemitWarning
// builds them: a group for the measure (`network-quality-` unless it is an
// audio level), a prefix from the kind of threshold, and the name of the
// measure. A measure with two thresholds gets a name of its own for each.
const WARNING_NAMES: Readonly<Record<string, string>> = {
  audioInputLevel: 'audio-input-level',
  audioOutputLevel: 'audio-output-level',
  bytesReceived: 'bytes-received',
  bytesSent: 'bytes-sent',
  jitter: 'jitter',
  mos: 'mos',
  rtt: 'rtt',
};

const MULTIPLE_THRESHOLD_WARNING_NAMES: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  packetsLostFraction: { max: 'packet-loss', maxAverage: 'packets-lost-fraction' },
};

const WARNING_PREFIXES: Readonly<Record<string, string>> = {
  min: 'low-',
  max: 'high-',
  maxAverage: 'high-',
  minStandardDeviation: 'constant-',
};

function publicWarningName(data: WarningData): string {
  const group = data.name.startsWith('audio') ? 'audio-level-' : 'network-quality-';
  const base =
    MULTIPLE_THRESHOLD_WARNING_NAMES[data.name]?.[data.threshold.name] ?? WARNING_NAMES[data.name] ?? data.name;

  return `${group}${WARNING_PREFIXES[data.threshold.name] ?? ''}${base}`;
}

// A level that hardly moves for ten seconds is one that carries nothing:
// one hundredth of the scale.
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
  /** The output levels of each of the last seconds. */
  private outputSeconds: number[][] = [];
  private readonly raised = new Map<string, number>();
  private startedAt = 0;
  private reading = false;
  private failing = false;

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
    this.outputSeconds = [];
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
    this.outputSeconds = [];
    this.raised.clear();
    this.failing = false;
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
    } catch (error) {
      // A failure is not the end of measuring: a renegotiation or an ICE
      // restart can refuse the statistics for a moment and answer again
      // later. The samples and volumes go on; the call is told once, so
      // that it is not a silent gap, and again only when the browser has
      // answered in between.
      if (source === this.source && !this.failing) {
        this.failing = true;
        this.emit('error', error);
      }
      return;
    } finally {
      this.reading = false;
    }

    this.failing = false;

    // The call may have ended while the browser gathered them.
    if (source !== this.source) {
      return;
    }

    const sample = this.sampleOf(stats);
    this.samples = [...this.samples, sample].slice(-SAMPLES_KEPT);
    this.emit('sample', sample);

    if (source === this.source && Date.now() - this.startedAt > WARNINGS_AFTER_MS) {
      RULES.forEach((rule) => this.apply(rule));
      this.checkConstantLevels();
    }
  }

  // What changed since the last sample. The totals are the browser's. A
  // renegotiation can switch the entry it reports to a fresh one of lower
  // totals, and a count the far side revised goes down: the second then
  // reports nothing rather than a loss that did not happen.
  private sampleOf(stats: MediaStats): CallSample {
    const last = this.samples.at(-1);
    const since = (total: 'bytesReceived' | 'bytesSent' | 'packetsReceived' | 'packetsSent' | 'packetsLost'): number =>
      Math.max(0, stats[total] - (last?.totals[total] ?? 0));
    const percentLost = (lost: number, received: number): number =>
      lost + received > 0 ? (lost / (lost + received)) * 100 : 0;
    // The fraction of everything the call has received so far, as 
    // reports it: 100 while nothing has arrived at all.
    const totalPercentLost = (lost: number, received: number): number =>
      lost + received > 0 ? (lost / (lost + received)) * 100 : 100;

    const packetsLost = since('packetsLost');
    const packetsReceived = since('packetsReceived');
    const packetsLostFraction = percentLost(packetsLost, packetsReceived);
    const rtt = stats.rtt ?? last?.rtt;

    const inputLevels = this.inputLevels.splice(0);
    if (inputLevels.length > 0) {
      this.inputSeconds = [...this.inputSeconds, inputLevels].slice(-SAMPLES_KEPT);
    }
    const outputLevels = this.outputLevels.splice(0);
    if (outputLevels.length > 0) {
      this.outputSeconds = [...this.outputSeconds, outputLevels].slice(-SAMPLES_KEPT);
    }

    return {
      timestamp: stats.timestamp,
      audioInputLevel: Math.round(average(inputLevels)),
      audioOutputLevel: Math.round(average(outputLevels)),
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
        packetsLostFraction: totalPercentLost(stats.packetsLost, stats.packetsReceived),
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
      this.raiseWarning({ name: rule.measure, values, samples, threshold: rule.threshold });
    } else if (clear) {
      this.clearWarning({ name: rule.measure, values, samples, threshold: rule.threshold });
    }
  }

  private checkConstantLevels(): void {
    if (this.source?.isMuted?.()) {
      // What was heard before does not count towards what follows.
      this.inputSeconds = [];
      this.outputSeconds = [];
      return;
    }

    this.checkConstantLevel('audioInputLevel', this.inputSeconds);
    this.checkConstantLevel('audioOutputLevel', this.outputSeconds);
  }

  private checkConstantLevel(measure: 'audioInputLevel' | 'audioOutputLevel', seconds: number[][]): void {
    if (seconds.length < SAMPLES_KEPT) {
      return;
    }

    const value = deviation(seconds.flat());
    const data: WarningData = {
      name: measure,
      value,
      values: [],
      samples: [...this.samples],
      threshold: { name: 'minStandardDeviation', value: CONSTANT_DEVIATION },
    };

    if (value < CONSTANT_DEVIATION) {
      this.raiseWarning(data);
    } else {
      this.clearWarning(data);
    }
  }

  private raiseWarning(data: WarningData): void {
    const name = publicWarningName(data);
    if (!this.raised.has(name)) {
      this.raised.set(name, Date.now());
      this.emit('warning', name, data);
    }
  }

  private clearWarning(data: WarningData): void {
    const name = publicWarningName(data);
    const since = this.raised.get(name);
    if (since !== undefined && Date.now() - since >= WARNING_LASTS_MS) {
      this.raised.delete(name);
      this.emit('warningCleared', name);
    }
  }
}
