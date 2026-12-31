// The audio devices of the machine: which there are, and which ones a call
// uses, and the audio processors a call's audio runs through. It is what
// `device.audio` is. It also says which of the SDK's sounds are
// played, and where.

import { PublicEmitter, detached } from '../emitter.js';
import { InvalidArgumentError, InvalidStateError, NotSupportedError, asVoiceMLError } from '../errors.js';
import { OutputDeviceCollection } from './output-devices.js';
import { audioCapabilities } from './capabilities.js';
import type { AudioCapabilities } from './capabilities.js';
import {
  buildInventory,
  queryMicrophonePermission,
  requestMicrophonePermission,
  runMicrophoneTest,
  runOutputTest,
  testDuration,
} from './diagnostics.js';
import type {
  AudioDeviceInventory,
  AudioDiagnosticsOptions,
  AudioDiagnosticsReport,
  MicrophonePermissionReport,
  MicrophonePermissionResult,
  MicrophoneTestOptions,
  MicrophoneTestResult,
  MicrophoneTestSource,
  OutputTestOptions,
  OutputTestResult,
} from './diagnostics.js';
import { HardwareControls } from './hardware.js';

export interface AudioHelperEvents {
  /** Devices were plugged in or taken out. Given the ones in use that are gone. */
  deviceChange: (lostActiveDevices: MediaDeviceInfo[]) => void;
  /**
   * The level of the microphone in use, from 0.0 to 1.0, measured while
   * there is a listener and a stream to measure — as often as the browser
   * draws a frame.
   */
  inputVolume: (inputVolume: number) => void;
}

/**
 * What the helper asks of the calls in progress. Each settles once every
 * call has changed over, and rejects, with nothing changed, when one cannot.
 */
export interface AudioSink {
  /** Captures with these constraints from now on. */
  useInput(constraints: MediaTrackConstraints): Promise<void>;
  /**
   * Plays on these devices from now on, all of them at once. An empty list
   * is the browser's default.
   */
  useOutput(deviceIds: readonly string[]): Promise<void>;
  /** Plays the ringtone on these devices, from the next time on. */
  useRingtoneDevices?: ((deviceIds: readonly string[]) => void) | undefined;
  /**
   * Captures from this held stream from now on: the calls in progress take
   * clones of it and change over, and later calls are given clones too. A
   * sink without it takes a selection as useInput constraints instead,
   * acquired per call and not held.
   */
  useInputStream?: ((acquisition: Promise<MediaStream>, constraints: MediaTrackConstraints) => Promise<void>) | undefined;
  /** Forgets the held stream: later calls capture afresh, with these constraints. */
  clearInput?: ((constraints: MediaTrackConstraints) => Promise<void>) | undefined;
  /** The calls start out sending a fileInputStream, handed over before the helper was made. */
  fileInput?: boolean | undefined;
  /** Whether a call is in progress, one that is still connecting included. */
  busy?: (() => boolean) | undefined;
  /**
   * Re-routes the remote audio of every call through the remote processor
   * now in force, or back to the raw stream when none is. The helper calls
   * it when a remote processor is added or removed; its promise is not part
   * of the helper's API.
   */
  rerouteRemote?: (() => Promise<void>) | undefined;
}

/**
 * A pipeline the SDK runs a call's audio through: a local one processes the
 * microphone's audio before it is sent, a remote one the caller's audio
 * before it is played. As the documented `AudioProcessor` contract.
 */
export interface AudioProcessor {
  /**
   * Called by the SDK whenever the active input audio stream is updated.
   * Use this method to initiate your audio processing pipeline.
   *
   * @param stream The current input audio stream. This is the MediaStream
   * object from the input device such as a microphone. You can process or
   * analyze this stream and create a new stream that you can send to the
   * platform.
   * @returns The resulting audio stream after processing or analyzing the
   * original input stream.
   */
  createProcessedStream(stream: MediaStream): Promise<MediaStream>;
  /**
   * Called by the SDK after the original input audio stream and the
   * processed stream have been destroyed. The stream is considered
   * destroyed when all of its tracks are stopped and its references in the
   * SDK are removed.
   *
   * This method is called whenever the current input stream is updated.
   * Use this method to run any necessary teardown routines needed by your
   * audio processing pipeline.
   *
   * @param stream The destroyed processed audio stream.
   */
  destroyProcessedStream(stream: MediaStream): Promise<void>;
}

// The turn of each helper's input changes, for inInputTurn.
const turns = new WeakMap<AudioHelper, (change: () => Promise<void>) => Promise<void>>();

function assertDeviceId(deviceId: unknown): void {
  if (deviceId !== undefined && (typeof deviceId !== 'string' || deviceId === '')) {
    throw new InvalidArgumentError('Must specify the device to test');
  }
}

function assertSoundUrl(soundUrl: unknown): void {
  if (soundUrl !== undefined && typeof soundUrl !== 'string') {
    throw new InvalidArgumentError('soundUrl must be a string.');
  }
}

export class AudioHelper extends PublicEmitter<AudioHelperEvents> {
  /** The microphones there are, by device ID. */
  readonly availableInputDevices = new Map<string, MediaDeviceInfo>();

  /** The speakers there are, by device ID. */
  readonly availableOutputDevices = new Map<string, MediaDeviceInfo>();

  /** Whether the browser lets a page choose where audio is played. */
  readonly isOutputSelectionSupported: boolean;

  /** Whether the browser can measure the level of a stream. */
  readonly isVolumeSupported: boolean;

  /** The devices calls are played on: several at a time where the browser lets a page choose. */
  readonly speakerDevices: OutputDeviceCollection;

  /** The devices the ringtone is played on, from the next incoming call on. */
  readonly ringtoneDevices: OutputDeviceCollection;

  /** The browser's supported hardware controls, and the mute-state sync with them. */
  readonly hardwareControls = new HardwareControls();

  private readonly enabledSounds = { incoming: true, outgoing: true, disconnect: true, digits: true };
  private readonly media: MediaDevices;
  private readonly sink: AudioSink;
  private readonly warn: (message: string) => void;
  private input: MediaDeviceInfo | null = null;
  private constraints: MediaTrackConstraints | null = null;
  /**
   * The stream the selected microphone holds, acquired at the selection and
   * retained across calls: it is not released automatically,
   * and only `unsetInputDevice` or a later selection lets it go.
   */
  private selectedStream: MediaStream | null = null;
  /** The local processor, when one is set: the microphone's audio goes through it before it is sent. */
  private localProcessor: AudioProcessor | null = null;

  /**
   * The default microphone the calls opened through the local processor
   * while nothing is chosen. It is the
   * calls', not a selection: `inputDevice` stays null, and it is let go
   * once the device has no call left.
   */
  private callInput: MediaStream | null = null;

  /** Whether the calls' default microphone is being opened, out of the helper's turns. */
  private openingCallInput = false;

  /** Settles once the calls' default microphone being opened has landed or failed. */
  private callInputOpening: Promise<void> = Promise.resolve();

  /**
   * The acquisitions handed to the sink that it has not taken yet. A call
   * that starts while one is pending waits for it, rather than opening one
   * of its own that the sink would put in force after it.
   */
  private handovers = 0;

