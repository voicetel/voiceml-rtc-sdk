// The audio devices of the machine: which there are, and which one a call
// uses. It is what 's `device.audio` is, without the sounds, which
// this SDK does not play, and without audio processors.

import { PublicEmitter, detached } from '../emitter.js';
import { InvalidArgumentError, InvalidStateError, NotSupportedError, asVoiceMLError } from '../errors.js';

export interface AudioHelperEvents {
  /** Devices were plugged in or taken out. Given the ones in use that are gone. */
  deviceChange: (lostActiveDevices: MediaDeviceInfo[]) => void;
}

/**
 * What the helper asks of the calls in progress. Each settles once every
 * call has changed over, and rejects, with nothing changed, when one cannot.
 */
export interface AudioSink {
  /** Captures with these constraints from now on. */
  useInput(constraints: MediaTrackConstraints): Promise<void>;
  /** Plays on this device from now on. An empty string is the default one. */
  useOutput(deviceId: string): Promise<void>;
  /**
   * Captures from this held stream from now on: the calls in progress take
   * clones of it and change over, and later calls are given clones too. A
   * sink without it takes a selection as useInput constraints instead,
   * acquired per call and not held.
   */
  useInputStream?: ((acquisition: Promise<MediaStream>, constraints: MediaTrackConstraints) => Promise<void>) | undefined;
  /** Forgets the held stream: later calls capture afresh, with these constraints. */
  clearInput?: ((constraints: MediaTrackConstraints) => Promise<void>) | undefined;
  /** Whether a call is in progress, one that is still connecting included. */
  busy?: (() => boolean) | undefined;
}

/**
 * The devices a kind of audio is played on. One at a time: a call has one
 * element playing it.
 */
export interface OutputDevices {
  /** The devices in use. Empty until one is set: the browser's default is. */
  get(): Set<MediaDeviceInfo>;
  /** Plays on a device. Rejects when there is no such device, or no way to choose. */
  set(deviceId: string | string[]): Promise<void>;
}

export class AudioHelper extends PublicEmitter<AudioHelperEvents> {
  /** The microphones there are, by device ID. */
  readonly availableInputDevices = new Map<string, MediaDeviceInfo>();

  /** The speakers there are, by device ID. */
  readonly availableOutputDevices = new Map<string, MediaDeviceInfo>();

  /** Whether the browser lets a page choose where audio is played. */
  readonly isOutputSelectionSupported: boolean;

  /** Where calls are played. */
  readonly speakerDevices: OutputDevices;

  private readonly media: MediaDevices;
  private readonly sink: AudioSink;
  private input: MediaDeviceInfo | null = null;
  private output: MediaDeviceInfo | null = null;
  private constraints: MediaTrackConstraints | null = null;
  /**
   * The stream the selected microphone holds, acquired at the selection and
   * retained across calls, as 's is: it is not released automatically,
   * and only `unsetInputDevice` or a later selection lets it go.
   */
  private selectedStream: MediaStream | null = null;
  private last: Promise<unknown> = Promise.resolve();
  private destroyed = false;
  private readonly onDeviceChange = (): void => void this.refresh();

  /** Made by the Device, where the browser has media devices. */
  constructor(media: MediaDevices, sink: AudioSink) {
    super();
    this.media = media;
    this.sink = sink;
    this.isOutputSelectionSupported =
      typeof HTMLAudioElement !== 'undefined' && typeof HTMLAudioElement.prototype.setSinkId === 'function';
    this.speakerDevices = {
      get: () => new Set(this.output ? [this.output] : []),
      set: (deviceId) => this.setOutput(deviceId),
    };

    this.media.addEventListener?.('devicechange', this.onDeviceChange);
    void this.refresh();
  }

  /** The microphone that was chosen, or null: the browser's default. */
  get inputDevice(): MediaDeviceInfo | null {
    return this.input;
  }

  /** The stream the chosen microphone holds, or null: nothing is chosen. */
  get inputStream(): MediaStream | null {
    return this.selectedStream;
  }

  /** The speaker that was chosen, or null: the browser's default. */
  get outputDevice(): MediaDeviceInfo | null {
    return this.output;
  }

  /** The constraints that were set, or null. */
  get audioConstraints(): MediaTrackConstraints | null {
    return this.constraints;
  }

