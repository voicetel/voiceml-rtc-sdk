// In-memory SIP registrar, WebSocket transport and headless WebRTC
// SessionDescriptionHandler for testing SipTransport against the real
// sip.js 0.21.2 UserAgent / Registerer / Inviter / Invitation stack with
// zero network sockets and zero browser APIs.

import { createHash } from 'node:crypto';
import { TransportState } from 'sip.js';
import type {
  BodyAndContentType,
  Emitter as SipEmitter,
  SessionDescriptionHandler,
  SessionDescriptionHandlerFactory,
  SessionDescriptionHandlerModifier,
  Transport as SipTransportInterface,
} from 'sip.js';

export const SAMPLE_OFFER_SDP = [
  'v=0',
  'o=- 123456 2 IN IP4 127.0.0.1',
  's=-',
  't=0 0',
  'm=audio 49170 RTP/SAVPF 111 103 9 0 8 106 105 13 126',
  'c=IN IP4 127.0.0.1',
  'a=rtpmap:111 opus/48000/2',
  'a=fmtp:111 minptime=10',
  'a=rtpmap:103 ISAC/16000',
  'a=rtpmap:9 G722/8000',
  'a=rtpmap:0 PCMU/8000',
  'a=rtpmap:8 PCMA/8000',
  'a=rtpmap:106 CN/32000',
  'a=rtpmap:105 CN/16000',
  'a=rtpmap:13 CN/8000',
  'a=rtpmap:126 telephone-event/8000',
  'a=sendrecv',
  '',
].join('\r\n');

export const SAMPLE_ANSWER_SDP = [
  'v=0',
  'o=- 654321 2 IN IP4 127.0.0.1',
  's=-',
  't=0 0',
  'm=audio 49172 RTP/SAVPF 111 0 126',
  'c=IN IP4 127.0.0.1',
  'a=rtpmap:111 opus/48000/2',
  'a=fmtp:111 minptime=10;useinbandfec=1',
  'a=rtpmap:0 PCMU/8000',
  'a=rtpmap:126 telephone-event/8000',
  'a=sendrecv',
  '',
].join('\r\n');

export interface ParsedSipMessage {
  raw: string;
  isResponse: boolean;
  method?: string;
  requestUri?: string;
  statusCode?: number;
  reasonPhrase?: string;
  headers: Record<string, string[]>;
  body: string;
}

export function parseSipMessage(raw: string): ParsedSipMessage {
  const splitIdx = raw.indexOf('\r\n\r\n');
  const head = splitIdx >= 0 ? raw.slice(0, splitIdx) : raw;
  const body = splitIdx >= 0 ? raw.slice(splitIdx + 4) : '';
  const lines = head.split('\r\n');
  const startLine = lines[0] ?? '';

  const headers: Record<string, string[]> = {};
  for (let i = 1; i < lines.length; i += 1) {
    const colon = lines[i].indexOf(':');
    if (colon <= 0) {
      continue;
    }
    const name = lines[i].slice(0, colon).trim().toLowerCase();
    const value = lines[i].slice(colon + 1).trim();
    (headers[name] ??= []).push(value);
  }

  if (startLine.startsWith('SIP/2.0 ')) {
    const parts = startLine.split(' ');
    return {
      raw,
      isResponse: true,
      statusCode: Number.parseInt(parts[1] ?? '0', 10),
      reasonPhrase: parts.slice(2).join(' '),
      headers,
      body,
    };
  }

  const parts = startLine.split(' ');
  return {
    raw,
    isResponse: false,
    method: parts[0],
    requestUri: parts[1],
    headers,
    body,
  };
}

export function headerOf(msg: ParsedSipMessage, name: string): string | undefined {
  return msg.headers[name.toLowerCase()]?.[0];
}

export function parseDigestHeader(header: string): Record<string, string> {
  const trimmed = header.replace(/^Digest\s+/i, '');
  const out: Record<string, string> = {};
  const re = /([a-zA-Z0-9_-]+)=(?:"([^"]*)"|([^,\s]*))/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(trimmed)) !== null) {
    out[match[1]] = match[2] ?? match[3] ?? '';
  }
  return out;
}

/** The user of a To / From header URI, e.g. "alice" of "<sip:alice@example.com>". */
function uriUser(header: string | undefined): string | undefined {
  if (header === undefined) {
    return undefined;
  }
  const match = /<(?:sip|sips):([^@>;]+)@/.exec(header);
  return match?.[1];
}

// MD5 implements SIP Digest (RFC 3261 §22, RFC 2617) against the platform edge, which challenges with MD5; the "password" is a per-request access token, never stored.
function md5(input: string): string {
  return createHash('md5').update(input).digest('hex');
}

export function verifyDigest(
  digest: Record<string, string>,
  method: string,
  expectedPassword: string,
): boolean {
  const { username, realm, nonce, uri, response, qop, nc, cnonce } = digest;
  if (!username || !realm || !nonce || !uri || !response) {
    return false;
  }

  const ha1 = md5(`${username}:${realm}:${expectedPassword}`);
  const ha2 = md5(`${method}:${uri}`);
  const expected =
    qop === 'auth'
      ? md5(`${ha1}:${nonce}:${nc}:${cnonce}:auth:${ha2}`)
      : md5(`${ha1}:${nonce}:${ha2}`);

  return response === expected;
}

class SimpleSipEmitter<T> implements SipEmitter<T> {
  private readonly listeners = new Set<{ fn: (data: T) => void; once: boolean }>();

  addListener(listener: (data: T) => void, options?: { once?: boolean }): void {
    this.listeners.add({ fn: listener, once: options?.once === true });
  }

  removeListener(listener: (data: T) => void): void {
    for (const entry of this.listeners) {
      if (entry.fn === listener) {
        this.listeners.delete(entry);
      }
    }
  }

  on(listener: (data: T) => void): void {
    this.addListener(listener);
  }

  off(listener: (data: T) => void): void {
    this.removeListener(listener);
  }

  once(listener: (data: T) => void): void {
    this.addListener(listener, { once: true });
  }

  emit(data: T): void {
    for (const entry of [...this.listeners]) {
      if (entry.once) {
        this.listeners.delete(entry);
      }
      entry.fn(data);
    }
  }
}

export interface FakeMediaTrack {
  kind: 'audio' | 'video';
  enabled: boolean;
}

/** A sender whose parameters the `dscp` marking can be observed on. */
export class FakeRtpSender {
  parameters: { priority?: string | undefined; encodings: Array<{ priority?: string | undefined; networkPriority?: string | undefined }> } = { encodings: [{}] };
  setParametersCalls = 0;

  constructor(readonly track: FakeMediaTrack | null) {}

  getParameters(): typeof this.parameters {
    return this.parameters;
  }

  setParameters(parameters: typeof this.parameters): void {
    this.parameters = parameters;
    this.setParametersCalls += 1;
  }
}

export class FakePeerConnection {
  iceConnectionState: RTCIceConnectionState = 'new';
  connectionState: RTCPeerConnectionState = 'new';
  iceGatheringState: RTCIceGatheringState = 'new';
  private readonly listeners = new Map<string, Set<() => void>>();
  private readonly senders: FakeRtpSender[];

  constructor(audioTrack: FakeMediaTrack) {
    this.senders = [new FakeRtpSender(audioTrack)];
  }

  addEventListener(event: string, listener: () => void): void {
    let set = this.listeners.get(event);
    if (!set) {
      set = new Set();
      this.listeners.set(event, set);
    }
    set.add(listener);
  }

  removeEventListener(event: string, listener: () => void): void {
    this.listeners.get(event)?.delete(listener);
  }

  getSenders(): FakeRtpSender[] {
    return this.senders;
  }

  private dispatch(event: string): void {
    for (const listener of [...(this.listeners.get(event) ?? [])]) {
      listener();
    }
  }

  setIceConnectionState(state: RTCIceConnectionState): void {
    this.iceConnectionState = state;
    this.dispatch('iceconnectionstatechange');
  }

  setConnectionState(state: RTCPeerConnectionState): void {
    this.connectionState = state;
    this.dispatch('connectionstatechange');
  }

  setIceGatheringState(state: RTCIceGatheringState): void {
    this.iceGatheringState = state;
    this.dispatch('icegatheringstatechange');
  }

  emitIceCandidate(): void {
    this.dispatch('icecandidate');
  }

  addRemoteTrack(): void {
    this.dispatch('track');
  }
}