  /**
   * The stream the local processor made of the held microphone, when there
   * is one, with the processor that made it: its teardown goes through that
   * processor even after it was removed or replaced.
   */
  private processedLocal: ProcessedStream | null = null;
  /**
   * The calls send the Device's fileInputStream, and no microphone: nothing
   * but a selection opens one for them.
   */
  private fileInput: boolean;

  /**
   * The generation of the local processor: every add, remove and destroy
   * ages it, so a creation that was in flight meanwhile is destroyed through
   * the processor that made it instead of being recorded.
   */
  private localGeneration = 0;

  /** The remote processor, when one is set: a caller's audio goes through it before it is played. */
  private remoteProcessor: AudioProcessor | null = null;

  /**
   * What the remote processor made for each call, by the call's remote
   * stream, with the processor that made it: each call's is released on
   * its own, and an older call's end never reaches a newer call's.
   */
  private readonly processedRemote = new Map<MediaStream, RemoteProcessing>();

  /** The generation of the remote processor, as {@link AudioHelper.localGeneration}. */
  private remoteGeneration = 0;

  /** Orders the remote processings: the latest of a call's is the one kept. */
  private remoteToken = 0;

  /** The readings of the devices in flight, each settled once its devices are in the maps. */
  private readonly deviceReads = new Set<Promise<void>>();

  /** A local processor is in force with no microphone known to acquire through yet. */
  private awaitingProcessorInput = false;
  private last: Promise<unknown> = Promise.resolve();
  private destroyed = false;
  private mutedValue = false;
  private readonly onDeviceChange = (): void => void this.refresh();

  // The volume measurement, made on the first listener rather than on
  // construction: an AudioContext is heavy to keep for a page that never
  // asks for levels.
  private audioContext: AudioContext | null = null;
  private analyser: AnalyserNode | null = null;
  private volumeSource: MediaStreamAudioSourceNode | null = null;
  private pollingVolume = false;
  /** The generation of the volume loop: a pending frame of an older one neither emits nor reschedules. */
  private volumeGeneration = 0;

  /** Made by the Device, where the browser has media devices. */
  constructor(media: MediaDevices, sink: AudioSink, warn?: (message: string) => void) {
    super();
    this.media = media;
    this.sink = sink;
    this.fileInput = sink.fileInput === true;
    this.warn = warn ?? ((): void => undefined);
    // Its failure is the caller's to map, as it comes.
    turns.set(this, (change) => {
      const turn = this.last.then(change).then(() => {
        this.fileInput = true;
      });
      this.last = turn.catch(() => undefined);
      return turn;
    });
    this.isOutputSelectionSupported =
      typeof HTMLAudioElement !== 'undefined' && typeof HTMLAudioElement.prototype.setSinkId === 'function';
    this.isVolumeSupported = typeof AudioContext !== 'undefined';
    this.speakerDevices = new OutputDeviceCollection(
      'speaker',
      this.availableOutputDevices,
      this.outputsChanged,
      this.isOutputSelectionSupported,
      this.warn,
    );
    this.ringtoneDevices = new OutputDeviceCollection(
      'ringtone',
      this.availableOutputDevices,
      this.outputsChanged,
      this.isOutputSelectionSupported,
      this.warn,
    );

    this.media.addEventListener?.('devicechange', this.onDeviceChange);
    void this.refresh();
  }

  /** The microphone that was chosen, or null: the browser's default. */
  get inputDevice(): MediaDeviceInfo | null {
    return this.input;
  }

  /** The stream the chosen microphone holds, processed by the local processor when one is set. */
  get inputStream(): MediaStream | null {
    return this.processedLocal?.stream ?? this.selectedStream;
  }

  /**
   * The processed stream if a local {@link AudioProcessor} was previously
   * added.
   * @deprecated Use {@link AudioHelper.localProcessedStream} instead.
   */
  get processedStream(): MediaStream | null {
    this.warn('AudioHelper#processedStream is deprecated. Please use AudioHelper#localProcessedStream instead.');
    return this.processedLocal?.stream ?? null;
  }

  /** The processed stream if a local {@link AudioProcessor} was previously added. */
  get localProcessedStream(): MediaStream | null {
    return this.processedLocal?.stream ?? null;
  }

  /** The processed stream if a remote {@link AudioProcessor} was previously added. */
  get remoteProcessedStream(): MediaStream | null {
    // The one made last, of the calls still holding one.
    let latest: OrderedProcessedStream | null = null;
    for (const owned of this.processedRemote.values()) {
      if (owned.processed && (!latest || owned.processed.order > latest.order)) {
        latest = owned.processed;
      }
    }
    return latest?.stream ?? null;
  }

  /** The first of the speakers in use, or null while the collection is empty. */
  get outputDevice(): MediaDeviceInfo | null {
    return this.speakerDevices.get().values().next().value ?? null;
  }

  /** The constraints that were set, or null. */
  get audioConstraints(): MediaTrackConstraints | null {
    return this.constraints;
  }

  /** The audio capabilities of this browser, each explicitly supported or unsupported. */
  get capabilities(): AudioCapabilities {
    return audioCapabilities(this.media, {
      outputSelection: this.isOutputSelectionSupported ? 'supported' : 'unsupported',
      inputVolume: this.isVolumeSupported ? 'supported' : 'unsupported',
    });
  }

  /** Whether the active call is muted, kept in sync with `call.mute()`. */
  get muted(): boolean {
    return this.mutedValue;
  }

  /**
   * Devices with human-readable labels and no device or group identifiers:
   * safe to show in a UI or include in a diagnostics report or log.
   */
  listDevices(): AudioDeviceInventory {
    return buildInventory(this.availableInputDevices, this.availableOutputDevices, this.input, this.speakerDevices.get());
  }

  /** Reads the microphone permission state without prompting, where the browser allows it. */
  checkMicrophonePermission(): Promise<MicrophonePermissionReport> {
    return queryMicrophonePermission();
  }

  /**
   * Asks the browser for microphone access and releases the temporary stream
   * again. Call it from a click or key press. The result carries recovery
   * guidance for a refusal; neither device identifiers nor raw browser
   * messages are included in it.
   */
  async requestMicrophonePermission(): Promise<MicrophonePermissionResult> {
    this.assertNotDestroyed();
    return requestMicrophonePermission(this.media);
  }

  /**
   * Measures the microphone for a moment, using the same volume meter as a
   * call, and reports the average and peak level. Uses the held microphone
   * when one is selected and no other device is asked for; otherwise opens
   * a temporary one and closes it again. Unsupported browsers are reported,
   * not emulated. Opening a microphone may prompt for permission.
   */
  async testMicrophone(options: MicrophoneTestOptions = {}): Promise<MicrophoneTestResult> {
    this.assertNotDestroyed();
    const durationMs = testDuration(options.durationMs);
    assertDeviceId(options.deviceId);
    const source = this.microphoneTestSource(options.deviceId);
    return runMicrophoneTest(this.media, this.capabilities, durationMs, source);
  }

