// The preflight test: what Device.runPreflight() runs. The test call is a
// normal outgoing call to the token's application - the application's TwiML
// governs its course, and nothing on the wire marks it. A call the
// application declines does not fail the test: the test completes with an
// empty report.

import { harvestIceStats } from './media/stats.js';
import type { HarvestedIceStats, PreflightIceCandidate } from './media/stats.js';
import { toneBuffer } from './media/tones.js';
import type { Tone } from './media/tones.js';
import { PublicEmitter, detached, runAll } from './emitter.js';
import { ErrorCode, NotSupportedError, isMicrophoneError, voiceMLError } from './errors.js';
import type { VoiceMLError } from './errors.js';
import type { Device, DeviceOptions } from './device.js';
import { Device as DefaultDevice } from './device.js';
import type { Call } from './call.js';
import type { LogLevel } from './logger.js';
import type { CallSample, WarningData } from './types.js';

/** How long a test with a fake microphone runs before it ends itself. */
const ECHO_TEST_DURATION_MS = 20_000;

/**
 * What a fake microphone plays: a tone of the SDK's own, keyed so that a
 * noise suppressor does not take it for background noise. It is made here
 * rather than fetched from a CDN, so nothing is fetched and no other
 * server hears of the test.
 */
const FAKE_MIC_TONES: readonly Tone[] = [
  { frequencies: [350, 440], seconds: 0.25 },
  { frequencies: [], seconds: 0.05 },
  { frequencies: [440, 480], seconds: 0.25 },
  { frequencies: [], seconds: 0.05 },
];

/** Ends a stage that was seen to begin; one that never was is left out, not made up. */
function endStage(timing: PreflightTiming | undefined, at: number): void {
  if (timing === undefined || timing.end !== undefined) {
    return;
  }
  timing.end = at;
  timing.duration = at - timing.start;
}

function iceThrough(state: RTCIceConnectionState): boolean {
  return state === 'connected' || state === 'completed';
}

/**
 * Whether a reading of the ICE statistics says more than the one held: a
 * chosen pair over none, and more candidates over fewer. Chromium answers
 * nothing for a connection that was closed, and that must not undo what the
 * open call said.
 */
function richer(read: HarvestedIceStats, held: HarvestedIceStats): boolean {
  const pairs = Number(read.selectedIceCandidatePairStats !== null) - Number(held.selectedIceCandidatePairStats !== null);
  return pairs > 0 || (pairs === 0 && read.iceCandidateStats.length > held.iceCandidateStats.length);
}

/** The fake microphone: its context, the source of its tone, and the stream it plays to. */
interface FakeMic {
  readonly context: AudioContext;
  readonly source: AudioBufferSourceNode;
  readonly stream: MediaStream;
}

function makeFakeMic(): FakeMic {
  if (typeof AudioContext === 'undefined') {
    throw new NotSupportedError('Cannot fake input audio stream: AudioContext is not supported by this browser.');
  }
  const context = new AudioContext();
  try {
    const source = context.createBufferSource();
    source.buffer = toneBuffer(context, FAKE_MIC_TONES);
    source.loop = true;
    const destination = context.createMediaStreamDestination();
    source.connect(destination);
    source.start();
    // A context the browser keeps suspended for want of a gesture is asked to
    // run here, and again once the call is up.
    void context.resume().catch(() => undefined);
    return { context, source, stream: destination.stream };
  } catch (error) {
    void context.close().catch(() => undefined);
    throw error;
  }
}

/**
 * What a preflight test is started with: the option names, and the
 * additions VoiceML needs. `deviceOptions` carries what the Device the
 * test drives is created with, and `deviceFactory` builds that Device - a
 * test gives a fake.
 */
