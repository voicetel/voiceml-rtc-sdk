// The quality of a call's media: a sample a second, the volumes in between,
// and a warning when a measure crosses its threshold.
//
// The measures, the thresholds and the moments they are raised and cleared
// at are the platform's contract. The warning names are the
// public ones: bare — `high-rtt`, `low-mos`, `constant-audio-input-level`
// and the rest. The group prefix
// (`network-quality-` or `audio-level-`) names only the Insights event
// group, never the raised event.

import { Emitter } from '../emitter.js';
import type { CallSample, WarningData } from '../types.js';
import { meanOpinionScore, readStats } from './stats.js';
import type { MediaStats } from './stats.js';
import { VolumeMeter } from './volume.js';

export interface MediaMonitorEvents {
  sample: (sample: CallSample) => void;
  volume: (inputVolume: number, outputVolume: number) => void;
  warning: (name: string, data: WarningData) => void;
  warningCleared: (name: string, data: WarningData) => void;
  /**
   * A constant output level, for the publisher alone: the Call
   * publishes it at INFO and never raises it as a Call event.
   */
  constantOutput: (name: string, data: WarningData) => void;
  constantOutputCleared: (name: string, data: WarningData) => void;
  /** The browser could not give its statistics. Measuring goes on, and answers again once it can. */
  error: (error: unknown) => void;
}

export interface MediaMonitorSource {
  connection: RTCPeerConnection;
  local?: MediaStream | undefined;
  remote?: MediaStream | undefined;
  /** Whether the call is muted: constant silence is expected then. */
  isMuted?: () => boolean;
  /** Whether the call is on hold: it stops sending and receiving media at its own request, so the byte-count warnings are expected silence. */
  isOnHold?: () => boolean;
}

const SAMPLE_INTERVAL_MS = 1_000;
const VOLUME_INTERVAL_MS = 50;
// The first seconds of a call are uneven, and say nothing about the rest.
// They count from the making of the Call, not from when its media
// opens: a call that rings for a long time has its warnings ready at the
// answer. The monitor is made with the call, so its making is the Call's.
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

// The public warning names, built the documented way: a group for the
// measure (`network-quality-` unless it is an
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

/**
 * The group and name of a warning, built the documented way: the Insights
 * group (`network-quality` unless the measure is an audio
 * level) and the public name (`high-rtt`), with a measure that has two
 * thresholds named separately. The group names only the published event.
 */
