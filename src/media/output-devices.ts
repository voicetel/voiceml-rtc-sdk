// The devices a kind of audio is played on: the collection 's
// `speakerDevices` and `ringtoneDevices` are, member for member — `get()`,
// `set()`, `delete()` and `test()`, with the same failures and the same
// fallbacks. What a change of the set does is the helper's to decide: it is
// given as the change itself, called before the new set takes effect, so
// that a failure leaves the set in force alone.

import { InvalidArgumentError, InvalidStateError, NotSupportedError } from '../errors.js';

export class OutputDeviceCollection {
  /** The devices in use, in the order they were set. */
  private readonly active = new Set<MediaDeviceInfo>();

  constructor(
    private readonly name: string,
    private readonly available: Map<string, MediaDeviceInfo>,
    private readonly beforeChange: (name: string, deviceIds: string[]) => Promise<void>,
    private readonly isSupported: boolean,
    private readonly warn: (message: string) => void = () => undefined,
  ) {}

  /**
   * Takes a device out. When none is left, the default device or the first
   * one there is takes the place of the one taken out, as in 's
   * collection. Says whether the device was in use. Nothing can await a
   * synchronous method: the change is made fire-and-forget, and a failure
   * is only warned about.
   */
  delete(device: MediaDeviceInfo): boolean {
    const wasPresent = this.active.delete(device);

    // Without a way to choose a speaker there is nothing to route, and a
    // rejection nobody could catch.
    if (!this.isSupported) {
      return wasPresent;
    }

    const fallback = this.available.get('default') ?? this.available.values().next().value;
    if (this.active.size === 0 && fallback) {
      this.active.add(fallback);
    }

    const deviceIds = [...this.active.values()].map((each) => each.deviceId);
    Promise.resolve()
      .then(() => this.beforeChange(this.name, deviceIds))
      .catch((reason: unknown) => {
        this.warn(`Unable to update audio output devices. ${String(reason)}`);
      });

    return wasPresent;
  }

  /**
   * The devices in use. The set itself, as  gives it: a later change
   * is visible through the set already handed out.
   */
  get(): Set<MediaDeviceInfo> {
    return this.active;
  }

  /**
   * Replaces the devices in use. The change is made first and the new set
   * takes effect only once it succeeds: when it fails, the set in force
   * stays, as in 's collection. Rejects when the browser gives no
   * choice of speaker, when no device is given, and when there is no such
   * device.
   */
  set(deviceIdOrIds: string | string[]): Promise<void> {
    if (!this.isSupported) {
      return Promise.reject(new NotSupportedError('This browser does not support audio output selection'));
    }

    const deviceIds = Array.isArray(deviceIdOrIds) ? deviceIdOrIds : [deviceIdOrIds];
    if (deviceIds.length === 0) {
      return Promise.reject(new InvalidArgumentError('Must specify at least one device to set'));
    }

    const missing: string[] = [];
    const devices = deviceIds.map((deviceId) => {
      const device = this.available.get(deviceId);
      if (!device) {
        missing.push(deviceId);
      }
      return device;
    });
    if (missing.length > 0) {
      return Promise.reject(new InvalidArgumentError(`Devices not found: ${missing.join(', ')}`));
    }

    return Promise.resolve()
      .then(() => this.beforeChange(this.name, deviceIds))
      .then(() => {
        this.active.clear();
        for (const device of devices as MediaDeviceInfo[]) {
          this.active.add(device);
        }
      });
  }

  /**
   * Plays a tone on every device in use, to tell them apart. With no URL of
   * its own it plays a tone built here: 's SDK plays a file from its
   * CDN, and testing a speaker needs no network.
   */
  test(soundUrl: string = testTone()): Promise<void> {
    if (!this.isSupported) {
      return Promise.reject(new NotSupportedError('This browser does not support audio output selection'));
    }
    if (this.active.size === 0) {
      return Promise.reject(new InvalidStateError('No active output devices to test'));
    }

    return Promise.all(
      [...this.active.values()].map((device) =>
        // Chrome M72 needs the element to have started loading before a
        // sink is chosen for it (chromium issue 930876), as 's SDK
        // found: the sink is set once the media can play.
        new Promise<HTMLAudioElement>((resolve) => {
          const element = new Audio(soundUrl);
          element.oncanplay = () => resolve(element);
        }).then(async (element) => {
          await element.setSinkId(device.deviceId);
          await element.play();
        }),
      ),
    ).then(() => undefined);
  }
}

// A quarter of a second of 440 Hz as a WAV in a `data:` URL, built on the
// first use and kept: what `test()` plays when it is given no URL.
let tone: string | null = null;
function testTone(): string {
  if (tone !== null) {
    return tone;
  }

  const rate = 8000;
  const frames = Math.floor(rate / 4);
  const bytes = new Uint8Array(44 + frames);
  const view = new DataView(bytes.buffer);
  const writeText = (offset: number, text: string): void => {
    for (let index = 0; index < text.length; index += 1) {
      bytes[offset + index] = text.charCodeAt(index);
    }
  };

  writeText(0, 'RIFF');
  view.setUint32(4, 36 + frames, true);
  writeText(8, 'WAVE');
  writeText(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, rate, true);
  view.setUint32(28, rate, true); // one byte a frame
  view.setUint16(32, 1, true);
  view.setUint16(34, 8, true); // bits a sample
  writeText(36, 'data');
  view.setUint32(40, frames, true);
  for (let index = 0; index < frames; index += 1) {
    bytes[44 + index] = 128 + Math.round(127 * Math.sin((2 * Math.PI * 440 * index) / rate));
  }

  let binary = '';
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  tone = `data:audio/wav;base64,${btoa(binary)}`;

  return tone;
}