export interface PreflightTestOptions {
  /** The preferred audio codecs, most wanted first. The default is PCMU first, then Opus, as the SDK's is. */
  codecPreferences?: readonly string[];
  /**
   * The edge names have no VoiceML meaning - the platform's DNS answers
   * with the nearest node - so the value is accepted and not used.
   */
  edge?: string;
  /**
   * Whether the microphone is replaced with a looped tone for the test, so
   * no permission is asked for and no microphone is opened. The tone is made
   * here, as the SDK's sounds are, and nothing is fetched. The test ends
   * itself after twenty seconds when it is set.
   */
  fakeMicInput?: boolean;
  /** The ICE servers the call may use. Nothing is added: there is no default relay. */
  iceServers?: RTCIceServer[];
  /** How loudly the test logs: one of the SDK's levels. Defaults to the Device default, 'error'. */
  logLevel?: LogLevel;
  /**
   * How long the test waits for its registration and call placement to take,
   * in milliseconds, not counting time spent waiting for the microphone
   * permission prompt. The test fails with a connection error when it passes.
   * Default 10,000.
   */
  signalingTimeoutMs?: number;
  /** What the Device the test drives is created with, besides the token and the options above. */
  deviceOptions?: DeviceOptions;
  /** Builds the Device the test drives. Tests give a fake; the default is the SDK's. */
  deviceFactory?: (token: string, options: DeviceOptions) => Device;
}

/** The quality of a test call, of the mean opinion score. */
export const PreflightCallQuality = {
  Excellent: 'excellent',
  Great: 'great',
  Good: 'good',
  Fair: 'fair',
  Degraded: 'degraded',
} as const;

export type PreflightCallQuality = (typeof PreflightCallQuality)[keyof typeof PreflightCallQuality];

/** A sample of the call, as the samples of the report are. */
export type PreflightSample = CallSample;

/** A timing of the report: when a stage began, and how long it took when it ended. */
export interface PreflightTiming {
  start: number;
  end?: number;
  duration?: number;
}

/** The network timings of the report. The media stages are there when the peer connection reported them. */
export interface PreflightNetworkTiming {
  /** From the call being placed to the media being agreed on with the far side. Without an end when it was not. */
  signaling?: PreflightTiming;
  /** The ICE connection, when the peer connection reported it. */
  ice?: PreflightTiming;
  /** The DTLS handshake, when the peer connection reported it. */
  dtls?: PreflightTiming;
  /** The peer connection coming up, when the peer connection reported it. */
  peerConnection?: PreflightTiming;
}

/** A warning of the test call. */
export interface PreflightWarning {
  name: string;
  description: string;
  /** What the call's own `warning` event carried. */
  rtcWarning?: WarningData;
}

/** The average, the highest and the lowest of a measure. */
export interface PreflightSpan {
  average: number;
  max: number;
  min: number;
}

/** The whole report of a completed test, of what was measured. */
export interface PreflightReport {
  /** The call's Sid, when it was answered. */
  callSid: string | undefined;
  /** The call quality, of the mean opinion score. Absent without one. */
  callQuality?: PreflightCallQuality;
  /** The ICE candidates the browser reported, with the usual field spellings. */
  iceCandidateStats: PreflightIceCandidate[];
  /** Whether a candidate of the selected pair is a relay. Absent when no pair was selected. */
  isTurnRequired?: boolean;
  /** The network timings. */
  networkTiming: PreflightNetworkTiming;
  /** The samples of the call, one a second while it was up. */
  samples: PreflightSample[];
  /** The selected pair, when the browser had chosen one. */
  selectedIceCandidatePairStats?: NonNullable<HarvestedIceStats['selectedIceCandidatePairStats']>;
  /** The edge a report names. VoiceML has none: the platform's DNS chose the node. */
  edge?: string;
  /** The `edge` the test was given, which is not used. */
  selectedEdge?: string;
  /** The statistics of the samples from the first with a mean opinion score on. Absent without one. */
  stats?: { jitter: PreflightSpan; mos: PreflightSpan; rtt: PreflightSpan };
  /** The test's own timing. */
  testTiming: { start: number; end: number; duration: number };
  /** The call's totals. */
  totals: CallSample['totals'] | undefined;
  /** The warnings the call raised. */
  warnings: PreflightWarning[];
}

