// The subscription manager: what the busy lamp field, the voicemail waiting
// and the presence surfaces share. It holds the watches of one device on
// its transport, keeps each of them alive with a backoff, caps them, and
// releases them all with the device.
//
// A notification is untrusted input. One over the size limit, or one the
// surface could not read, changes nothing and is said once, as a warning.

import { detachLogger, followingLogger, Logger } from '../logger.js';
import { InvalidArgumentError, InvalidStateError, asVoiceMLError } from '../errors.js';
import type {
  Transport,
  TransportEventPackage,
  TransportPublication,
  TransportSubscription,
  TransportSubscriptionHandlers,
} from '../transport.js';
import type { SubscriptionResult, SubscriptionState } from '../types.js';
import { isFinalRefusal, retryDelayMs } from './backoff.js';
import { isEventPackage, resolveTarget } from './target.js';

// The state of a watch and the result of a control are the public
// SubscriptionState and SubscriptionResult, so a surface returns what the
// manager hands it without a translation.
export type { SubscriptionResult, SubscriptionState };

/** A notification as the transport hands it over. */
export type SubscriptionNotification = Parameters<TransportSubscriptionHandlers['onNotify']>[0];
/** What the transport said of a state, when it said anything. */
export type SubscriptionDetail = NonNullable<Parameters<TransportSubscriptionHandlers['onState']>[1]>;

/** What a surface asked for was done. */
export interface SubscriptionOk {
  readonly status: 'ok';
}

/** What a surface asked for was not done, and why. Nothing was changed. */
export interface SubscriptionNotDone {
  readonly status: 'unsupported' | 'refused' | 'failed';
  readonly reason: string;
}

/** What a surface asks of a watch. The handlers are told the address, `sip:user@domain`: one call can watch many. */
export interface WatchOptions {
  /** The event package watched. */
  readonly event: TransportEventPackage;
  /** The content types the surface can read, sent in the `Accept` header. */
  readonly accept: readonly string[];
  /** The lifetime asked for, in seconds. The transport's default when omitted. */
  readonly expires?: number | undefined;
  /** A notification within the size limit. What it cannot read changes nothing. */
  onNotify(notification: SubscriptionNotification, address: string): void;
  /** Each state of the watch, with what the transport said of it. */
  onState?(state: SubscriptionState, detail: SubscriptionDetail | undefined, address: string): void;
}

/** A watch as the surfaces read it: a snapshot of what the manager holds. */
export interface Watch {
  /** The target as the application gave it. */
  readonly target: string;
  /** The address watched, `sip:user@domain`. */
  readonly address: string;
  readonly event: TransportEventPackage;
  readonly state: SubscriptionState;
  /** What ended or refused it last, when the transport said. */
  readonly detail: SubscriptionDetail | undefined;
  /** The attempts in a row that ended without the watch becoming active. */
  readonly attempts: number;
}

/** A watch the manager holds. */
export class WatchRecord {
  state: SubscriptionState = 'pending';
  detail: SubscriptionDetail | undefined = undefined;
  /** The attempts in a row that ended without the watch becoming active. */
  attempts = 0;
  subscription: TransportSubscription | undefined = undefined;
  retry: ReturnType<typeof setTimeout> | undefined = undefined;
  options: WatchOptions | undefined = undefined;
  /** Whether the record was refused for good before it was asked for again. */
  wasRefused = false;

  constructor(
    /** The target as the application gave it. */
    readonly target: string,
    /** The address watched, `sip:user@domain`. */
    readonly address: string,
    readonly event: TransportEventPackage,
  ) {}

  /** What the surfaces read. */
  get view(): Watch {
    const { target, address, event, state, detail, attempts } = this;
    return Object.freeze({ target, address, event, state, detail, attempts });
  }
}

export interface SubscriptionManagerOptions {
  /** The most watches at once, across every surface. Default 50. */
  readonly maxSubscriptions?: number | undefined;
  /** The device's own address, `sip:user@domain`, where a bare user part is placed. Default: the transport's texting address. */
  readonly ownAddress?: (() => string | undefined) | undefined;
  /** The log the manager writes to. Default: one at the shared level. */
  readonly log?: Logger | undefined;
}

