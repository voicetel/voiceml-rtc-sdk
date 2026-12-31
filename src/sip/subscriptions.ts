// Subscriptions and the publication on the SIP transport.
//
// The dialogs are sip.js's: a SUBSCRIBE dialog its core makes from the first
// NOTIFY and refreshes by itself, and a PUBLISH request carrying the entity
// tag the platform grants. This sits on that core layer, the one sip.js's
// Subscriber and Publisher wrap, because the answers those two keep to
// themselves are needed here: the status of a refused SUBSCRIBE, the reason
// of a terminating NOTIFY, and a `terminated` that is final for the object,
// so that the subscription manager decides every retry.
//
// A dialog belongs to the connection it was made on. A socket that is
// replaced, a token that is updated and a page that is cached each end
// them here without a word to the caller, and they are made again when
// there is a connection to make them on.

import type { Core, UserAgent } from 'sip.js' with { 'resolution-mode': 'import' };
import { ErrorCode, InvalidArgumentError, InvalidStateError, asVoiceMLError, voiceMLError } from '../errors.js';
import type { VoiceMLError } from '../errors.js';
import type { Logger } from '../logger.js';
import { isFinalRefusal, retryDelayMs } from '../subscriptions/backoff.js';
import { isEventPackage, resolveTarget, splitAddress } from '../subscriptions/target.js';
import type {
  TransportEventPackage,
  TransportPublication,
  TransportPublishRequest,
  TransportSubscribeRequest,
  TransportSubscription,
  TransportSubscriptionHandlers,
  TransportSubscriptions,
} from '../transport.js';
import { mapSipResponseError } from './auth.js';

type SipModule = typeof import('sip.js', { with: { 'resolution-mode': 'import' } });

/** The sip.js module and the user agent a request goes out on. */
export interface SipAgent {
  readonly sip: SipModule;
  readonly ua: UserAgent;
}

/** What the SIP transport gives its subscriptions, read when needed: each can change under them. */
export interface SipSubscriptionsContext {
  /** The agent with a connection, once there is one. */
  agent(): SipAgent | undefined;
  /** Opens the connection when there is none, and waits for the registration on it where one is wanted. */
  connect(): Promise<void>;
  /** The device's own address, `sip:user@domain`, when the token names one. */
  ownAddress(): string | undefined;
  /** The name that stands for the device's domain, also when the platform calls it otherwise. */
  ownDomain(): string;
  /** The log of the transport's subscriptions. */
  log(): Logger;
  /** The page is in the back/forward cache: nothing is sent until it is shown. */
  suspended(): boolean;
  destroyed(): boolean;
}

const DEFAULT_SUBSCRIBE_EXPIRES = 3600;
const DEFAULT_PUBLISH_EXPIRES = 3600;
/** The longest lifetime asked for, in seconds: one a timer takes no more than. */
const MAX_EXPIRES = 2_147_483;
/** How long an un-subscribe, or the removal of a publication, is waited for before it is let go anyway. */
const RELEASE_DEADLINE_MS = 1_500;
/** How long a PUBLISH is waited for before its caller is told the platform did not say. */
const PUBLISH_ANSWER_TIMEOUT_MS = 10_000;
/** How many times in a row a refresh or re-publish is tried again: over a quarter of an hour, with the back-off. */
const MAX_PUBLICATION_RETRIES = 10;
/** A document published is kept no larger than a notification is: 64 KB. */
const MAX_PUBLISH_BODY = 64 * 1024;
/** The methods sip.js 0.21.2 allows, as its Subscriber sends them on a SUBSCRIBE. */
const ALLOWED_METHODS = 'ACK,BYE,CANCEL,INFO,INVITE,MESSAGE,NOTIFY,OPTIONS,PRACK,REFER,REGISTER,SUBSCRIBE';
/** A content type as a header carries it, with nothing that would end the header early. */
const CONTENT_TYPE = /^[A-Za-z0-9!#$&^_.+-]+\/[A-Za-z0-9!#$&^_.+-]+(?: *; *[A-Za-z0-9!#$&^_.+-]+=[A-Za-z0-9!#$&^_.+-]+)*$/;

/** A content type as a header carries it, or an argument error. */
function contentTypeOf(value: unknown, what: string): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 128 || !CONTENT_TYPE.test(value)) {
    throw new InvalidArgumentError(`${what} is not a content type a SIP header can carry: ${String(value)}`);
  }
  return value;
}

/** A lifetime in seconds as asked for: undefined when none was, an argument error when it is not one. */
function lifetimeOf(value: unknown): number | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > MAX_EXPIRES) {
    throw new InvalidArgumentError(`A lifetime must be a whole number of seconds from 1 to ${MAX_EXPIRES}: ${String(value)}`);
  }
  return value;
}

/** The status a response carries, as a refusal when it carries none. */
function statusOf(answer: Core.IncomingResponse["message"]): number {
  return answer.statusCode ?? 500;
}

/** The whole number a header names, when it names a positive one. */
function integerOf(value: unknown): number | undefined {
  const number = Number.parseInt(typeof value === 'string' ? value : '', 10);
  return Number.isInteger(number) && number > 0 ? number : undefined;
}

/** The seconds a `Retry-After` header or a `retry-after` parameter asks for, when it asks for any. */
function secondsOf(value: unknown): number | undefined {
  const seconds = integerOf(value);
  return seconds === undefined ? undefined : Math.min(seconds, MAX_EXPIRES);
}