  /**
   * Plays a short test tone through the selected speaker, or the default
   * output when no speaker can be selected. A selected speaker on a browser
   * without output selection reports unsupported instead of playing on the
   * wrong device.
   */
  async testOutput(options: OutputTestOptions = {}): Promise<OutputTestResult> {
    this.assertNotDestroyed();
    assertDeviceId(options.deviceId);
    assertSoundUrl(options.soundUrl);
    const selected = this.speakerDevices.get().values().next().value as MediaDeviceInfo | undefined;
    return runOutputTest(this.capabilities, {
      selectedDeviceId: selected?.deviceId ?? null,
      ...(options.deviceId !== undefined ? { deviceId: options.deviceId } : {}),
      ...(options.soundUrl !== undefined ? { soundUrl: options.soundUrl } : {}),
    });
  }

  /**
   * Collects capabilities, permission state, device labels, mute state and,
   * when asked, the microphone and output self-tests into one report that
   * carries no device identifiers.
   */
  async runDiagnostics(options: AudioDiagnosticsOptions = {}): Promise<AudioDiagnosticsReport> {
    this.assertNotDestroyed();
    await this.refresh();
    let permission = await queryMicrophonePermission();
    let inputTest: MicrophoneTestResult | undefined;
    let outputTest: OutputTestResult | undefined;
    if (options.testInput) {
      inputTest = await this.testMicrophone({
        ...(options.durationMs !== undefined ? { durationMs: options.durationMs } : {}),
        ...(options.deviceId !== undefined ? { deviceId: options.deviceId } : {}),
      });
      permission = inputTest.permission;
      await this.refresh();
    }
    if (options.testOutput) {
      outputTest = await this.testOutput({
        ...(options.outputDeviceId !== undefined ? { deviceId: options.outputDeviceId } : {}),
        ...(options.soundUrl !== undefined ? { soundUrl: options.soundUrl } : {}),
      });
    }
    return {
      timestamp: Date.now(),
      capabilities: this.capabilities,
      permission,
      devices: this.listDevices(),
      muted: this.muted,
      ...(inputTest !== undefined ? { inputTest } : {}),
      ...(outputTest !== undefined ? { outputTest } : {}),
    };
  }

  /** The stream and constraints a microphone test captures with. */
  private microphoneTestSource(deviceId: string | undefined): MicrophoneTestSource {
    if (deviceId === undefined && this.inputStream) {
      return { stream: this.inputStream, constraints: true };
    }
    const constraints: MediaTrackConstraints =
      deviceId !== undefined
        ? { ...(this.constraints ?? {}), deviceId: { exact: deviceId } }
        : this.input
          ? this.inputConstraints
          : (this.constraints ?? {});
    return { stream: null, constraints: Object.keys(constraints).length > 0 ? constraints : true };
  }

  /**
   * Keeps `muted` and the system microphone indicator in sync with the
   * active call's mute state. Called by Device; applications use
   * `call.mute()`.
   * @internal
   */
  syncCallMute(muted: boolean): void {
    if (this.destroyed) {
      return;
    }
    this.mutedValue = muted;
    this.hardwareControls.setMuted(muted);
  }

  /** What a call captures with: the constraints and the microphone chosen. */
  get inputConstraints(): MediaTrackConstraints {
    return this.constraintsFor(this.input, this.constraints);
  }

  /**
   * Whether the ringtone is played for an incoming call. Given a value, turns
   * it on or off first. It is on from the beginning. **Turn it off where the
   * system rings**, as in an application for Android or iOS.
   */
  incoming(doEnable?: boolean): boolean {
    return this.enableSound('incoming', doEnable);
  }

  /** Whether a sound is played when a call that was placed is connected. Given a value, turns it on or off first. */
  outgoing(doEnable?: boolean): boolean {
    return this.enableSound('outgoing', doEnable);
  }

  /** Whether a sound is played when a call ends. Given a value, turns it on or off first. */
  disconnect(doEnable?: boolean): boolean {
    return this.enableSound('disconnect', doEnable);
  }

  /**
   * Whether a short tone is played here for each digit of `sendDigits()`.
   * Given a value, turns it on or off first. It is on from the beginning.
   * **Turn it off where the application plays tones of its own**, so the
   * agent does not hear every digit twice. Only the tones are affected: the
   * digits still reach the wire. As with the base SDK, which has no toggle
   * for these tones at all, the default keeps them on.
   */
  digits(doEnable?: boolean): boolean {
    return this.enableSound('digits', doEnable);
  }

  private enableSound(name: 'incoming' | 'outgoing' | 'disconnect' | 'digits', doEnable?: boolean): boolean {
    if (doEnable !== undefined) {
      this.enabledSounds[name] = doEnable;
    }
    return this.enabledSounds[name];
  }

  // The volume polling follows the listeners of `inputVolume` the way
  // the emitter's `newListener` and `removeListener` events would be
  // followed, which this one does not raise: it runs while there is a
  // listener and a stream to measure.

  override on<K extends keyof AudioHelperEvents>(event: K, listener: AudioHelperEvents[K]): this {
    super.on(event, listener);
    if (event === 'inputVolume') {
      this.maybeStartPollingVolume();
    }

    return this;
  }

  override once<K extends keyof AudioHelperEvents>(event: K, listener: AudioHelperEvents[K]): this {
    super.once(event, listener);
    if (event === 'inputVolume') {
      this.maybeStartPollingVolume();
    }

    return this;
  }

  override prependListener<K extends keyof AudioHelperEvents>(event: K, listener: AudioHelperEvents[K]): this {
    super.prependListener(event, listener);
    if (event === 'inputVolume') {
      this.maybeStartPollingVolume();
    }

    return this;
  }

  override prependOnceListener<K extends keyof AudioHelperEvents>(event: K, listener: AudioHelperEvents[K]): this {
    super.prependOnceListener(event, listener);
    if (event === 'inputVolume') {
      this.maybeStartPollingVolume();
    }

    return this;
  }

  override off<K extends keyof AudioHelperEvents>(event: K, listener: AudioHelperEvents[K]): this {
    super.off(event, listener);
    if (event === 'inputVolume') {
      this.maybeStopPollingVolume();
    }

    return this;
  }

  /**
   * Captures from a microphone, acquired at once — with no call at all: the
   * calls in progress change over to it, and later ones
   * start with it. The stream is retained across calls and is not released
   * automatically; `unsetInputDevice` releases it. Rejects when there is no
   * such device, or when it cannot be opened, and the one in use stays.
   */
  async setInputDevice(deviceId: string): Promise<void> {
    this.assertNotDestroyed();
    return this.inTurn(() => this.select(deviceId, this.fileInput));
  }

  /**
   * Goes back to the browser's default microphone, releasing the chosen
   * one. While the device is busy — a call that is still connecting
   * included — it rejects with InvalidStateError. With
   * nothing chosen it is a no-op.
   */
  async unsetInputDevice(): Promise<void> {
    this.assertNotDestroyed();
    return this.inTurn(async () => {
      if (!this.input) {
        return;
      }
      if (this.sink.busy?.()) {
        throw new InvalidStateError('Cannot unset input device while a call is in progress.');
      }
      const previous = this.selectedStream;
      const constraints = this.constraintsFor(null, this.constraints);
      this.destroyLocalProcessedStream();
      if (this.sink.clearInput) {
        await this.sink.clearInput(constraints);
      } else {
        await this.sink.useInput(constraints);
      }
      this.input = null;
      this.selectedStream = null;
      this.fileInput = false;
      this.maybeStopPollingVolume();
      if (previous) {
        stop(previous);
      }
      // Nothing is acquired again, even with a local processor set: the
      // next call opens the default microphone through it.
    });
  }