/** The events a preflight test raises. */
export interface PreflightEvents {
  /** The test call was connected. */
  connected: () => void;
  /** The test completed, with its report. */
  completed: (report: PreflightReport) => void;
  /** The test failed: its registration, its token, or its stop(). */
  failed: (error: VoiceMLError) => void;
  /** A sample of the call's media, one a second while it is up. */
  sample: (sample: PreflightSample) => void;
  /** The call raised a quality warning. */
  warning: (warning: PreflightWarning) => void;
}

/** The statuses a test passes through. */
export const PreflightTestStatus = {
  Connecting: 'connecting',
  Connected: 'connected',
  Completed: 'completed',
  Failed: 'failed',
} as const;

export type PreflightTestStatus = (typeof PreflightTestStatus)[keyof typeof PreflightTestStatus];

/**
 * A connectivity test that places one call to the token's application and
 * measures it. Returned by Device.runPreflight() at once, in `connecting`
 * state; it ends itself in `completed` or `failed`.
 *
 * Its listeners are an application's, as those of the test are: what one
 * throws stops the listeners after it and reaches whoever raised the event.
 * That is the caller of stop() when stop() ends the test. Where the network
 * or a timer ends it, nobody waits on it, and the exception is reported as
 * one that nothing caught, as `completed` is from its timer. The test has
 * finished its own change before it raises an event: its status, its timers
 * and the fake microphone are settled whatever a listener throws.
 */
export class PreflightTest extends PublicEmitter<PreflightEvents> {
  /** The names of the events. */
  static readonly Events = {
    Connected: 'connected',
    Completed: 'completed',
    Failed: 'failed',
    Sample: 'sample',
    Warning: 'warning',
  } as const;

  static readonly Status = PreflightTestStatus;
  static readonly CallQuality = PreflightCallQuality;

  /** The device, unless making it was refused: a token that is not a string leaves none. */
  private readonly device?: Device;
  private readonly options: Required<Pick<PreflightTestOptions, 'signalingTimeoutMs' | 'fakeMicInput'>> &
    PreflightTestOptions;
  private readonly samples: PreflightSample[] = [];
  private readonly warnings: PreflightWarning[] = [];
  private signalingTiming: PreflightTiming | undefined;
  private readonly stageTimings: { ice?: PreflightTiming; dtls?: PreflightTiming; peerConnection?: PreflightTiming } = {};
  /** When the ICE was seen through, and when the connection was seen up: what the DTLS handshake is measured between. */
  private iceThroughAt: number | undefined;
  private connectionUpAt: number | undefined;
  private readonly began = Date.now();
  private ended?: number;
  private finalReport?: PreflightReport;
  private currentState: PreflightTestStatus = PreflightTestStatus.Connecting;
  private call?: Call;
  private deviceError?: VoiceMLError;
  private signalingTimer: ReturnType<typeof setTimeout> | undefined;
  private signalingDeadline: number | undefined;
  private signalingRemainingMs: number | undefined;
  private microphonePrompts = 0;
  private echoTimer?: ReturnType<typeof setTimeout>;
  private tone: FakeMic | undefined;
  private wakeTone: AbortController | undefined;
  private stopped = false;
  private connectedOnce = false;
  private registerSettled = false;
  private unregisteredEarly = false;
  /** Whether the test is past its registration, and only its call or a fault ends it. */
  private placed = false;
  private callOver = false;
  private iceStats?: HarvestedIceStats;

  /** The status of the test. */
  get status(): PreflightTestStatus {
    return this.currentState;
  }

  /** When the test was started, in milliseconds. */
  get startTime(): number {
    return this.began;
  }

  /** When the test ended, in milliseconds. */
  get endTime(): number | undefined {
    return this.ended;
  }

  /** The Sid of the test call, once it was answered. */
  get callSid(): string | undefined {
    // It is learned with the answer, and given as soon as it is; a call
    // that was declined has none either way.
    return this.connectedOnce ? this.call?.parameters.CallSid : undefined;
  }

  /** The latest sample of the call. */
  get latestSample(): PreflightSample | undefined {
    return this.samples.at(-1);
  }