/** What ends a subscription, as its handler is told. */
type EndDetail = { reason?: string; status?: number; retryAfter?: number };

/** What a NOTIFY's `Subscription-State` says. */
interface SubscriptionStateHeader {
  state?: string | undefined;
  reason?: string | undefined;
  expires?: number | undefined;
  retry_after?: string | number | undefined;
  params?: Record<string, string | undefined> | undefined;
}

function stateOf(message: { parseHeader(name: string): unknown }): SubscriptionStateHeader | undefined {
  const parsed = message.parseHeader('Subscription-State') as SubscriptionStateHeader | undefined;
  return parsed && typeof parsed === 'object' ? parsed : undefined;
}

function detailOf(state: SubscriptionStateHeader | undefined): EndDetail | undefined {
  const detail: EndDetail = {};
  if (state?.reason !== undefined) {
    detail.reason = state.reason;
  }
  const retryAfter = secondsOf(state?.retry_after ?? state?.params?.['retry-after']);
  if (retryAfter !== undefined) {
    detail.retryAfter = retryAfter;
  }
  return Object.keys(detail).length === 0 ? undefined : detail;
}

/** Calls a handler of the surface: one that throws is logged and left alone, never raised into sip.js. */
function guarded(log: Logger, call: () => void): void {
  try {
    call();
  } catch (error) {
    log.debug(`A subscription handler threw and was left alone: ${asVoiceMLError(error).message}`);
  }
}

type SubscriptionPhase = 'waiting' | 'subscribing' | 'established' | 'closed';
type PublicationPhase = 'idle' | 'publishing' | 'published' | 'closed';
type PublicationBackground = 'refresh' | 'restore';

/** Waits for the work, but no longer than given. */
async function within(ms: number, work: Promise<void>): Promise<void> {
  let deadline: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([work, new Promise<void>((resolve) => {
    deadline = setTimeout(resolve, ms);
  })]);
  clearTimeout(deadline);
}

/** Checks a publication asked for, or throws for what cannot be published. */
function checkPublishRequest(request: TransportPublishRequest): { contentType: string; expires: number } {
  if (!request || request.event !== 'presence') {
    throw new InvalidArgumentError('Only the presence event package is published.');
  }
  const contentType = contentTypeOf(request.contentType, 'The content type of a publication');
  if (typeof request.body !== 'string' || request.body === '') {
    throw new InvalidArgumentError('A publication needs a document.');
  }
  if (request.body.length > MAX_PUBLISH_BODY) {
    throw new InvalidArgumentError(`A document published is at most ${MAX_PUBLISH_BODY} characters; ${request.body.length} were given.`);
  }
  return { contentType, expires: lifetimeOf(request.expires) ?? DEFAULT_PUBLISH_EXPIRES };
}

/** A PUBLISH under way: what it sends, and who waits for its answer. */
interface Exchange {
  readonly publication: SipPublication;
  readonly agent: SipAgent;
  /** The document, for an initial request or a change; undefined for a refresh or a removal. */
  body: string | undefined;
  /** 0 removes the publication. */
  expires: number;
  /** Whether a 412 may still be answered with a fresh publication, and a 423 by a longer lifetime. */
  retries: boolean;
  /** Whether this request is a background refresh or re-publish that may be tried again. */
  background: PublicationBackground | undefined;
  resolve: () => void;
  reject: (error: unknown) => void;
  timer: ReturnType<typeof setTimeout> | undefined;
  request: Core.OutgoingPublishRequest | undefined;
  /** The entity tag it was sent with. */
  quoted?: string | undefined;
  /** Its caller is no longer waiting. An answer may still come, and then names the entity tag the platform has. */
  late?: boolean;
}

/** A subscription on its way: a request under way, or a dialog. */
class SipSubscription {
  phase: SubscriptionPhase = 'waiting';
  /** A connection is waited for to send it. */
  starting = false;
  agent: SipAgent | undefined = undefined;
  request: Core.OutgoingSubscribeRequest | undefined = undefined;
  dialog: Core.Subscription | undefined = undefined;
  /** The lifetime a 423 asked for, when the first request was too brief. */
  minimum: number | undefined = undefined;

  constructor(
    /** The address subscribed to. The domain in it gets its name when the request is sent. */
    public target: string,
    /** The domain it was asked for in, by its lasting name. */
    readonly domain: string,
    readonly event: TransportEventPackage,
    readonly accept: readonly string[],
    readonly expires: number,
    readonly handlers: TransportSubscriptionHandlers,
  ) {}
}

/** A publication: the entity tag the platform granted, and the document it holds. */
class SipPublication {
  phase: PublicationPhase = 'idle';
  agent: SipAgent | undefined = undefined;
  /** The entity tag of the publication at the platform, once it granted one. */
  etag: string | undefined = undefined;
  /** The lifetime the platform granted, in seconds, once it granted one. */
  granted: number | undefined = undefined;
  /** Whether it waits to be published again. */
  restoring = false;
  /** Whether the platform was asked to remove it. That is asked once. */
  removed = false;
  /** The document published, for the next change and the next attempt. */
  body: string | undefined = undefined;
  /** The request under way, when there is one. */
  pending: Exchange | undefined = undefined;
  timer: ReturnType<typeof setTimeout> | undefined = undefined;
  /** Resolves once the request that was under way when the publication was closed is answered. */
  answer: Promise<void> | undefined = undefined;
  answered: (() => void) | undefined = undefined;
  /** The address it was last published for. */
  address: string | undefined = undefined;
  /** The refreshes and re-publishes in a row that were tried again. */
  retryAttempts = 0;
  /** It was given up: the platform has let it expire, or will. The next one taken brings it back. */
  lost = false;
  /** Every request after the first is sent in turn: each quotes the entity tag the last answer granted. */
  queue: Promise<unknown> = Promise.resolve();