export class FakeSessionDescriptionHandler implements SessionDescriptionHandler {
  readonly dtmfSent: string[] = [];
  readonly remoteDescriptions: string[] = [];
  readonly localDescriptions: string[] = [];
  readonly audioTrack: FakeMediaTrack = { kind: 'audio', enabled: true };
  private readonly remoteTracks: FakeMediaTrack[] = [];
  readonly localMediaStream: MediaStream;
  readonly remoteMediaStream: MediaStream;
  readonly peerConnection: RTCPeerConnection;
  readonly fakePeerConnection: FakePeerConnection;
  closed = false;

  // The signalling state a real WebRTC peer connection tracks, and which
  // decides whether the next local description is an offer or an answer:
  // after a remote offer has been applied the answer to it is produced;
  // otherwise the description is an offer.
  private signalingState: 'stable' | 'have-remote-offer' = 'stable';
  private localOfferPending = false;

  private readonly allowRtpDtmf: () => boolean;
  private readonly offerError: () => unknown;
  private readonly offerSdp: string;
  private readonly answerSdp: string;

  constructor(
    allowRtpDtmf: () => boolean,
    offerError: () => unknown,
    offerSdp: string = SAMPLE_OFFER_SDP,
    answerSdp: string = SAMPLE_ANSWER_SDP,
  ) {
    this.allowRtpDtmf = allowRtpDtmf;
    this.offerError = offerError;
    this.offerSdp = offerSdp;
    this.answerSdp = answerSdp;
    this.fakePeerConnection = new FakePeerConnection(this.audioTrack);
    this.peerConnection = this.fakePeerConnection as unknown as RTCPeerConnection;
    this.localMediaStream = {
      getAudioTracks: () => [this.audioTrack],
    } as unknown as MediaStream;
    this.remoteMediaStream = {
      getAudioTracks: () => this.remoteTracks,
    } as unknown as MediaStream;
  }

  close(): void {
    this.closed = true;
  }

  async getDescription(
    _options?: unknown,
    modifiers: SessionDescriptionHandlerModifier[] = [],
  ): Promise<BodyAndContentType> {
    const err = this.offerError();
    if (err !== undefined) {
      throw err;
    }

    // The type the real browser would produce: an answer to a remote offer
    // that is waiting, an offer otherwise.
    const type = this.signalingState === 'have-remote-offer' ? 'answer' : 'offer';
    const template = type === 'answer' ? this.answerSdp : this.offerSdp;
    let desc: RTCSessionDescriptionInit = { type, sdp: template };
    for (const mod of modifiers) {
      desc = await mod(desc);
    }
    const sdp = desc.sdp ?? template;
    this.localDescriptions.push(sdp);
    if (type === 'offer') {
      this.localOfferPending = true;
    } else {
      this.signalingState = 'stable';
    }
    return { body: sdp, contentType: 'application/sdp' };
  }

  hasDescription(contentType: string): boolean {
    return contentType.toLowerCase().includes('application/sdp');
  }

  async setDescription(
    sdp: string,
    _options?: unknown,
    modifiers: SessionDescriptionHandlerModifier[] = [],
  ): Promise<void> {
    // A remote description that answers a local offer is the answer; any
    // other is a remote offer that the next local description answers.
    const type = this.localOfferPending ? 'answer' : 'offer';
    this.localOfferPending = false;
    this.signalingState = type === 'offer' ? 'have-remote-offer' : 'stable';
    let desc: RTCSessionDescriptionInit = { type, sdp };
    for (const mod of modifiers) {
      desc = await mod(desc);
    }
    this.remoteDescriptions.push(desc.sdp ?? sdp);
    if (this.remoteTracks.length === 0) {
      this.remoteTracks.push({ kind: 'audio', enabled: true });
      this.fakePeerConnection.addRemoteTrack();
    }
  }

  private pendingTones: ReturnType<typeof setTimeout>[] = [];

  sendDtmf(tones: string): boolean {
    if (!this.allowRtpDtmf()) {
      return false;
    }
    this.pendingTones.forEach(clearTimeout);
    this.pendingTones = [...tones].map((tone, i) =>
      setTimeout(() => this.dtmfSent.push(tone), i * 170 + 100),
    );
    return true;
  }
}

export interface RegistrarScript {
  /** Reject connect() while set. */
  connectError?: Error | undefined;
  /** Hold the close event and disconnect resolution until this resolves. */
  disconnectBarrier?: Promise<void> | undefined;
  /** If set, carry the EndpointEvents URL on every final response. */
  endpointEventsUrl?: string | undefined;
  /** Hold the next authenticated REGISTER response until this resolves. */
  registerGate?: Promise<void> | undefined;
  /** While set, connect() waits for this gate; disconnect rejects the wait, as sip.js rejects a pending connect. */
  connectGate?: Promise<void> | undefined;
  /** Require digest auth challenge on REGISTER (default true). */
  challengeRegister: boolean;
  /** Require 407 proxy auth challenge on INVITE (default true). */
  challengeInvite: boolean;
  /** If set, challenge the first authenticated REGISTER once with stale=true. */
  staleRegister?: boolean | undefined;
  /** If set, reject authenticated REGISTER with this status/reason/X-Twilio-Error. */
  registerReject?: { status: number; reason: string; errorCode?: number } | undefined;
  /** If set, the expiry the accepted REGISTER grants, whatever the request asked for. */
  registerExpires?: string | undefined;
  /**
   * Other devices' bindings of the same address, listed before this client's
   * own in each accepted REGISTER's answer, as a registrar lists every one.
   */
  otherBindings?: string[] | undefined;
  /** If set, refuse the next authenticated REGISTER once as too brief (423) with this Min-Expires. */
  registerTooBrief?: string | undefined;
  /** Outgoing INVITE behaviour after auth succeeds. */
  inviteBehavior:
    | { mode: 'answer'; ringCode?: 180 | 183; ringWithSdp?: boolean; callSid?: string; accountSid?: string; ringReconnect?: string; answerReconnect?: string; endpointEvents?: string }
    | { mode: 'ring-only'; ringCode?: 180 | 183; ringWithSdp?: boolean; callSid?: string }
    | { mode: 'reject'; status: number; reason: string; errorCode?: number; ringCallSid?: string }
    | { mode: 'never-answer' };
  /** Whether in-dialog INFO DTMF is accepted (default 200). */
  infoStatus: number;
  /** Whether in-dialog MESSAGE is accepted (default 200). */
  messageStatus: number;
  /** The domain the registrar names on the 200, for a device it keeps under another than it registered on. */
  registeredDomain?: string | undefined;
  /** Actual route metadata returned by the platform on REGISTER and INVITE. */
  route?: { edge?: string; home?: string } | undefined;
  /** The answer to a text, a MESSAGE outside a call (default 202); undefined leaves it unanswered. */
  textStatus?: number | undefined;
  /** Require a digest auth challenge on SUBSCRIBE and PUBLISH (default true). */
  challengeEvents: boolean;
  /** The status of the challenge on SUBSCRIBE and PUBLISH (default 401, as on a text). */
  eventChallenge?: 401 | 407 | undefined;
  /** If set, refuse an authenticated initial SUBSCRIBE with this status/reason, and Retry-After when given. */
  subscribeReject?: { status: number; reason: string; retryAfter?: number } | undefined;
  /** If set, refuse the next authenticated initial SUBSCRIBE once as too brief (423) with this Min-Expires. */
  subscribeTooBrief?: string | undefined;
  /** If set, refuse every authenticated initial SUBSCRIBE as too brief (423) with this Min-Expires. */
  subscribeAlwaysTooBrief?: string | undefined;
  /** If set, refuse an authenticated refresh SUBSCRIBE, one inside a dialog, with this status/reason. */
  refreshReject?: { status: number; reason: string } | undefined;
  /** The expiry granted to a subscription, whatever the request asked for. */
  subscribeExpires?: string | undefined;
  /** The Subscription-State of the NOTIFY that answers a SUBSCRIBE or a refresh (default active). */
  subscribeState?: 'pending' | 'active' | 'terminated' | undefined;
  /** When false, a SUBSCRIBE is answered 200 and no NOTIFY follows (default true). */
  subscribeNotify?: boolean | undefined;
  /** The documents sent in NOTIFY requests, by event package; a sample of each when not given. */
  notifyBodies?: Partial<Record<'dialog' | 'message-summary' | 'presence', string>> | undefined;
  /** If set, refuse an authenticated PUBLISH with this status/reason. */
  publishReject?: { status: number; reason: string } | undefined;
  /** If set, refuse the next authenticated PUBLISH that is not a removal once as too brief (423) with this Min-Expires. */
  publishTooBrief?: string | undefined;
  /** The expiry granted to a publication, whatever the request asked for. */
  publishExpires?: string | undefined;
  /** Whether a change to a publication grants a new entity tag (default false: it keeps the one it had). */
  publishRotatesEtag?: boolean | undefined;
  /** When true, the answer to a PUBLISH names no entity tag, which a presence server never does. */
  publishWithoutEtag?: boolean | undefined;
  /** When true, an authenticated PUBLISH is never answered, as a presence server that went silent would not. */
  publishSilent?: boolean | undefined;
}

