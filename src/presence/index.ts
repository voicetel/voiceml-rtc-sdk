// Presence: the status other users publish, and the signed-in user's own,
// with the presence event package (RFC 3856) and its document (RFC 3863).
//
// The platform carries what clients publish and nothing else: it does not
// say who is registered.

import { PublicEmitter, detached } from '../emitter.js';
import { WatchList } from '../subscriptions/watch-list.js';
import type { SubscriptionManager } from '../subscriptions/index.js';
import type { PresenceCapabilities, PresenceEntry, PresencePublished, SubscriptionCapability, SubscriptionResult } from '../types.js';
import { checkPublished, parsePidf, writePidf } from './pidf.js';

const PIDF = 'application/pidf+xml';

/** The events `device.presence` raises. */
export interface PresenceEvents {
  /** A watched address's presence changed. */
  entry: (entry: PresenceEntry) => void;
}

/** What is published, and the address it is published for, by the lasting name of its domain. */
interface Publication {
  readonly address: string;
  readonly presence: PresencePublished;
}

export class Presence extends PublicEmitter<PresenceEvents> {
  private readonly watched: WatchList<PresencePublished, PresenceEntry>;
  private publication: Publication | null = null;
  /** One change of the publication at a time, in the order they were asked for. */
  private last: Promise<unknown> = Promise.resolve();
  private changing = 0;

  /** @internal Made by the Device. */
  constructor(private readonly manager: SubscriptionManager) {
    super();
    this.watched = new WatchList<PresencePublished, PresenceEntry>(manager, {
      event: 'presence',
      accept: [PIDF],
      unsupported: 'Presence subscriptions are not supported by this transport.',
      // An empty document: nobody has published for the address.
      read: (_known, { body }) => (body.trim() === '' ? { status: 'unknown' } : parsePidf(body)),
      show: (known) => known ?? { status: 'unknown' },
      changed: (entry) => detached(() => this.emit('entry', entry)),
    });
  }

  /** What this device and transport support for presence. */
  capabilities(): PresenceCapabilities {
    return { watch: this.watched.capability(), publish: this.publishing() };
  }

  /**
   * Watches users, adding to any already watched. A target is a user, or an
   * address in the device's own domain. Throws `InvalidArgumentError` for any
   * other, and then none is added.
   */
  watch(targets: readonly string[]): Promise<SubscriptionResult> {
    return this.watched.watch(targets);
  }

  /** Stops watching the named users, or all of them when none are given. */
  unwatch(targets?: readonly string[]): Promise<SubscriptionResult> {
    return this.watched.unwatch(targets);
  }

  /**
   * The watched users, by target as it was given to `watch`. `unknown` until
   * somebody has published for one; `offline` only when a publication says so.
   */
  get entries(): ReadonlyMap<string, PresenceEntry> {
    return this.watched.entries;
  }

  /**
   * Publishes the signed-in user's own status, in the place of the one
   * published before. It is kept until `unpublish()`, until the device
   * unregisters or is destroyed, or until it takes another identity. It does
   * not change how calls are delivered. Throws `InvalidArgumentError` for the
   * status `unknown`, and for a note of more than 256 characters.
   */
  async publish(presence: PresencePublished): Promise<SubscriptionResult> {
    const capability = this.publishing();
    if (capability.status === 'unsupported') {
      return capability;
    }
    const asked = checkPublished(presence);
    return this.inTurn(async () => {
      let address = this.manager.lastingAddress();
      if (address === undefined) {
        return { status: 'failed', reason: 'The device has no address yet, so nothing can be published for it.' };
      }
      if (this.publication && this.publication.address !== address) {
        // The transport let that one go with the identity it was made for.
        await this.withdraw();
      }
      const result = await this.manager.publish(PIDF, (entity) => {
        // Written once the device is registered, which can tell its address.
        address = this.manager.lastingAddress() ?? entity;
        return writePidf(entity, asked);
      });
      if (result.status === 'ok') {
        this.publication = { address, presence: asked };
      } else if (!this.manager.holding) {
        this.publication = null;
      }
      return result;
    });
  }

  /** Removes the signed-in user's published status. */
  async unpublish(): Promise<SubscriptionResult> {
    const capability = this.publishing();
    return capability.status === 'unsupported' ? capability : this.inTurn(() => this.withdraw());
  }

  /** The status this device published, or null: also when the platform would not keep it. */
  get published(): PresencePublished | null {
    const { publication } = this;
    return publication && this.manager.published !== undefined && publication.address === this.manager.lastingAddress() ? publication.presence : null;
  }

  /** @internal The device unregisters: removes what is published, or about to be. Undefined when there is nothing. */
  leave(): Promise<SubscriptionResult> | undefined {
    return this.publication || this.changing > 0 ? this.unpublish() : undefined;
  }

  /** @internal The device is gone. The transport removes what was published while it closes. */
  destroy(): void {
    this.publication = null;
    this.watched.close();
    this.removeAllListeners();
  }

  private publishing(): SubscriptionCapability {
    return this.manager.capabilities.publish
      ? { status: 'supported' }
      : { status: 'unsupported', reason: 'Presence publication is not supported by this transport.' };
  }

  private withdraw(): Promise<SubscriptionResult> {
    this.publication = null;
    return this.manager.unpublish();
  }

  private inTurn(change: () => Promise<SubscriptionResult>): Promise<SubscriptionResult> {
    this.changing += 1;
    const turn = this.last.then(change).finally(() => {
      this.changing -= 1;
    });
    this.last = turn.catch(() => undefined);
    return turn;
  }
}