  /** The report, once the test has completed. */
  get report(): PreflightReport | undefined {
    return this.finalReport;
  }

  constructor(token: string, options: PreflightTestOptions = {}) {
    super();
    this.options = {
      ...options,
      signalingTimeoutMs: options.signalingTimeoutMs ?? 10_000,
      fakeMicInput: options.fakeMicInput ?? false,
    };

    const deviceOptions: DeviceOptions = { ...this.options.deviceOptions };
    if (this.options.logLevel !== undefined) deviceOptions.logLevel = this.options.logLevel;
    if (this.options.codecPreferences) deviceOptions.codecPreferences = this.options.codecPreferences;
    if (this.options.iceServers) deviceOptions.sip = { ...deviceOptions.sip, iceServers: this.options.iceServers };
    this.pauseSignalingDuringCapture(deviceOptions);

    const factory = this.options.deviceFactory ?? ((value: string, opts: DeviceOptions) => new DefaultDevice(value, opts));
    let made: Device;
    try {
      this.armFakeMic(deviceOptions);
      made = factory(token, deviceOptions);
    } catch (error) {
      this.releaseFakeMic();
      // The test is returned and `failed` is raised on a later tick, so that
      // the consumer can capture the event: the setup failure is caught on
      // purpose.
      const refusal = error instanceof Error ? (error as VoiceMLError) : voiceMLError(ErrorCode.UnknownError, String(error));
      setTimeout(() => detached(() => this.finishFailed(refusal)), 0);
      return;
    }
    this.device = made;
    this.silenceTheDevice();

    this.device.on('error', error => this.onDeviceError(error));
    // Once: a device that lost its connection registers again during the call.
    this.device.once('registered', () => void this.onRegistered());
    this.device.on('unregistered', () => this.onUnregistered());

    this.armSignalingTimer(this.options.signalingTimeoutMs);

    // What a listener throws from a verdict raised here is reported as
    // uncaught, rather than left in a promise nobody holds.
    void this.device.register().then(
      () => {
        // A registration that came apart unregisters the device before its
        // promise settles: the verdict on that waits for the settling, which
        // says whether it was a fault.
        this.registerSettled = true;
        if (this.unregisteredEarly) {
          detached(() => this.deliverVerdict());
        }
      },
      (error: unknown) => {
        this.registerSettled = true;
        detached(() => this.onDeviceError(error instanceof Error ? (error as VoiceMLError) : voiceMLError(ErrorCode.UnknownError, String(error))));
      },
    );
  }

  /**
   * Wraps the device's capture so the signaling deadline is paused while the
   * browser's microphone permission prompt is pending. The prompt can stay
   * open indefinitely, and its wait is not time spent registering or placing
   * the call.
   */
  private pauseSignalingDuringCapture(options: DeviceOptions): void {
    const devices = typeof navigator === 'undefined' ? undefined : navigator.mediaDevices;
    const nativeCapture = devices && typeof devices.getUserMedia === 'function' ? devices.getUserMedia.bind(devices) : undefined;
    const capture = options.getUserMedia ?? nativeCapture;
    if (capture === undefined) {
      return;
    }
    options.getUserMedia = constraints => {
      this.pauseSignalingTimer();
      try {
        return Promise.resolve(capture(constraints)).finally(() => this.resumeSignalingTimer());
      } catch (error) {
        this.resumeSignalingTimer();
        return Promise.reject(error);
      }
    };
  }

  private armSignalingTimer(delay: number): void {
    this.signalingDeadline = Date.now() + delay;
    this.signalingTimer = setTimeout(() => {
      this.signalingTimer = undefined;
      this.signalingDeadline = undefined;
      // The registration is given up on: its settling no longer gates the
      // verdict, which a gated transport would hold back forever.
      this.registerSettled = true;
      detached(() => this.onDeviceError(voiceMLError(ErrorCode.SignalingConnectionError, 'WebSocket Connection Timeout')));
    }, delay);
  }

