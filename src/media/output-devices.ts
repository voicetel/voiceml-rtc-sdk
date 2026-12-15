// The devices a kind of audio is played on: the collection 's
// `speakerDevices` and `ringtoneDevices` are, member for member — `get()`,
// `set()`, `delete()` and `test()`, with the same failures and the same
// fallbacks. What a change of the set does is the helper's to decide: it is
// given as the change itself, called before the new set takes effect, so
// that a failure leaves the set in force alone.

import { InvalidArgumentError, InvalidStateError, NotSupportedError } from '../errors.js';
import { wavUrl } from './tones.js';

export class OutputDeviceCollection {
  /** The devices in use, in the order they were set. */
  private readonly active = new Set<MediaDeviceInfo>();
  /** The changes asked for, one after another: each routes after the one before is through. */
  private changing: Promise<void> = Promise.resolve();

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
    // A device is found by its stable id, not its object: `available` is
    // replaced on every refresh, so the object an application holds may not
    // be the one the collection was given.
    const existing = [...this.active].find((each) => each.deviceId === device.deviceId);
    if (!existing) {
      return false;
    }
    this.active.delete(existing);

    // Without a way to choose a speaker there is nothing to route, and a
    // rejection nobody could catch.
    if (!this.isSupported) {
      return true;
    }

    const fallback = this.available.get('default') ?? this.available.values().next().value;
    if (this.active.size === 0 && fallback) {
      this.active.add(fallback);
    }

    const deviceIds = [...this.active.values()].map((each) => each.deviceId);
    void this.enqueue(async () => {
      // A set() in flight while this device went out commits first, and what
      // is in force is then what that change routed: this snapshot is stale,
      // and routing it would leave the transport and the collection
      // permanently disagreeing.
      const current = [...this.active.values()].map((each) => each.deviceId);
      if (current.length !== deviceIds.length || current.some((id, index) => id !== deviceIds[index])) {
        return;
      }
      await this.beforeChange(this.name, deviceIds);
    }).catch((reason: unknown) => {
      this.warn(`Unable to update audio output devices. ${String(reason)}`);
    });

    return true;
  }

  /** Runs a change after the ones asked for before it, however they settled. */
  private enqueue(change: () => Promise<void>): Promise<void> {
    const turn = this.changing.then(change);
    this.changing = turn.catch(() => undefined);
    return turn;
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

    // One element per device: duplicate ids are dropped before the change is
    // made, so the transport and the set keep a single copy of each.
    const rawIds = Array.isArray(deviceIdOrIds) ? deviceIdOrIds : [deviceIdOrIds];
    const deviceIds = [...new Set(rawIds)];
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

    return this.enqueue(async () => {
      await this.beforeChange(this.name, deviceIds);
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
        // found: the sink is set once the media can play. A URL that never
        // becomes playable — a dead application-given one — fails the test
        // instead of hanging it: the load error rejects, and the built-in
        // tone cannot produce one.
        new Promise<HTMLAudioElement>((resolve, reject) => {
          const element = new Audio(soundUrl);
          element.oncanplay = () => {
            element.onerror = null;
            resolve(element);
          };
          element.onerror = () => {
            element.oncanplay = null;
            reject(new InvalidStateError(`The test sound could not be loaded: ${soundUrl}`));
          };
        }).then(async (element) => {
          await element.setSinkId(device.deviceId);
          await element.play();
        }),
      ),
    ).then(() => undefined);
  }
}

// What `test()` plays when it is given no URL, built on the first use.
let tone: string | undefined;
function testTone(): string {
  tone ??= wavUrl([{ frequencies: [440], seconds: 0.25 }]);
  return tone;
}