  /**
   * Sets constraints on the capture, such as `echoCancellation`. A device ID
   * in them is ignored: setInputDevice() chooses the microphone. A chosen
   * microphone is reacquired with them. While the calls send the Device's
   * `fileInputStream`, they are kept for a microphone opened later.
   */
  setAudioConstraints(constraints: MediaTrackConstraints): Promise<void> {
    const given = { ...constraints };
    delete given.deviceId;
    return this.inTurn(() => this.constrain(given));
  }

  /** Takes the constraints off, reacquiring a chosen microphone without them. */
  unsetAudioConstraints(): Promise<void> {
    return this.inTurn(() => this.constrain(null));
  }

  private async constrain(constraints: MediaTrackConstraints | null): Promise<void> {
    this.assertNotDestroyed();
    if (this.fileInput) {
      this.constraints = constraints;
      return;
    }
    if (this.input && this.selectedStream) {
      const previous = this.constraints;
      this.constraints = constraints;
      try {
        await this.select(this.input.deviceId, true);
      } catch (error) {
        this.constraints = previous;
        throw error;
      }
      return;
    }
    if (!this.input && this.callInput && this.localProcessor) {
      // The calls' default microphone, opened through the processor: it is
      // reopened with the constraints, through the processor again.
      const previous = this.constraints;
      this.constraints = constraints;
      try {
        await this.acquireCallInput((acquisition, given) => this.sink.useInputStream!(acquisition, given));
      } catch (error) {
        this.constraints = previous;
        throw error;
      }
      return;
    }
    await this.changeInput(this.input, constraints);
  }

  /**
   * Runs the microphone's audio through a processor before it is sent, or —
   * with `isRemote` — a caller's audio through one before it is played.
   * One of each at a time: a second of the same kind throws
   * `NotSupportedError`.
   */
  addProcessor(processor: AudioProcessor, isRemote = false): Promise<void> {
    this.validateProcessor(processor, isRemote);
    if (isRemote) {
      this.remoteProcessor = processor;
      this.remoteGeneration += 1;
      // The calls play the processed stream once it is ready; the promise is
      // not part of the API.
      void this.sink.rerouteRemote?.().catch(() => undefined);
      return Promise.resolve();
    }
    this.localProcessor = processor;
    this.localGeneration += 1;
    return this.inTurn(() => this.restartInputStreams());
  }

  /** The slot and shape checks `addProcessor` makes, in its order. */
  private validateProcessor(processor: AudioProcessor, isRemote: boolean): void {
    if (this.localProcessor && !isRemote) {
      throw new NotSupportedError('Can only have one Local AudioProcessor at a time.');
    }
    if (this.remoteProcessor && isRemote) {
      throw new NotSupportedError('Can only have one Remote AudioProcessor at a time.');
    }
    if (typeof processor !== 'object' || processor === null) {
      throw new InvalidArgumentError('Missing AudioProcessor argument.');
    }
    if (typeof processor.createProcessedStream !== 'function') {
      throw new InvalidArgumentError('Missing createProcessedStream() method.');
    }
    if (typeof processor.destroyProcessedStream !== 'function') {
      throw new InvalidArgumentError('Missing destroyProcessedStream() method.');
    }
  }

  /**
   * Takes the processor off the audio it processed. It must be the very
   * object that was added.
   */
  removeProcessor(processor: AudioProcessor, isRemote = false): Promise<void> {
    if (typeof processor !== 'object' || processor === null) {
      throw new InvalidArgumentError('Missing AudioProcessor argument.');
    }
    if (this.localProcessor !== processor && !isRemote) {
      throw new InvalidArgumentError('Cannot remove a Local AudioProcessor that has not been previously added.');
    }
    if (this.remoteProcessor !== processor && isRemote) {
      throw new InvalidArgumentError('Cannot remove a Remote AudioProcessor that has not been previously added.');
    }
    if (isRemote) {
      this.destroyRemoteProcessedStream();
      this.remoteProcessor = null;
      this.remoteGeneration += 1;
      void this.sink.rerouteRemote?.().catch(() => undefined);
      return Promise.resolve();
    }
    // A pass-through processor's stream is the microphone itself: its
    // teardown does not stop the microphone, so it can be released now. A
    // separate processed stream stays alive until the reacquisition commits
    // (as replaceLocalProcessedStream does), so a failed capture leaves
    // calls sending through the stream they already hold.
    this.releaseProcessedOnRemoval();
    this.localProcessor = null;
    this.localGeneration += 1;
    return this.inTurn(() => this.restartInputStreams());
  }

  private releaseProcessedOnRemoval(): void {
    const processed = this.processedLocal;
    if (processed && processed.stream !== processed.source) {
      return;
    }
    this.destroyLocalProcessedStream();
  }

  /**
   * Re-acquires the microphone in use so the calls capture through the
   * processor now in force: the chosen
   * one, or — while a call captures with nothing chosen — the default
   * device, which then becomes the selection. With nothing chosen and no
   * call, nothing is acquired: the next call opens the default microphone
   * through the processor ({@link AudioHelper.openCallInput}). While the
   * calls send a file, nothing is acquired either.
   */
  private async restartInputStreams(): Promise<void> {
    if (this.fileInput) {
      this.awaitingProcessorInput = false;
      // Nothing sends what a processor taken off had made.
      if (!this.localProcessor) {
        this.destroyLocalProcessedStream();
      }
      return;
    }
    return this.reacquireInput();
  }

  private async reacquireInput(): Promise<void> {
    if (this.input && this.selectedStream) {
      return this.select(this.input.deviceId, true);
    }
    if (!this.defaultInUse()) {
      this.awaitingProcessorInput = false;
      return;
    }
    // The first reading of the devices runs on its own from the
    // constructor: a processor added before it lands waits for it rather
    // than finding no microphone and leaving the calls on the raw one. The
    // wait is bounded: a reading that never settles, as on some embedded
    // WebViews, must not hold the turn queue — and every later selection —
    // for good. A reading that lands after it still acquires through the
    // processor, as one that lists a microphone only later does.
    if (this.availableInputDevices.size === 0 && this.deviceReads.size > 0) {
      await settledWithin(Promise.all([...this.deviceReads]), DEVICE_READ_WAIT_MS);
      this.assertNotDestroyed();
      if (this.input && this.selectedStream) {
        return this.select(this.input.deviceId, true);
      }
    }
    const fallback = this.inputFallback();
    if (fallback) {
      this.awaitingProcessorInput = false;
      return this.select(fallback.deviceId, true);
    }
    // Still none — the browser lists microphones only once the page may
    // use one: a later reading that finds one acquires through the
    // processor then.
    this.awaitingProcessorInput = this.localProcessor !== null;
  }

  /** Whether a call captures the default microphone while nothing is chosen. */
  private defaultInUse(): boolean {
    return !this.fileInput && (this.callInput !== null || this.sink.busy?.() === true);
  }

  /** The microphone a capture with nothing chosen takes: the default one, or the first there is. */
  private inputFallback(): MediaDeviceInfo | undefined {
    return this.availableInputDevices.get('default') ?? [...this.availableInputDevices.values()][0];
  }