  private clearSignalingTimer(): void {
    if (this.signalingTimer !== undefined) {
      clearTimeout(this.signalingTimer);
      this.signalingTimer = undefined;
    }
    this.signalingDeadline = undefined;
    this.signalingRemainingMs = undefined;
  }

  private pauseSignalingTimer(): void {
    this.microphonePrompts += 1;
    if (this.microphonePrompts > 1 || this.signalingDeadline === undefined) {
      return;
    }
    if (this.signalingTimer !== undefined) {
      clearTimeout(this.signalingTimer);
      this.signalingTimer = undefined;
    }
    this.signalingRemainingMs = Math.max(0, this.signalingDeadline - Date.now());
    this.signalingDeadline = undefined;
  }

  private resumeSignalingTimer(): void {
    if (this.microphonePrompts === 0) {
      return;
    }
    this.microphonePrompts -= 1;
    if (this.microphonePrompts > 0) {
      return;
    }
    const remaining = this.signalingRemainingMs;
    this.signalingRemainingMs = undefined;
    if (remaining === undefined || this.deviceError !== undefined ||
      this.currentState === PreflightTestStatus.Completed || this.currentState === PreflightTestStatus.Failed) {
      return;
    }
    this.armSignalingTimer(remaining);
  }

  /**
   * The fake microphone, made before the device and given to it as its input
   * from its first call on: no microphone is opened and nothing is asked of
   * the user, as with a fileInputStream. A browser without an AudioContext
   * refuses the test here.
   */
  private armFakeMic(deviceOptions: DeviceOptions): void {
    if (!this.options.fakeMicInput) {
      return;
    }
    this.tone = makeFakeMic();
    deviceOptions.fileInputStream = this.tone.stream;
    if (typeof document === 'undefined') {
      return;
    }
    // A context the browser keeps suspended until the page is touched, on a
    // page nobody has clicked, runs from the first touch. The listener is the
    // tone's: it goes when the tone does.
    const controller = new AbortController();
    const wake = (): void => void this.tone?.context.resume().catch(() => undefined);
    for (const name of ['pointerdown', 'keydown']) {
      document.addEventListener(name, wake, { capture: true, signal: controller.signal });
    }
    this.wakeTone = controller;
  }

  /**
   * The test is silent: the sounds of the device are off while the fake
   * microphone is in use. The far side is heard.
   */
  private silenceTheDevice(): void {
    const { device } = this;
    if (this.tone === undefined || device === undefined) {
      return;
    }
    device.audio?.disconnect(false);
    device.audio?.outgoing(false);
  }

  /**
   * Stops the test and raises `failed` with a CallCancelledError, once the
   * device is down.
   */
  stop(): void {
    if (this.stopped || this.currentState === PreflightTestStatus.Completed || this.currentState === PreflightTestStatus.Failed) {
      return;
    }
    this.stopped = true;
    this.deviceError = voiceMLError(ErrorCode.CallCancelled);
    const { device } = this;
    if (device === undefined) {
      // Nothing to take down first, as when the token was refused.
      this.finishFailed(this.deviceError);
      return;
    }
    this.takeDown(device);
  }

  /**
   * Ends the device, and the test with it. The device raises `unregistered`
   * on the way when it was registered, and nothing when it no longer was.
   */
  private takeDown(device: Device): void {
    // All of it, whatever a listener of the verdict throws: the verdict may be
    // raised from inside destroy(), by the device's `unregistered`.
    runAll(
      () => device.destroy(),
      () => this.releaseFakeMic(),
      () => this.deliverVerdict(),
    );
  }