  /** What a call captures with: the constraints and the microphone chosen. */
  get inputConstraints(): MediaTrackConstraints {
    return this.constraintsFor(this.input, this.constraints);
  }

  /**
   * Captures from a microphone, acquired at once — with no call at all, as
   *  acquires: the calls in progress change over to it, and later ones
   * start with it. The stream is retained across calls and is not released
   * automatically; `unsetInputDevice` releases it. Rejects when there is no
   * such device, or when it cannot be opened, and the one in use stays.
   */
  setInputDevice(deviceId: string): Promise<void> {
    return this.inTurn(() => this.select(deviceId, false));
  }

  /**
   * Goes back to the browser's default microphone, releasing the chosen
   * one. While the device is busy — a call that is still connecting
   * included — it rejects with InvalidStateError, as 's does. With
   * nothing chosen it is a no-op.
   */
  unsetInputDevice(): Promise<void> {
    return this.inTurn(async () => {
      if (!this.input) {
        return;
      }
      if (this.sink.busy?.()) {
        throw new InvalidStateError('Cannot unset input device while a call is in progress.');
      }
      const previous = this.selectedStream;
      const constraints = this.constraintsFor(null, this.constraints);
      if (this.sink.clearInput) {
        await this.sink.clearInput(constraints);
      } else {
        await this.sink.useInput(constraints);
      }
      this.input = null;
      this.selectedStream = null;
      if (previous) {
        stop(previous);
      }
    });
  }

  /**
   * Sets constraints on the capture, such as `echoCancellation`. A device ID
   * in them is replaced by that of the microphone chosen, if one is. A
   * chosen microphone is reacquired with them, as 's is.
   */
  setAudioConstraints(constraints: MediaTrackConstraints): Promise<void> {
    return this.inTurn(() => this.constrain({ ...constraints }));
  }

  /** Takes the constraints off, reacquiring a chosen microphone without them. */
  unsetAudioConstraints(): Promise<void> {
    return this.inTurn(() => this.constrain(null));
  }

  private async constrain(constraints: MediaTrackConstraints | null): Promise<void> {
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
    await this.changeInput(this.input, constraints);
  }

  /**
   * Chooses a microphone and holds its stream. The acquisition comes first:
   * a failure leaves the microphone in use open, even when the same device
   * is being reacquired and the browser might hand back the very track it
   * already holds.
   */
  private async select(deviceId: string, force: boolean): Promise<void> {
    if (typeof deviceId !== 'string' || deviceId === '') {
      throw new InvalidArgumentError('Must specify the device to set');
    }

    const device = await this.find(this.availableInputDevices, deviceId);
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
    const constraints = this.constraintsFor(device, this.constraints);
    // The acquisition itself is handed to the sink, not its result: a call
    // that starts while it runs waits for the selection instead of opening
    // a microphone of its own that is stale the moment this one lands.
    const acquisition = this.media.getUserMedia({
      audio: Object.keys(constraints).length > 0 ? constraints : true,
    });
    // A sink that never looks at the acquisition must not turn its failure
    // into an unhandled rejection.
    acquisition.catch(() => undefined);
    try {
      await this.sink.useInputStream!(acquisition, constraints);
    } catch (error) {
      const stream = await acquisition.catch(() => undefined);
      if (stream) {
        stop(stream);
      }
      throw error;
    }

    const stream = await acquisition;
    const previous = this.selectedStream;
    this.selectedStream = stream;
    this.input = device;
    if (previous && previous !== stream && !sharesTrack(previous, stream)) {
      stop(previous);
    }
  }

  /** Reads the devices again. A browser names them only once the page may use the microphone. */
  async refresh(): Promise<void> {
    let devices: MediaDeviceInfo[];
    try {
      devices = await this.media.enumerateDevices();
    } catch {
      return;
    }

    if (this.destroyed) {
      return;
    }

    const changed = [
      replace(this.availableInputDevices, devices, 'audioinput'),
      replace(this.availableOutputDevices, devices, 'audiooutput'),
    ].includes(true);

    const lost: MediaDeviceInfo[] = [];
    if (this.input && !this.availableInputDevices.has(this.input.deviceId)) {
      lost.push(this.input);
      await this.dropLostInput();
    }
    if (this.output && !this.availableOutputDevices.has(this.output.deviceId)) {
      lost.push(this.output);
      this.output = null;
      await this.sink.useOutput('').catch(() => undefined);
    }

    if (changed && !this.destroyed) {
      this.reacquireAfterChange();
      detached(() => this.emit('deviceChange', lost));
    }
  }