/** A subscription the client holds, as the notifier keeps it. */
export interface FakeSubscription {
  readonly callId: string;
  readonly event: string;
  /** The address watched. */
  readonly target: string;
  /** The subscriber's From header, with its tag: the To of each NOTIFY. */
  readonly subscriber: string;
  /** The notifier's From header, with its tag: the To of each request in the dialog. */
  readonly notifier: string;
  /** Where NOTIFY requests go: the Contact of the SUBSCRIBE. */
  readonly requestUri: string;
  /** The last CSeq number of a NOTIFY sent. */
  cseq: number;
  /** The lifetime granted, in seconds. */
  expires: number;
}

/** What a NOTIFY says. */
export interface FakeNotify {
  /** The subscription's dialog, by the Call-ID of its SUBSCRIBE; the latest when omitted. */
  callId?: string | undefined;
  /** The CSeq to send it with; the next one when omitted. A lower or repeated one is out of order or a duplicate. */
  cseq?: number | undefined;
  /** The Subscription-State value (default active, or the script's). */
  state?: string | undefined;
  /** The reason parameter of a terminated state. */
  reason?: string | undefined;
  /** The retry-after parameter. */
  retryAfter?: number | undefined;
  /** The document; the script's or a sample when omitted, and none when empty. */
  body?: string | undefined;
  contentType?: string | undefined;
  /** The Event header, when it is to name another event package than the subscription's. */
  event?: string | undefined;
}

/** A publication the client holds, as the presence server keeps it. */
export interface FakePublication {
  readonly target: string;
  readonly event: string;
  readonly contentType: string;
  readonly body: string;
  /** The lifetime granted, in seconds. */
  expires: number;
}

/** The content type of each event package's document. */
export const EVENT_CONTENT_TYPES: Readonly<Record<'dialog' | 'message-summary' | 'presence', string>> = {
  dialog: 'application/dialog-info+xml',
  'message-summary': 'application/simple-message-summary',
  presence: 'application/pidf+xml',
};

/** A document of each event package, as a notifier sends a first one. */
export const SAMPLE_NOTIFY_BODY: Readonly<Record<'dialog' | 'message-summary' | 'presence', string>> = {
  dialog: [
    '<?xml version="1.0"?>',
    '<dialog-info xmlns="urn:ietf:params:xml:ns:dialog-info" version="1" state="full" entity="sip:watched@example.invalid">',
    '  <dialog id="d-1" call-id="ca-1" direction="recipients"><state>confirmed</state></dialog>',
    '</dialog-info>',
    '',
  ].join('\r\n'),
  'message-summary': 'Messages-Waiting: yes\r\nVoice-Message: 2/1 (0/0)\r\n',
  presence: [
    '<?xml version="1.0"?>',
    '<presence xmlns="urn:ietf:params:xml:ns:pidf" entity="sip:watched@example.invalid">',
    '  <tuple id="t-1"><status><basic>open</basic></status></tuple>',
    '</presence>',
    '',
  ].join('\r\n'),
};

export class FakeRegistrar {
  readonly domain: string;
  readonly realm: string;
  readonly received: ParsedSipMessage[] = [];
  readonly sdhs: FakeSessionDescriptionHandler[] = [];
  readonly sdhFactoryOptionsSeen: unknown[] = [];

  allowRtpDtmf = true;
  sdhOfferError: unknown = undefined;

  // A nonce is good for one digest response, as on a real registrar: every
  // challenge carries a fresh one, and a response signed with a nonce the
  // registrar did not issue for it — or one already answered — is
  // challenged again. Two requests challenged at once therefore carry two
  // nonces, and neither steals the other's.
  private nonceCounter = 1;
  private lastNonce = 'vml-test-nonce-0001';
  private readonly issuedNonces = new Set<string>();

  /** The nonce the last challenge carried. */
  get nonce(): string {
    return this.lastNonce;
  }

  /** Mints the nonce of the next challenge, and remembers it as unanswered. */
  private nextNonce(): string {
    this.nonceCounter += 1;
    const nonce = `vml-test-nonce-${String(this.nonceCounter).padStart(4, '0')}`;
    this.lastNonce = nonce;
    this.issuedNonces.add(nonce);
    return nonce;
  }

  // The dialogs this registrar has seen, so that an in-dialog request for
  // a dialog that does not exist gets the 481 a real registrar answers.
  private readonly dialogs = new Set<string>();

  script: RegistrarScript = {
    challengeRegister: true,
    challengeInvite: true,
    challengeEvents: true,
    inviteBehavior: {
      mode: 'answer',
      ringCode: 180,
      ringWithSdp: false,
      callSid: 'CA11111111111111111111111111111111',
      accountSid: 'AC11111111111111111111111111111111',
    },
    infoStatus: 200,
    messageStatus: 200,
    textStatus: 202,
  };

  /** The texts taken or refused, once authenticated. */
  readonly texts: ParsedSipMessage[] = [];

  /** The subscriptions the client holds, by the Call-ID of the SUBSCRIBE that made each. */
  readonly subscriptions = new Map<string, FakeSubscription>();
  /** The publications the client holds, by entity tag. */
  readonly publications = new Map<string, FakePublication>();
  /** The PUBLISH requests taken, once authenticated, in order. */
  readonly publishes: ParsedSipMessage[] = [];
  private publishCount = 0;
  private lastSubscription: FakeSubscription | undefined;

  activeTransport: InMemorySipTransport | undefined;
  connectCount = 0;

  /** The connection the last request with a Call-ID came by. */
  readonly origins = new Map<string, InMemorySipTransport>();

  // Tracks the most recent established/pending dialog so tests can inject
  // remote BYE, CANCEL, MESSAGE, or re-INVITE cleanly.
  private lastContact = 'sip:alice@client.invalid;transport=ws';

  /** The contacts each address has, as a registrar that tells them apart by the whole URI. */
  readonly bindings = new Map<string, Set<string>>();
  private lastOutgoingDialog:
    | { callId: string; fromHeader: string; toHeader: string; toTag: string; remoteCSeq: number }
    | undefined;
  private lastIncomingDialog:
    | {
        callId: string;
        fromHeader: string;
        toHeader: string;
        viaBranch: string;
        cseq: number;
        requestUri: string;
      }
    | undefined;

  constructor(domain = 'example.vml.voice.tel') {
    this.domain = domain;
    this.realm = domain;
  }

  /**
   * Returns a sip.js transportConstructor bound to this FakeRegistrar.
   */
  transportConstructor(): new (logger: unknown, options: unknown) => SipTransportInterface {
    return bindTransportConstructor(this);
  }

  /**
   * Returns a sip.js SessionDescriptionHandlerFactory that records every SDH
   * created without requiring browser WebRTC APIs.
   */
  sdhFactory(): SessionDescriptionHandlerFactory {
    return (_session, options) => {
      this.sdhFactoryOptionsSeen.push(options);
      const sdh = new FakeSessionDescriptionHandler(
        () => this.allowRtpDtmf,
        () => this.sdhOfferError,
      );
      this.sdhs.push(sdh);
      return sdh;
    };
  }

  /**
   * Simulates an unexpected WebSocket drop from the network.
   */
  dropConnection(message = 'socket closed unexpectedly'): void {
    this.activeTransport?.simulateDrop(new Error(message));
  }