  constructor(readonly contentType: string, readonly expires: number) {}
}

/**
 * The subscriptions and the publication the SIP transport holds. Implements
 * the transport seam; the transport itself tells it when the connection,
 * the token or the agent changes.
 */
export class SipSubscriptions implements TransportSubscriptions {
  private readonly subscriptions = new Set<SipSubscription>();
  private readonly publications = new Set<SipPublication>();
  /** The last messages of what was let go, by the agent they are to go on. */
  private readonly retiring = new Map<UserAgent, Array<() => Promise<void>>>();
  /** The agents whose last messages wait for the answer to a PUBLISH before they can go. */
  private readonly unanswered = new WeakSet<UserAgent>();
  /** destroy() was called: nothing more is said to a caller, and nothing new is sent. */
  private ending = false;

  constructor(private readonly context: SipSubscriptionsContext) {}

  /** Whether anything held needs the connection: a subscription alive, or a publication at the platform. */
  get live(): boolean {
    if (this.ending) {
      return false;
    }
    for (const each of this.subscriptions) {
      if (each.phase !== 'closed') {
        return true;
      }
    }
    for (const each of this.publications) {
      if (each.phase === 'published' || each.phase === 'publishing') {
        return true;
      }
    }
    return false;
  }

  get domain(): string {
    return this.context.ownDomain();
  }

  async ready(): Promise<void> {
    if (!this.ending) {
      await this.context.connect();
    }
    if (this.ending) {
      throw new InvalidStateError('Transport has been destroyed.');
    }
  }

  subscribe(request: TransportSubscribeRequest, handlers: TransportSubscriptionHandlers): TransportSubscription {
    if (!request || !isEventPackage(request.event)) {
      throw new InvalidArgumentError('A subscription needs an event package: dialog, message-summary or presence.');
    }
    if (!Array.isArray(request.accept)) {
      throw new InvalidArgumentError('A subscription needs the content types its notifications are read as.');
    }
    const accept = request.accept.map((type) => contentTypeOf(type, 'An accepted content type'));
    const expires = lifetimeOf(request.expires) ?? DEFAULT_SUBSCRIBE_EXPIRES;
    if (!handlers || typeof handlers.onNotify !== 'function' || typeof handlers.onState !== 'function') {
      throw new InvalidArgumentError('A subscription needs its notification and state handlers.');
    }
    if (this.ending) {
      throw new InvalidStateError('Transport has been destroyed.');
    }

    const { event } = request;
    const { domain } = this;
    const target = resolveTarget(request.target, this.context.ownAddress(), domain).address;
    const entry = new SipSubscription(target, domain, event, accept, expires, handlers);
    this.subscriptions.add(entry);
    void this.start(entry);
    return Object.freeze({ target, event, close: () => this.close(entry) });
  }

  /** Waits for a connection, and the registration where one is wanted, then sends the SUBSCRIBE. One waiting for its connection is left to it. */
  private async start(entry: SipSubscription): Promise<void> {
    if (entry.phase !== 'waiting' || entry.starting) {
      return;
    }
    entry.starting = true;
    try {
      await this.context.connect();
    } catch (error) {
      entry.starting = false;
      // A cached page sends nothing until it is shown: the connection's return starts this then.
      if (entry.phase !== 'waiting' || this.heldForACachedPage()) {
        return;
      }
      this.context.log().debug(`No connection for the subscription to ${entry.target}: ${asVoiceMLError(error).message}`);
      this.end(entry, { reason: 'connection' });
      return;
    }

    entry.starting = false;
    const agent = this.context.agent();
    if (entry.phase !== 'waiting' || this.ending) {
      return;
    }
    if (!agent) {
      this.end(entry, { reason: 'connection' });
      return;
    }
    this.send(entry, agent);
  }

  private heldForACachedPage(): boolean {
    return !this.context.destroyed() && this.context.suspended();
  }

  /** Sends an initial SUBSCRIBE on the agent. */
  private send(entry: SipSubscription, agent: SipAgent): void {
    // It may have waited for the registration, whose answer names the domain.
    const own = splitAddress(this.context.ownAddress());
    const user = splitAddress(entry.target)?.user;
    const target = own && entry.domain === this.domain ? `sip:${user}@${own.domain}` : undefined;
    const uri = target === undefined ? undefined : agent.sip.UserAgent.makeURI(target);
    // The platform takes a watcher by the address it knows the device by, as sendText() has it.
    const from = own && agent.sip.UserAgent.makeURI(`sip:${own.user}@${own.domain}`);
    if (target === undefined || !uri || !from) {
      this.end(entry, { reason: 'target' });
      return;
    }

    entry.target = target;
    entry.agent = agent;
    entry.phase = 'subscribing';
    const core = agent.ua.userAgentCore;
    const message = core.makeOutgoingRequestMessage('SUBSCRIBE', uri, from, uri, {}, this.requestHeaders(entry, agent));
    entry.request = core.subscribe(message, {
      onNotify: ({ request, subscription }) => this.established(entry, request, subscription),
      onNotifyTimeout: () => this.refused(entry, { reason: 'timeout' }),
      onRedirect: ({ message: answer }) => this.refused(entry, { status: statusOf(answer) }),
      onReject: ({ message: answer }) => this.rejected(entry, answer),
    });
  }

