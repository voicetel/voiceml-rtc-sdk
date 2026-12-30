// Text messages to and from the device's address, outside any call: what
// `device.messages` is.
//
// The platform stores a text until a device takes it, and lets go of it when
// one does. So a text is taken here only once the application has it: its
// handler ran to the end. Until then, or without a handler, the answer is a
// refusal, and the platform keeps the text for another device or a later
// registration.
//
// A receipt says what happened and nothing more. `delivered` goes out after
// the application took the text, `read` when the application says so, each
// once, and one that cannot be sent waits for the next registration.

import { PublicEmitter, detached } from '../emitter.js';
import { InvalidArgumentError, InvalidStateError, NotSupportedError } from '../errors.js';
import type { Logger } from '../logger.js';
import type { Transport, TransportText } from '../transport.js';
import { buildCpim, buildReceipt, CPIM_TYPE, IMDN_TYPE, isReceipt, mediaType, parseCpim, parseReceipt } from './cpim.js';
import type { CpimEnvelope, TextMedia, TextReceiptStatus } from './cpim.js';

/** The platform waits five seconds for a device before it stores a text instead. */
const TAKE_LIMIT_MS = 4000;
/** How many texts are remembered, to tell a repeated delivery. */
const REMEMBERED = 500;
/** How many receipts wait for a registration. */
const MAX_WAITING_RECEIPTS = 100;

const OK = 200;
const BAD_REQUEST = 400;
const NOT_NOW = 480;
const UNSUPPORTED_TYPE = 415;

/** A text that arrived. Plain data: it can be stored as it is and given to markRead() later. */
export interface TextMessage {
  /**
   * Tells this message from every other of its sender. The platform can
   * deliver a text again; one already in the application's own store, by
   * `from` and `id`, is the same text. A bare text with no CPIM Message-ID
   * gets this request's `CSeq:Call-ID` instead, so the same text stored in a
   * new SIP request has a different `id`.
   */
  id: string;
  /** The sender's SIP address. Send a reply to it as it is: that of an SMS leads back to its sender. */
  from: string;
  /** The user of that address: an extension, or the phone number an SMS came from. */
  sender: string;
  text: string;
  /** When the sender sent it, by the sender's clock, if it said. */
  sentAt?: Date;
  /** The media the text links to. */
  media: TextMedia[];
  /** Whether the sender asked to be told when it is read. */
  wantsReadReceipt: boolean;
}

/** A text the platform took. */
export interface SentTextMessage {
  /** The ID its receipts name. */
  id: string;
  /** The address it went to. */
  to: string;
}

export interface SendTextOptions {
  /**
   * The ID of a message whose sending failed or was not answered, to send it
   * again: a recipient that did get it can tell that it is the same one.
   */
  id?: string;
  /** The media the text links to. */
  media?: TextMedia[];
}

/** What became of a text this device sent. */
export interface TextReceipt {
  /** The ID of the message, from send(). */
  id: string;
  /** Who says so: the recipient's SIP address. */
  from: string;
  /** `delivered` to the recipient's application, `read`, or `failed`. */
  status: TextReceiptStatus;
}

/**
 * Takes a text. The text counts as taken, and the sender is told it was
 * delivered, once this returns or its promise resolves. When it throws or
 * rejects the platform keeps the text and delivers it again later.
 */
export type TextMessageHandler = (message: TextMessage) => void | Promise<void>;

export interface MessagesEvents {
  /** A receipt arrived. Receipts can arrive in any order: `read` is never undone by a later `delivered`. */
  receipt: (receipt: TextReceipt) => void;
}

interface WaitingReceipt {
  /** Who took the text. The domain of the address can still change with the registration. */
  user: string;
  to: string;
  id: string;
  status: 'delivered' | 'read';
}