export const DEFAULT_MAX_SUBSCRIPTIONS = 50;
/** The most a notification body may hold, in characters: 64 KB. */
export const MAX_NOTIFICATION_BODY = 64 * 1024;

const DESTROYED = 'The device has been destroyed.';

function key(address: string, event: string): string {
  return `${address} ${event}`;
}

function ok(): SubscriptionOk {
  return { status: 'ok' };
}

function notDone(status: SubscriptionNotDone['status'], reason: string): SubscriptionNotDone {
  return { status, reason };
}

function reasonOf(error: unknown): string {
  return asVoiceMLError(error).message;
}

/** Checks a document to publish, and throws for what cannot be published. */
function checkDocument(contentType: string, body: string): void {
  if (typeof contentType !== 'string' || contentType === '' || typeof body !== 'string' || body === '') {
    throw new InvalidArgumentError('A publication needs a content type and a document.');
  }
}

/** Checks what a surface asks of a watch, and throws for what a transport cannot be asked. */
function checkWatchOptions(options: WatchOptions): void {
  if (!options || !isEventPackage(options.event)) {
    throw new InvalidArgumentError('A watch needs an event package: dialog, message-summary or presence.');
  }
  if (!Array.isArray(options.accept) || options.accept.some((type) => typeof type !== 'string' || type === '')) {
    throw new InvalidArgumentError('A watch needs the content types it can read.');
  }
  if (typeof options.onNotify !== 'function') {
    throw new InvalidArgumentError('A watch needs a handler for its notifications.');
  }
}

/**
 * The watches and the publication of one device on its transport. Every
 * surface asks through it, so the cap, the backoff and the release are
 * each in one place.
 */
export class SubscriptionManager {
  private readonly watches = new Map<string, WatchRecord>();
  private publication: TransportPublication | undefined = undefined;
  private publishedBody: string | undefined = undefined;
  /** The last change of the publication asked for. It never rejects. */
  private publishing: Promise<unknown> = Promise.resolve();
  private readonly log: Logger;
  private readonly own: () => string | undefined;
  private readonly ownsLog: boolean;
  private released = false;

  constructor(
    private readonly transport: Transport,
    options: SubscriptionManagerOptions = {},
  ) {
    this.limit(options.maxSubscriptions ?? DEFAULT_MAX_SUBSCRIPTIONS);
    this.own = options.ownAddress ?? (() => transport.texting?.address);
    this.ownsLog = options.log === undefined;
    this.log = options.log ?? followingLogger('Subscriptions');
  }

  private max = DEFAULT_MAX_SUBSCRIPTIONS;

  /** The most watches at once. */
  get maxSubscriptions(): number {
    return this.max;
  }

  /** Sets the most watches at once. The watches there are stay, also those over a lower limit. */
  limit(max: number): void {
    if (!Number.isInteger(max) || max < 0) {
      throw new InvalidArgumentError(`maxSubscriptions must be a whole number of watches, 0 or more: ${String(max)}`);
    }
    this.max = max;
  }

  /** The device's own address, `sip:user@domain`, when the transport knows it. */
  address(): string | undefined {
    return this.own();
  }

  /** Whether the transport can subscribe and publish. */
  get capabilities(): { readonly subscriptions: boolean; readonly publish: boolean } {
    const declared = this.transport.capabilities;
    const seam = this.transport.subscriptions;
    return {
      subscriptions: declared?.subscriptions === true && typeof seam?.subscribe === 'function',
      publish: declared?.publish === true && typeof seam?.publish === 'function',
    };
  }

  /** The watches that are not refused: those that count against the cap. */
  get count(): number {
    let live = 0;
    for (const watch of this.watches.values()) {
      if (watch.state !== 'refused') {
        live += 1;
      }
    }
    return live;
  }

  /** The watch of a target and an event package, when there is one. `target` is as the application gives it. */
  at(target: string, event: TransportEventPackage): Watch | undefined {
    return this.find(event, [target])[0]?.view;
  }