  private async onRegistered(): Promise<void> {
    const { device } = this;
    if (device === undefined) {
      return;
    }
    this.placed = true;
    try {
      this.call = await device.connect();
    } catch (error) {
      // A transport may reject connect() when the call cannot be placed.
      // The built-in transport instead resolves with a Call that later ends
      // with the microphone error; onCallError records that failure.
      detached(() => this.onDeviceError(error instanceof Error ? (error as VoiceMLError) : voiceMLError(ErrorCode.UnknownError, String(error))));
      return;
    }
    this.clearSignalingTimer();
    if (this.call === undefined || this.deviceError !== undefined) {
      return;
    }
    // With a faked microphone the test ends itself twenty seconds after the
    // call is placed, whether or not the far side answers.
    if (this.options.fakeMicInput) {
      this.echoTimer = setTimeout(() => device.disconnectAll(), ECHO_TEST_DURATION_MS);
    }
    this.signalingTiming = { start: Date.now() };
    this.watchPeerConnection(this.call.getPeerConnection());
    this.call.on('accept', () => this.onCallAccepted());
    this.call.on('disconnect', () => this.onCallDisconnected());
    this.call.on('error', error => this.onCallError(error));
    // A fault of the call - a declined call above all - does not fail the
    // test: the test completes with an empty report. A microphone refusal
    // that ends the call is the test's failure; the device is wound down on
    // the call's following disconnect.
    this.call.on('sample', sample => {
      // The statistics are ready at the first sample: at the answer the
      // candidates are few and no pair is chosen yet. They are read again
      // while no pair has been seen.
      if (this.iceStats?.selectedIceCandidatePairStats == null) {
        void this.harvestIce();
      }
      this.samples.push(sample);
      this.emit('sample', sample);
    });
    this.call.on('warning', (name, data) => {
      const warning: PreflightWarning = {
        name,
        description: 'Received an RTCWarning. See .rtcWarning for the RTCWarning',
        ...(data ? { rtcWarning: data } : {}),
      };
      this.warnings.push(warning);
      this.emit('warning', warning);
    });
  }

  private onCallError(error: VoiceMLError): void {
    if (!isMicrophoneError(error) || this.deviceError !== undefined ||
      this.currentState === PreflightTestStatus.Completed || this.currentState === PreflightTestStatus.Failed) {
      return;
    }
    this.deviceError = error;
  }

  private onDeviceError(error: VoiceMLError): void {
    if (this.currentState === PreflightTestStatus.Completed || this.currentState === PreflightTestStatus.Failed || this.deviceError !== undefined) {
      return;
    }
    this.deviceError = error;
    const { device } = this;
    if (device === undefined) {
      return;
    }
    // Also one that is unregistered: it would go on trying to connect, and
    // place the call of a test that has failed.
    this.takeDown(device);
  }

  private onCallAccepted(): void {
    if (this.currentState !== PreflightTestStatus.Connecting) {
      return;
    }
    this.currentState = PreflightTestStatus.Connected;
    this.connectedOnce = true;
    // Before the event, so that a listener that throws does not keep a test
    // with a fake microphone from ending itself.
    if (this.options.fakeMicInput) {
      // A context the browser kept suspended for want of a gesture is asked
      // again to run once the call is up.
      void this.tone?.context.resume().catch(() => undefined);
    }
    this.emit('connected');
  }

  private onCallDisconnected(): void {
    // The statistics are read once more while the connection can still be
    // asked, and only then is the device - and so the test - wound down. A
    // browser that never answers the statistics of a closed connection
    // (Firefox's getStats can hang there) must not hold the teardown back: the
    // read is bounded, and a reading that says less than one already held is
    // not kept, so the best it gathered is what the report carries.
    this.callOver = true;
    void (async () => {
      await Promise.race([this.harvestIce(), new Promise<void>(resolve => setTimeout(resolve, 1500))]);
      const { device } = this;
      if (device !== undefined) detached(() => this.takeDown(device));
    })();
  }

  /** Stops the fake microphone, however the test ended: its context is closed. */
  private releaseFakeMic(): void {
    const tone = this.tone;
    this.tone = undefined;
    this.wakeTone?.abort();
    this.wakeTone = undefined;
    if (tone === undefined) {
      return;
    }
    tone.source.stop();
    tone.stream.getTracks().forEach((track) => track.stop());
    void tone.context.close().catch(() => undefined);
  }