  /** What sip.js's own subscriber sends on a SUBSCRIBE, and the content types accepted. */
  private requestHeaders(entry: SipSubscription, agent: SipAgent): string[] {
    return [
      `Accept: ${entry.accept.join(', ')}`,
      `Event: ${entry.event}`,
      `Expires: ${entry.minimum ?? entry.expires}`,
      `Allow: ${ALLOWED_METHODS}`,
      `Contact: ${agent.ua.userAgentCore.configuration.contact}`,
    ];
  }

  /** The first NOTIFY: it makes the dialog, unless it ends the subscription as it makes it. */
  private established(entry: SipSubscription, request: Core.IncomingNotifyRequest, subscription: Core.Subscription | undefined): void {
    if (entry.phase !== 'subscribing') {
      this.accept(request);
      return;
    }
    entry.request = undefined;
    if (!subscription) {
      this.notified(entry, request, false);
      return;
    }

    entry.dialog = subscription;
    entry.phase = 'established';
    subscription.delegate = {
      onNotify: (incoming) => this.notified(entry, incoming, false),
      onRefresh: (outgoing) => this.refreshing(entry, outgoing),
      onTerminated: () => this.terminated(entry),
    };
    // sip.js then refreshes the dialog by itself, at nine tenths of the
    // lifetime it granted, handing each refresh over as it is sent.
    subscription.autoRefresh = true;
    this.notified(entry, request, true);
  }

  /** A NOTIFY on its way to the handler: answered, its state told, and its document handed over. */
  private notified(entry: SipSubscription, request: Core.IncomingNotifyRequest, initial: boolean): void {
    const state = stateOf(request.message);
    this.accept(request);
    if (state?.state === 'terminated') {
      if (entry.phase === 'subscribing' || entry.phase === 'established') {
        this.deliver(entry, request, initial);
        this.end(entry, detailOf(state) ?? {});
      }
      return;
    }
    if (entry.phase !== 'subscribing' && entry.phase !== 'established') {
      return;
    }
    this.tell(entry, state?.state === 'pending' ? 'pending' : 'active');
    this.deliver(entry, request, initial);
  }

  private deliver(entry: SipSubscription, request: Core.IncomingNotifyRequest, initial: boolean): void {
    const contentType = request.message.getHeader('Content-Type');
    const { body } = request.message;
    // Without a document there is only the state, except of a presentity: that
    // nobody publishes for it any longer. A subscription that ends says so itself.
    const over = stateOf(request.message)?.state === 'terminated';
    if (contentType === undefined && !body && (entry.event !== 'presence' || over)) {
      return;
    }
    const document = { body: body ?? '', contentType: contentType ?? '' };
    guarded(this.context.log(), () => entry.handlers.onNotify(initial ? { ...document, initial } : document));
  }

  private tell(entry: SipSubscription, state: 'pending' | 'active'): void {
    guarded(this.context.log(), () => entry.handlers.onState(state));
  }

  /** Answers a NOTIFY, whatever state its transaction is in by now. */
  private accept(request: Core.IncomingNotifyRequest): void {
    try {
      request.accept();
    } catch {
      // Answered already, or the connection that would carry the answer is gone.
    }
  }

  /** The initial SUBSCRIBE was refused. Too brief is asked for again, once, with the lifetime the platform named. */
  private rejected(entry: SipSubscription, message: Core.IncomingResponse["message"]): void {
    if (entry.phase !== 'subscribing') {
      return;
    }
    const status = statusOf(message);
    const { agent } = entry;
    const minimum = status === 423 && entry.minimum === undefined ? integerOf(message.getHeader('Min-Expires')) : undefined;
    if (agent && minimum !== undefined && minimum > entry.expires && minimum <= MAX_EXPIRES) {
      this.context.log().debug(`The subscription to ${entry.target} was too brief; asking for ${minimum} s`);
      this.drop(entry);
      entry.minimum = minimum;
      this.send(entry, agent);
      return;
    }
    const retryAfter = secondsOf(message.getHeader('Retry-After'));
    this.refused(entry, retryAfter === undefined ? { status } : { status, retryAfter });
  }

  private refused(entry: SipSubscription, detail: EndDetail): void {
    if (entry.phase !== 'subscribing') {
      return;
    }
    this.end(entry, { reason: 'refused', ...detail });
  }

  /** A refresh sip.js sent by itself: its refusal is heard here. */
  private refreshing(entry: SipSubscription, request: Core.OutgoingSubscribeRequest): void {
    if (entry.phase !== 'established') {
      return;
    }
    request.delegate = {
      onReject: ({ message }) => this.refreshRefused(entry, message.statusCode),
      onRedirect: ({ message }) => this.refreshRefused(entry, message.statusCode),
    };
  }

  private refreshRefused(entry: SipSubscription, status: number | undefined): void {
    if (entry.phase === 'established') {
      this.end(entry, status === undefined ? { reason: 'refused' } : { reason: 'refused', status });
    }
  }