  /**
   * A local processor found no microphone to acquire through: the first
   * reading that lists one acquires it, in turn, unless a selection holds
   * a stream by then or the processor was taken off.
   */
  private retryProcessorAcquisition(): void {
    if (!this.awaitingProcessorInput || this.availableInputDevices.size === 0) {
      return;
    }
    this.awaitingProcessorInput = false;
    const generation = this.localGeneration;
    void this.inTurn(async () => {
      if (this.destroyed || generation !== this.localGeneration || !this.localProcessor || this.selectedStream) {
        return;
      }
      await this.restartInputStreams();
    }).catch((reason: unknown) => {
      this.warn(`Unable to acquire the microphone through the audio processor. ${String(reason)}`);
    });
  }

  /** Destroys the local processed stream, letting its processor tear its pipeline down, when there is one. */
  private destroyLocalProcessedStream(): void {
    const processed = this.processedLocal;
    this.processedLocal = null;
    if (processed) {
      destroyProcessed(processed.processor, processed.stream, processed.source);
    }
  }

  /**
   * Records the processed stream of an acquisition that committed, and only
   * then destroys the one it replaces, which the calls sent until now.
   */
  private replaceLocalProcessedStream(processed: ProcessedStream | null): void {
    const replaced = this.processedLocal;
    this.processedLocal = processed;
    if (replaced && replaced.stream !== processed?.stream) {
      destroyProcessed(replaced.processor, replaced.stream, replaced.source);
    }
  }

  /** Destroys every call's remote processed stream, letting its processor tear its pipeline down. */
  private destroyRemoteProcessedStream(): void {
    const owned = [...this.processedRemote.values()];
    this.processedRemote.clear();
    for (const each of owned) {
      if (each.processed) {
        destroyProcessed(each.processed.processor, each.processed.stream, each.processed.source);
      }
    }
  }

  /**
   * Runs a call's remote stream through the remote processor, when one is
   * set: what the call should play. Returns the stream as given without one.
   * What it makes is owned per call, by the call's remote stream: a newer
   * result for the same call replaces and destroys the older one, and only
   * the Device's per-call release or the processor's removal lets it go. A
   * processor removed or replaced, a call released, or a helper destroyed
   * while it ran gets its result back to tear down: nothing is recorded that
   * no later cleanup could reach.
   */
  processRemoteStream(stream: MediaStream): Promise<MediaStream> {
    const processor = this.remoteProcessor;
    if (!processor || this.destroyed) {
      return Promise.resolve(stream);
    }
    const generation = this.remoteGeneration;
    const token = (this.remoteToken += 1);
    const owned = this.processedRemote.get(stream) ?? { token, processed: null };
    owned.token = token;
    this.processedRemote.set(stream, owned);
    return processor.createProcessedStream(stream).then((processed) => {
      if (this.destroyed || generation !== this.remoteGeneration) {
        destroyProcessed(processor, processed, stream);
        return stream;
      }
      const current = this.processedRemote.get(stream);
      if (current !== owned || owned.token !== token) {
        // Released meanwhile, or overtaken by a newer processing of the
        // same call: that one's result, if any, is what is played.
        destroyProcessed(processor, processed, stream);
        return current?.processed?.stream ?? stream;
      }
      const previous = owned.processed;
      owned.processed = { processor, stream: processed, source: stream, order: token };
      if (previous && previous.stream !== processed) {
        destroyProcessed(previous.processor, previous.stream, previous.source);
      }
      return processed;
    });
  }

  /**
   * Keeps the remote processed streams of these remote streams — the calls
   * still in progress — and destroys every other one: a call that ended
   * takes its processed stream with it, without touching a newer call's.
   *
   * @internal The Device calls this whenever a call ends. Applications do
   * not own the helper's per-call remote streams.
   */
  retainRemoteStreams(live: Iterable<MediaStream | null | undefined>): void {
    const keep = new Set(live);
    for (const [stream, owned] of [...this.processedRemote]) {
      if (keep.has(stream)) {
        continue;
      }
      this.processedRemote.delete(stream);
      if (owned.processed) {
        destroyProcessed(owned.processed.processor, owned.processed.stream, owned.processed.source);
      }
    }
  }

  /**
   * Chooses a microphone and holds its stream. The acquisition comes first:
   * a failure leaves the microphone in use open, even when the same device
   * is being reacquired and the browser might hand back the very track it
   * already holds.
   */
  private async select(deviceId: string, force: boolean): Promise<void> {
    this.assertNotDestroyed();
    if (typeof deviceId !== 'string' || deviceId === '') {
      throw new InvalidArgumentError('Must specify the device to set');
    }

    const device = await this.find(this.availableInputDevices, deviceId);
    this.assertNotDestroyed();
    const sameDevice = this.input !== null && this.input.deviceId === deviceId;
    if (typeof this.sink.useInputStream === 'function') {
      if (!sameDevice || !this.selectedStream || force) {
        await this.acquireHeld(device);
      }
      return;
    }
    if (!sameDevice || force) {
      await this.changeInput(device, this.constraints);
    }
  }

  /** Opens the chosen microphone, hands the calls clones of it, and holds it. */
  private async acquireHeld(device: MediaDeviceInfo): Promise<void> {
    this.assertNotDestroyed();
    const constraints = this.constraintsFor(device, this.constraints);
    await this.acquireProcessed(
      constraints,
      (acquisition) => this.sink.useInputStream!(acquisition, constraints),
      (stream, processed) => {
        this.replaceLocalProcessedStream(processed);
        const previous = this.selectedStream;
        this.selectedStream = stream;
        this.input = device;
        this.fileInput = false;
        // A selection takes over from the microphone the calls opened.
        const opened = this.callInput;
        this.callInput = null;
        this.maybeStartPollingVolume();
        if (previous && previous !== stream && !sharesTrack(previous, stream)) {
          stop(previous);
        }
        if (opened && opened !== stream && !sharesTrack(opened, stream)) {
          stop(opened);
        }
      },
    );
  }

  /**
   * Opens a microphone with these constraints and hands the sink the
   * acquisition, run through the local processor in force, and commits the
   * raw stream and what the processor made of it once the sink has taken
   * it. The previous processed stream stays up until then: the calls in
   * progress send clones of it, and a capture that fails or a sink that
   * refuses must leave them sending.
   */
  private async acquireProcessed(
    constraints: MediaTrackConstraints,
    handOver: (acquisition: Promise<MediaStream>) => Promise<void>,
    commit: (stream: MediaStream, processed: ProcessedStream | null) => void,
  ): Promise<void> {
    // The acquisition itself is handed to the sink, not its result: a call
    // that starts while it runs waits for it instead of opening a
    // microphone of its own that is stale the moment this one lands. Its
    // result is gated too: after destroy, neither the sink nor this helper
    // can retain it, and every track it opened is closed at once.
    const raw = this.media
      .getUserMedia({
        audio: Object.keys(constraints).length > 0 ? constraints : true,
      })
      .then((stream) => {
        if (this.destroyed) {
          stop(stream);
        }
        this.assertNotDestroyed();
        return stream;
      });
    // What the sink sees — and the calls clone — resolves to the processed
    // stream when a processor is set; the raw stream stays the held one.
    const creation = this.processLocal(raw);
    // A sink that never looks at the acquisition must not turn its failure
    // into an unhandled rejection.
    creation.acquisition.catch(() => undefined);
    // Counted until it is committed or has failed, not only until the sink
    // took it: a call that starts in between must still wait for it.
    this.handovers += 1;
    try {
      try {
        await handOver(creation.acquisition);
      } catch (error) {
        await creation.acquisition.catch(() => undefined);
        creation.discard();
        const source = await raw.catch(() => undefined);
        if (source) {
          stop(source);
        }
        throw error;
      }

      const stream = await raw;
      // Taken only while its processor is still the one in force: one that
      // is gone has what it made destroyed, as no later cleanup could reach it.
      const processed = creation.take();
      if (this.destroyed) {
        stop(stream);
      }
      this.assertNotDestroyed();
      commit(stream, processed);
    } finally {
      this.handovers -= 1;
    }
  }