  /** The watches of an event package. */
  all(event: TransportEventPackage): readonly Watch[] {
    return this.records(event).map((record) => record.view);
  }

  /**
   * Adds watches. Targets watched already are kept as they are, and one
   * that was refused for good is asked for again. A target in another
   * domain, or one that is no address, throws and nothing is added; over
   * the cap is refused with a result and nothing is added either.
   */
  async watch(targets: readonly string[], options: WatchOptions): Promise<SubscriptionResult> {
    checkWatchOptions(options);
    if (this.released) {
      return notDone('failed', DESTROYED);
    }
    if (!this.capabilities.subscriptions) {
      return notDone('unsupported', 'This transport cannot watch an event package.');
    }
    const fresh = this.place(targets, options.event);
    if (this.count + fresh.size > this.maxSubscriptions) {
      return notDone('refused', `At most ${this.maxSubscriptions} addresses can be watched at once; ${this.count + fresh.size} were asked for.`);
    }

    const records = [...fresh].map(([address, target]) => this.arm(target, address, options));
    try {
      for (const record of records) {
        this.ask(record);
      }
    } catch (error) {
      for (const record of records) {
        this.standDown(record);
      }
      return notDone('failed', reasonOf(error));
    }
    this.supersede(records);
    return ok();
  }

  /**
   * Places each target in the device's domain, and keeps those not watched
   * or refused for good: by address, with the target as it was given. One
   * that cannot be placed throws, and nothing was added.
   */
  private place(targets: readonly string[], event: TransportEventPackage): Map<string, string> {
    if (!Array.isArray(targets) || targets.length === 0 || targets.some((target) => typeof target !== 'string')) {
      throw new InvalidArgumentError('watch needs the addresses to watch.');
    }
    const own = this.own();
    const fresh = new Map<string, string>();
    for (const target of targets) {
      const { address } = resolveTarget(target, own);
      if (this.isFresh(address, event) && !fresh.has(address)) {
        fresh.set(address, target);
      }
    }
    return fresh;
  }

  /** Lets go of what a target stood for in a domain the device has left. */
  private supersede(records: readonly WatchRecord[]): void {
    for (const { target, address, event } of records) {
      for (const old of this.records(event)) {
        if (old.state === 'refused' && old.target === target && old.address !== address) {
          void this.remove(old);
        }
      }
    }
  }

  /** Removes the watches of the given targets, or of every target of the event package. None is asked for again. */
  async unwatch(event: TransportEventPackage, targets?: readonly string[]): Promise<SubscriptionResult> {
    const records = targets === undefined ? this.records(event) : this.find(event, targets);
    await Promise.all(records.map((record) => this.remove(record)));
    return ok();
  }

  /**
   * Publishes the document for the device's own address, or replaces what
   * was published. Resolves once the platform took it.
   */
  async publish(contentType: string, body: string, expires?: number): Promise<SubscriptionResult> {
    checkDocument(contentType, body);
    return this.inTurn(() => this.publishNow(contentType, body, expires));
  }

  private async publishNow(contentType: string, body: string, expires: number | undefined): Promise<SubscriptionResult> {
    if (this.released) {
      return notDone('failed', DESTROYED);
    }
    const seam = this.transport.subscriptions;
    if (!this.capabilities.publish || !seam) {
      return notDone('unsupported', 'This transport cannot publish a presence document.');
    }

    try {
      if (this.publication) {
        await this.publication.update(body);
      } else {
        this.publication = await seam.publish(
          expires === undefined ? { event: 'presence', contentType, body } : { event: 'presence', contentType, body, expires },
        );
      }
    } catch (error) {
      // A publication the transport let go of (another identity took the
      // device) is not published any more: the next call makes a new one.
      if (error instanceof InvalidStateError) {
        this.publication = undefined;
        this.publishedBody = undefined;
      }
      return notDone('failed', reasonOf(error));
    }
    if (this.released) {
      // The device was destroyed while the platform was answering.
      this.dropPublication();
      return notDone('failed', DESTROYED);
    }
    this.publishedBody = body;
    return ok();
  }