  /**
   * sip.js ended the dialog: a refresh got no NOTIFY in time, or was
   * refused with a status it ends a subscription on. In the latter case
   * the status follows this call at once, so the end is left to the turn
   * after for the status to be told with it.
   */
  private terminated(entry: SipSubscription): void {
    if (entry.phase !== 'established') {
      return;
    }
    queueMicrotask(() => {
      if (entry.phase === 'established') {
        this.end(entry, { reason: 'timeout' });
      }
    });
  }

  /** Ends a subscription for good: `terminated` is its last word to the handler. */
  private end(entry: SipSubscription, detail: EndDetail): void {
    const { dialog, agent } = entry;
    if (!this.detach(entry)) {
      return;
    }
    if (dialog && agent) {
      dialog.dispose();
    }
    if (this.ending) {
      return;
    }
    this.context.log().debug(`The subscription to ${entry.target} ${entry.event} ended: ${JSON.stringify(detail)}`);
    guarded(this.context.log(), () => entry.handlers.onState('terminated', detail));
  }

  /** Stops a subscription: its request is dropped, its handler hears nothing more. Whether it was going on. */
  private detach(entry: SipSubscription): boolean {
    if (entry.phase === 'closed') {
      return false;
    }
    entry.request?.dispose();
    entry.request = undefined;
    entry.dialog = undefined;
    entry.agent = undefined;
    entry.phase = 'closed';
    this.subscriptions.delete(entry);
    return true;
  }

  /** Drops the request or the dialog a subscription was on, and leaves it to be sent again. */
  private drop(entry: SipSubscription): void {
    entry.request?.dispose();
    const { dialog } = entry;
    if (dialog) {
      dialog.delegate = undefined;
      dialog.dispose();
    }
    entry.request = undefined;
    entry.dialog = undefined;
    entry.agent = undefined;
    entry.phase = 'waiting';
  }

  /** Ends a subscription at the application's word, and unsubscribes where the platform can be told. */
  private async close(entry: SipSubscription): Promise<void> {
    const { dialog, agent } = entry;
    this.detach(entry);
    if (!dialog) {
      return;
    }
    dialog.delegate = undefined;
    if (agent?.ua.isConnected()) {
      await this.unsubscribe(dialog);
    } else {
      dialog.dispose();
    }
  }

  /** Unsubscribes a dialog, and lets it go when the platform answered or kept silent long enough. */
  private unsubscribe(dialog: Core.Subscription): Promise<void> {
    return new Promise<void>((resolve) => {
      let done = false;
      const finish = (): void => {
        if (done) {
          return;
        }
        done = true;
        clearTimeout(timer);
        dialog.delegate = undefined;
        dialog.dispose();
        resolve();
      };
      const timer = setTimeout(finish, RELEASE_DEADLINE_MS);
      dialog.delegate = { onNotify: (request) => this.accept(request), onTerminated: finish };
      try {
        dialog.unsubscribe().delegate = { onAccept: finish, onReject: finish, onRedirect: finish };
      } catch {
        finish();
      }
    });
  }

  // --- what the transport tells of the connection, the token and the agent ---

  /** The connection is gone: every dialog is dead with it. Nothing is said; each is made again when it is back. */
  socketLost(): void {
    for (const entry of this.subscriptions) {
      if (entry.phase === 'established' || entry.phase === 'subscribing') {
        this.context.log().debug(`The subscription to ${entry.target} lost its connection`);
        this.drop(entry);
      }
    }
    for (const publication of this.publications) {
      this.connectionLost(publication);
    }
  }

  /** The connection is back: what was made on the old one is made again on this. */
  socketRestored(): void {
    for (const entry of [...this.subscriptions]) {
      void this.start(entry);
    }
    for (const publication of [...this.publications]) {
      if (publication.phase === 'published' && publication.body !== undefined) {
        publication.retryAttempts = 0;
        void this.publishAgain(publication);
      }
    }
  }

  /** Another token is in use: each dialog is made again, so the platform challenges it with the token now in force. */
  tokenChanged(): void {
    for (const entry of [...this.subscriptions]) {
      const { dialog, agent } = entry;
      if (entry.phase !== 'established' && entry.phase !== 'subscribing') {
        continue;
      }
      this.drop(entry);
      if (dialog && agent?.ua.isConnected()) {
        void this.unsubscribe(dialog);
      }
      void this.start(entry);
    }
    for (const publication of [...this.publications]) {
      if (publication.phase === 'published' && publication.body !== undefined) {
        publication.retryAttempts = 0;
        void this.publishAgain(publication);
      }
    }
  }

  /** The agent is given up for another identity: what was made on it ends, and its last messages go before it is stopped. */
  agentRetired(ua: UserAgent): void {
    for (const entry of [...this.subscriptions]) {
      if (entry.agent?.ua !== ua) {
        continue;
      }
      const { dialog } = entry;
      this.end(entry, { reason: 'identity' });
      if (dialog) {
        this.retire(ua, () => this.unsubscribe(dialog));
      }
    }
    for (const publication of [...this.publications]) {
      if (publication.agent !== undefined && publication.agent.ua === ua && publication.phase !== 'closed') {
        this.retirePublication(ua, publication);
      }
    }
  }

