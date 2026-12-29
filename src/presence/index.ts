// Presence: the first wiring version of `device.presence`. The feature task
// fills in subscriptions and publishing; until then every control reports
// unsupported with the reason and no event is emitted.

import { PublicEmitter } from '../emitter.js';
import type { Logger } from '../logger.js';
import type { Transport } from '../transport.js';
import type {
  PresenceCapabilities,
  PresenceEntry,
  PresencePublished,
  SubscriptionResult,
} from '../types.js';

const WATCH_UNSUPPORTED = 'Presence subscriptions are not supported by this transport.';
const PUBLISH_UNSUPPORTED = 'Presence publication is not supported by this transport.';

/** The events `device.presence` raises. */
export interface PresenceEvents {
  /** A watched address's presence changed. */
  entry: (entry: PresenceEntry) => void;
}

export class Presence extends PublicEmitter<PresenceEvents> {
  protected readonly transport: Transport;
  protected readonly log: Logger;
  private readonly entriesValue: ReadonlyMap<string, PresenceEntry> = new Map<string, PresenceEntry>();

  /** @internal Made by the Device. */
  constructor(transport: Transport, log: Logger) {
    super();
    this.transport = transport;
    this.log = log;
  }

  /** What this device and transport support for presence. */
  capabilities(): PresenceCapabilities {
    return {
      watch: { status: 'unsupported', reason: WATCH_UNSUPPORTED },
      publish: { status: 'unsupported', reason: PUBLISH_UNSUPPORTED },
    };
  }

  /** Watches addresses, adding to any already watched. */
  async watch(_targets: readonly string[]): Promise<SubscriptionResult> {
    void _targets;
    return { status: 'unsupported', reason: WATCH_UNSUPPORTED };
  }

  /** Stops watching the named addresses, or all of them when none are given. */
  async unwatch(_targets?: readonly string[]): Promise<SubscriptionResult> {
    void _targets;
    return { status: 'unsupported', reason: WATCH_UNSUPPORTED };
  }

  /** Publishes the signed-in user's own presence. */
  async publish(_presence: PresencePublished): Promise<SubscriptionResult> {
    void _presence;
    return { status: 'unsupported', reason: PUBLISH_UNSUPPORTED };
  }

  /** Removes the signed-in user's published presence. */
  async unpublish(): Promise<SubscriptionResult> {
    return { status: 'unsupported', reason: PUBLISH_UNSUPPORTED };
  }

  /** The watched addresses, by target address. */
  get entries(): ReadonlyMap<string, PresenceEntry> {
    return this.entriesValue;
  }

  /** The presence this device published, or null. */
  get published(): PresencePublished | null {
    return null;
  }

  /** @internal The device is gone. */
  destroy(): void {
    this.removeAllListeners();
  }
}