  /**
   * The chosen microphone was taken out: what it held is let go, and the
   * default device or the first one there is takes its place, acquired at
   * once — the fallback 's `_removeLostInput` makes.
   */
  private async dropLostInput(): Promise<void> {
    const previous = this.selectedStream;
    this.input = null;
    this.selectedStream = null;
    if (previous) {
      stop(previous);
    }
    await this.inTurn(async () => {
      const constraints = this.constraintsFor(null, this.constraints);
      if (this.sink.clearInput) {
        await this.sink.clearInput(constraints);
      } else {
        await this.sink.useInput(constraints);
      }
    }).catch(() => undefined);

    const fallback = this.availableInputDevices.get('default') ?? [...this.availableInputDevices.values()][0];
    if (fallback) {
      //  kicks the fallback selection off without waiting for it: the
      // deviceChange event is raised while the new microphone is opening.
      this.setInputDevice(fallback.deviceId).catch(() => undefined);
    }
  }

  /**
   * The device behind `default` may have changed before a track of the
   * microphone in use ends — waiting for `ended` can take seconds, 's
   * SDK found. So a device change reacquires: the chosen default forcibly,
   * and the default a call is capturing while nothing is chosen.
   */
  private reacquireAfterChange(): void {
    const onDefault = this.input !== null && this.input.deviceId === 'default';
    const implicitDefault =
      this.input === null && this.sink.busy?.() === true && this.availableInputDevices.has('default');
    if (!onDefault && !implicitDefault) {
      return;
    }

    // A getUserMedia in the very execution context of the devicechange event
    // fails silently, 's SDK found: the reacquisition goes in a
    // macrotask of its own.
    setTimeout(() => {
      if (this.destroyed) {
        return;
      }
      if (this.selectedStream && this.input !== null && this.input.deviceId === 'default') {
        void this.inTurn(() => this.select('default', true)).catch(() => undefined);
        return;
      }
      const device = this.input !== null && this.input.deviceId === 'default' ? this.input : null;
      const constraints = this.constraintsFor(device, this.constraints);
      void this.inTurn(() => this.sink.useInput(constraints)).catch(() => undefined);
    }, 0);
  }

  /** Lets go of the browser's events. The Device does this as it is destroyed. */
  destroy(): void {
    this.destroyed = true;
    this.media.removeEventListener?.('devicechange', this.onDeviceChange);
    this.removeAllListeners();
    const held = this.selectedStream;
    this.selectedStream = null;
    if (held) {
      stop(held);
    }
  }

  private setOutput(deviceId: string | string[]): Promise<void> {
    return this.inTurn(async () => {
      if (!this.isOutputSelectionSupported) {
        throw new NotSupportedError('This browser does not support audio output selection');
      }

      const ids = Array.isArray(deviceId) ? deviceId : [deviceId];
      if (ids.length !== 1 || typeof ids[0] !== 'string') {
        throw new InvalidArgumentError('Must specify one device to set');
      }

      const device = await this.find(this.availableOutputDevices, ids[0]);
      await this.sink.useOutput(device.deviceId);
      this.output = device;
    });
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

// Closes every track of a stream.
function stop(stream: MediaStream): void {
  stream.getTracks().forEach((track) => track.stop());
}

// Whether the two streams carry one and the same track: a reacquisition of
// the same device may hand back the very track that is in use, which must
// not be stopped as the old one.
function sharesTrack(one: MediaStream, other: MediaStream): boolean {
  const tracks = new Set(one.getTracks());
  return other.getTracks().some((track) => tracks.has(track));
}

// Replaces the devices of a kind, and says whether that changed any.
function replace(known: Map<string, MediaDeviceInfo>, devices: MediaDeviceInfo[], kind: MediaDeviceKind): boolean {
  const found = devices.filter((device) => device.kind === kind && device.deviceId !== '');
  const changed =
    found.length !== known.size || found.some((device) => known.get(device.deviceId)?.label !== device.label);

  known.clear();
  for (const device of found) {
    known.set(device.deviceId, device);
  }

  return changed;
}