  /** The transport is destroyed: nothing more is said or sent, and what the platform holds is still to be let go. */
  closing(): void {
    this.ending = true;
    for (const entry of [...this.subscriptions]) {
      const { dialog, agent } = entry;
      this.detach(entry);
      if (dialog && agent) {
        // Its dialog is kept whole for the un-subscribe, and hears nothing more from here.
        dialog.delegate = undefined;
        this.retire(agent.ua, () => this.unsubscribe(dialog));
      }
    }
    for (const publication of [...this.publications]) {
      if (publication.phase !== 'closed') {
        this.retirePublication(publication.agent?.ua, publication);
      }
    }
  }

  /** Sends the last messages let go on an agent, while it still has a connection. forget() takes them off. */
  async release(ua: UserAgent): Promise<void> {
    const tasks = this.retiring.get(ua) ?? [];
    if (tasks.length === 0 || !ua.isConnected()) {
      return;
    }
    await Promise.all(tasks.map(async (task) => {
      await task().catch(() => undefined);
    }));
  }

  /**
   * What the registration is kept for, given the release under way: the
   * platform takes the removal of a publication from a registered device
   * only. Undefined when every last message is sent already.
   */
  beforeUnregister(ua: UserAgent, released: Promise<void>): Promise<void> | undefined {
    return this.unanswered.has(ua) ? within(RELEASE_DEADLINE_MS / 2, released) : undefined;
  }

  /** Whether last messages are waiting to go on an agent before it is stopped. */
  pendingRelease(ua: UserAgent): boolean {
    return this.retiring.has(ua);
  }

  /** Forgets an agent and its last messages: it is stopped, and they cannot go. */
  forget(ua: UserAgent): void {
    this.retiring.delete(ua);
  }

  private retire(ua: UserAgent, task: () => Promise<void>): void {
    const tasks = this.retiring.get(ua);
    if (tasks) {
      tasks.push(task);
    } else {
      this.retiring.set(ua, [task]);
    }
  }

  /** Lets a publication go, keeping its removal for the agent's last messages when the platform holds it. */
  private retirePublication(ua: UserAgent | undefined, publication: SipPublication): void {
    this.halt(publication);
    if (ua && publication.answer) {
      this.unanswered.add(ua);
    }
    if (ua && (publication.etag || publication.answer)) {
      this.retire(ua, () => this.closePublication(publication));
    }
  }

  // --- the publication ---

  async publish(request: TransportPublishRequest): Promise<TransportPublication> {
    const { contentType, expires } = checkPublishRequest(request);
    await this.ready();
    const agent = this.context.agent();
    if (!agent) {
      throw voiceMLError(ErrorCode.SignalingConnectionClosed, 'There is no connection to publish on.');
    }

    const publication = new SipPublication(contentType, expires);
    publication.agent = agent;
    publication.phase = 'publishing';
    this.publications.add(publication);
    try {
      await this.exchange(publication, agent, request.body, expires, true);
    } catch (error) {
      // Should the platform have taken it all the same, the late answer has it removed.
      publication.phase = 'closed';
      this.publications.delete(publication);
      throw asVoiceMLError(error, ErrorCode.SignalingConnectionError);
    }
    return Object.freeze({
      get live(): boolean {
        return !publication.lost;
      },
      update: (body: string) => this.update(publication, body),
      close: () => this.closePublication(publication),
    });
  }

