// The watches of one surface, each with what its notifications said so far
// and the entry the application reads. The manager keeps the subscriptions
// alive; this keeps the entries in step with them.

import type { TransportEventPackage } from '../transport.js';
import type { SubscriptionCapability, SubscriptionResult, SubscriptionState } from '../types.js';
import type { SubscriptionManager, SubscriptionNotification, Watch } from './manager.js';

/** The part of an entry that every surface has. */
export interface WatchedEntry {
  readonly target: string;
  readonly subscription: SubscriptionState;
  readonly updatedAt: number;
}

/** How a surface reads its notifications. `Known` is what they add up to. */
export interface WatchListOptions<Known, Entry extends WatchedEntry> {
  readonly event: TransportEventPackage;
  readonly accept: readonly string[];
  /** Why nothing can be watched, on a transport that cannot subscribe. */
  readonly unsupported: string;
  /** Adds a notification to what was known. Throws for one it cannot read, which then changes nothing. */
  read(known: Known | undefined, notification: SubscriptionNotification): Known;
  /** What an application reads of a target. Nothing is known before the first notification, or once the subscription ended. */
  show(known: Known | undefined): Omit<Entry, keyof WatchedEntry>;
  /** An entry differs from what it was. */
  changed(entry: Entry): void;
}

interface Row<Known, Entry> {
  known: Known | undefined;
  entry: Entry;
}

function differs(one: WatchedEntry, other: WatchedEntry): boolean {
  return JSON.stringify({ ...one, updatedAt: 0 }) !== JSON.stringify({ ...other, updatedAt: 0 });
}

export class WatchList<Known, Entry extends WatchedEntry> {
  /** By address, as the manager holds them. */
  private readonly rows = new Map<string, Row<Known, Entry>>();
  private readonly shown = new Map<string, Entry>();
  private closed = false;

  constructor(
    private readonly manager: SubscriptionManager,
    private readonly options: WatchListOptions<Known, Entry>,
  ) {}

  /** The entries, by target as the application gave it. A copy: mutating it cannot reach the surface. */
  get entries(): ReadonlyMap<string, Entry> {
    return new Map(this.shown);
  }

  capability(): SubscriptionCapability {
    return this.manager.capabilities.subscriptions
      ? { status: 'supported' }
      : { status: 'unsupported', reason: this.options.unsupported };
  }

  async watch(targets: readonly string[]): Promise<SubscriptionResult> {
    const capability = this.capability();
    if (capability.status === 'unsupported') {
      return capability;
    }
    const { event, accept } = this.options;
    const asked = this.manager.watch(targets, {
      event,
      accept,
      onNotify: (notification, address) => this.notified(address, notification),
      onState: (state, _detail, address) => this.heard(address, state),
    });
    // The manager has the watches by now, whatever its promise says later.
    this.align();
    return asked;
  }

  async unwatch(targets?: readonly string[]): Promise<SubscriptionResult> {
    const capability = this.capability();
    if (capability.status === 'unsupported') {
      return capability;
    }
    const asked = this.manager.unwatch(this.options.event, targets);
    this.align(targets ?? true);
    return asked;
  }

  /** The device is gone: nothing is shown and nothing more is said. */
  close(): void {
    this.closed = true;
    this.rows.clear();
    this.shown.clear();
  }

  /**
   * Takes on the watches the manager has, and lets go of those it has not.
   * A refused entry the manager dropped past its cap stays shown until its
   * target is watched again or explicitly unwatched, so the surface never
   * loses a refused target without a call from the application.
   */
  private align(prune: true | readonly string[] = []): void {
    if (this.closed) {
      return;
    }
    const watches = new Map(this.manager.all(this.options.event).map((watch) => [watch.address, watch]));
    this.dropAbsent(watches, prune, this.pruneAddresses(prune));
    this.takeOn(watches);
  }

  /** The resolved addresses of explicit unwatch targets, when they can be placed. */
  private pruneAddresses(prune: true | readonly string[]): ReadonlySet<string> | undefined {
    if (prune === true) {
      return undefined;
    }
    const resolved = new Set<string>();
    for (const target of prune) {
      const address = this.manager.addressOf(target);
      if (address !== undefined) {
        resolved.add(address);
      }
    }
    return resolved;
  }

  /** Lets go of rows the manager no longer has, except refused rows the cap forgot until asked. */
  private dropAbsent(watches: Map<string, Watch>, prune: true | readonly string[], resolved: ReadonlySet<string> | undefined): void {
    for (const [address, { entry }] of this.rows) {
      if (watches.has(address)) {
        continue;
      }
      if (entry.subscription === 'refused' && !this.asked(entry, address, prune, resolved)) {
        continue;
      }
      this.rows.delete(address);
      this.shown.delete(entry.target);
    }
  }

  private asked(entry: Entry, address: string, prune: true | readonly string[], resolved: ReadonlySet<string> | undefined): boolean {
    return prune === true || prune.includes(entry.target) || prune.includes(address) || resolved?.has(address) === true;
  }

  /** Adds the manager's watches and brings existing rows in line with their current state. */
  private takeOn(watches: Map<string, Watch>): void {
    for (const [address, { target, state }] of watches) {
      const existing = this.rows.get(address);
      if (!existing) {
        const entry = this.entryOf(target, state, undefined);
        this.rows.set(address, { known: undefined, entry });
        this.shown.set(target, entry);
      } else if (existing.entry.subscription !== state) {
        const over = state === 'terminated' || state === 'refused';
        this.update(existing, state, over ? undefined : existing.known);
      }
    }
  }

  private entryOf(target: string, subscription: SubscriptionState, known: Known | undefined): Entry {
    return Object.freeze({ target, ...this.options.show(known), subscription, updatedAt: Date.now() }) as unknown as Entry;
  }

  /** The row of an address. A transport may answer before watch() returned, so the row may be new. */
  private row(address: string): Row<Known, Entry> | undefined {
    if (!this.rows.has(address)) {
      this.align();
    }
    return this.rows.get(address);
  }

  private notified(address: string, notification: SubscriptionNotification): void {
    const row = this.row(address);
    if (row) {
      this.update(row, row.entry.subscription, this.options.read(row.known, notification));
    }
  }

  private heard(address: string, state: SubscriptionState): void {
    const row = this.row(address);
    if (row) {
      const over = state === 'terminated' || state === 'refused';
      this.update(row, state, over ? undefined : row.known);
    }
  }

  private update(row: Row<Known, Entry>, subscription: SubscriptionState, known: Known | undefined): void {
    row.known = known;
    const entry = this.entryOf(row.entry.target, subscription, known);
    if (differs(entry, row.entry)) {
      row.entry = entry;
      this.shown.set(entry.target, entry);
      this.options.changed(entry);
    }
  }
}