export function insightsWarning(data: WarningData): { group: 'audio-level' | 'network-quality'; name: string } {
  const group = data.name.startsWith('audio') ? 'audio-level' : 'network-quality';
  const base =
    MULTIPLE_THRESHOLD_WARNING_NAMES[data.name]?.[data.threshold.name] ?? WARNING_NAMES[data.name] ?? data.name;

  return { group, name: `${WARNING_PREFIXES[data.threshold.name] ?? ''}${base}` };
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
  private sampleTimer: ReturnType<typeof setInterval> | undefined;
  private volumeTimer: ReturnType<typeof setInterval> | undefined;
  private local: MediaStream | undefined;
  private remote: MediaStream | undefined;
  private samples: CallSample[] = [];
  private inputLevels: number[] = [];
  private outputLevels: number[] = [];
  /** The input levels of each of the last seconds. */
  private inputSeconds: number[][] = [];
  private outputSeconds: number[][] = [];
  private readonly raised = new Map<string, number>();
  private readonly constructedAt = Date.now();
  private reading = false;
  private failing = false;

  /** Starts measuring a call. Nothing happens if one is being measured. */
  start(source: MediaMonitorSource): void {
    if (this.source) {
      return;
    }

    this.source = source;
    this.sampleTimer = setInterval(() => void this.takeSample(), SAMPLE_INTERVAL_MS);
    this.startVolumes(source.local, source.remote);
  }

  /**
   * Measures the volumes of these streams from now on, before the samples
   * start. Polling begins when the remote media arrives, which for a
   * call that is still ringing is its early media.
   */
  startVolumes(local: MediaStream | undefined, remote: MediaStream | undefined): void {
    if (this.volumeTimer !== undefined && local === this.local && remote === this.remote) {
      return;
    }
    if (this.volumeTimer === undefined) {
      this.volumeTimer = setInterval(() => this.takeVolumes(), VOLUME_INTERVAL_MS);
    }
    this.setStreams(local, remote);
  }

  /**
   * Measures the volumes of these streams from now on. A meter hears the
   * track a stream had when it was made, so a change of microphone needs a
   * new one, also when the stream is the same.
   */
  setStreams(local: MediaStream | undefined, remote: MediaStream | undefined): void {
    this.local = local;
    this.remote = remote;
    this.meter?.close();
    this.meter = this.volumeTimer !== undefined && local && remote ? VolumeMeter.create(local, remote) : undefined;
    this.inputSeconds = [];
  }

  /**
   * Whether a warning is raised right now and not cleared yet. The name is
   * the public one, as `warning` carries it. The Call asks its monitor
   * the same question to tell a disconnected ICE
   * connectivity that has lost its media from one that has not.
   */
  hasActiveWarning(name: string): boolean {
    return this.raised.has(name);
  }

  /** Stops measuring, and forgets what was measured. */
  stop(): void {
    clearInterval(this.sampleTimer);
    clearInterval(this.volumeTimer);
    this.sampleTimer = undefined;
    this.volumeTimer = undefined;
    this.meter?.close();
    this.meter = undefined;
    this.local = undefined;
    this.remote = undefined;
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

    if (source === this.source && Date.now() - this.constructedAt > WARNINGS_AFTER_MS) {
      RULES.forEach((rule) => this.apply(rule));
      this.checkConstantLevels();
    }
    this.emit('sample', sample);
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
    // The fraction of everything the call has received so far, as the
    // samples report it: 100 while nothing has arrived at all.
    const totalPercentLost = (lost: number, received: number): number =>
      lost + received > 0 ? (lost / (lost + received)) * 100 : 100;

    const packetsLost = since('packetsLost');
    const packetsReceived = since('packetsReceived');
    const packetsLostFraction = percentLost(packetsLost, packetsReceived);
    const totalPacketsLost = Math.max(0, stats.packetsLost);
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
      localAddress: stats.localAddress,
      remoteAddress: stats.remoteAddress,
      mos: last ? meanOpinionScore(rtt, stats.jitter, packetsLostFraction) : null,
      rtt,
      totals: {
        bytesReceived: stats.bytesReceived,
        bytesSent: stats.bytesSent,
        packetsLost: totalPacketsLost,
        packetsLostFraction: totalPercentLost(totalPacketsLost, stats.packetsReceived),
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

    let { raise, clear } = this.thresholdDecision(rule, values);

    // A held call sends and receives no media by its own request: the
    // byte-count warnings are expected silence, so they clear rather than
    // raise, as a muted call's input level is not warned about.
    if ((rule.measure === 'bytesReceived' || rule.measure === 'bytesSent') && this.source?.isOnHold?.()) {
      raise = false;
      clear = true;
    }

    if (raise) {
      this.raiseWarning({ name: rule.measure, values, samples, threshold: rule.threshold });
    } else if (clear) {
      this.clearWarning({ name: rule.measure, values, samples, threshold: rule.threshold });
    }
  }

  /** Whether a rule's recent values raise or clear it. */
  private thresholdDecision(rule: Rule, values: number[]): { raise: boolean; clear: boolean } {
    const { name, value: limit } = rule.threshold;
    if (name === 'maxAverage') {
      const mean = average(values);
      return {
        raise: values.length >= rule.of && mean > limit,
        clear: values.length >= rule.of && mean <= (rule.clearAt ?? limit),
      };
    }
    const past = values.filter((value) => (name === 'max' ? value > limit : value < limit)).length;
    return { raise: past >= rule.raise, clear: past <= rule.clear };
  }

  // The output level is measured into the samples, but a constant one is
  // not warned about publicly: the constant output level is kept to the
  // SDK's own logs (it publishes the event and never raises it).
  private checkConstantLevels(): void {
    if (this.source?.isMuted?.()) {
      // What was heard before does not count towards what follows.
      this.inputSeconds = [];
    } else {
      this.checkConstantLevel(this.inputSeconds, false);
    }
    // The output side is for the publisher alone: the Call publishes
    // its constant output level and never raises it as a Call event.
    this.checkConstantLevel(this.outputSeconds, true);
  }

  private checkConstantLevel(seconds: number[][], output: boolean): void {
    if (seconds.length < SAMPLES_KEPT) {
      return;
    }

    const value = deviation(seconds.flat());
    const data: WarningData = {
      name: output ? 'audioOutputLevel' : 'audioInputLevel',
      value,
      values: [],
      samples: [...this.samples],
      threshold: { name: 'minStandardDeviation', value: CONSTANT_DEVIATION },
    };

    if (value < CONSTANT_DEVIATION) {
      this.raiseWarning(data, output);
    } else {
      this.clearWarning(data, output);
    }
  }

  private raiseWarning(data: WarningData, publishOnly = false): void {
    const name = insightsWarning(data).name;
    if (!this.raised.has(name)) {
      this.raised.set(name, Date.now());
      this.emit(publishOnly ? 'constantOutput' : 'warning', name, data);
    }
  }

  private clearWarning(data: WarningData, publishOnly = false): void {
    const name = insightsWarning(data).name;
    const since = this.raised.get(name);
    if (since !== undefined && Date.now() - since >= WARNING_LASTS_MS) {
      this.raised.delete(name);
      this.emit(publishOnly ? 'constantOutputCleared' : 'warningCleared', name, data);
    }
  }
}