  /**
   * Sends a server-initiated incoming INVITE to the registered UA.
   */
  sendIncomingInvite(options: {
    from?: string;
    fromDisplayName?: string;
    publicFrom?: string;
    to?: string;
    callSid?: string;
    accountSid?: string;
    customParams?: Record<string, string>;
    callerVerified?: boolean;
    endpointEventsUrl?: string;
    sdp?: string;
  } = {}): string {
    const callId = `in-call-${Math.random().toString(16).slice(2, 10)}`;
    const viaBranch = `z9hG4bK${Math.random().toString(16).slice(2, 10)}`;
    const fromUser = options.from ?? '+15550001111';
    const toUser = options.to ?? 'alice';
    const fromTag = `srv-${Math.random().toString(16).slice(2, 8)}`;
    const display =
      options.fromDisplayName === undefined
        ? ''
        : `"${options.fromDisplayName.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}" `;
    const fromHeader = `${display}<sip:${fromUser}@${this.domain}>;tag=${fromTag}`;
    const toHeader = `<sip:${toUser}@${this.domain}>`;
    const sdp = options.sdp ?? SAMPLE_OFFER_SDP;

    const lines = [
      `INVITE ${this.lastContact} SIP/2.0`,
      `Via: SIP/2.0/WSS ${this.domain};branch=${viaBranch}`,
      'Max-Forwards: 70',
      `To: ${toHeader}`,
      `From: ${fromHeader}`,
      `Call-ID: ${callId}`,
      'CSeq: 1 INVITE',
      `Contact: <sip:edge@${this.domain};transport=ws>`,
      `X-Twilio-CallSid: ${options.callSid ?? 'CA22222222222222222222222222222222'}`,
    ];

    if (options.publicFrom !== undefined) {
      lines.push(`X-VoiceML-From: ${options.publicFrom}`);
    }
    if (options.accountSid) {
      lines.push(`X-Twilio-AccountSid: ${options.accountSid}`);
    }
    if (options.endpointEventsUrl) {
      lines.push(`X-VoiceML-Endpoint-Events: ${options.endpointEventsUrl}`);
    }
    if (options.callerVerified !== undefined) {
      lines.push(`X-Twilio-VerStat: ${options.callerVerified ? 'TN-Validation-Passed-A' : 'TN-Validation-Passed-C'}`);
    }
    if (options.customParams && Object.keys(options.customParams).length > 0) {
      lines.push(`X-VoiceML-Params: ${JSON.stringify(options.customParams)}`);
    }

    lines.push('Content-Type: application/sdp', `Content-Length: ${Buffer.byteLength(sdp)}`, '', sdp);

    this.lastIncomingDialog = {
      callId,
      fromHeader,
      toHeader,
      viaBranch,
      cseq: 1,
      requestUri: this.lastContact,
    };
    this.dialogs.add(callId);

    this.deliverToClient(lines.join('\r\n'));
    return callId;
  }

  /**
   * Cancels the most recent pending incoming INVITE, with the Reason
   * headers given: a proxy names one when another device answered.
   */
  sendIncomingCancel(reasons: string[] = []): void {
    const dlg = this.lastIncomingDialog;
    if (!dlg) {
      throw new Error('No incoming dialog to cancel');
    }

    const msg = [
      `CANCEL ${dlg.requestUri} SIP/2.0`,
      `Via: SIP/2.0/WSS ${this.domain};branch=${dlg.viaBranch}`,
      'Max-Forwards: 70',
      `To: ${dlg.toHeader}`,
      `From: ${dlg.fromHeader}`,
      `Call-ID: ${dlg.callId}`,
      `CSeq: ${dlg.cseq} CANCEL`,
      ...reasons.map((reason) => `Reason: ${reason}`),
      'Content-Length: 0',
      '',
      '',
    ].join('\r\n');

    this.deliverToClient(msg);
  }

  /**
   * Sends a remote BYE on the most recent established outgoing or incoming dialog.
   */
  sendRemoteBye(which: 'outgoing' | 'incoming' = 'outgoing'): void {
    if (which === 'outgoing') {
      const dlg = this.lastOutgoingDialog;
      if (!dlg) {
        throw new Error('No outgoing dialog for remote BYE');
      }
      dlg.remoteCSeq += 1;
      const msg = [
        `BYE ${this.lastContact} SIP/2.0`,
        `Via: SIP/2.0/WSS ${this.domain};branch=z9hG4bKbye${dlg.remoteCSeq}`,
        'Max-Forwards: 70',
        `To: ${dlg.fromHeader}`,
        `From: ${dlg.toHeader}`,
        `Call-ID: ${dlg.callId}`,
        `CSeq: ${dlg.remoteCSeq} BYE`,
        'Content-Length: 0',
        '',
        '',
      ].join('\r\n');
      this.deliverToClient(msg);
      return;
    }

    const dlg = this.lastIncomingDialog;
    if (!dlg) {
      throw new Error('No incoming dialog for remote BYE');
    }
    dlg.cseq += 1;
    const msg = [
      `BYE ${dlg.requestUri} SIP/2.0`,
      `Via: SIP/2.0/WSS ${this.domain};branch=z9hG4bKinbye${dlg.cseq}`,
      'Max-Forwards: 70',
      `To: ${dlg.toHeader}`,
      `From: ${dlg.fromHeader}`,
      `Call-ID: ${dlg.callId}`,
      `CSeq: ${dlg.cseq} BYE`,
      'Content-Length: 0',
      '',
      '',
    ].join('\r\n');
    this.deliverToClient(msg);
  }

  /**
   * Sends a remote in-dialog SIP MESSAGE to the SDK on the active outgoing dialog.
   */
  sendRemoteMessage(payload: object, contentType = 'application/json'): void {
    const dlg = this.lastOutgoingDialog;
    if (!dlg) {
      throw new Error('No outgoing dialog for remote MESSAGE');
    }
    dlg.remoteCSeq += 1;
    const body = JSON.stringify(payload);
    const msg = [
      `MESSAGE ${this.lastContact} SIP/2.0`,
      `Via: SIP/2.0/WSS ${this.domain};branch=z9hG4bKmsg${dlg.remoteCSeq}`,
      'Max-Forwards: 70',
      `To: ${dlg.fromHeader}`,
      `From: ${dlg.toHeader}`,
      `Call-ID: ${dlg.callId}`,
      `CSeq: ${dlg.remoteCSeq} MESSAGE`,
      `Content-Type: ${contentType}`,
      `Content-Length: ${Buffer.byteLength(body)}`,
      '',
      body,
    ].join('\r\n');
    this.deliverToClient(msg);
  }

  /**
   * Sends an in-dialog re-INVITE from the remote side on the active outgoing dialog.
   */
  sendRemoteReInvite(sdp = SAMPLE_OFFER_SDP): void {
    const dlg = this.lastOutgoingDialog;
    if (!dlg) {
      throw new Error('No outgoing dialog for remote re-INVITE');
    }
    dlg.remoteCSeq += 1;
    const msg = [
      `INVITE ${this.lastContact} SIP/2.0`,
      `Via: SIP/2.0/WSS ${this.domain};branch=z9hG4bKreinv${dlg.remoteCSeq}`,
      'Max-Forwards: 70',
      `To: ${dlg.fromHeader}`,
      `From: ${dlg.toHeader}`,
      `Call-ID: ${dlg.callId}`,
      `CSeq: ${dlg.remoteCSeq} INVITE`,
      `Contact: <sip:edge@${this.domain};transport=ws>`,
      'Content-Type: application/sdp',
      `Content-Length: ${Buffer.byteLength(sdp)}`,
      '',
      sdp,
    ].join('\r\n');
    this.deliverToClient(msg);
  }

  /** Acknowledges the answer to the last re-INVITE from the remote side. */
  acknowledgeReInvite(): void {
    const dlg = this.lastOutgoingDialog;
    if (!dlg) {
      throw new Error('No outgoing dialog for ACK');
    }
    this.deliverToClient([
      `ACK ${this.lastContact} SIP/2.0`,
      `Via: SIP/2.0/WSS ${this.domain};branch=z9hG4bKreack${dlg.remoteCSeq}`,
      'Max-Forwards: 70',
      `To: ${dlg.fromHeader}`,
      `From: ${dlg.toHeader}`,
      `Call-ID: ${dlg.callId}`,
      `CSeq: ${dlg.remoteCSeq} ACK`,
      'Content-Length: 0',
      '',
      '',
    ].join('\r\n'));
  }

  /** Sends an in-dialog REFER from the remote side on the active outgoing dialog. */
  sendRemoteRefer(
    target: string,
    options: { replaces?: string; referredBy?: string; referredByHeader?: string; which?: 'outgoing' | 'incoming'; referTo?: string } = {},
  ): void {
    const replaces = options.replaces ? `?Replaces=${encodeURIComponent(options.replaces)}` : '';
    // referTo sends a Refer-To value exactly as given (an encoding that does not decode).
    const referTo = `Refer-To: ${options.referTo ?? `<${target}${replaces}>`}`;
    // referredByHeader sends a Referred-By value exactly as given, line breaks included.
    const by = options.referredByHeader ?? (options.referredBy ? `<${options.referredBy}>` : undefined);
    const referredBy = by === undefined ? [] : [`Referred-By: ${by}`];
    if (options.which === 'incoming') {
      const dlg = this.lastIncomingDialog;
      if (!dlg) {
        throw new Error('No incoming dialog for remote REFER');
      }
      dlg.cseq += 1;
      const msg = [
        `REFER ${dlg.requestUri} SIP/2.0`,
        `Via: SIP/2.0/WSS ${this.domain};branch=z9hG4bKrefer${dlg.cseq}`,
        'Max-Forwards: 70',
        `To: ${dlg.toHeader}`,
        `From: ${dlg.fromHeader}`,
        `Call-ID: ${dlg.callId}`,
        `CSeq: ${dlg.cseq} REFER`,
        referTo,
        ...referredBy,
        `Contact: <sip:edge@${this.domain};transport=ws>`,
        'Content-Length: 0',
        '',
        '',
      ].join('\r\n');
      this.deliverToClient(msg);
      return;
    }

    const dlg = this.lastOutgoingDialog;
    if (!dlg) {
      throw new Error('No outgoing dialog for remote REFER');
    }
    dlg.remoteCSeq += 1;
    const msg = [
      `REFER ${this.lastContact} SIP/2.0`,
      `Via: SIP/2.0/WSS ${this.domain};branch=z9hG4bKrefer${dlg.remoteCSeq}`,
      'Max-Forwards: 70',
      `To: ${dlg.fromHeader}`,
      `From: ${dlg.toHeader}`,
      `Call-ID: ${dlg.callId}`,
      `CSeq: ${dlg.remoteCSeq} REFER`,
      referTo,
      ...referredBy,
      `Contact: <sip:edge@${this.domain};transport=ws>`,
      'Content-Length: 0',
      '',
      '',
    ].join('\r\n');
    this.deliverToClient(msg);
  }