  /** Runs one change of the publication at a time: there is one, and the next change is to the one there is then. */
  private inTurn(change: () => Promise<SubscriptionResult>): Promise<SubscriptionResult> {
    const turn = this.publishing.then(change);
    this.publishing = turn;
    return turn;
  }

  private dropPublication(): void {
    const publication = this.publication;
    this.publication = undefined;
    this.publishedBody = undefined;
    void publication?.close().catch(() => undefined);
  }

  /** Removes what was published. Nothing is published after it, whether the platform took the removal or not. */
  unpublish(): Promise<SubscriptionResult> {
    return this.inTurn(() => this.unpublishNow());
  }

  private async unpublishNow(): Promise<SubscriptionResult> {
    const publication = this.publication;
    this.publication = undefined;
    this.publishedBody = undefined;
    if (!publication) {
      return ok();
    }
    try {
      await publication.close();
    } catch (error) {
      return notDone('failed', reasonOf(error));
    }
    return ok();
  }

  /** The document published, when one is. */
  get published(): string | undefined {
    return this.publishedBody;
  }

  /** Releases every watch and the publication: the device is destroyed. Nothing is asked for again. */
  release(): void {
    if (this.released) {
      return;
    }
    this.released = true;
    for (const record of this.watches.values()) {
      this.forget(record);
    }
    this.watches.clear();
    this.dropPublication();
    if (this.ownsLog) {
      detachLogger(this.log);
    }
  }

  /** Whether a target is not watched, or was refused for good and is to be asked for again. */
  private isFresh(address: string, event: string): boolean {
    const watch = this.watches.get(key(address, event));
    return watch === undefined || watch.state === 'refused';
  }

  /** A record for a target: the one that was refused, made fresh, or a new one. */
  private arm(target: string, address: string, options: WatchOptions): WatchRecord {
    const id = key(address, options.event);
    const existing = this.watches.get(id);
    const record = existing ?? new WatchRecord(target, address, options.event);
    record.wasRefused = existing?.state === 'refused';
    record.state = 'pending';
    record.detail = undefined;
    record.attempts = 0;
    record.options = options;
    this.watches.set(id, record);
    // One refused for good is news again; a new watch is pending from the moment it is asked for.
    if (record.wasRefused) {
      this.announce(record);
    }
    return record;
  }

  /** Asks the transport for a watch, and keeps what it returns. Nothing when the transport has no subscriptions. */
  private ask(record: WatchRecord): TransportSubscription | undefined {
    const seam = this.transport.subscriptions;
    if (!seam || this.released || !record.options) {
      return undefined;
    }
    const { accept, expires } = record.options;
    const request = expires === undefined
      ? { target: record.address, event: record.event, accept }
      : { target: record.address, event: record.event, accept, expires };
    record.subscription = seam.subscribe(request, {
      onNotify: (notification) => this.deliver(record, notification),
      onState: (state, detail) => this.heard(record, state, detail),
    });
    return record.subscription;
  }

  /** Takes back what a failed call added: a new watch goes, a refused one is refused again. */
  private standDown(record: WatchRecord): void {
    void this.forget(record)?.close().catch(() => undefined);
    if (record.wasRefused) {
      record.state = 'refused';
      return;
    }
    this.watches.delete(key(record.address, record.event));
  }

  /** The watches of an event package. */
  private records(event: TransportEventPackage): WatchRecord[] {
    return [...this.watches.values()].filter((watch) => watch.event === event);
  }

  /** The watches of the given targets; a target there is no watch of is none. */
  private find(event: TransportEventPackage, targets: readonly string[]): WatchRecord[] {
    const own = this.own();
    const records: WatchRecord[] = [];
    for (const target of targets) {
      let address: string;
      try {
        address = resolveTarget(target, own).address;
      } catch {
        continue;
      }
      const record = this.watches.get(key(address, event));
      if (record) {
        records.push(record);
      }
    }
    return records;
  }