  /**
   * Times the media stages of the connection: the peer connection from
   * `connecting` to `connected`, the ICE from `checking` to `connected`, and
   * the DTLS handshake from the ICE being through to the connection being
   * up. A connection begins in `new`, which no event says, and the browsers
   * give the DTLS no event of its own. What is already under way as the
   * test begins to watch is measured from here; what was over before is
   * left out, not made up.
   */
  private watchPeerConnection(connection: RTCPeerConnection | undefined): void {
    if (connection === undefined) {
      return;
    }
    this.measureSignaling(connection);
    connection.addEventListener('signalingstatechange', () => this.measureSignaling(connection));
    // Every stage is over: what comes now is a restart.
    if (connection.connectionState === 'connected') {
      return;
    }
    const at = Date.now();
    if (connection.connectionState === 'connecting') {
      this.stageTimings.peerConnection = { start: at };
    }
    if (connection.iceConnectionState === 'checking') {
      this.stageTimings.ice = { start: at };
    }
    if (iceThrough(connection.iceConnectionState)) {
      this.iceThroughAt = at;
    }
    connection.addEventListener('connectionstatechange', () => this.onConnectionState(connection));
    connection.addEventListener('iceconnectionstatechange', () => this.onIceState(connection));
  }

  // The offer is out when the call has been placed. Its answer makes the state
  // stable, which is where the test stops the time.
  private measureSignaling(connection: RTCPeerConnection): void {
    const timing = this.signalingTiming;
    if (timing === undefined || timing.end !== undefined || connection.signalingState !== 'stable') {
      return;
    }
    timing.end = Date.now();
    timing.duration = timing.end - timing.start;
  }

  private onConnectionState(connection: RTCPeerConnection): void {
    const at = Date.now();
    const state = connection.connectionState;
    if (state === 'connecting') {
      this.stageTimings.peerConnection ??= { start: at };
    }
    if (state === 'connected' || state === 'failed' || state === 'closed') {
      endStage(this.stageTimings.peerConnection, at);
    }
    if (state === 'connected') {
      this.connectionUpAt ??= at;
      this.measureDtls();
    }
  }

  private onIceState(connection: RTCPeerConnection): void {
    const at = Date.now();
    const state = connection.iceConnectionState;
    if (state === 'new' || state === 'checking') {
      // One that has been through is restarting, which is not timed.
      if (this.iceThroughAt === undefined) this.stageTimings.ice ??= { start: at };
    } else if (state !== 'disconnected') {
      endStage(this.stageTimings.ice, at);
      if (iceThrough(state)) {
        this.iceThroughAt ??= at;
        this.measureDtls();
      }
    }
  }

  /** The DTLS handshake, from whichever of its two ends was seen first to the other. */
  private measureDtls(): void {
    if (this.iceThroughAt === undefined || this.connectionUpAt === undefined || this.stageTimings.dtls !== undefined) {
      return;
    }
    const start = Math.min(this.iceThroughAt, this.connectionUpAt);
    const finish = Math.max(this.iceThroughAt, this.connectionUpAt);
    this.stageTimings.dtls = { start, end: finish, duration: finish - start };
  }

  private onUnregistered(): void {
    // A connection that the platform closes in good order unregisters the
    // device without an error, and the call goes on. The test looks for
    // this only once its call is over.
    if (this.placed && !this.callOver && this.deviceError === undefined) {
      return;
    }
    // A verdict that is already known, a device error recorded, is not held for
    // the registration's settling: a device destroyed from inside the handler
    // of its own error may never settle it, as one does when the network is
    // down and the signaling socket cannot be opened.
    if (!this.registerSettled && this.deviceError === undefined) {
      this.unregisteredEarly = true;
      return;
    }
    this.deliverVerdict();
  }

  private deliverVerdict(): void {
    // The verdict is delivered after the device has gone offline, and a
    // device error is what tells a failure from a completion.
    if (this.deviceError !== undefined) {
      this.finishFailed(this.deviceError);
      return;
    }
    this.finishCompleted();
  }