  // --- internal SIP request dispatcher ---

  handleClientMessage(raw: string): void {
    const msg = parseSipMessage(raw);
    this.received.push(msg);

    if (msg.isResponse) {
      // Capture client's To tag on 200 OK to incoming INVITE so we can send ACK / BYE.
      if (msg.statusCode === 200 && this.lastIncomingDialog && headerOf(msg, 'call-id') === this.lastIncomingDialog.callId) {
        const to = headerOf(msg, 'to');
        if (to) {
          this.lastIncomingDialog.toHeader = to;
        }
        const ack = [
          `ACK ${this.lastIncomingDialog.requestUri} SIP/2.0`,
          `Via: SIP/2.0/WSS ${this.domain};branch=z9hG4bKack${this.lastIncomingDialog.cseq}`,
          'Max-Forwards: 70',
          `To: ${this.lastIncomingDialog.toHeader}`,
          `From: ${this.lastIncomingDialog.fromHeader}`,
          `Call-ID: ${this.lastIncomingDialog.callId}`,
          `CSeq: ${this.lastIncomingDialog.cseq} ACK`,
          'Content-Length: 0',
          '',
          '',
        ].join('\r\n');
        queueMicrotask(() => this.deliverToClient(ack));
      }
      return;
    }

    const contact = headerOf(msg, 'contact');
    if (contact && !/;expires=0\b/.test(contact)) {
      const m = /<([^>]+)>/.exec(contact);
      if (m) {
        this.lastContact = m[1];
      }
    }

    switch (msg.method) {
      case 'REGISTER':
        this.handleRegister(msg);
        break;
      case 'INVITE':
        this.handleInvite(msg);
        break;
      case 'CANCEL':
        this.handleCancel(msg);
        break;
      case 'BYE':
        this.handleBye(msg);
        break;
      case 'INFO':
        if (this.dialogs.has(headerOf(msg, 'call-id') ?? '')) {
          this.reply(msg, this.script.infoStatus, this.script.infoStatus === 200 ? 'OK' : 'Server Error');
        } else {
          this.reply(msg, 481, 'Call/Transaction Does Not Exist');
        }
        break;
      case 'MESSAGE':
        if (this.dialogs.has(headerOf(msg, 'call-id') ?? '')) {
          this.reply(msg, this.script.messageStatus, this.script.messageStatus === 200 ? 'OK' : 'Forbidden');
        } else if (/;tag=/i.test(headerOf(msg, 'to') ?? '')) {
          this.reply(msg, 481, 'Call/Transaction Does Not Exist');
        } else {
          this.handleText(msg);
        }
        break;
      case 'ACK':
        break;
      case 'SUBSCRIBE':
        this.handleSubscribe(msg);
        break;
      case 'PUBLISH':
        this.handlePublish(msg);
        break;
      default:
        this.reply(msg, 200, 'OK');
        break;
    }
  }

  /** The subscription a SUBSCRIBE made or refreshed last. */
  get lastSubscriptionMade(): FakeSubscription | undefined {
    return this.lastSubscription;
  }

  /**
   * Sends a NOTIFY on a subscription, as the presence server does when the
   * state it watches changes. A `cseq` lower than the last one sent, or the
   * same, is out of order or a duplicate.
   */
  sendNotify(options: FakeNotify = {}): void {
    // A dialog the registrar let go can still be sent on, as a notifier that
    // has not heard of the un-subscribe would.
    const record = options.callId === undefined ? this.lastSubscription : this.subscriptions.get(options.callId) ?? this.lastSubscription;
    if (!record || (options.callId !== undefined && record.callId !== options.callId)) {
      throw new Error('No subscription to send a NOTIFY on');
    }
    const request = this.notifyRequest(record, options);
    // As the platform would: after the answer to the request, never inside it.
    queueMicrotask(() => this.deliverToClient(request));
  }

  /** The NOTIFY request itself: in the dialog, with its state and its document. */
  private notifyRequest(record: FakeSubscription, options: FakeNotify): string {
    // The sequence counts on from the highest number sent, as a notifier's does.
    const cseq = options.cseq ?? record.cseq + 1;
    record.cseq = Math.max(record.cseq, cseq);
    // A NOTIFY sent out of order or twice is its own transaction, as a broken
    // or retransmitted one would be: with the same branch it would only be
    // absorbed as a retransmission and answered with the answer given before.
    const own = options.cseq === undefined ? '' : `x${Math.random().toString(16).slice(2, 8)}`;
    const event = record.event as 'dialog' | 'message-summary' | 'presence';
    const body = options.body ?? this.script.notifyBodies?.[event] ?? SAMPLE_NOTIFY_BODY[event];
    const contentType = options.contentType ?? EVENT_CONTENT_TYPES[event];
    return [
      `NOTIFY ${record.requestUri} SIP/2.0`,
      `Via: SIP/2.0/WSS ${this.domain};branch=z9hG4bKnotify${record.callId}${cseq}${own}`,
      'Max-Forwards: 70',
      `To: ${record.subscriber}`,
      `From: ${record.notifier}`,
      `Call-ID: ${record.callId}`,
      `CSeq: ${cseq} NOTIFY`,
      `Contact: <sip:edge@${this.domain};transport=ws>`,
      `Event: ${options.event ?? record.event}`,
      this.subscriptionStateLine(record, options),
      ...(body === '' ? [] : [`Content-Type: ${contentType}`]),
      `Content-Length: ${Buffer.byteLength(body)}`,
      '',
      body,
    ].join('\r\n');
  }

  private subscriptionStateLine(record: FakeSubscription, options: FakeNotify): string {
    const state = options.state ?? this.script.subscribeState ?? 'active';
    return `Subscription-State: ${state}`
      + (state === 'terminated' ? '' : `;expires=${record.expires}`)
      + (options.reason ? `;reason=${options.reason}` : '')
      + (options.retryAfter === undefined ? '' : `;retry-after=${options.retryAfter}`);
  }

  /** Ends every subscription, as a notifier does when the subscriber did not refresh in time. */
  expireSubscriptions(reason = 'timeout', retryAfter?: number): void {
    for (const callId of [...this.subscriptions.keys()]) {
      this.terminateSubscription(callId, reason, retryAfter);
    }
  }

  /** Ends one subscription with a terminating NOTIFY. */
  terminateSubscription(callId: string, reason?: string, retryAfter?: number): void {
    if (!this.subscriptions.has(callId)) {
      throw new Error(`No subscription ${callId} to terminate`);
    }
    this.subscriptions.delete(callId);
    this.sendNotify({ callId, state: 'terminated', reason, retryAfter });
  }

  /** Forgets every publication, as the presence server does when they expire: the next change is answered 412. */
  expirePublications(): void {
    this.publications.clear();
  }

  private handleSubscribe(msg: ParsedSipMessage): void {
    const status = this.script.eventChallenge ?? 401;
    if (this.script.challengeEvents && !this.authenticate(msg, this.eventAuthorization(msg, status), 'SUBSCRIBE', status)) {
      return;
    }
    const { callId, record, inDialog, asked } = this.subscribeFacts(msg);
    if (!inDialog && this.senderOf(msg).split('@')[1] !== this.requestedOf(msg).split('@')[1]) {
      this.reply(msg, 404, 'User Not Found');
      return;
    }
    if (inDialog && !record) {
      this.reply(msg, 481, 'Call/Transaction Does Not Exist');
      return;
    }
    if (asked === 0) {
      this.removeSubscription(msg, record, callId);
    } else if (record) {
      this.refreshSubscription(msg, record, asked);
    } else if (!this.refuseSubscription(msg)) {
      this.makeSubscription(msg, callId, asked);
    }
  }

