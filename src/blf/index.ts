// Busy lamp field: the first wiring version of `device.blf`. The feature
// task fills in subscriptions and dialog-info parsing; until then every
// control reports unsupported with the reason and no event is emitted.

import { PublicEmitter } from '../emitter.js';
import type { Logger } from '../logger.js';
import type { Transport } from '../transport.js';
import type { BlfLine, SubscriptionCapability, SubscriptionResult } from '../types.js';

const BLF_UNSUPPORTED = 'Busy lamp field subscriptions are not supported by this transport.';

/** The events `device.blf` raises. */
export interface BlfEvents {
  /** A watched line's state changed. */
  line: (line: BlfLine) => void;
}

export class Blf extends PublicEmitter<BlfEvents> {
  protected readonly transport: Transport;
  protected readonly log: Logger;
  private readonly linesValue: ReadonlyMap<string, BlfLine> = new Map<string, BlfLine>();

  /** @internal Made by the Device. */
  constructor(transport: Transport, log: Logger) {
    super();
    this.transport = transport;
    this.log = log;
  }

  /** What this device and transport support for busy lamp field. */
  capabilities(): SubscriptionCapability {
    return { status: 'unsupported', reason: BLF_UNSUPPORTED };
  }

  /** Watches extensions, adding to any already watched. */
  async watch(_targets: readonly string[]): Promise<SubscriptionResult> {
    void _targets;
    return { status: 'unsupported', reason: BLF_UNSUPPORTED };
  }

  /** Stops watching the named extensions, or all of them when none are given. */
  async unwatch(_targets?: readonly string[]): Promise<SubscriptionResult> {
    void _targets;
    return { status: 'unsupported', reason: BLF_UNSUPPORTED };
  }

  /** The watched lines, by target address. */
  get lines(): ReadonlyMap<string, BlfLine> {
    return this.linesValue;
  }

  /** @internal The device is gone. */
  destroy(): void {
    this.removeAllListeners();
  }
}