function newId(): string {
  // randomUUID exists in secure pages only; getRandomValues in all.
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function userOf(address: string): string {
  return address.slice(address.indexOf(':') + 1).split('@')[0];
}

/** The SIP address `to` means, on the domain of this device's own when it names none. */
function addressOf(to: string, self: string): string {
  const given = typeof to === 'string' ? to.trim().replace(/^sip:/i, '') : '';
  // A phone number as people write it. Anything shorter is a name of its own.
  const digits = given.replace(/[\s().-]/g, '');
  const target = /^\+?\d{10,15}$/.test(digits) ? digits : given;
  const [user, domain = self.slice(self.indexOf('@') + 1), ...rest] = target.split('@');
  if (rest.length > 0 || !/^[\w.!~*'()%&=+$/-]+$/.test(user) || !/^[a-z\d.-]+(:\d+)?$/i.test(domain)) {
    throw new InvalidArgumentError(`Not an address a text can be sent to: ${String(to)}`);
  }

  return `sip:${user}@${domain}`;
}

/** A received address must round-trip through the same parser used for replies. */
function receivedAddress(address: string): string | undefined {
  try {
    return addressOf(address, address);
  } catch {
    return undefined;
  }
}

/**
 * The text messages of a device.
 */
export class Messages extends PublicEmitter<MessagesEvents> {
  private readonly texting: Transport['texting'];
  private handler: TextMessageHandler | undefined;
  /** The texts being taken, and those that were, by address and ID. */
  private readonly taking = new Map<string, Promise<boolean>>();
  /** The texts whose handler is running now, by address and ID. */
  private readonly takingNow = new Set<string>();
  /** Read reports requested from a handler, held until that text is taken. */
  private readonly pendingReads = new Set<string>();
  /** The read receipts already asked for. */
  private readonly read = new Set<string>();
  private waiting: WaitingReceipt[] = [];

  /** @internal */
  constructor(transport: Transport, private readonly log: Logger) {
    super();
    this.texting = transport.texting;
    transport.on('registered', () => this.sendWaiting());
  }

  /** Whether the transport of this device carries text messages. */
  get isSupported(): boolean {
    return this.texting !== undefined;
  }

  /**
   * Takes the texts that arrive from now on with this handler, or, with
   * null, none. Set it before `device.register()`: the texts the platform
   * stored come with the registration.
   */
  setHandler(handler: TextMessageHandler | null): void {
    if (handler !== null && typeof handler !== 'function') {
      throw new InvalidArgumentError('The message handler must be a function or null.');
    }
    if (!this.texting) {
      if (handler) throw new NotSupportedError('The transport does not carry text messages.');
      return;
    }

    this.handler = handler ?? undefined;
    this.texting.receiver = handler ? (text) => this.receive(text) : undefined;
  }

  /**
   * Sends a text to an extension, a phone number or a SIP address. Resolves
   * once the platform took it, which is not yet its delivery: that is told
   * by the `receipt` event, from recipients that send receipts. Rejects when
   * it was refused, or when no answer came and it may or may not have been
   * taken.
   */
  async send(to: string, text: string, options: SendTextOptions = {}): Promise<SentTextMessage> {
    const { texting, self } = this.ready();
    if (typeof text !== 'string' || text === '') {
      throw new InvalidArgumentError('The text of a message must be a string that is not empty.');
    }

    const address = addressOf(to, self);
    const id = options.id ?? newId();
    if (!/^[\x21-\x7e]+$/.test(id)) {
      throw new InvalidArgumentError('A message ID must be printable ASCII without spaces.');
    }
    const content = buildCpim({
      from: self,
      to: address,
      messageId: id,
      content: text,
      contentType: 'text/plain',
      requestReceipts: true,
      media: options.media,
    });
    await texting.send(address, content, CPIM_TYPE);

    return { id, to: address };
  }

  /**
   * Tells the sender that this text was read, if it asked to be told. Later
   * calls for the same text do nothing.
   */
  markRead(message: Pick<TextMessage, 'id' | 'from' | 'wantsReadReceipt'>): void {
    const user = this.user();
    const key = `${message.from} ${message.id}`;
    if (!user || !message.wantsReadReceipt || this.read.has(key)) {
      return;
    }

    const takeKey = `${user} ${key}`;
    if (this.takingNow.has(takeKey)) {
      this.pendingReads.add(takeKey);
      return;
    }
    remember(this.read, key);
    void this.report({ user, to: message.from, id: message.id, status: 'read' });
  }

  /** @internal The device is gone. */
  destroy(): void {
    this.handler = undefined;
    if (this.texting) this.texting.receiver = undefined;
    this.takingNow.clear();
    this.pendingReads.clear();
    this.waiting = [];
    this.removeAllListeners();
  }

  private user(): string | undefined {
    const address = this.texting?.address;
    return address && userOf(address);
  }

  private ready(): { texting: NonNullable<Transport['texting']>; self: string } {
    if (!this.texting) {
      throw new NotSupportedError('The transport does not carry text messages.');
    }
    const self = this.texting.address;
    if (!self || !this.texting.ready) {
      throw new InvalidStateError('A text can be sent only while the device is registered.');
    }

    return { texting: this.texting, self };
  }

  // Answers a MESSAGE: the status of the SIP response.
  private async receive(raw: TransportText): Promise<number> {
    const from = receivedAddress(raw.from);
    if (!from) return BAD_REQUEST;
    return this.receiveValid({ ...raw, from });
  }

  private async receiveValid(raw: TransportText): Promise<number> {
    const envelope = mediaType(raw.contentType) === CPIM_TYPE ? parseCpim(raw.body) : undefined;
    const contentType = envelope?.contentType ?? (mediaType(raw.contentType) || 'text/plain');
    const content = envelope?.content ?? raw.body;

    if (isReceipt(contentType, content)) {
      this.onReceipt(raw.from, content);
      return OK;
    }
    if (!contentType.startsWith('text/')) {
      return UNSUPPORTED_TYPE;
    }

    const taken = this.take(messageOf(raw, content, envelope), asksFor(envelope, 'positive-delivery'));
    return (await within(TAKE_LIMIT_MS, taken)) ? OK : NOT_NOW;
  }

  private onReceipt(from: string, content: string): void {
    const receipt = parseReceipt(content);
    if (receipt) {
      detached(() => this.emit('receipt', { id: receipt.messageId, from, status: receipt.status }));
    }
  }

  // Gives a text to the handler, once: a delivery repeated while the handler
  // runs waits for the same end, and one repeated after it is taken already.
  private take(message: TextMessage, wantsDelivery: boolean): Promise<boolean> {
    const user = this.user();
    const key = `${user} ${message.from} ${message.id}`;
    const known = this.taking.get(key);
    if (known) {
      return known;
    }

    this.takingNow.add(key);
    const taken = Promise.resolve().then(async () => {
      try {
        await this.handler?.(message);
      } catch (error) {
        this.taking.delete(key);
        this.takingNow.delete(key);
        this.pendingReads.delete(key);
        this.log.warn(`The message handler failed, so the text was not taken: ${error instanceof Error ? error.message : String(error)}`);
        return false;
      }
      this.takingNow.delete(key);
      const readRequested = this.pendingReads.delete(key);
      if (user && wantsDelivery) {
        void this.report({ user, to: message.from, id: message.id, status: 'delivered' });
      }
      if (readRequested && user) {
        this.sendRead(user, message);
      }
      return true;
    });
    this.taking.set(key, taken);
    trim(this.taking);

    return taken;
  }

  private sendRead(user: string, message: Pick<TextMessage, 'id' | 'from'>): void {
    const key = `${message.from} ${message.id}`;
    if (this.read.has(key)) {
      return;
    }
    remember(this.read, key);
    void this.report({ user, to: message.from, id: message.id, status: 'read' });
  }

  private async report(receipt: WaitingReceipt): Promise<void> {
    const { texting } = this;
    const self = texting?.address;
    // An invalid target cannot be repaired by a later registration. Drop it
    // rather than filling the waiting queue with receipts that always fail.
    const target = receivedAddress(receipt.to);
    if (!target) return;
    if (texting?.ready && self && this.user() === receipt.user) {
      try {
        const content = buildCpim({
          from: self,
          to: target,
          messageId: newId(),
          content: buildReceipt(receipt.id, receipt.status, self),
          contentType: IMDN_TYPE,
        });
        await texting.send(target, content, CPIM_TYPE);
        return;
      } catch (error) {
        this.log.debug(`A receipt could not be sent and waits: ${error instanceof Error ? error.message : String(error)}`);
      }
    }

    // Held for the next registration of this identity, bounded by the rule
    // in enqueueWaiting().
    this.enqueueWaiting(receipt);
  }

  /**
   * Puts a receipt in the waiting queue, with the rule the documentation
   * states: a hundred receipts wait, and when the queue is full, the oldest
   * receipt of a former identity makes room for one of the identity signed
   * in now. Says whether the receipt is held; a dropped one is said at debug.
   */
  private enqueueWaiting(receipt: WaitingReceipt): boolean {
    if (this.waiting.length < MAX_WAITING_RECEIPTS) {
      this.waiting.push(receipt);
      return true;
    }

    const current = this.user();
    const stale = current === undefined ? -1 : this.waiting.findIndex((each) => each.user !== current);
    if (receipt.user === current && stale >= 0) {
      const evicted = this.waiting.splice(stale, 1)[0];
      this.log.debug(`A receipt for ${evicted.user} made way for one for ${receipt.user}: the waiting queue is full.`);
      this.waiting.push(receipt);
      return true;
    }

    this.log.debug(`A receipt for ${receipt.user} is dropped: the waiting queue is full.`);
    return false;
  }

  // One after the other, so that `delivered` stays ahead of `read`.
  private sendWaiting(): void {
    const user = this.user();
    const due = this.waiting.filter((receipt) => receipt.user === user);
    // A registration for another identity must not discard receipts waiting
    // for the identity that will register later.
    this.waiting = this.waiting.filter((receipt) => receipt.user !== user);
    void (async () => {
      for (const receipt of due) {
        await this.report(receipt);
      }
    })();
  }
}

// A receipt names the message it is for, so one without an ID gets none.
function asksFor(envelope: CpimEnvelope | undefined, disposition: string): boolean {
  return envelope?.messageId !== undefined && envelope.dispositions.includes(disposition);
}

function messageOf(raw: TransportText, text: string, envelope: CpimEnvelope | undefined): TextMessage {
  return {
    id: envelope?.messageId ?? raw.requestId,
    from: raw.from,
    sender: userOf(raw.from),
    text,
    ...(envelope?.sentAt && { sentAt: envelope.sentAt }),
    media: envelope?.media ?? [],
    wantsReadReceipt: asksFor(envelope, 'display'),
  };
}

function trim(entries: Map<string, unknown> | Set<string>): void {
  for (const oldest of entries.keys()) {
    if (entries.size <= REMEMBERED) return;
    entries.delete(oldest);
  }
}

function remember(set: Set<string>, key: string): void {
  set.add(key);
  trim(set);
}

/** What the promise gives, or false when it takes longer. */
async function within(limitMs: number, promise: Promise<boolean>): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), limitMs);
  });
  try {
    return await Promise.race([promise, limit]);
  } finally {
    clearTimeout(timer);
  }
}