  /** The address in From. The platform compares it with the one asked for: a watcher or publisher of another domain gets 404. */
  private senderOf(msg: ParsedSipMessage): string {
    return /sips?:([^>;]+)/i.exec(headerOf(msg, 'from') ?? '')?.[1].toLowerCase() ?? '';
  }

  private requestedOf(msg: ParsedSipMessage): string {
    return (msg.requestUri ?? '').replace(/^sips?:/i, '').toLowerCase();
  }

  /** What a SUBSCRIBE names: its dialog, whether it is inside one, and the lifetime it asks for. */
  private subscribeFacts(msg: ParsedSipMessage): { callId: string; record: FakeSubscription | undefined; inDialog: boolean; asked: number } {
    const callId = headerOf(msg, 'call-id') ?? '';
    return {
      callId,
      record: this.subscriptions.get(callId),
      inDialog: /;tag=/i.test(headerOf(msg, 'to') ?? ''),
      asked: Number(headerOf(msg, 'expires') ?? '3600'),
    };
  }

  /** The un-subscribe: its 200, and a NOTIFY that says the subscription is terminated. */
  private removeSubscription(msg: ParsedSipMessage, record: FakeSubscription | undefined, callId: string): void {
    this.subscriptions.delete(callId);
    this.reply(msg, 200, 'OK', ['Expires: 0']);
    if (record) {
      this.sendNotify({ callId, state: 'terminated' });
    }
  }

  private eventAuthorization(msg: ParsedSipMessage, status: 401 | 407): string | undefined {
    return headerOf(msg, status === 401 ? 'authorization' : 'proxy-authorization');
  }

  private grantedSubscription(asked: number): number {
    return Number(this.script.subscribeExpires ?? asked);
  }

  /** A refusal the script asks for on an initial SUBSCRIBE; whether it gave one. */
  private refuseSubscription(msg: ParsedSipMessage): boolean {
    const refusal = this.script.subscribeReject;
    if (refusal) {
      this.reply(msg, refusal.status, refusal.reason, refusal.retryAfter === undefined ? [] : [`Retry-After: ${refusal.retryAfter}`]);
      return true;
    }
    const minimum = this.script.subscribeAlwaysTooBrief ?? this.script.subscribeTooBrief;
    if (minimum !== undefined) {
      this.script.subscribeTooBrief = undefined;
      this.reply(msg, 423, 'Interval Too Brief', [`Min-Expires: ${minimum}`]);
      return true;
    }
    return false;
  }

  /** A subscription made: its dialog kept, its 200 sent, and the NOTIFY that makes it. */
  private makeSubscription(msg: ParsedSipMessage, callId: string, asked: number): void {
    const target = uriUser(headerOf(msg, 'to')) ?? 'watched';
    const contact = /<([^>]+)>/.exec(headerOf(msg, 'contact') ?? '')?.[1] ?? this.lastContact;
    const made: FakeSubscription = {
      callId,
      event: headerOf(msg, 'event')?.split(';')[0].trim() ?? '',
      target: `${target}@${this.domain}`,
      subscriber: headerOf(msg, 'from') ?? '',
      notifier: `<sip:${target}@${this.domain}>;tag=nt-${Math.random().toString(16).slice(2, 8)}`,
      requestUri: contact,
      cseq: 0,
      expires: this.grantedSubscription(asked),
    };
    this.subscriptions.set(callId, made);
    this.lastSubscription = made;
    this.reply(msg, 200, 'OK', [`Expires: ${made.expires}`]);
    if (this.script.subscribeNotify !== false) {
      this.sendNotify({ callId });
    }
  }

  /** A refresh inside the dialog: the lifetime is granted again, and a NOTIFY follows. */
  private refreshSubscription(msg: ParsedSipMessage, record: FakeSubscription, asked: number): void {
    const refusal = this.script.refreshReject;
    if (refusal) {
      this.reply(msg, refusal.status, refusal.reason);
      return;
    }
    record.expires = this.grantedSubscription(asked);
    this.lastSubscription = record;
    this.reply(msg, 200, 'OK', [`Expires: ${record.expires}`]);
    if (this.script.subscribeNotify !== false) {
      this.sendNotify({ callId: record.callId });
    }
  }

  private handlePublish(msg: ParsedSipMessage): void {
    const status = this.script.eventChallenge ?? 401;
    if (this.script.challengeEvents && !this.authenticate(msg, this.eventAuthorization(msg, status), 'PUBLISH', status)) {
      return;
    }
    const [sender, requested] = [this.senderOf(msg), this.requestedOf(msg)];
    if (sender !== requested) {
      const sameDomain = sender.split('@')[1] === requested.split('@')[1];
      this.reply(msg, sameDomain ? 403 : 404, sameDomain ? 'Forbidden' : 'User Not Found');
      return;
    }
    if (this.tooBriefPublish(msg) || this.refusingPublish(msg)) {
      return;
    }
    const etag = headerOf(msg, 'sip-if-match');
    if (etag !== undefined && (!this.publications.has(etag) || this.publications.get(etag)?.target !== msg.requestUri)) {
      // No publication has that entity tag: it expired, or there never was one.
      this.reply(msg, 412, 'Conditional Request Failed');
      return;
    }
    const asked = Number(headerOf(msg, 'expires') ?? '3600');
    if (asked === 0) {
      this.removePublication(etag, msg);
    } else {
      this.keepPublication(msg, etag, asked);
    }
  }

  /** Whether the platform says nothing, or refuses, as the script asks it to. */
  private refusingPublish(msg: ParsedSipMessage): boolean {
    const refusal = this.script.publishReject;
    if (refusal) {
      this.reply(msg, refusal.status, refusal.reason);
    }
    return this.script.publishSilent === true || refusal !== undefined;
  }

  /** A 423 the script asks for once on a publication that is not a removal, naming its Min-Expires; whether it gave one. */
  private tooBriefPublish(msg: ParsedSipMessage): boolean {
    const minimum = this.script.publishTooBrief;
    const asked = Number(headerOf(msg, 'expires') ?? '3600');
    if (minimum === undefined || asked === 0) {
      return false;
    }
    this.script.publishTooBrief = undefined;
    this.reply(msg, 423, 'Interval Too Brief', [`Min-Expires: ${minimum}`]);
    return true;
  }

  private removePublication(etag: string | undefined, msg: ParsedSipMessage): void {
    this.publications.delete(etag ?? '');
    this.reply(msg, 200, 'OK', ['Expires: 0']);
  }

  /** A publication taken: kept under its entity tag, a new one for a new publication or when the script rotates it. */
  private keepPublication(msg: ParsedSipMessage, etag: string | undefined, asked: number): void {
    this.publishes.push(msg);
    const granted = Number(this.script.publishExpires ?? asked);
    const rotated = !etag || this.script.publishRotatesEtag === true;
    if (etag && rotated) {
      this.publications.delete(etag);
    }
    const tag = rotated ? `etag-${(this.publishCount += 1)}` : etag!;
    this.publications.set(tag, {
      target: msg.requestUri ?? '',
      event: headerOf(msg, 'event') ?? '',
      contentType: headerOf(msg, 'content-type') ?? '',
      body: msg.body,
      expires: granted,
    });
    this.reply(msg, 200, 'OK', [
      ...(this.script.publishWithoutEtag ? [] : [`SIP-ETag: ${tag}`]),
      `Expires: ${granted}`,
    ]);
  }

  /** A MESSAGE outside a dialog: a text, which the edge challenges and then takes or refuses. */
  private handleText(msg: ParsedSipMessage): void {
    if (!this.authenticate(msg, headerOf(msg, 'authorization'), 'MESSAGE', 401)) {
      return;
    }
    this.texts.push(msg);
    if (this.script.textStatus !== undefined) {
      this.reply(msg, this.script.textStatus, this.script.textStatus < 300 ? 'Accepted' : 'Refused');
    }
  }

  /** Sends the client a MESSAGE outside a dialog, as the edge relays or replays a text. */
  sendText(options: { from: string; body: string; contentType: string; callId: string }): void {
    this.deliverToClient(
      [
        `MESSAGE ${this.lastContact} SIP/2.0`,
        `Via: SIP/2.0/WSS ${this.domain};branch=z9hG4bK${options.callId}`,
        'Max-Forwards: 70',
        `To: <sip:alice@${this.domain}>`,
        `From: <${options.from}>;tag=t${options.callId}`,
        `Call-ID: ${options.callId}`,
        'CSeq: 1 MESSAGE',
        `Content-Type: ${options.contentType}`,
        `Content-Length: ${Buffer.byteLength(options.body)}`,
        '',
        options.body,
      ].join('\r\n'),
    );
  }

