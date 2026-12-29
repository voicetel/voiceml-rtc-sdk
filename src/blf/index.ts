// Busy lamp field: which of the watched extensions are idle, ringing or
// busy, from the dialog event package (RFC 4235).

import { PublicEmitter, detached } from '../emitter.js';
import { WatchList } from '../subscriptions/watch-list.js';
import type { SubscriptionManager, SubscriptionNotification } from '../subscriptions/index.js';
import type { BlfLine, SubscriptionCapability, SubscriptionResult } from '../types.js';
import { parseDialogInfo } from './dialog-info.js';
import type { DialogEntry } from './dialog-info.js';

/** The events `device.blf` raises. */
export interface BlfEvents {
  /** A watched line's state, or the state of its subscription, changed. */
  line: (line: BlfLine) => void;
}

/** The dialogs of a line that have not ended, oldest first, and the version of the document that said so. */
interface KnownDialogs {
  readonly version: number;
  readonly dialogs: ReadonlyMap<string, DialogEntry>;
}

function read(known: KnownDialogs | undefined, { body, initial }: SubscriptionNotification): KnownDialogs {
  const info = parseDialogInfo(body);
  // Versions count up within a dialog, and start again with a new one.
  const base = initial ? undefined : known;
  if (base && info.version < base.version) {
    return base;
  }
  const dialogs = new Map(info.full ? undefined : base?.dialogs);
  for (const dialog of info.dialogs) {
    if (dialog.state === 'terminated') {
      dialogs.delete(dialog.id);
    } else {
      dialogs.set(dialog.id, dialog);
    }
  }
  return { version: info.version, dialogs };
}

function show(known: KnownDialogs | undefined): Pick<BlfLine, 'state' | 'direction'> {
  if (!known) {
    return { state: 'unknown' };
  }
  const dialogs = [...known.dialogs.values()];
  const newest = dialogs.at(-1);
  if (!newest) {
    return { state: 'idle' };
  }
  const state = dialogs.some((dialog) => dialog.state === 'confirmed') ? 'busy' : 'ringing';
  return newest.direction ? { state, direction: newest.direction } : { state };
}

export class Blf extends PublicEmitter<BlfEvents> {
  private readonly watched: WatchList<KnownDialogs, BlfLine>;

  /** @internal Made by the Device. */
  constructor(manager: SubscriptionManager) {
    super();
    this.watched = new WatchList<KnownDialogs, BlfLine>(manager, {
      event: 'dialog',
      accept: ['application/dialog-info+xml'],
      unsupported: 'Busy lamp field subscriptions are not supported by this transport.',
      read,
      show,
      changed: (line) => detached(() => this.emit('line', line)),
    });
  }

  /** What this device and transport support for busy lamp field. */
  capabilities(): SubscriptionCapability {
    return this.watched.capability();
  }

  /**
   * Watches extensions, adding to any already watched. A target is an
   * extension, or an address in the device's own domain. Throws
   * `InvalidArgumentError` for any other, and then none is added.
   */
  watch(targets: readonly string[]): Promise<SubscriptionResult> {
    return this.watched.watch(targets);
  }

  /** Stops watching the named extensions, or all of them when none are given. */
  unwatch(targets?: readonly string[]): Promise<SubscriptionResult> {
    return this.watched.unwatch(targets);
  }

  /** The watched lines, by target as it was given to `watch`. `unknown` until the platform has said. */
  get lines(): ReadonlyMap<string, BlfLine> {
    return this.watched.entries;
  }

  /** @internal The device is gone. */
  destroy(): void {
    this.watched.close();
    this.removeAllListeners();
  }
}
