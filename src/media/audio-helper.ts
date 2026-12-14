// The audio devices of the machine: which there are, and which one a call
// uses. It is what 's `device.audio` is, without the sounds, which
// this SDK does not play, and without audio processors.

import { PublicEmitter, detached } from '../emitter.js';
import { InvalidArgumentError, NotSupportedError, asVoiceMLError } from '../errors.js';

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
   * Captures from a microphone: the calls in progress change over to it, and
   * later ones start with it. Rejects when there is no such device, or when
   * it cannot be opened, and the one in use stays.
   */
  setInputDevice(deviceId: string): Promise<void> {
    return this.inTurn(async () => {
      if (typeof deviceId !== 'string' || deviceId === '') {
        throw new InvalidArgumentError('Must specify the device to set');
      }

      const device = await this.find(this.availableInputDevices, deviceId);
      await this.changeInput(device, this.constraints);
    });
  }

  /** Goes back to the browser's default microphone. */
  unsetInputDevice(): Promise<void> {
    return this.inTurn(() => this.changeInput(null, this.constraints));
  }

  /**
   * Sets constraints on the capture, such as `echoCancellation`. A device ID
   * in them is replaced by that of the microphone chosen, if one is.
   */
  setAudioConstraints(constraints: MediaTrackConstraints): Promise<void> {
    return this.inTurn(() => this.changeInput(this.input, { ...constraints }));
  }

  /** Takes the constraints off. */
  unsetAudioConstraints(): Promise<void> {
    return this.inTurn(() => this.changeInput(this.input, null));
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
      await this.unsetInputDevice().catch(() => {
        this.input = null;
      });
    }
    if (this.output && !this.availableOutputDevices.has(this.output.deviceId)) {
      lost.push(this.output);
      this.output = null;
      await this.sink.useOutput('').catch(() => undefined);
    }

    if (changed && !this.destroyed) {
      detached(() => this.emit('deviceChange', lost));
    }
  }

  /** Lets go of the browser's events. The Device does this as it is destroyed. */
  destroy(): void {
    this.destroyed = true;
    this.media.removeEventListener?.('devicechange', this.onDeviceChange);
    this.removeAllListeners();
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
      const misused = error instanceof InvalidArgumentError || error instanceof NotSupportedError;
      throw misused ? error : asVoiceMLError(error);
    });
    this.last = turn.catch(() => undefined);
    return turn;
  }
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