  private finishFailed(error: VoiceMLError): void {
    // One verdict: a refusal scheduled at the making of the test arrives after
    // a stop() of the same test has ended it.
    if (this.currentState === PreflightTestStatus.Failed || this.currentState === PreflightTestStatus.Completed) {
      return;
    }
    this.clearSignalingTimer();
    clearTimeout(this.echoTimer);
    this.ended = Date.now();
    this.currentState = PreflightTestStatus.Failed;
    this.emit('failed', error);
  }

  private finishCompleted(): void {
    if (this.currentState === PreflightTestStatus.Failed || this.currentState === PreflightTestStatus.Completed) {
      return;
    }
    this.clearSignalingTimer();
    clearTimeout(this.echoTimer);
    this.ended = Date.now();
    this.currentState = PreflightTestStatus.Completed;
    this.finalReport = this.buildReport();
    this.emit('completed', this.finalReport);
  }

  private buildReport(): PreflightReport {
    const stats = statisticsOf(this.samples);
    const totals = this.latestSample?.totals;
    return {
      callSid: this.callSid,
      ...(stats ? { stats, callQuality: callQualityOf(stats.mos.average) } : {}),
      ...this.iceFields(),
      networkTiming: { ...(this.signalingTiming ? { signaling: this.signalingTiming } : {}), ...this.stageTimings },
      samples: [...this.samples],
      ...(this.options.edge !== undefined ? { selectedEdge: this.options.edge } : {}),
      testTiming: this.testTimingOf(),
      totals: totals && { ...totals },
      warnings: [...this.warnings],
    };
  }

  private iceFields(): Pick<PreflightReport, 'iceCandidateStats' | 'selectedIceCandidatePairStats' | 'isTurnRequired'> {
    const pair = this.iceStats?.selectedIceCandidatePairStats;
    return {
      iceCandidateStats: this.iceStats?.iceCandidateStats ?? [],
      ...(pair ? {
        selectedIceCandidatePairStats: pair,
        isTurnRequired: [pair.localCandidate, pair.remoteCandidate].some(({ candidateType }) => candidateType === 'relay'),
      } : {}),
    };
  }

  private testTimingOf(): PreflightReport['testTiming'] {
    const end = this.ended ?? Date.now();
    return { start: this.began, end, duration: end - this.began };
  }

  private async harvestIce(): Promise<void> {
    const connection = this.call?.getPeerConnection();
    if (connection === undefined) {
      return;
    }
    try {
      const read = await harvestIceStats(connection);
      if (this.iceStats === undefined || richer(read, this.iceStats)) {
        this.iceStats = read;
      }
    } catch {
      // Statistics that cannot be read leave what was read before as it is.
    }
  }
}

// The statistics: from the first sample with a score on, the averages to
// five digits, and none at all without a score.
function statisticsOf(all: PreflightSample[]): PreflightReport['stats'] {
  const first = all.findIndex(({ mos }) => mos !== null && mos > 0);
  if (first < 0) {
    return undefined;
  }
  const samples = all.slice(first);
  const span = (measured: Array<number | null | undefined>): PreflightSpan => {
    const values = measured.filter((value): value is number => typeof value === 'number');
    return {
      average: values.length === 0 ? 0 : Number((values.reduce((total, value) => total + value, 0) / values.length).toPrecision(5)),
      max: values.length === 0 ? 0 : Math.max(...values),
      min: values.length === 0 ? 0 : Math.min(...values),
    };
  };
  return {
    jitter: span(samples.map(({ jitter }) => jitter)),
    mos: span(samples.map(({ mos }) => mos)),
    rtt: span(samples.map(({ rtt }) => rtt)),
  };
}

// The boundaries, gap quirks included: a score of 4.05 or 3.65 matches no
// range and reads degraded.
function callQualityOf(mos: number): PreflightCallQuality {
  if (mos > 4.2) return PreflightCallQuality.Excellent;
  if (mos >= 4.1 && mos <= 4.2) return PreflightCallQuality.Great;
  if (mos >= 3.7 && mos <= 4) return PreflightCallQuality.Good;
  if (mos >= 3.1 && mos <= 3.6) return PreflightCallQuality.Fair;
  return PreflightCallQuality.Degraded;
}