  private routeHeaders(): string[] {
    const { edge, home } = this.script.route ?? {};
    return [
      ...(edge ? [`X-VoiceML-Edge: ${edge}`] : []),
      ...(home ? [`X-VoiceML-Home: ${home}`] : []),
    ];
  }

  private handleRegister(msg: ParsedSipMessage): void {
    const auth = headerOf(msg, 'authorization');
    if (this.script.challengeRegister && !this.authenticate(msg, auth, 'REGISTER', 401)) {
      return;
    }

    if (this.script.staleRegister) {
      this.script.staleRegister = false;
      this.issueChallenge(msg, 401, true);
      return;
    }

    // Capture the old exchange's metadata before its response is delayed. The
    // gate is one-shot so the replacement registration can complete normally.
    const endpointEventsUrl = this.script.endpointEventsUrl;
    const gate = this.script.registerGate;
    this.script.registerGate = undefined;
    const answer = (): void => {
      if (this.script.registerReject) {
        const { status, reason, errorCode } = this.script.registerReject;
        const extra = errorCode !== undefined ? [`X-Twilio-Error: ${errorCode}`] : [];
        this.reply(msg, status, reason, extra);
        return;
      }
      if (this.script.registerTooBrief !== undefined) {
        const minimum = this.script.registerTooBrief;
        this.script.registerTooBrief = undefined;
        this.reply(msg, 423, 'Interval Too Brief', [`Min-Expires: ${minimum}`]);
        return;
      }

      const granted = this.script.registerExpires;
      const expires = granted ?? headerOf(msg, 'expires') ?? '600';
      const contact = headerOf(msg, 'contact') ?? `<${this.lastContact}>`;
      // A registrar that grants less than the REGISTER asked for rewrites
      // the expires parameter of the contact; one that grants what was asked
      // keeps the request's own.
      const contactHeader = granted
        ? contact.replace(/;expires=\d+/i, `;expires=${granted}`)
        : contact.includes('expires=') ? contact : `${contact};expires=${expires}`;
      this.bind(headerOf(msg, 'to') ?? '', contactHeader);
      const others = (this.script.otherBindings ?? []).map((binding) => `Contact: ${binding}`);
      const domain = this.script.registeredDomain ? [`X-VoiceML-Domain: ${this.script.registeredDomain}`] : [];
      this.reply(msg, 200, 'OK', [...others, ...domain, ...this.routeHeaders(), `Contact: ${contactHeader}`, `Expires: ${expires}`], '', undefined, endpointEventsUrl);
    };
    if (gate) {
      void gate.then(answer);
    } else {
      answer();
    }
  }

  private bind(to: string, contact: string): void {
    const address = /sip:([^>;]+)/.exec(to)?.[1] ?? '';
    const uri = /<([^>]+)>/.exec(contact)?.[1] ?? '';
    const contacts = this.bindings.get(address) ?? new Set();
    this.bindings.set(address, contacts);
    if (/;expires=0\b/.test(contact)) {
      contacts.delete(uri);
    } else {
      contacts.add(uri);
    }
  }

  private handleInvite(msg: ParsedSipMessage): void {
    const proxyAuth = headerOf(msg, 'proxy-authorization');
    if (this.script.challengeInvite && !this.authenticate(msg, proxyAuth, 'INVITE', 407)) {
      return;
    }

    const behavior = this.script.inviteBehavior;
    if (behavior.mode === 'never-answer') {
      // Nothing comes back: the re-INVITE hangs, which is how hold() learns
      // to stop waiting.
      return;
    }
    if (behavior.mode === 'reject') {
      const extra = behavior.errorCode !== undefined ? [`X-Twilio-Error: ${behavior.errorCode}`] : [];
      if (behavior.ringCallSid) {
        // The target rings, named by its own CallSid, before it refuses.
        this.reply(msg, 180, 'Ringing', [
          `Contact: <sip:edge@${this.domain};transport=ws>`,
          ...this.routeHeaders(),
          `X-Twilio-CallSid: ${behavior.ringCallSid}`,
        ], '', 'rang');
        setTimeout(() => this.reply(msg, behavior.status, behavior.reason, extra), 0);
        return;
      }
      this.reply(msg, behavior.status, behavior.reason, extra);
      return;
    }

    const toTag = `out-${Math.random().toString(16).slice(2, 8)}`;
    const callId = headerOf(msg, 'call-id') ?? '';
    const fromHeader = headerOf(msg, 'from') ?? '';
    const rawTo = headerOf(msg, 'to') ?? '';
    const toHeader = rawTo.includes(';tag=') ? rawTo : `${rawTo};tag=${toTag}`;

    // A re-INVITE goes on in the dialog, whose far side has counted its own requests.
    const remoteCSeq = this.lastOutgoingDialog?.callId === callId ? this.lastOutgoingDialog.remoteCSeq : 100;
    this.lastOutgoingDialog = { callId, fromHeader, toHeader, toTag, remoteCSeq };
    this.dialogs.add(callId);

    const ringCode = behavior.ringCode ?? 180;
    const ringReason = ringCode === 183 ? 'Session Progress' : 'Ringing';
    const ringHeaders: string[] = [`Contact: <sip:edge@${this.domain};transport=ws>`, ...this.routeHeaders()];
    if (behavior.callSid) {
      ringHeaders.push(`X-Twilio-CallSid: ${behavior.callSid}`);
    }

    if (behavior.mode === 'answer' && behavior.ringReconnect) {
      ringHeaders.push(`X-VoiceML-Reconnect: ${behavior.ringReconnect}`);
    }

    this.reply(msg, ringCode, ringReason, ringHeaders, behavior.ringWithSdp ? SAMPLE_ANSWER_SDP : '', toTag);

    if (behavior.mode === 'answer') {
      const okHeaders: string[] = [`Contact: <sip:edge@${this.domain};transport=ws>`, ...this.routeHeaders()];
      if (behavior.callSid) {
        okHeaders.push(`X-Twilio-CallSid: ${behavior.callSid}`);
      }
      if (behavior.accountSid) {
        okHeaders.push(`X-Twilio-AccountSid: ${behavior.accountSid}`);
      }
      if (behavior.answerReconnect) {
        okHeaders.push(`X-VoiceML-Reconnect: ${behavior.answerReconnect}`);
      }
      if (behavior.endpointEvents) {
        okHeaders.push(`X-VoiceML-Endpoint-Events: ${behavior.endpointEvents}`);
      }
      this.reply(msg, 200, 'OK', okHeaders, SAMPLE_ANSWER_SDP, toTag);
    }
  }

  rejectRingingCall(errorCode?: number, status: number = 486, reason = 'Busy Here'): void {
    const dialog = this.lastOutgoingDialog;
    const invite = [...this.received].reverse().find((m) =>
      !m.isResponse && m.method === 'INVITE' && headerOf(m, 'call-id') === dialog?.callId);
    if (!dialog || !invite) throw new Error('No outgoing INVITE');
    const extra = errorCode === undefined ? [] : [`X-Twilio-Error: ${errorCode}`];
    this.reply(invite, status, reason, extra, '', dialog.toTag);
  }

  /** Rings for the last INVITE, one that `never-answer` left without a response. */
  ringUnansweredInvite(): void {
    const invite = [...this.received].reverse().find((m) => !m.isResponse && m.method === 'INVITE');
    if (!invite) throw new Error('No outgoing INVITE');
    this.reply(invite, 180, 'Ringing', [`Contact: <sip:edge@${this.domain};transport=ws>`], '', 'late-ring');
  }

  /** Answers a ring-only outgoing INVITE with 200 and the answer SDP. */
  answerRingingCall(): void {
    const dialog = this.lastOutgoingDialog;
    const invite = [...this.received].reverse().find((m) =>
      !m.isResponse && m.method === 'INVITE' && headerOf(m, 'call-id') === dialog?.callId);
    if (!dialog || !invite) throw new Error('No outgoing INVITE');
    this.reply(invite, 200, 'OK', [`Contact: <sip:edge@${this.domain};transport=ws>`], SAMPLE_ANSWER_SDP, dialog.toTag);
  }

  private handleCancel(msg: ParsedSipMessage): void {
    const invite = [...this.received]
      .reverse()
      .find((m) => !m.isResponse && m.method === 'INVITE' && headerOf(m, 'call-id') === headerOf(msg, 'call-id'));
    if (!invite) {
      this.reply(msg, 481, 'Call/Transaction Does Not Exist');
      return;
    }
    this.reply(msg, 200, 'OK');
    this.reply(invite, 487, 'Request Terminated');
  }