  /** Takes a watch out, and closes its subscription. */
  private async remove(record: WatchRecord): Promise<void> {
    const subscription = this.forget(record);
    this.watches.delete(key(record.address, record.event));
    await subscription?.close().catch(() => undefined);
  }

  /** Forgets a watch's subscription and its retry: nothing more comes of it. */
  private forget(record: WatchRecord): TransportSubscription | undefined {
    const subscription = record.subscription;
    record.subscription = undefined;
    if (record.retry !== undefined) {
      clearTimeout(record.retry);
      record.retry = undefined;
    }
    record.options = undefined;
    return subscription;
  }

  /** A notification for a surface. One too large, or one it cannot read, changes nothing and is a warning. */
  private deliver(record: WatchRecord, notification: SubscriptionNotification): void {
    if (this.watches.get(key(record.address, record.event)) !== record || !record.options) {
      return;
    }
    if (typeof notification?.body !== 'string') {
      this.warn(record, 'A notification without a body was ignored.');
      return;
    }
    if (notification.body.length > MAX_NOTIFICATION_BODY) {
      this.warn(record, `A notification of ${notification.body.length} characters is over the 64 KB limit and was ignored.`);
      return;
    }
    try {
      record.options.onNotify(notification, record.address);
    } catch (error) {
      this.warn(record, `A notification could not be read and changed nothing: ${reasonOf(error)}`);
    }
  }

  /** What the transport said of a watch. */
  private heard(record: WatchRecord, state: 'pending' | 'active' | 'terminated', detail?: SubscriptionDetail): void {
    if (this.watches.get(key(record.address, record.event)) !== record || !record.options) {
      return;
    }
    if (state === 'terminated') {
      this.ended(record, detail);
    } else {
      record.state = state;
      if (state === 'active') {
        record.attempts = 0;
        this.clearRetry(record);
      }
    }
    this.announce(record);
  }

  /** A watch ended: refused for good, or to be asked for again after the backoff. */
  private ended(record: WatchRecord, detail: SubscriptionDetail | undefined): void {
    record.subscription = undefined;
    record.detail = detail;
    this.clearRetry(record);
    if (isFinalRefusal(detail?.status)) {
      record.state = 'refused';
      this.log.debug(`The platform refused ${record.address} ${record.event} for good: SIP ${detail?.status}`);
      return;
    }

    record.state = 'terminated';
    record.attempts += 1;
    const delay = retryDelayMs(record.attempts, detail?.retryAfter);
    this.log.debug(`The subscription to ${record.address} ${record.event} ended; asking again in ${delay} ms`);
    record.retry = setTimeout(() => this.retry(record), delay);
  }

  /** Asks for an ended watch again, as the backoff said. */
  private retry(record: WatchRecord): void {
    record.retry = undefined;
    if (this.released || this.watches.get(key(record.address, record.event)) !== record || record.state !== 'terminated') {
      return;
    }

    record.state = 'pending';
    let asked: TransportSubscription | undefined;
    try {
      asked = this.ask(record);
    } catch (error) {
      if (error instanceof InvalidArgumentError) {
        // The device is in another domain now: asking again cannot help.
        record.state = 'refused';
        record.detail = { reason: 'target' };
        this.announce(record);
        return;
      }
      this.log.debug(`The subscription to ${record.address} ${record.event} could not be asked for: ${reasonOf(error)}`);
    }
    if (asked) {
      this.announce(record);
      return;
    }

    record.state = 'terminated';
    record.attempts += 1;
    record.retry = setTimeout(() => this.retry(record), retryDelayMs(record.attempts));
  }

  /** Tells the surface of a watch the state it is in now. */
  private announce(record: WatchRecord): void {
    try {
      record.options?.onState?.(record.state, record.detail, record.address);
    } catch (error) {
      this.warn(record, `A state handler failed and was left alone: ${reasonOf(error)}`);
    }
  }

  private clearRetry(record: WatchRecord): void {
    if (record.retry !== undefined) {
      clearTimeout(record.retry);
      record.retry = undefined;
    }
  }

  private warn(record: WatchRecord, message: string): void {
    this.log.warn(`${message} (${record.address} ${record.event})`);
  }
}