  /**
   * A call is about to open its microphone while nothing is chosen. With a
   * local processor in force, the default microphone is opened for it
   * through the processor: the sink is handed the acquisition at once, so
   * the call waits for it instead of capturing the raw microphone on its
   * own. The microphone is the calls', not a selection — `inputDevice`
   * stays null — and {@link AudioHelper.releaseCallInput} lets it go once
   * no call is
   * left. Calls that start while it is held, or opening, take clones of it.
   * The SIP transport calls this; an application does not.
   */
  openCallInput(): void {
    if (!this.wantsCallInput() || typeof this.sink.useInputStream !== 'function') {
      return;
    }
    // Out of this helper's turns: the sink makes its changes one after
    // another, and one a turn of this helper is waiting for may come after
    // this one there. A selection that commits meanwhile takes over.
    this.openingCallInput = true;
    const opening = this.acquireCallInput((acquisition, constraints) => this.sink.useInputStream!(acquisition, constraints));
    this.callInputOpening = opening
      .catch((reason: unknown) => {
        this.warn(`Unable to acquire the microphone through the audio processor. ${String(reason)}`);
      })
      .finally(() => {
        this.openingCallInput = false;
      });
  }

  /** Whether a call that starts now needs the default microphone opened through the processor. */
  private wantsCallInput(): boolean {
    return (
      !this.destroyed &&
      this.localProcessor !== null &&
      this.input === null &&
      !this.selectedStream &&
      !this.callInput &&
      !this.openingCallInput &&
      this.handovers === 0
    );
  }

  /**
   * Opens the default microphone through the local processor for the calls,
   * replacing what they had once the sink has taken it. A selection that
   * committed meanwhile supplies the calls instead: what this opened goes.
   */
  private async acquireCallInput(
    handOver: (acquisition: Promise<MediaStream>, constraints: MediaTrackConstraints) => Promise<void>,
  ): Promise<void> {
    this.assertNotDestroyed();
    const constraints = this.constraintsFor(null, this.constraints);
    await this.acquireProcessed(
      constraints,
      (acquisition) => handOver(acquisition, constraints),
      (stream, processed) => {
        if (this.input !== null || this.selectedStream) {
          if (processed) {
            destroyProcessed(processed.processor, processed.stream, processed.source);
          }
          stop(stream);
          return;
        }
        this.replaceLocalProcessedStream(processed);
        const previous = this.callInput;
        this.callInput = stream;
        this.maybeStartPollingVolume();
        if (previous && previous !== stream && !sharesTrack(previous, stream)) {
          stop(previous);
        }
      },
    );
  }

  /**
   * The device has no call left: the default microphone the calls opened
   * through the local processor is let go, and its processed stream torn
   * down through the processor. The
   * next call opens it again. `idle` is asked once more in turn, so a call
   * that started meanwhile keeps it. The Device calls this; an application
   * does not.
   */
  releaseCallInput(idle: () => boolean): void {
    if (this.destroyed) {
      return;
    }
    void this.inTurn(async () => {
      // One still opening is released too, once it has landed.
      await this.callInputOpening;
      const opened = this.callInput;
      if (!opened || this.destroyed || this.input !== null || !idle()) {
        return;
      }
      this.callInput = null;
      this.destroyLocalProcessedStream();
      this.maybeStopPollingVolume();
      stop(opened);
      if (this.fileInput) {
        return;
      }
      const constraints = this.constraintsFor(null, this.constraints);
      if (this.sink.clearInput) {
        await this.sink.clearInput(constraints);
      } else {
        await this.sink.useInput(constraints);
      }
    }).catch(() => undefined);
  }

  /**
   * Runs the microphone's stream through the local processor in force, when
   * one is: what the sink is handed. The processor is owned by its
   * generation: one removed, replaced or destroyed while this runs neither
   * processes the microphone nor has its result recorded — what it made is
   * torn down through it, and the calls are handed the raw stream until the
   * reacquisition the removal queued. A result that lands after `take()` or
   * `discard()` already ran — a sink that never consumes the acquisition,
   * say — has no consumer either, and is torn down the same way.
   */
  private processLocal(raw: Promise<MediaStream>): LocalCreation {
    const processor = this.localProcessor;
    if (!processor) {
      return { acquisition: raw, take: () => null, discard: () => undefined };
    }
    const generation = this.localGeneration;
    const current = (): boolean => !this.destroyed && generation === this.localGeneration;
    let created: ProcessedStream | null = null;
    // Whether take() or discard() already ran: once either has, a creation
    // that lands later belongs to nobody and is destroyed instead of being
    // recorded where no cleanup could reach it.
    let settled = false;
    const release = (): void => {
      if (created) {
        destroyProcessed(processor, created.stream, created.source);
        created = null;
      }
    };
    const acquisition = raw.then(async (stream) => {
      if (!current()) {
        return stream;
      }
      const processed = await processor.createProcessedStream(stream);
      if (!current() || settled) {
        destroyProcessed(processor, processed, stream);
        this.assertNotDestroyed();
        return stream;
      }
      created = { processor, stream: processed, source: stream };
      return processed;
    });
    return {
      acquisition,
      take: () => {
        settled = true;
        if (!current()) {
          release();
        }
        return created;
      },
      discard: () => {
        settled = true;
        release();
      },
    };
  }

  private assertNotDestroyed(): void {
    if (this.destroyed) {
      throw new InvalidStateError('Cannot change the input device after the AudioHelper has been destroyed.');
    }
  }

  /** Reads the devices again. A browser names them only once the page may use the microphone. */
  async refresh(): Promise<void> {
    // The reading is announced until the devices are in the maps: an
    // acquisition through a local processor that finds none yet waits for
    // it, instead of resolving with the processor bypassed.
    let read!: () => void;
    const reading = new Promise<void>((resolve) => {
      read = resolve;
    });
    this.deviceReads.add(reading);
    const finish = (): void => {
      this.deviceReads.delete(reading);
      read();
    };
    let devices: MediaDeviceInfo[];
    try {
      devices = await this.media.enumerateDevices();
    } catch {
      finish();
      return;
    }

    if (this.destroyed) {
      finish();
      return;
    }

    const inputs = replace(this.availableInputDevices, devices, 'audioinput');
    const outputs = replace(this.availableOutputDevices, devices, 'audiooutput');
    finish();
    this.retryProcessorAcquisition();

    const lost: MediaDeviceInfo[] = [];
    if (this.input && !this.availableInputDevices.has(this.input.deviceId)) {
      lost.push(this.input);
      await this.dropLostInput();
    }
    lost.push(...outputs.lost.filter((each) => this.removeLostOutput(each)));
    this.fillEmptyCollections();

    if ((inputs.changed || outputs.changed) && !this.destroyed) {
      this.reacquireAfterChange();
      detached(() => this.emit('deviceChange', lost));
    }
  }