  private handleBye(msg: ParsedSipMessage): void {
    const callId = headerOf(msg, 'call-id') ?? '';
    if (!this.dialogs.has(callId)) {
      this.reply(msg, 481, 'Call/Transaction Does Not Exist');
      return;
    }
    this.dialogs.delete(callId);
    this.reply(msg, 200, 'OK');
  }

  /**
   * Challenges an unauthenticated or stale request, and checks the digest of
   * an authenticated one: the response must be made with the token the
   * request carries, the nonce must be the one the registrar issued and
   * unused since, and the digest username must be the user the request
   * speaks for (its To on a REGISTER, its From on an INVITE).
   */
  private authenticate(msg: ParsedSipMessage, auth: string | undefined, method: 'REGISTER' | 'INVITE' | 'MESSAGE' | 'SUBSCRIBE' | 'PUBLISH', status: 401 | 407): boolean {
    if (!auth) {
      this.issueChallenge(msg, status);
      return false;
    }

    const digest = parseDigestHeader(auth);
    if (!this.issuedNonces.has(digest.nonce)) {
      this.issueChallenge(msg, status);
      return false;
    }

    const token = digest.token;
    if (!token || !verifyDigest(digest, method, token)) {
      this.reply(msg, 403, 'Forbidden', ['X-Twilio-Error: 31204']);
      return false;
    }

    const user = method === 'REGISTER' ? uriUser(headerOf(msg, 'to')) : uriUser(headerOf(msg, 'from'));
    if (user !== undefined && digest.username !== user) {
      this.reply(msg, 403, 'Forbidden', ['X-Twilio-Error: 31201']);
      return false;
    }

    this.issuedNonces.delete(digest.nonce);
    return true;
  }

  private issueChallenge(msg: ParsedSipMessage, status: 401 | 407, stale = false): void {
    const header = status === 401 ? 'WWW-Authenticate' : 'Proxy-Authenticate';
    const reason = status === 401 ? 'Unauthorized' : 'Proxy Authentication Required';
    this.reply(msg, status, reason, [
      `${header}: Digest realm="${this.realm}", nonce="${this.nextNonce()}", algorithm=MD5, qop="auth"${stale ? ', stale=true' : ''}`,
    ]);
  }

  private reply(
    req: ParsedSipMessage,
    status: number,
    reason: string,
    extraHeaders: string[] = [],
    body = '',
    toTag?: string,
    endpointEventsUrl = this.script.endpointEventsUrl,
  ): void {
    const via = req.headers.via ?? [];
    const from = headerOf(req, 'from') ?? '';
    const rawTo = headerOf(req, 'to') ?? '';
    const to = toTag && !rawTo.includes(';tag=') ? `${rawTo};tag=${toTag}` : rawTo;
    const callId = headerOf(req, 'call-id') ?? '';
    const cseq = headerOf(req, 'cseq') ?? '';

    const lines = [
      `SIP/2.0 ${status} ${reason}`,
      ...via.map((v) => `Via: ${v}`),
      `From: ${from}`,
      `To: ${to}`,
      `Call-ID: ${callId}`,
      `CSeq: ${cseq}`,
      ...extraHeaders,
      ...(endpointEventsUrl && status >= 200 && status < 300
        ? [`X-VoiceML-Endpoint-Events: ${endpointEventsUrl}`]
        : []),
    ];

    if (body) {
      lines.push('Content-Type: application/sdp');
    }
    lines.push(`Content-Length: ${Buffer.byteLength(body)}`, '', body);

    const serialized = lines.join('\r\n');
    const origin = this.origins.get(callId);
    queueMicrotask(() => this.deliverToClient(serialized, origin));
  }

  // An answer goes back over the connection its request came by: a client
  // that changes its identity has two for a moment. One whose connection is
  // gone goes to the client's present one.
  private deliverToClient(raw: string, origin?: InMemorySipTransport): void {
    const transport = origin?.isConnected() ? origin : this.activeTransport;
    if (transport?.isConnected()) {
      transport.onMessage?.(raw);
    }
  }
}

function bindTransportConstructor(
  registrar: FakeRegistrar,
): new (logger: unknown, options: unknown) => SipTransportInterface {
  return class BoundInMemoryTransport extends InMemorySipTransport {
    constructor() {
      super(registrar);
    }
  };
}

export class InMemorySipTransport implements SipTransportInterface {
  readonly protocol = 'WSS';
  private stateValue: TransportState = TransportState.Disconnected;
  private readonly emitter = new SimpleSipEmitter<TransportState>();
  private readonly registrar: FakeRegistrar;

  onConnect: (() => void) | undefined;
  onDisconnect: ((error?: Error) => void) | undefined;
  onMessage: ((message: string) => void) | undefined;
  /** Rejects a connect() the script's gate holds, as sip.js rejects a pending connect that leaves Connecting. */
  private connectGateAbort: ((error: Error) => void) | undefined;
  /** Rejects a disconnect() the script's barrier holds, as a connect() over it rejects sip.js's disconnect promise. */
  private disconnectAbort: ((error: Error) => void) | undefined;
  private disconnectPending: Promise<void> | undefined;

  constructor(registrar: FakeRegistrar) {
    this.registrar = registrar;
    this.registrar.activeTransport = this;
  }

  get state(): TransportState {
    return this.stateValue;
  }

  get stateChange(): SipEmitter<TransportState> {
    return this.emitter;
  }

  isConnected(): boolean {
    return this.stateValue === TransportState.Connected;
  }

  async connect(): Promise<void> {
    if (this.stateValue === TransportState.Connected) {
      return;
    }

    // A connect over a disconnect still in flight aborts it, as sip.js's
    // Disconnecting -> Connecting transition rejects the disconnect promise
    // ("Disconnect aborted."); the aborted close then neither transitions
    // nor fires onDisconnect when the barrier releases, as sip.js ignores
    // the old socket's late close event.
    const abortClose = this.disconnectAbort;
    this.disconnectAbort = undefined;
    this.disconnectPending = undefined;
    abortClose?.(new Error('Disconnect aborted.'));

    this.registrar.connectCount += 1;
    this.transition(TransportState.Connecting);

    if (this.registrar.script.connectError) {
      const err = this.registrar.script.connectError;
      this.transition(TransportState.Disconnected);
      throw err;
    }

    const gate = this.registrar.script.connectGate;
    if (gate) {
      try {
        await new Promise<void>((resolve, reject) => {
          this.connectGateAbort = reject;
          void gate.then(resolve, reject);
        });
      } catch (error) {
        this.transition(TransportState.Disconnected);
        throw error;
      } finally {
        this.connectGateAbort = undefined;
      }
    }

    this.transition(TransportState.Connected);
    this.onConnect?.();
  }

  disconnect(): Promise<void> {
    if (this.stateValue === TransportState.Disconnected) {
      return Promise.resolve();
    }
    if (this.disconnectPending) {
      // As sip.js: already disconnecting.
      return this.disconnectPending;
    }

    const wasConnected = this.stateValue === TransportState.Connected;
    const abort = this.connectGateAbort;
    this.connectGateAbort = undefined;
    this.transition(TransportState.Disconnecting);
    abort?.(new Error('Connect aborted.'));
    this.disconnectPending = new Promise<void>((resolve, reject) => {
      this.disconnectAbort = reject;
      void (async () => {
        await this.registrar.script.disconnectBarrier;
        if (this.disconnectAbort !== reject) {
          return; // a connect() took over: the old socket's late close is ignored
        }
        this.disconnectAbort = undefined;
        this.disconnectPending = undefined;
        this.transition(TransportState.Disconnected);
        if (wasConnected) {
          this.onDisconnect?.();
        }
        resolve();
      })();
    });
    // An abort rejects it; whoever holds it (the suspension) has its catch.
    void this.disconnectPending.catch(() => undefined);
    return this.disconnectPending;
  }

  async dispose(): Promise<void> {
    await this.disconnect();
  }

  async send(message: string): Promise<void> {
    if (this.stateValue !== TransportState.Connected) {
      throw new Error('Transport not connected');
    }
    this.registrar.origins.set(headerOf(parseSipMessage(message), 'call-id') ?? '', this);
    this.registrar.handleClientMessage(message);
  }

  simulateDrop(error: Error): void {
    if (this.stateValue !== TransportState.Connected) {
      return;
    }
    this.transition(TransportState.Disconnected);
    this.onDisconnect?.(error);
  }

  private transition(next: TransportState): void {
    if (next === this.stateValue) {
      return;
    }
    this.stateValue = next;
    this.emitter.emit(next);
  }
}