  /** One PUBLISH on its way. Resolves once the platform took it; rejects with the status when it did not. */
  private exchange(publication: SipPublication, agent: SipAgent, body: string | undefined, expires: number, retries: boolean, background?: PublicationBackground): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      this.sendPublish({ publication, agent, body, expires, retries, background, resolve, reject, timer: undefined, request: undefined });
    });
  }

  private sendPublish(x: Exchange): void {
    const { publication, agent } = x;
    const core = agent.ua.userAgentCore;
    // The removal goes to the address published for: another user may have the device by now.
    if (publication.phase !== 'closed') {
      publication.address = this.context.ownAddress();
    }
    const uri = agent.sip.UserAgent.makeURI(publication.address ?? '');
    if (!uri) {
      x.reject(new InvalidStateError('The device has no address to publish for.'));
      return;
    }

    const extraHeaders = ['Event: presence', `Expires: ${x.expires}`];
    if (publication.etag !== undefined) {
      extraHeaders.push(`SIP-If-Match: ${publication.etag}`);
    }
    const body = x.body === undefined
      ? undefined
      : { contentDisposition: 'render', contentType: publication.contentType, content: x.body };
    const message = core.makeOutgoingRequestMessage('PUBLISH', uri, uri, uri, {}, extraHeaders, body);
    x.quoted = publication.etag;
    x.timer = setTimeout(() => {
      this.giveUpWaiting(x);
      this.failed(x, voiceMLError(ErrorCode.SignalingConnectionError, 'The platform did not say whether it took the document.'));
    }, PUBLISH_ANSWER_TIMEOUT_MS);
    publication.pending = x;
    x.request = core.publish(message, {
      onAccept: ({ message: answer }) => this.publishAnswer(x, answer),
      onRedirect: ({ message: answer }) => this.publishAnswer(x, answer),
      onReject: ({ message: answer }) => this.publishAnswer(x, answer),
    });
  }

  /** Settles an exchange whose answer cannot come. */
  private settle(x: Exchange, error: VoiceMLError): void {
    this.giveUpWaiting(x);
    x.request?.dispose();
    x.request = undefined;
    x.reject(error);
  }

  /** Nobody waits for the exchange any more. Its answer, should it come, goes to lateAnswer(). */
  private giveUpWaiting(x: Exchange): void {
    clearTimeout(x.timer);
    x.timer = undefined;
    x.late = true;
    if (x.publication.pending === x) {
      x.publication.pending = undefined;
    }
  }

  /** An exchange that failed: one of the background is tried again where it may be, and any other rejects. */
  private failed(x: Exchange, error: VoiceMLError, status?: number): void {
    if (x.background && this.retryPublication(x.publication, x.background, status)) {
      x.resolve();
    } else {
      x.reject(error);
    }
  }

  /**
   * An answer nobody waited for. The platform may hold the publication under
   * the entity tag it names, which the next request has to quote. One closed
   * meanwhile is removed: by the closing that waits for this, or here.
   */
  private lateAnswer(x: Exchange, answer: Core.IncomingResponse["message"]): void {
    const { publication } = x;
    const status = statusOf(answer);
    const etag = status >= 200 && status < 300 && x.expires !== 0 ? answer.getHeader('SIP-ETag') : undefined;
    if (etag && publication.etag === x.quoted) {
      publication.etag = etag;
    }
    if (publication.answered) {
      publication.answered();
    } else if (etag && publication.phase === 'closed') {
      void this.remove(publication, x.agent);
    }
  }

  /** The platform's answer to a PUBLISH. */
  private publishAnswer(x: Exchange, answer: Core.IncomingResponse["message"]): void {
    if (x.late) {
      this.lateAnswer(x, answer);
      return;
    }
    const { publication } = x;
    clearTimeout(x.timer);
    x.timer = undefined;
    x.request = undefined;
    if (publication.pending === x) {
      publication.pending = undefined;
    }

    const status = statusOf(answer);
    if (status < 200 || status >= 300) {
      if (!this.recover(x, answer, status)) {
        this.failed(x, mapSipResponseError(status, answer.reasonPhrase), status);
      }
      return;
    }
    if (x.expires === 0) {
      // The removal was taken: the publication is gone at the platform.
      publication.etag = undefined;
      publication.granted = undefined;
      publication.body = undefined;
      x.resolve();
      return;
    }
    this.publicationTaken(x, answer);
  }

  /** The platform took a document or a refresh: its entity tag and the lifetime it granted are kept. */
  private publicationTaken(x: Exchange, answer: Core.IncomingResponse["message"]): void {
    const { publication } = x;
    const etag = answer.getHeader('SIP-ETag');
    if (!etag) {
      publication.lost = x.background !== undefined;
      x.reject(voiceMLError(ErrorCode.SignalingConnectionError, 'The platform took the document without naming its entity tag.'));
      return;
    }
    const granted = integerOf(answer.getHeader('Expires'));
    publication.etag = etag;
    publication.granted = granted !== undefined && granted <= x.expires ? granted : x.expires;
    if (x.body !== undefined) {
      publication.body = x.body;
    }
    publication.phase = 'published';
    publication.agent = x.agent;
    publication.retryAttempts = 0;
    publication.lost = false;
    this.scheduleRefresh(publication);
    x.resolve();
  }

  /** A 412 is answered once with a fresh publication, and a 423 once with the lifetime the platform named. */
  private recover(x: Exchange, answer: Core.IncomingResponseMessage, status: number): boolean {
    if (!x.retries || x.expires === 0) {
      return false;
    }
    if (status === 412) {
      return this.publishAfresh(x);
    }
    if (status === 423) {
      const minimum = integerOf(answer.getHeader('Min-Expires'));
      if (minimum === undefined || minimum <= x.expires || minimum > MAX_EXPIRES) {
        return false;
      }
      x.expires = minimum;
      x.retries = false;
      this.sendPublish(x);
      return true;
    }
    return false;
  }

  /** The platform does not know the entity tag: the publication expired there, and is made afresh, once. */
  private publishAfresh(x: Exchange): boolean {
    const { publication } = x;
    const body = x.body ?? publication.body;
    if (publication.etag === undefined || body === undefined) {
      return false;
    }
    this.context.log().debug('The platform no longer knows the publication; publishing it afresh');
    // A late answer may have named another since: that one is the publication then.
    if (publication.etag === x.quoted) {
      publication.etag = undefined;
    }
    x.body = body;
    x.retries = false;
    this.sendPublish(x);
    return true;
  }

  /** Refreshes the publication before it expires, as sip.js's publisher does, at nine tenths of its lifetime. */
  private scheduleRefresh(publication: SipPublication): void {
    clearTimeout(publication.timer);
    publication.timer = setTimeout(() => {
      publication.timer = undefined;
      void this.refresh(publication);
    }, (publication.granted ?? publication.expires) * 900);
  }

  /**
   * Has a failed refresh or re-publish tried again, and says whether it will
   * be. Without a connection it is not: the publication is made again when
   * there is one. After a final refusal, or too many, it is given up.
   */
  private retryPublication(publication: SipPublication, background: PublicationBackground, status?: number): boolean {
    if (publication.phase !== 'published' || this.ending || this.context.destroyed() || this.context.suspended()) {
      return false;
    }
    const agent = this.context.agent();
    if (!agent?.ua.isConnected()) {
      return false;
    }
    if (isFinalRefusal(status) || publication.retryAttempts >= MAX_PUBLICATION_RETRIES) {
      publication.lost = true;
      return false;
    }
    publication.agent = agent;
    publication.retryAttempts += 1;
    clearTimeout(publication.timer);
    publication.timer = setTimeout(() => {
      publication.timer = undefined;
      if (publication.phase !== 'published') {
        return;
      }
      if (background === 'refresh') {
        void this.refresh(publication);
      } else {
        void this.publishAgain(publication);
      }
    }, retryDelayMs(publication.retryAttempts));
    return true;
  }

  private async refresh(publication: SipPublication): Promise<void> {
    try {
      // Without an entity tag there is nothing to refresh: one made afresh was refused, and is asked for with its document.
      await this.enqueue(publication, (agent) =>
        this.exchange(publication, agent, publication.etag === undefined ? publication.body : undefined, publication.granted ?? publication.expires, true, 'refresh'));
    } catch (error) {
      // It expires at the platform; the next change is told so with a 412 and publishes it afresh.
      this.context.log().warn(`The publication could not be refreshed: ${asVoiceMLError(error).message}`);
    }
  }

  /** Sends a request in its turn, after the ones before it were answered. */
  private enqueue(publication: SipPublication, send: (agent: SipAgent) => Promise<void>): Promise<void> {
    const run = (): Promise<void> => {
      const { agent } = publication;
      if (!agent || publication.phase === 'closed') {
        return Promise.reject(new InvalidStateError('The publication is closed.'));
      }
      return send(agent);
    };
    const turn: Promise<void> = publication.queue.then(run, run);
    publication.queue = turn;
    return turn;
  }

  /** Changes the document published. Resolves once the platform took the change. */
  private update(publication: SipPublication, body: string): Promise<void> {
    if (typeof body !== 'string' || body === '') {
      return Promise.reject(new InvalidArgumentError('A publication needs a document.'));
    }
    if (body.length > MAX_PUBLISH_BODY) {
      return Promise.reject(new InvalidArgumentError(`A document published is at most ${MAX_PUBLISH_BODY} characters; ${body.length} were given.`));
    }
    return this.enqueue(publication, (agent) =>
      this.exchange(publication, agent, body, publication.granted ?? publication.expires, true));
  }

  /** Publishes the document again after the connection was replaced or the token updated: the platform is told it is still there. */
  private async publishAgain(publication: SipPublication): Promise<void> {
    if (publication.restoring) {
      return;
    }
    clearTimeout(publication.timer);
    publication.timer = undefined;
    publication.restoring = true;
    try {
      await this.context.connect();
      publication.restoring = false;
      const agent = this.context.agent();
      if (agent) {
        publication.agent = agent;
      }
      await this.enqueue(publication, (current) =>
        this.exchange(publication, current, publication.body, publication.granted ?? publication.expires, true, 'restore'));
    } catch (error) {
      publication.restoring = false;
      const text = `The publication could not be made again: ${asVoiceMLError(error).message}`;
      if (publication.lost) {
        this.context.log().warn(text);
      } else {
        this.context.log().debug(text);
      }
    }
  }

  /** Removes the publication. The platform is told while it can be, and the promise resolves whatever it answered, or did not. */
  private async closePublication(publication: SipPublication): Promise<void> {
    const { agent } = publication;
    this.halt(publication);
    this.publications.delete(publication);
    // Its holder and the closing transport may both let it go.
    if (publication.removed || !agent?.ua.isConnected()) {
      return;
    }
    publication.removed = true;
    // A change under way may give the publication another entity tag, which the removal has to quote.
    if (publication.answer) {
      await within(RELEASE_DEADLINE_MS, publication.answer);
      publication.answered = undefined;
    }
    await within(RELEASE_DEADLINE_MS, this.remove(publication, agent));
  }

  /** Asks the platform to remove what it holds. */
  private async remove(publication: SipPublication, agent: SipAgent): Promise<void> {
    if (!publication.etag || !agent.ua.isConnected()) {
      return;
    }
    try {
      await this.exchange(publication, agent, undefined, 0, false);
    } catch (error) {
      // The platform was not told in time: the publication expires there.
      this.context.log().debug(`The publication could not be removed: ${asVoiceMLError(error).message}`);
    }
  }

  /** Stops a publication: its timer, and whoever waits for the request under way. The answer to that one is still listened for. */
  private halt(publication: SipPublication): void {
    if (publication.phase === 'closed') {
      return;
    }
    publication.phase = 'closed';
    clearTimeout(publication.timer);
    publication.timer = undefined;
    const x = publication.pending;
    if (!x) {
      return;
    }
    const closed = voiceMLError(ErrorCode.TransportError, 'The publication is closed.');
    if (!x.agent.ua.isConnected()) {
      this.settle(x, closed);
      return;
    }
    publication.answer = new Promise<void>((resolve) => {
      publication.answered = resolve;
    });
    this.giveUpWaiting(x);
    x.reject(closed);
  }

  /** The connection is gone: the request under way cannot be answered, and the publication is made again when it is back. */
  private connectionLost(publication: SipPublication): void {
    if (publication.phase === 'closed') {
      return;
    }
    clearTimeout(publication.timer);
    publication.timer = undefined;
    if (publication.pending) {
      this.settle(publication.pending, voiceMLError(ErrorCode.SignalingConnectionClosed, 'The connection to the platform was lost.'));
    }
  }
}