  /**
   * A collection left empty while there are speakers takes the default one,
   * or the first there is — on the first reading as well as after a loss.
   */
  private fillEmptyCollections(): void {
    const fallback = this.availableOutputDevices.get('default') ?? this.availableOutputDevices.values().next().value;
    if (!fallback || !this.isOutputSelectionSupported) {
      return;
    }
    for (const collection of [this.speakerDevices, this.ringtoneDevices]) {
      if (collection.get().size === 0) {
        collection.set(fallback.deviceId).catch((reason: unknown) => {
          this.warn(`Unable to set audio output devices. ${String(reason)}`);
        });
      }
    }
  }

  /**
   * A speaker in use was taken out: both collections drop it and take the
   * default device or the first one there is — and it says whether it was
   * in use at all.
   */
  private removeLostOutput(lostDevice: MediaDeviceInfo): boolean {
    const wasSpeakerLost = this.speakerDevices.delete(lostDevice);
    const wasRingtoneLost = this.ringtoneDevices.delete(lostDevice);

    return wasSpeakerLost || wasRingtoneLost;
  }

  /**
   * The chosen microphone was taken out: what it held is let go, and the
   * default device or the first one there is takes its place, acquired at
   * once. A selection that
   * was already in flight when the device went out and committed meanwhile
   * supersedes the loss: neither the clearing nor the fallback touches it.
   */
  private async dropLostInput(): Promise<void> {
    const previous = this.selectedStream;
    this.input = null;
    this.selectedStream = null;
    // What the local processor made of the lost microphone goes with it:
    // it is recorded only once its acquisition commits, so it is always the
    // lost stream's, never that of a selection still in flight.
    this.destroyLocalProcessedStream();
    this.maybeStopPollingVolume();
    if (previous) {
      stop(previous);
    }
    await this.inTurn(async () => {
      // A selection queued before the loss commits first and names a device
      // that is there: the lost one is already replaced, and clearing would
      // discard the choice the application just made successfully. The calls
      // that send a file lost nothing.
      if (this.input !== null || this.fileInput) {
        return;
      }
      const constraints = this.constraintsFor(null, this.constraints);
      if (this.sink.clearInput) {
        await this.sink.clearInput(constraints);
      } else {
        await this.sink.useInput(constraints);
      }
    }).catch(() => undefined);

    // The same question again once the turn is through: a selection that
    // committed while it ran stays in force, and a fallback decided against
    // the state from before it would silently override it.
    if (this.input !== null || this.fileInput) {
      return;
    }
    const fallback = this.inputFallback();
    if (fallback) {
      // The fallback selection is kicked off without waiting for it: the
      // deviceChange event is raised while the new microphone is opening.
      this.setInputDevice(fallback.deviceId).catch(() => undefined);
      return;
    }
    // No microphone left: a local processor in force acquires through the
    // first one a later reading lists, as when none was listed at all.
    this.awaitingProcessorInput = this.localProcessor !== null;
  }

  /**
   * The device behind `default` may have changed before a track of the
   * microphone in use ends — waiting for `ended` can take seconds. So a
   * device change reacquires: the chosen default forcibly,
   * and the default a call is capturing while nothing is chosen.
   */
  private reacquireAfterChange(): void {
    const onDefault = this.input !== null && this.input.deviceId === 'default';
    const implicitDefault = this.input === null && this.defaultInUse() && this.availableInputDevices.has('default');
    if (!onDefault && !implicitDefault) {
      return;
    }

    // A getUserMedia in the very execution context of the devicechange event
    // fails silently: the reacquisition goes in a
    // macrotask of its own. What to do is decided in the turn itself, not
    // when the macrotask fires: a selection in flight while the devices
    // changed commits first, and a reacquisition decided against the state
    // from before it would clobber the supplier it just established.
    setTimeout(() => {
      if (this.destroyed) {
        return;
      }
      void this.inTurn(async () => {
        if (this.destroyed || this.fileInput) {
          return;
        }
        if (onDefault) {
          if (this.selectedStream && this.input !== null && this.input.deviceId === 'default') {
            await this.select('default', true);
          }
          return;
        }
        // The implicit default: only while nothing is chosen. A selection
        // that committed meanwhile has acquired afresh already.
        if (this.input === null) {
          if (this.callInput && this.localProcessor) {
            // Through the processor again: the calls send what it makes.
            await this.acquireCallInput((acquisition, given) => this.sink.useInputStream!(acquisition, given));
            return;
          }
          await this.sink.useInput(this.constraintsFor(null, this.constraints));
        }
      }).catch(() => undefined);
    }, 0);
  }

  /** Lets go of the browser's events. The Device does this as it is destroyed. */
  destroy(): void {
    this.destroyed = true;
    this.hardwareControls.clear();
    this.mutedValue = false;
    this.media.removeEventListener?.('devicechange', this.onDeviceChange);
    this.removeAllListeners();
    this.stopPollingVolume();
    const held = this.selectedStream;
    this.selectedStream = null;
    const opened = this.callInput;
    this.callInput = null;
    if (opened) {
      stop(opened);
    }
    this.localGeneration += 1;
    this.remoteGeneration += 1;
    this.destroyLocalProcessedStream();
    this.destroyRemoteProcessedStream();
    // The choice goes along with the stream it held: a destroyed helper
    // reports nothing chosen, and no later call reaches into the transport.
    this.input = null;
    this.constraints = null;
    if (held) {
      stop(held);
    }
    const context = this.audioContext;
    this.audioContext = null;
    this.analyser = null;
    if (context && context.state !== 'closed') {
      void context.close().catch(() => undefined);
    }
  }

  // What a change of the sets of speakers does: the calls in progress are
  // routed, in the turn of every other change of devices. The ringtone has
  // devices of its own, which no call is played on.
  private readonly outputsChanged = (name: string, deviceIds: string[]): Promise<void> => {
    if (name !== 'speaker') {
      this.sink.useRingtoneDevices?.(deviceIds);
      return Promise.resolve();
    }

    return this.inTurn(() => this.sink.useOutput(deviceIds));
  };

  // Starts measuring the level of the held stream, while there is a
  // listener for it. What is measured
  // is what is sent: the processed stream when a processor is set.
  private maybeStartPollingVolume(): void {
    if (this.destroyed || !this.isVolumeSupported) {
      return;
    }
    if (!this.inputStream || this.listenerCount('inputVolume') === 0) {
      return;
    }
    if (!this.audioContext) {
      try {
        const context = new AudioContext();
        this.audioContext = context;
        this.analyser = context.createAnalyser();
        this.analyser.fftSize = 32;
        this.analyser.smoothingTimeConstant = 0.3;
        // A context made outside a user gesture starts suspended, and reads
        // silence until it is resumed.
        if (context.state === 'suspended') {
          void context.resume().catch(() => undefined);
        }
      } catch {
        return;
      }
    }
    this.updateVolumeSource();
    if (this.pollingVolume || !this.analyser) {
      return;
    }

    const buffer = new Uint8Array(this.analyser.frequencyBinCount);
    this.pollingVolume = true;
    const generation = (this.volumeGeneration += 1);
    const frame = (): void => {
      // A stop that ran while this frame was pending — a listener taken off
      // and put back on within one frame, say — has aged this loop out: a
      // newer one is scheduled, and this one must neither emit nor
      // reschedule, or every swap would run one more loop per frame.
      if (generation !== this.volumeGeneration) {
        return;
      }
      // A once-listener that fired took the last listener with it: the loop
      // stops itself.
      if (this.destroyed || !this.inputStream || this.listenerCount('inputVolume') === 0) {
        this.stopPollingVolume();
        return;
      }
      if (this.analyser && this.audioContext?.state === 'running') {
        this.analyser.getByteFrequencyData(buffer);
        detached(() => this.emit('inputVolume', average(buffer) / 255));
      }
      requestAnimationFrame(frame);
    };
    requestAnimationFrame(frame);
  }

  // Stops measuring where there is nothing to measure for: no listener, or
  // no stream.
  private maybeStopPollingVolume(): void {
    if (!this.pollingVolume || (this.inputStream && this.listenerCount('inputVolume') > 0)) {
      return;
    }
    this.stopPollingVolume();
  }

  private stopPollingVolume(): void {
    this.pollingVolume = false;
    // Age out whichever frame is pending: a listener put back before it
    // fires starts one new loop, not a second alongside the old.
    this.volumeGeneration += 1;
    this.volumeSource?.disconnect();
    this.volumeSource = null;
  }

  // Points the measurement at the stream held now.
  private updateVolumeSource(): void {
    if (!this.inputStream || !this.audioContext || !this.analyser) {
      return;
    }

    this.volumeSource?.disconnect();
    try {
      this.volumeSource = this.audioContext.createMediaStreamSource(this.inputStream);
      this.volumeSource.connect(this.analyser);
    } catch {
      this.volumeSource = null;
    }
  }

  private async changeInput(device: MediaDeviceInfo | null, constraints: MediaTrackConstraints | null): Promise<void> {
    await this.sink.useInput(this.constraintsFor(device, constraints));
    this.input = device;
    this.constraints = constraints;
  }

  private constraintsFor(device: MediaDeviceInfo | null, constraints: MediaTrackConstraints | null): MediaTrackConstraints {
    return { ...constraints, ...(device ? { deviceId: { exact: device.deviceId } } : {}) };
  }

  // The device may have been plugged in since they were last read.
  private async find(devices: Map<string, MediaDeviceInfo>, deviceId: string): Promise<MediaDeviceInfo> {
    if (!devices.has(deviceId)) {
      const kind = devices === this.availableInputDevices ? 'audioinput' : 'audiooutput';
      replace(devices, await this.media.enumerateDevices(), kind);
    }

    const device = devices.get(deviceId);
    if (!device) {
      throw new InvalidArgumentError(`Device not found: ${deviceId}`);
    }

    return device;
  }

  // Changes are made one after another, in the order they were asked for, so
  // that the last one asked for is the one that stays.
  private inTurn(change: () => Promise<void>): Promise<void> {
    const turn = this.last.then(change).catch((error: unknown) => {
      const misused =
        error instanceof InvalidArgumentError || error instanceof InvalidStateError || error instanceof NotSupportedError;
      throw misused ? error : asVoiceMLError(error);
    });
    this.last = turn.catch(() => undefined);

    return turn;
  }
}

/**
 * Makes a change of the input that is not the helper's own — the Device's
 * fileInputStream — in its turn among the helper's changes, so that a
 * selection still finding its device or opening its microphone lands before
 * it, not after: the last one asked for stays. Not on the helper itself, so
 * as to stay off the API an application sees.
 */
export function inInputTurn(helper: AudioHelper, change: () => Promise<void>): Promise<void> {
  const inTurn = turns.get(helper);
  return inTurn ? inTurn(change) : change();
}

/** A processed stream with the processor that made it, which tears it down. */
interface ProcessedStream {
  readonly processor: AudioProcessor;
  readonly stream: MediaStream;
  /** What the processor was given: a processor that hands it back as its result does not have it stopped. */
  readonly source: MediaStream;
}

/** A remote processed stream, with the order in which it was made. */
interface OrderedProcessedStream extends ProcessedStream {
  readonly order: number;
}

/** A call's remote processing: the latest one asked for, and what it made. */
interface RemoteProcessing {
  token: number;
  processed: OrderedProcessedStream | null;
}

/** A local processor's work on one acquisition of the microphone. */
interface LocalCreation {
  /** What the sink is handed: the processed stream, or the raw one without a processor in force. */
  readonly acquisition: Promise<MediaStream>;
  /** The processed stream to record, when its processor is still in force; destroyed otherwise. */
  take(): ProcessedStream | null;
  /** Destroys the processed stream, as the acquisition failed. */
  discard(): void;
}

/**
 * How long an acquisition through a local processor waits for a reading of
 * the devices still running before going on without it.
 */
const DEVICE_READ_WAIT_MS = 5000;

// Resolves when the promise settles, or after the timeout, whichever is first.
function settledWithin(promise: Promise<unknown>, timeoutMs: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, timeoutMs);
  });
  return Promise.race([promise.then(() => undefined), timeout]).finally(() => clearTimeout(timer));
}

// Closes every track of a stream.
function stop(stream: MediaStream): void {
  stream.getTracks().forEach((track) => track.stop());
}

// Stops a processed stream and lets the processor that made it tear its
// pipeline down. A teardown that throws or rejects is the processor's own.
// A pass-through processor's result is its source — the held microphone or
// a call's remote stream — whose tracks are not this teardown's to stop.
function destroyProcessed(processor: AudioProcessor, stream: MediaStream, source: MediaStream): void {
  if (stream !== source) {
    stop(stream);
  }
  try {
    void Promise.resolve(processor.destroyProcessedStream(stream)).catch(() => undefined);
  } catch {
    // A synchronous throw is the processor's own, as a rejection is.
  }
}

// Whether the two streams carry one and the same track: a reacquisition of
// the same device may hand back the very track that is in use, which must
// not be stopped as the old one.
function sharesTrack(one: MediaStream, other: MediaStream): boolean {
  const tracks = new Set(one.getTracks());

  return other.getTracks().some((track) => tracks.has(track));
}

// The mean of the measured levels.
function average(buffer: Uint8Array): number {
  let sum = 0;
  for (const value of buffer) {
    sum += value;
  }

  return buffer.length === 0 ? 0 : sum / buffer.length;
}

// Replaces the devices of a kind: gives the ones that are gone, and says
// whether any other change there was — a device added or a label changed.
function replace(
  known: Map<string, MediaDeviceInfo>,
  devices: MediaDeviceInfo[],
  kind: MediaDeviceKind,
): { lost: MediaDeviceInfo[]; changed: boolean } {
  const found = devices.filter((device) => device.kind === kind && device.deviceId !== '');
  const lost = [...known.values()].filter((device) => !found.some((each) => each.deviceId === device.deviceId));
  const changed =
    lost.length > 0 ||
    found.length !== known.size ||
    found.some((device) => known.get(device.deviceId)?.label !== device.label);

  known.clear();
  for (const device of found) {
    known.set(device.deviceId, device);
  }

  return { lost, changed };
}
