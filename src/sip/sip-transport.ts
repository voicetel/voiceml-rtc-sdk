// SIP-over-WebSocket transport implemented on sip.js 0.21.2.
//
// Owns the UserAgent, Registerer, reconnection backoff, browser online /
// visibility wake hooks, codec negotiation, ICE configuration, and the
// per-request access-token digest authentication hook.
//
// No socket is opened on construction or on updateToken(): a connection is
// established lazily on the first register() or connect().

import type {
  Invitation,
  Registerer,
  Session,
  SessionDescriptionHandler,
  SessionDescriptionHandlerFactory,
  SessionDescriptionHandlerModifier,
  SessionDescriptionHandlerOptions,
  UserAgent,
  UserAgentOptions,
} from 'sip.js' with { 'resolution-mode': 'import' };
import { Emitter } from '../emitter.js';
import { ErrorCode, InvalidArgumentError, asVoiceMLError, voiceMLError } from '../errors.js';
import type { VoiceMLError } from '../errors.js';
import { Logger } from '../logger.js';
import { buildPushContactParams } from '../push/contact-params.js';
import { PushContact } from '../push/push-contact.js';
import { PushWakeController } from '../push/wake-controller.js';
import type { PushAdapter, PushNotification } from '../push/types.js';
import type { Transport, TransportEvents } from '../transport.js';
import { VERSION } from '../version.js';
import {
  installTokenAuthentication,
  mapSipResponseError,
  requireMembers,
  resolveTokenCredentials,
} from './auth.js';
import type { CredentialsResolver, SipCredentials } from './auth.js';
import { logCall } from './call-log.js';
import { DEFAULT_CODEC_PREFERENCES, createCodecModifier, limitAverageBitrate } from './codecs.js';
import { supportIceRestart } from './ice-restart.js';
import { Liveness, WAKE_ANSWER_MS } from './liveness.js';
import { PlaybackError } from './playback.js';
import { SipTransportCall, encodeParamHeaders } from './sip-call.js';
import type { SipCallMediaConfig } from './sip-call.js';
import { RegistrationPolicy } from './registration-policy.js';

type SipModule = typeof import('sip.js', { with: { 'resolution-mode': 'import' } });
let cachedSipModule: Promise<SipModule> | undefined;

function loadSipModule(): Promise<SipModule> {
  cachedSipModule ??= import('sip.js');
  return cachedSipModule;
}

/**
 * A call is set up without any: the media server has a public address and
 * learns the client's from its checks. An ICE restart is another matter. When
 * the called side restarts in Firefox, the media server has to be told an
 * address it can reach, or the audio is lost about half of the time. See
 * ice-restart.ts.
 */
export const DEFAULT_ICE_SERVERS: readonly RTCIceServer[] = [{ urls: 'stun:stun.l.google.com:19302' }];
const DEFAULT_REGISTER_EXPIRES = 600;
const DEFAULT_RECONNECT_MIN_MS = 1_000;
const DEFAULT_RECONNECT_MAX_MS = 30_000;
const DEFAULT_KEEP_ALIVE_INTERVAL_MS = 30_000;
/** How long destroy() waits for the registrar to let the registration go. */
const UNREGISTER_DEADLINE_MS = 1_500;
const DEFAULT_DTMF_PAUSE_MS = 500;
/** sip.js waits 5000 ms, which is the delay of every call where STUN is blocked. */
const DEFAULT_ICE_GATHERING_TIMEOUT_MS = 2_000;
/**
 * How long a hangup is kept for signalling to come back. After that the
 * platform has ended the call for want of media.
 */
const UNSENT_LIFETIME_MS = 60_000;
const DEFAULT_OUTGOING_TARGET = 'client';
/**
 * How long a call may ring here before sip.js declines it by itself, in
 * seconds. When to give up is the caller's to say, and the platform's, where
 * a <Dial> rings for 600 seconds at most. sip.js would give up after 60.
 */
const NO_ANSWER_TIMEOUT_S = 660;
/** How long a REGISTER may go unanswered before the connection is checked. */
const REGISTER_ANSWER_MS = 10_000;

/**
 * Configuration for SipTransport.
 */
export interface SipTransportOptions {
  /**
   * Secure WebSocket URI of the SIP edge. Defaults to port 8443 of a
   * `*.vml.voice.tel` domain, whose name leads to the nearest node. Any
   * other domain needs it.
   */
  server?: string | undefined;

  /** SIP registrar domain for this client (e.g. `example.vml.voice.tel`). */
  domain: string;

  /**
   * Maps the raw access token to SIP digest credentials.
   * Defaults to `resolveTokenCredentials` (`grants.identity` + token as password).
   */
  credentials?: CredentialsResolver | undefined;

  /** Optional mobile push bridge used for RFC 8599 registration and wake recovery. */
  push?: PushAdapter | undefined;

  /** ICE servers passed to WebRTC peer connections. Defaults to public STUN. */
  iceServers?: readonly RTCIceServer[] | undefined;

  /**
   * How long a call waits for its ICE candidates before it is sent with
   * those there are, in milliseconds. It waits this long only where a server
   * of `iceServers` does not answer. Defaults to 2000.
   */
  iceGatheringTimeoutMs?: number | undefined;

  /**
   * Preferred audio codecs in priority order. The others the browser has
   * follow. Defaults to `['opus', 'pcmu', 'pcma', 'g729']`.
   */
  codecPreferences?: readonly string[] | undefined;

  /**
   * The only audio codecs to offer and to answer with, in the order of
   * `codecPreferences`. CN and telephone-event stay. Defaults to all the
   * browser has.
   */
  codecs?: readonly string[] | undefined;

  /**
   * The average bitrate at which the far side is asked to send Opus at most,
   * in bits a second, from 6000 to 510000. Any other value is ignored.
   */
  maxAverageBitrate?: number | undefined;

  /** SIP REGISTER expiration interval in seconds. Defaults to 600. */
  registerExpires?: number | undefined;

  /** Initial reconnect backoff delay in milliseconds. Defaults to 1000. */
  reconnectMinMs?: number | undefined;

  /** Maximum reconnect backoff delay in milliseconds. Defaults to 30000. */
  reconnectMaxMs?: number | undefined;

  /** Randomize each retry between half and all of its backoff. Defaults to true. */
  reconnectJitter?: boolean | undefined;

  /**
   * How often the platform is asked whether the signalling connection still
   * works, in milliseconds. One that does not answer within 10 seconds is
   * given up and opened again. The connection is also checked whenever the
   * browser comes online or the page is shown again. Zero turns the interval
   * off, and not those checks. Defaults to 30000.
   */
  keepAliveIntervalMs?: number | undefined;

  /** Pause duration for `w` in sendDigits(), in milliseconds. Defaults to 500. */
  dtmfPauseMs?: number | undefined;

  /** SIP User-Agent header value. */
  userAgentString?: string | undefined;

  /**
   * Optional custom sip.js Transport constructor (used in tests to inject an
   * in-memory WebSocket / fake registrar without opening a network socket).
   */
  transportConstructor?: UserAgentOptions['transportConstructor'] | undefined;

  /** Optional extra options forwarded to sip.js's transportConstructor. */
  transportOptions?: Record<string, unknown> | undefined;

  /**
   * Optional custom sip.js SessionDescriptionHandlerFactory (used in tests
   * or custom WebRTC environments).
   */
  sessionDescriptionHandlerFactory?: SessionDescriptionHandlerFactory | undefined;
}

// Every name in the platform's zone resolves to its nearest node, whose
// certificate covers the name and which takes secure WebSockets on this port.
function defaultServer(domain: string): string | undefined {
  return /^[a-z0-9-]+\.vml\.voice\.tel$/i.test(domain) ? `wss://${domain}:8443` : undefined;
}

const HOST_LABEL = '[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?';
const HOST_NAME = new RegExp(`^${HOST_LABEL}(?:\\.${HOST_LABEL})*$`, 'i');

function hostName(domain: unknown): string {
  const name = typeof domain === 'string' ? domain.trim() : '';
  if (name === '') {
    throw new InvalidArgumentError('SipTransport requires a non-empty `domain`.');
  }
  if (name.length > 253 || !HOST_NAME.test(name)) {
    throw new InvalidArgumentError(`SipTransport requires a \`domain\` that is a host name, such as example.vml.voice.tel: ${JSON.stringify(domain)}`);
  }
  return name;
}

type DurationOption =
  | 'registerExpires'
  | 'reconnectMinMs'
  | 'reconnectMaxMs'
  | 'dtmfPauseMs'
  | 'keepAliveIntervalMs'
  | 'iceGatheringTimeoutMs';

/** An option that is a length of time, or its default when it was not given. */
function duration(options: SipTransportOptions, name: DurationOption, usual: number): number {
  const value = options[name] ?? usual;
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw new InvalidArgumentError(`SipTransport option \`${name}\` must be a positive number: ${String(value)}`);
  }
  return value;
}

/** The interval of the keep-alive, where zero has a meaning. */
function keepAliveInterval(options: SipTransportOptions): number {
  return options.keepAliveIntervalMs === 0 ? 0 : duration(options, 'keepAliveIntervalMs', DEFAULT_KEEP_ALIVE_INTERVAL_MS);
}

function secureServer(server: string | undefined): string {
  if (typeof server !== 'string' || !server.trim()) {
    throw new InvalidArgumentError('SipTransport requires a non-empty `server` WebSocket URL for a domain outside vml.voice.tel.');
  }
  try {
    if (/^wss:\/\//i.test(server) && new URL(server).protocol === 'wss:') return server;
  } catch {
    // Report malformed URLs through the SDK's argument error.
  }
  throw new InvalidArgumentError('SipTransport requires a secure wss:// server URL.');
}

// The address an INVITE goes to, always at this client's own domain. A call
// runs the application of the token, which reads `To` from the parameters:
// the address does not route it, whatever the target looks like. One at
// another domain would be refused at the edge as a scanner's.
function makeTargetUri(
  sip: SipModule,
  target: string,
  domain: string,
): ReturnType<SipModule['UserAgent']['makeURI']> {
  // The URI is parsed with a user part that is known to parse, and the
  // target is set on it. sip.js keeps a parsed user part decoded and decodes
  // it again when it writes the URI, so a target with a literal percent sign
  // would not survive being parsed; one that is set escaped is decoded once.
  const uri = sip.UserAgent.makeURI(`sip:target@${domain}`);
  if (uri) {
    try {
      // sip.js writes a colon as it is, and an address has room for one: what
      // follows it is the password. An address with two is read by nobody.
      uri.user = encodeURIComponent(target.split(':').length > 2 ? DEFAULT_OUTGOING_TARGET : target);
    } catch {
      // Half of a surrogate pair, which has no encoding.
      return undefined;
    }
  }
  return uri;
}

/**
 * Whether sip.js has a REGISTER of this registerer unanswered: one the
 * transport sent, or the periodic refresh sip.js sends by itself.
 */
function isWaiting(registerer: Registerer): boolean {
  return (registerer as unknown as { waiting?: boolean }).waiting === true;
}

interface WaitingChange {
  addListener(listener: () => void, options?: { once: boolean }): void;
  removeListener(listener: () => void): void;
}

/** Raised when a registerer sends a REGISTER, and when one is settled. */
function waitingChange(registerer: Registerer): WaitingChange {
  return (registerer as unknown as { waitingChange: WaitingChange }).waitingChange;
}

/**
 * Has a registerer leave its contact at the registrar and do nothing more.
 * dispose() would unregister, and stopping the user agent leaves the timers of
 * the refresh running, which a page the browser brings back would go on with.
 */
function abandonRegistration(registerer: Registerer): void {
  (registerer as unknown as { clearTimers: () => void }).clearTimers();
}

/** Resolves once the REGISTER a registerer has unanswered is settled. */
function settled(registerer: Registerer): Promise<void> {
  if (!isWaiting(registerer)) {
    return Promise.resolve();
  }

  return new Promise((resolve) => {
    waitingChange(registerer).addListener(resolve, { once: true });
  });
}

/**
 * Clears any Authorization / Proxy-Authorization header cached on sip.js's
 * long-lived Registerer request message so the next REGISTER or un-REGISTER
 * is freshly challenged and authenticated with the current access token.
 */
function clearRegistererAuthHeaders(registerer: Registerer | undefined): void {
  const req = (registerer as unknown as { request?: { headers?: Record<string, unknown> } } | undefined)?.request;
  if (req?.headers) {
    delete req.headers.Authorization;
    delete req.headers['Proxy-Authorization'];
  }
}

/**
 * Unregisters a registerer for the last time. A REGISTER still unanswered
 * is waited for first: it may yet bind the contact.
 */
async function releaseRegistration(registerer: Registerer): Promise<void> {
  await settled(registerer);
  if (String(registerer.state) !== 'Registered') {
    return;
  }

  clearRegistererAuthHeaders(registerer);
  await new Promise<void>((resolve, reject) => {
    registerer
      .unregister({ requestDelegate: { onAccept: () => resolve(), onReject: () => resolve() } })
      .catch(reject);
  });
}

export class SipTransport extends Emitter<TransportEvents> implements Transport {
  private readonly server: string;
  private readonly defaultDomain: string;
  private readonly resolveCredentials: CredentialsResolver;
  private readonly iceServers: RTCIceServer[];
  private readonly iceGatheringTimeoutMs: number;
  private readonly codecModifier: SessionDescriptionHandlerModifier;
  private readonly maxAverageBitrate: number | undefined;
  /** The microphone constraints and the speaker of calls from now on. */
  private inputConstraints: MediaTrackConstraints = {};
  /** Initial acquisition waits for this, then reads inputConstraints afresh. */
  private inputChange: Promise<void> = Promise.resolve();
  private outputDeviceId = '';
  private readonly registerExpires: number;
  private readonly reconnectMinMs: number;
  private readonly reconnectMaxMs: number;
  private readonly reconnectJitter: boolean;
  private readonly dtmfPauseMs: number;
  private readonly userAgentString: string;
  private readonly transportConstructor: UserAgentOptions['transportConstructor'] | undefined;
  private readonly extraTransportOptions: Record<string, unknown> | undefined;
  private readonly sessionDescriptionHandlerFactory: SessionDescriptionHandlerFactory | undefined;
  private readonly pushController: PushWakeController | undefined;
  private pushStartup: Promise<void> | undefined;
  private releasePushStartup: (() => void) | undefined;
  private readonly calls = new Set<SipTransportCall>();
  /** What calls could not send while signalling was down, oldest first. */
  private unsent: Array<{ send: () => void; until: number }> = [];

  // Silent until a Device gives its own.
  private log = new Logger('SipTransport', 'silent');
  private sipLog = this.log.named('sip.js');
  private token = '';
  /** A token for another identity, kept until the calls of this one are over. */
  private waitingToken: string | undefined;
  private currentCredentials: SipCredentials | undefined;
  /** The credentials of user agents given up for another identity, to unregister with. */
  private readonly retired = new WeakMap<UserAgent, SipCredentials>();
  private sip: SipModule | undefined;
  private userAgent: UserAgent | undefined;
  private contact: PushContact | undefined;
  private registerer: Registerer | undefined;
  private startPromise: Promise<void> | undefined;
  private registerPromise: Promise<void> | undefined;
  private reregisterQueued = false;
  /** How many calls of register() await the REGISTER under way: each reports its failure. */
  private registerCalls = 0;
  private abandonRegister: ((error: VoiceMLError) => void) | undefined;
  /** The refusal of a token that had been replaced by then. */
  private staleRefusal: VoiceMLError | undefined;
  private reconnecting = false;

  private wantRegistered = false;
  private readonly registrationPolicy = new RegistrationPolicy();
  private registered = false;
  /** The page is in the back/forward cache: no connection is opened. */
  private suspended = false;
  private destroyed = false;
  private readonly liveness: Liveness;
  /** Why this transport closed the socket itself. */
  private socketFault: Error | undefined;
  private reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  private reconnectDelayMs: number;
  private onWindowOnline: (() => void) | undefined;
  private onVisibilityChange: (() => void) | undefined;

  constructor(options: SipTransportOptions) {
    super();

    this.defaultDomain = hostName(options?.domain);
    this.server = secureServer(options.server === undefined ? defaultServer(this.defaultDomain) : options.server);
    this.resolveCredentials = options.credentials ?? resolveTokenCredentials;
    this.iceServers = [...(options.iceServers ?? DEFAULT_ICE_SERVERS)];
    this.codecModifier = createCodecModifier(options.codecPreferences ?? DEFAULT_CODEC_PREFERENCES, options.codecs);
    this.maxAverageBitrate = options.maxAverageBitrate;
    this.registerExpires = duration(options, 'registerExpires', DEFAULT_REGISTER_EXPIRES);
    this.reconnectMinMs = duration(options, 'reconnectMinMs', DEFAULT_RECONNECT_MIN_MS);
    this.reconnectMaxMs = duration(options, 'reconnectMaxMs', DEFAULT_RECONNECT_MAX_MS);
    this.reconnectJitter = options.reconnectJitter ?? true;
    this.dtmfPauseMs = duration(options, 'dtmfPauseMs', DEFAULT_DTMF_PAUSE_MS);
    this.iceGatheringTimeoutMs = duration(options, 'iceGatheringTimeoutMs', DEFAULT_ICE_GATHERING_TIMEOUT_MS);
    this.userAgentString = options.userAgentString ?? `VoiceML-RTC-SDK/${VERSION}`;
    this.transportConstructor = options.transportConstructor;
    this.extraTransportOptions = options.transportOptions;
    this.sessionDescriptionHandlerFactory = options.sessionDescriptionHandlerFactory;
    this.reconnectDelayMs = this.reconnectMinMs;
    this.liveness = new Liveness({
      intervalMs: keepAliveInterval(options),
      ask: (answered) => this.askPlatform(answered),
      silent: () => this.giveUpSocket(),
    });
    if (options.push) {
      this.pushController = new PushWakeController({
        adapter: options.push,
        onWake: () => this.register(),
        onRegistrationChange: () => this.onPushRegistrationChange(),
        onError: (error) => {
          if (!this.destroyed) {
            this.emit('error', asVoiceMLError(error, ErrorCode.TransportError));
          }
        },
      });
      this.pushController.on('incomingPush', (notification) => this.emit('incomingPush', notification));
      this.pushController.on('callEndedPush', (notification) => this.emit('callEndedPush', notification));
      this.pushController.on('wakeTimeout', (notification) => this.emit('wakeTimeout', notification));
    }
  }

  setLogger(logger: Logger): void {
    this.log = logger.named('SipTransport');
    this.sipLog = logger.named('sip.js');
  }

  /** The identity of the credentials in use: not yet that of a token that waits for a call to end. */
  get identity(): string | undefined {
    return this.currentCredentials?.identity;
  }

  /** Forwards a host push payload when the adapter has no notification subscription. */
  handlePushNotification(payload: unknown): PushNotification | null {
    return this.pushController?.handleNotification(payload) ?? null;
  }

  /** Declines a pushed call before its parked SIP INVITE reaches this device. */
  declinePushCall(callId: string): void {
    this.pushController?.declinePendingCall(callId);
  }

  private startPush(controller: PushWakeController): Promise<void> {
    // Share one deadline across register, connect and subsequent reconnects.
    return this.pushStartup ??= new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        this.log.warn('Push registration timed out; continuing without waiting for the adapter.');
        this.releasePushStartup?.();
      }, 5000);
      this.releasePushStartup = () => {
        clearTimeout(timer);
        this.releasePushStartup = undefined;
        resolve();
      };
      void controller.start().then((registration) => {
        if (this.releasePushStartup) this.releasePushStartup();
        else if (registration) this.onPushRegistrationChange();
      });
    });
  }

  private onPushRegistrationChange(): void {
    if (this.destroyed) {
      return;
    }

    const ua = this.userAgent;
    if (!ua || !this.updateContact() || !this.wantRegistered) {
      return;
    }

    if (ua.isConnected()) {
      // Join or follow any REGISTER already in flight, just as a token update does.
      this.reregister();
    } else {
      this.reconnectNow();
    }
  }

  // A phone whose app is closed is woken through the contact it leaves.
  private leavesBinding(options?: { pageClosing?: boolean }): boolean {
    return options?.pageClosing === true && (this.pushController?.currentRegistration ?? null) !== null;
  }

  /** Brings the contact in line with the push registration, as far as calls in progress let it. */
  private updateContact(): boolean {
    return this.contact?.update(this.pushController?.currentRegistration ?? null, this.calls.size > 0) === true;
  }

  // Has the registrar let go of contacts this device has replaced. It keeps a
  // push contact for weeks, and would ring and wake it for every call. One
  // that could not be removed is tried again with the next registration.
  // Resolves once each has been answered.
  private async removeBindings(ua: UserAgent, contact: PushContact, replaced: string[]): Promise<void> {
    const { uri } = ua.configuration;
    const registrar = this.sip?.UserAgent.makeURI(`sip:${uri.host}`);
    if (!registrar) {
      return;
    }

    const remove = (old: string) => new Promise<void>((resolve) => {
      this.log.debug('Removing a contact that was replaced');
      const extraHeaders = [`Contact: <${old}>;expires=0`, 'Expires: 0'];
      const request = ua.userAgentCore.makeOutgoingRequestMessage('REGISTER', registrar, uri, uri, {}, extraHeaders);
      ua.userAgentCore.register(request, {
        onAccept: () => {
          const inUse = contact.removed(old);
          if (inUse && this.wantRegistered && contact === this.contact) {
            this.reregister();
          }
          resolve();
        },
        onReject: () => resolve(),
      });
    });
    await Promise.all(replaced.map(remove));
  }

  /**
   * Uses another token from now on. One that cannot be read is thrown back,
   * and the one there is goes on being used. One for another identity takes
   * effect once the calls in progress are over: they belong to the address
   * they were made from.
   */
  updateToken(token: string): void {
    if (this.destroyed || token === (this.waitingToken ?? this.token)) {
      return;
    }

    const current = this.currentCredentials;
    if (!this.userAgent || !current) {
      this.adoptToken(token);
      return;
    }

    const next = this.resolveCredentials(token, this.defaultDomain);
    this.waitingToken = undefined;
    if (next.identity === current.identity && next.domain === current.domain) {
      const resume = this.registrationPolicy.paused;
      this.adoptToken(token, next);
      this.registerAgain(this.userAgent, resume);
    } else if (this.calls.size > 0 || this.registerPromise) {
      this.waitingToken = token;
    } else {
      this.changeIdentity(this.userAgent, current, token, next);
    }
  }

  // Requests are signed with the new token from the next challenge on,
  // without tearing down active dialogs.
  private adoptToken(token: string, credentials?: SipCredentials): void {
    this.registrationPolicy.reset();
    this.token = token;
    if (credentials) {
      this.currentCredentials = credentials;
    }
    clearRegistererAuthHeaders(this.registerer);
  }

  private registerAgain(ua: UserAgent, resume: boolean): void {
    if (!this.wantRegistered) {
      return;
    }

    if (ua.isConnected()) {
      this.reregister();
    } else if (resume) {
      // A synchronous error listener may still be inside attemptReconnect.
      queueMicrotask(() => this.reconnectNow());
    }
  }

  // A user agent has one address for life. Another identity is another user
  // agent: the old address is given up with the credentials it was registered
  // with, and the new one is registered if the old one was to be.
  private changeIdentity(ua: UserAgent, old: SipCredentials, token: string, next: SipCredentials): void {
    this.log.debug('Another identity: giving the old registration up');
    const { registerer, registered, contact } = this;
    this.retired.set(ua, old);
    this.userAgent = undefined;
    this.registerer = undefined;
    this.contact = undefined;
    this.startPromise = undefined;
    this.registered = false;
    this.unsent = [];
    this.liveness.stop();
    this.clearReconnectTimer();
    this.reconnectDelayMs = this.reconnectMinMs;
    this.adoptToken(token, next);
    void this.shutDown(ua, registerer, contact);

    if (registered) {
      this.emit('unregistered');
    }
    if (this.wantRegistered) {
      void this.ensureConnected()
        .then(() => (this.wantRegistered ? this.sendRegister() : undefined))
        .catch((error: unknown) => this.onRegisterFailed(asVoiceMLError(error, ErrorCode.SignalingConnectionError)));
    }
  }

  private useWaitingToken(): void {
    const token = this.waitingToken;
    if (token === undefined || this.calls.size > 0 || this.registerPromise) {
      return;
    }

    this.waitingToken = undefined;
    try {
      this.updateToken(token);
    } catch (error) {
      this.emit('error', asVoiceMLError(error, ErrorCode.AccessTokenInvalidVoice));
    }
  }

  // Registers with a new token. A REGISTER already under way may have been
  // signed with the old one, so this waits for it and then sends another;
  // tokens that arrive in the meantime are covered by that one.
  private reregister(): void {
    const current = this.registerPromise;
    if (!current) {
      this.registerWithNewToken();
      return;
    }

    if (this.reregisterQueued) {
      return;
    }

    this.reregisterQueued = true;
    void current
      .catch(() => undefined)
      .then(() => {
        // unregister() withdraws the request.
        if (!this.reregisterQueued) {
          return;
        }

        this.reregisterQueued = false;
        if (!this.destroyed && this.wantRegistered && this.userAgent?.isConnected()) {
          this.registerWithNewToken();
        }
      });
  }

  private registerWithNewToken(): void {
    void this.sendRegister().catch((error: unknown) => {
      this.onRegisterFailed(asVoiceMLError(error, ErrorCode.Authorization));
    });
  }

  // A REGISTER nobody awaits has failed: reported once, and tried again
  // while there is a token worth trying.
  private onRegisterFailed(error: VoiceMLError): void {
    // What became of a token replaced since is no news of the one in use,
    // whose REGISTER follows. A page that is put away gave this one up.
    if (this.destroyed || this.suspended || error === this.staleRefusal) {
      return;
    }

    // A socket that dropped during the attempt has been reported already.
    if (error.code !== ErrorCode.SignalingConnectionClosed) {
      this.emit('error', error);
    }
    this.scheduleReconnect();
  }

  async register(): Promise<void> {
    if (this.destroyed) {
      throw voiceMLError(ErrorCode.TransportError, 'Transport has been destroyed.');
    }

    this.currentCredentials = this.resolveCredentials(this.token, this.defaultDomain);
    const wasRetrying = this.reconnectTimer !== undefined;
    this.clearReconnectTimer();
    this.wantRegistered = true;

    try {
      await this.ensureConnected();
      this.registerCalls += 1;
      try {
        await this.sendRegister();
      } finally {
        this.registerCalls -= 1;
      }
    } catch (error) {
      // This attempt took the place of an automatic retry that was due:
      // when it fails, put the retry back unless credentials are paused.
      if (wasRetrying) {
        this.scheduleReconnect();
      }

      throw error;
    }
  }

  async unregister(): Promise<void> {
    this.wantRegistered = false;
    this.reregisterQueued = false;
    this.clearReconnectTimer();
    // A call may still need the socket.
    this.scheduleReconnect();

    // sip.js refuses a second REGISTER while one is unanswered.
    await this.registerPromise?.catch(() => undefined);
    if (this.registerer) {
      await settled(this.registerer);
    }

    if (!this.registerer) {
      if (this.registered) {
        this.registered = false;
        this.emit('unregistered');
      }
      return;
    }

    const reg = this.registerer;
    const { contact, userAgent } = this;
    clearRegistererAuthHeaders(reg);
    contact?.offer();
    await new Promise<void>((resolve, reject) => {
      void reg
        .unregister({
          requestDelegate: {
            onAccept: () => {
              clearRegistererAuthHeaders(reg);
              if (contact && userAgent) {
                void this.removeBindings(userAgent, contact, contact.unbind());
              }
              this.registered = false;
              this.log.debug('Unregistered');
              this.emit('unregistered');
              resolve();
            },
            onReject: (response) => {
              clearRegistererAuthHeaders(reg);
              reject(
                mapSipResponseError(
                  response.message.statusCode ?? 500,
                  response.message.reasonPhrase,
                  response.message.getHeader('X-Twilio-Error'),
                ),
              );
            },
          },
        })
        .catch((error: unknown) => {
          reject(asVoiceMLError(error, ErrorCode.SignalingConnectionError));
        });
    });
  }

  async connect(params: Record<string, string>): Promise<SipTransportCall> {
    if (this.destroyed) {
      throw voiceMLError(ErrorCode.TransportError, 'Transport has been destroyed.');
    }

    const call = SipTransportCall.createOutgoing(params, this.mediaConfig());
    this.trackCall(call);

    try {
      await this.placeOutgoingCall(call, params);
      if (this.destroyed) {
        throw voiceMLError(ErrorCode.TransportError, 'Transport has been destroyed.');
      }
      return call;
    } catch (error) {
      // The Device has no Call to report yet. End the transport call silently
      // and give the promise the same failure instead of scheduling events.
      this.calls.delete(call);
      call.release();
      queueMicrotask(() => {
        this.useWaitingToken();
        this.onPushRegistrationChange();
      });
      throw asVoiceMLError(error, ErrorCode.SignalingConnectionError);
    }
  }

  private mediaConfig(): SipCallMediaConfig {
    return {
      codecModifier: this.codecModifier,
      sdhOptions: () => this.sdhOptions(),
      pendingSelection: () => this.inputChange,
      outputDeviceId: () => this.outputDeviceId,
      dtmfPauseMs: this.dtmfPauseMs,
    };
  }

  private whenConnected(send: () => void): boolean {
    if (this.userAgent?.isConnected()) {
      send();
      return true;
    }

    if (!this.destroyed) {
      this.unsent.push({ send, until: Date.now() + UNSENT_LIFETIME_MS });
      this.scheduleReconnect();
    }
    return false;
  }

  private sendUnsent(): void {
    const now = Date.now();
    for (const { send, until } of this.unsent.splice(0)) {
      if (until > now) {
        send();
      }
    }
  }

  private sdhOptions(): SessionDescriptionHandlerOptions {
    const audio = Object.keys(this.inputConstraints).length > 0 ? { ...this.inputConstraints } : true;
    return { constraints: { audio, video: false } } as SessionDescriptionHandlerOptions;
  }

  /**
   * Captures with these constraints from now on. Every call in progress
   * opens the microphone before any changes over, and those that changed go
   * back when another cannot: it is all of them or none.
   */
  async useInput(constraints: MediaTrackConstraints): Promise<void> {
    const change = this.changeInput(constraints);
    // Initial acquisition waits for the outcome but handles a failed selection
    // by using the choice that stayed in place.
    this.inputChange = change.catch(() => undefined);
    await change;
  }

  private async changeInput(constraints: MediaTrackConstraints): Promise<void> {
    const calls = [...this.calls];
    const opened = await Promise.allSettled(calls.map((call) => call.openInput(constraints)));
    const failed = opened.find((each) => each.status === 'rejected');
    if (failed) {
      opened.forEach((each) => each.status === 'fulfilled' && each.value.discard());
      throw asVoiceMLError(failed.reason, ErrorCode.MediaConnectionFailed);
    }

    const changed = await Promise.allSettled(opened.map((each) => (each.status === 'fulfilled' ? each.value.use() : undefined)));
    const stuck = changed.find((each) => each.status === 'rejected');
    if (stuck) {
      await Promise.all(calls.filter((_, i) => changed[i].status === 'fulfilled').map((call) => this.restoreInput(call)));
      throw asVoiceMLError(stuck.reason, ErrorCode.MediaConnectionFailed);
    }

    this.inputConstraints = constraints;
  }

  // The microphone the call had is closed by now, so it is opened again.
  private async restoreInput(call: SipTransportCall): Promise<void> {
    try {
      const previous = await call.openInput(this.inputConstraints);
      await previous.use();
    } catch (error) {
      this.log.warn(`A call could not go back to its microphone: ${asVoiceMLError(error).message}`);
    }
  }

  /**
   * Plays calls on this device from now on: all of those in progress or
   * none, and later ones. An empty string is the default one.
   */
  async useOutput(deviceId: string): Promise<void> {
    const calls = [...this.calls];
    const changed = await Promise.allSettled(calls.map((call) => call.useOutput(deviceId)));
    const stuck = changed.find((each) => each.status === 'rejected');
    if (stuck) {
      const moved = calls.filter((_, i) => changed[i].status === 'fulfilled');
      await Promise.allSettled(moved.map((call) => call.useOutput(this.outputDeviceId)));
      throw new PlaybackError('Could not select the audio output.', stuck.reason);
    }

    this.outputDeviceId = deviceId;
  }

  private trackCall(call: SipTransportCall): void {
    this.calls.add(call);
    call.onTerminated = () => {
      this.calls.delete(call);
      // Not from inside the change of state sip.js is making.
      queueMicrotask(() => {
        this.useWaitingToken();
        this.onPushRegistrationChange();
      });
    };
    call.whenConnected = (send) => this.whenConnected(send);
    call.onUnanswered = () => this.liveness.check(WAKE_ANSWER_MS);
  }

  private restartCalls(): void {
    for (const call of [...this.calls]) {
      void call.restartIce();
    }
  }

  /**
   * Closes the connection for a page that goes into the back/forward cache.
   * The contact stays at the registrar, which would have to challenge the
   * request that removes it and cannot reach the page any more. The next
   * registration has the same one.
   */
  suspend(): void {
    if (this.destroyed) {
      return;
    }

    this.log.debug('The page may be cached: closing the connection');
    this.suspended = true;
    this.reregisterQueued = false;
    this.clearReconnectTimer();
    void this.userAgent?.transport.disconnect().catch(() => undefined);
  }

  resume(): boolean {
    this.suspended = false;
    // register() takes the place of this retry, and puts it back if it fails.
    this.scheduleReconnect();
    this.reconnectDelayMs = this.reconnectMinMs;

    return this.canRegister();
  }

  destroy(options?: { pageClosing?: boolean }): void {
    if (this.destroyed) {
      return;
    }

    const leaveBinding = this.leavesBinding(options);
    this.destroyed = true;
    this.releasePushStartup?.();
    this.pushController?.destroy();
    for (const call of this.calls) {
      call.release();
    }
    this.calls.clear();
    this.unsent = [];
    this.waitingToken = undefined;
    this.wantRegistered = false;
    this.registered = false;
    this.liveness.stop();
    this.clearReconnectTimer();
    this.detachBrowserListeners();
    this.abandonRegister?.(voiceMLError(ErrorCode.TransportError, 'Transport has been destroyed.'));

    const reg = this.registerer;
    this.registerer = undefined;
    const { userAgent: ua, contact } = this;
    this.userAgent = undefined;
    this.contact = undefined;
    this.startPromise = undefined;
    if (ua && leaveBinding) {
      if (reg) {
        abandonRegistration(reg);
      }
      void ua.stop().catch(() => undefined);
    } else if (ua) {
      void this.shutDown(ua, reg, contact);
    }

    this.removeAllListeners();
  }

  // Gives the registration up, with the contacts that were replaced and are
  // at the registrar still, and closes the socket once the registrar has
  // answered, or at the deadline when it does not. The un-REGISTER needs a
  // challenge answered, so the socket cannot close behind the request.
  // destroy() does not wait for this: the transport is over for its caller.
  private async shutDown(ua: UserAgent, reg: Registerer | undefined, contact: PushContact | undefined): Promise<void> {
    contact?.offer();
    const replaced = contact?.unbind() ?? [];
    if (ua.isConnected() && (reg || replaced.length > 0)) {
      let deadline: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        Promise.all([
          reg && releaseRegistration(reg).catch(() => undefined),
          contact && this.removeBindings(ua, contact, replaced),
        ]),
        new Promise<void>((resolve) => {
          deadline = setTimeout(resolve, UNREGISTER_DEADLINE_MS);
        }),
      ]);
      clearTimeout(deadline);
    }

    // One that could not be given up has its refresh timer running still.
    void reg?.dispose().catch(() => undefined);
    await ua.stop().catch(() => undefined);
  }

  /**
   * Exposed for tests and observability: triggers an immediate reconnect check
   * (same path as browser `online` or wake from sleep).
   */
  reconnectNow(): void {
    if (!this.needsSocket() || this.registerPromise) {
      return;
    }

    this.clearReconnectTimer();
    this.reconnectDelayMs = this.reconnectMinMs;
    void this.attemptReconnect();
  }

  private async placeOutgoingCall(call: SipTransportCall, params: Record<string, string>): Promise<void> {
    this.currentCredentials = this.resolveCredentials(this.token, this.defaultDomain);
    await this.ensureConnected();

    if (this.destroyed || !this.userAgent || !this.currentCredentials || !this.sip) {
      throw voiceMLError(ErrorCode.TransportError, 'Transport is no longer available.');
    }

    const targetName = params.To && params.To.length > 0 ? params.To : DEFAULT_OUTGOING_TARGET;
    const targetUri = makeTargetUri(this.sip, targetName, this.currentCredentials.domain);
    if (!targetUri) {
      throw voiceMLError(ErrorCode.MalformedRequest, `Invalid call target: ${targetName}`);
    }

    const extraHeaders = encodeParamHeaders(params);
    const inviter = new this.sip.Inviter(this.userAgent, targetUri, {
      extraHeaders,
      sessionDescriptionHandlerModifiers: [this.codecModifier],
      sessionDescriptionHandlerOptions: this.sdhOptions(),
      // Plays what comes with a 183: the ringback, or an announcement.
      // sip.js needs an INVITE that does not fork, and the edge sends this
      // one to a single server.
      earlyMedia: true,
    });

    logCall(this.log, call, inviter, 'outgoing');
    await call.startOutgoing(inviter);
  }

  private async ensureConnected(): Promise<void> {
    if (this.destroyed) {
      throw voiceMLError(ErrorCode.TransportError, 'Transport has been destroyed.');
    }

    const sip = this.sip ?? (await loadSipModule());
    this.sip = sip;

    if (this.destroyed) {
      throw voiceMLError(ErrorCode.TransportError, 'Transport has been destroyed.');
    }

    // Include the initial registration in the first Contact if the adapter
    // answers in time. A late result updates an existing registration.
    if (this.pushController) await this.startPush(this.pushController);
    if (this.destroyed) {
      throw voiceMLError(ErrorCode.TransportError, 'Transport has been destroyed.');
    }

    if (!this.userAgent) {
      this.createUserAgent(sip);
    }

    if (this.suspended) {
      throw voiceMLError(ErrorCode.SignalingConnectionClosed, 'The page is in the back/forward cache.');
    }

    const ua = this.userAgent!;
    if (!ua.isConnected()) {
      await this.openSocket(sip, ua);
    }
  }

  private async openSocket(sip: SipModule, ua: UserAgent): Promise<void> {
    const restartCalls = ua.state === sip.UserAgentState.Started && this.calls.size > 0;
    if (!this.startPromise) {
      // start() connects only a user agent that is not started yet. On one
      // whose socket dropped, or whose first connection failed, it returns
      // without connecting, and reconnect() is what opens the socket.
      const opening = ua.state === sip.UserAgentState.Started ? ua.reconnect() : ua.start();
      this.log.debug(`Connecting to ${this.server}`);
      this.startPromise = opening
        .then(() => {
          this.log.debug('Connected');
          if (ua === this.userAgent && !this.suspended) {
            this.emit('connected');
          }
        })
        .catch((error: unknown) => {
          throw asVoiceMLError(error, ErrorCode.SignalingConnectionError);
        })
        .finally(() => {
          this.startPromise = undefined;
        });
    }

    await this.startPromise;
    if (!ua.isConnected()) {
      return;
    }

    this.liveness.start();
    this.sendUnsent();
    if (restartCalls) {
      this.restartCalls();
    }
  }

  // The edge answers an OPTIONS before it looks at who sent it. Any answer
  // will do: it is the connection that is asked after.
  private askPlatform(answered: () => void): void {
    const { userAgent: ua, sip } = this;
    const { uri } = ua?.configuration ?? {};
    const target = uri && sip?.UserAgent.makeURI(`sip:${uri.host}`);
    if (!ua || !uri || !target) {
      return;
    }

    const request = ua.userAgentCore.makeOutgoingRequestMessage('OPTIONS', target, uri, target, {});
    ua.userAgentCore.request(request, { onAccept: answered, onRedirect: answered, onReject: answered });
  }

  // Closes a socket the platform does not answer on. The browser may take
  // its time over that: sip.js calls the connection closed at once, and
  // opens another without waiting.
  private giveUpSocket(): void {
    this.socketFault = new Error('The platform does not answer on the connection.');
    void this.userAgent?.transport.disconnect().catch(() => undefined);
    this.socketFault = undefined;
  }

  private acquireInitialMedia(
    session: Session,
    constraints: MediaStreamConstraints,
    handler: SessionDescriptionHandler,
  ): Promise<MediaStream> {
    const call = [...this.calls].find((each) => each.ownsSession(session));
    if (!call) {
      return Promise.reject(new Error('The call that owns this media session is gone.'));
    }
    return call.acquireInitialMedia(constraints, handler);
  }

  private createUserAgent(sip: SipModule): void {
    const creds = this.currentCredentials ?? this.resolveCredentials(this.token, this.defaultDomain);
    this.currentCredentials = creds;

    const uri = sip.UserAgent.makeURI(`sip:${creds.identity}@${creds.domain}`);
    if (!uri) {
      throw voiceMLError(ErrorCode.InvalidClientName, `Invalid SIP identity: ${creds.identity}`);
    }

    const uaOptions: UserAgentOptions = {
      uri,
      authorizationUsername: creds.identity,
      authorizationPassword: creds.token,
      userAgentString: this.userAgentString,
      contactParams: {
        transport: 'ws',
        ...buildPushContactParams(this.pushController?.currentRegistration),
      },
      gracefulShutdown: false,
      noAnswerTimeout: NO_ANSWER_TIMEOUT_S,
      logBuiltinEnabled: false,
      logConfiguration: false,
      // sip.js's own log, for a fault this one does not explain: what it
      // warns of at debug, the rest and every message at trace. What it
      // calls an error is reported by this transport when it is one.
      logConnector: (level, category, label, content) => {
        const line = `${category}${label ? ` ${label}` : ''}: ${String(content)}`;
        if (level === 'error' || level === 'warn') {
          this.sipLog.debug(line);
        } else {
          this.sipLog.trace(line);
        }
      },
      transportOptions: {
        traceSip: true,
        ...(this.extraTransportOptions ?? {}),
        server: this.server,
      },
      sessionDescriptionHandlerFactoryOptions: {
        peerConnectionConfiguration: {
          iceServers: this.iceServers,
        },
        iceGatheringTimeout: this.iceGatheringTimeoutMs,
      },
      delegate: {
        onDisconnect: (error?: Error) => {
          if (ua === this.userAgent) {
            this.onTransportDisconnect(error ?? this.socketFault);
          }
        },
        onInvite: (invitation: Invitation) => {
          this.onIncomingInvite(ua, invitation);
        },
      },
    };

    if (this.transportConstructor) {
      uaOptions.transportConstructor = this.transportConstructor;
    }

    const makeHandler: SessionDescriptionHandlerFactory =
      this.sessionDescriptionHandlerFactory ??
      ((session, options) => {
        const browserHandler = sip.Web.defaultSessionDescriptionHandlerFactory((constraints, handler) =>
          this.acquireInitialMedia(session, constraints, handler),
        );
        return supportIceRestart(browserHandler(session, options));
      });
    uaOptions.sessionDescriptionHandlerFactory = (session, options) =>
      limitAverageBitrate(makeHandler(session, options), this.maxAverageBitrate);

    const ua = new sip.UserAgent(uaOptions);
    installTokenAuthentication(ua, () => this.retired.get(ua) ?? this.requireCredentials());

    this.userAgent = ua;
    this.contact = new PushContact(ua.contact.uri, `${creds.identity}@${creds.domain}`);
    this.updateContact();
    this.attachBrowserListeners();
  }

  // The credentials for the next challenge: the current token, resolved
  // afresh, so a refreshed token reaches every request after updateToken().
  //
  // sip.js asks for them while it reads a challenge off the socket, where a
  // throw would reach nobody. A token that cannot be read leaves the last
  // one that could, which is enough to end what that one began.
  private requireCredentials(): SipCredentials {
    try {
      this.currentCredentials = this.resolveCredentials(this.token, this.defaultDomain);
    } catch (error) {
      if (!this.currentCredentials) {
        throw error;
      }
    }

    return this.currentCredentials;
  }

  // Sends a REGISTER, or joins the one under way: a registrar is asked one
  // thing at a time, and sip.js refuses a second request while one is
  // unanswered.
  private sendRegister(): Promise<void> {
    if (!this.registerPromise) {
      const exchange = this.exchangeRegister().finally(() => {
        if (this.registerPromise === exchange) {
          this.registerPromise = undefined;
          this.abandonRegister = undefined;
          this.useWaitingToken();
        }
      });
      this.registerPromise = exchange;
    }

    return this.registerPromise;
  }

  private async exchangeRegister(): Promise<void> {
    if (this.destroyed || !this.userAgent || !this.sip) {
      throw voiceMLError(ErrorCode.TransportError, 'Transport is not available.');
    }

    const { Registered, Unregistered, Terminated } = this.sip.RegistererState;
    if (!this.registerer || this.registerer.state === Unregistered || this.registerer.state === Terminated) {
      this.registerer = this.createRegisterer(this.sip, this.userAgent);
    }

    const reg = this.registerer;
    await new Promise<void>((resolve, reject) => {
      let done = false;
      let unanswered: ReturnType<typeof setTimeout> | undefined;
      // The registerer is kept for the next exchange, and its listeners with
      // it: this one's are removed as it ends.
      const finish = (): void => {
        done = true;
        clearTimeout(unanswered);
        reg.stateChange.removeListener(onChange);
        waitingChange(reg).removeListener(onChange);
      };
      const accepted = (): void => {
        finish();
        this.registrationPolicy.accepted(this.token);
        if (this.contact && this.userAgent) {
          void this.removeBindings(this.userAgent, this.contact, this.contact.bind());
        }
        this.reconnectDelayMs = this.reconnectMinMs;
        const wasRegistered = this.registered;
        this.registered = true;
        this.log.debug(`Registered${wasRegistered ? ' again' : ''}`);
        resolve();
        if (!wasRegistered) {
          this.emit('registered');
        }
      };
      const refused = (error: VoiceMLError): void => {
        finish();
        this.log.error(`REGISTER refused: ${error.message}`);
        reject(error);
        if (this.registered) {
          this.registered = false;
          this.emit('unregistered');
        }
      };

      this.abandonRegister = (error): void => {
        finish();
        reject(error);
      };

      // sip.js does not call the delegate for every answer. It drops a 200
      // that does not list this contact, and it repeats by itself, without
      // the delegate, a request refused as too brief (423). Its own state
      // says what came of those, once the delegate has had its turn.
      const onChange = (): void => {
        queueMicrotask(() => {
          if (done || reg !== this.registerer) {
            return;
          }
          if (reg.state === Unregistered) {
            this.discardRegisterer(reg);
            refused(
              voiceMLError(ErrorCode.SignalingConnectionError, 'The registrar gave no usable answer to the registration.'),
            );
          } else if (reg.state === Registered && !isWaiting(reg)) {
            accepted();
          }
        });
      };

      // The refresh sip.js sends by itself may be under way.
      const ready = isWaiting(reg) ? settled(reg) : undefined;
      const send = (): Promise<unknown> => {
        const credential = this.token;
        this.registrationPolicy.check(credential);
        clearRegistererAuthHeaders(reg);
        reg.stateChange.addListener(onChange);
        waitingChange(reg).addListener(onChange);
        this.contact?.offer();
        this.log.debug('REGISTER sent');
        unanswered = setTimeout(() => this.liveness.check(WAKE_ANSWER_MS), REGISTER_ANSWER_MS);
        return reg.register({
          requestDelegate: {
            onAccept: () => {
              clearRegistererAuthHeaders(reg);
              // An answer to an exchange given up since is no news.
              if (reg !== this.registerer) {
                return;
              }
              accepted();
            },
            onReject: (response) => {
              clearRegistererAuthHeaders(reg);
              if (reg !== this.registerer) {
                return;
              }
              const status = response.message.statusCode ?? 403;
              let err = mapSipResponseError(
                status,
                response.message.reasonPhrase,
                response.message.getHeader('X-Twilio-Error'),
              );
              if (credential === this.token) {
                err = this.registrationPolicy.rejected(status, err, credential);
                if (this.registrationPolicy.paused) this.clearReconnectTimer();
              } else {
                this.staleRefusal = err;
              }
              refused(err);
            },
          },
        });
      };

      (ready ? ready.then(send) : send()).catch((error: unknown) => {
        finish();
        reject(asVoiceMLError(error, ErrorCode.SignalingConnectionError));
      });
    });
  }

  private createRegisterer(sip: SipModule, ua: UserAgent): Registerer {
    if (this.registerer) {
      this.discardRegisterer(this.registerer);
    }

    const reg = new sip.Registerer(ua, { expires: this.registerExpires, logConfiguration: false });
    requireMembers('Registerer', reg, ['waiting', 'waitingChange', 'request', 'clearTimers']);

    // sip.js refreshes the registration by itself and tells nobody when the
    // registrar refuses. Its state does: a registration that ends without
    // having been asked to is lost, and is asked for again. The reason, if
    // it lasts, is what that request is answered with.
    reg.stateChange.addListener((state) => {
      if (
        state === sip.RegistererState.Unregistered &&
        reg === this.registerer &&
        this.registered &&
        this.wantRegistered &&
        !this.registerPromise
      ) {
        this.discardRegisterer(reg);
        this.registered = false;
        this.emit('unregistered');
        this.scheduleReconnect();
      }
    });

    return reg;
  }

  private discardRegisterer(reg: Registerer): void {
    if (this.registerer === reg) {
      this.registerer = undefined;
    }
    void reg.dispose().catch(() => undefined);
  }

  // Gives up the REGISTER under way: its socket is gone, so its answer
  // cannot come, and sip.js would hold the registerer until the request
  // timed out. The next REGISTER is sent by a registerer of its own.
  private giveUpRegister(reason?: Error): void {
    const reg = this.registerer;
    if (!reg || !isWaiting(reg)) {
      return;
    }

    this.discardRegisterer(reg);

    const abandon = this.abandonRegister;
    this.registerPromise = undefined;
    this.abandonRegister = undefined;
    abandon?.(voiceMLError(ErrorCode.SignalingConnectionClosed, reason?.message, reason));
  }

  private onTransportDisconnect(error?: Error): void {
    this.liveness.stop();
    this.log.warn(`Disconnected${error ? `: ${error.message}` : ''}`);
    const abandoned = this.registerPromise;
    this.giveUpRegister(error);
    // register() fails with the same error, for its caller to report.
    const told = this.registerCalls > 0 && abandoned !== undefined && this.registerPromise === undefined;

    if (this.registered) {
      this.registered = false;
      this.emit('unregistered');
    }

    if (error && !told) {
      this.emit('error', voiceMLError(ErrorCode.SignalingConnectionClosed, error.message, error));
    }

    this.scheduleReconnect();
  }

  private onIncomingInvite(ua: UserAgent, invitation: Invitation): void {
    if (ua !== this.userAgent) {
      // The registration is being given up: nobody is here to answer.
      void invitation.reject({ statusCode: 480 }).catch(() => undefined);
      return;
    }

    if (this.pushController?.noteInviteArrived(invitation.request.callId) === 'reject') {
      this.log.debug(`Rejected pushed call ${invitation.request.callId}: ended before INVITE`);
      void invitation.reject({ statusCode: 486, reasonPhrase: 'Busy Here' }).catch(() => undefined);
      return;
    }

    const call = SipTransportCall.fromInvitation(invitation, this.mediaConfig());
    this.trackCall(call);
    logCall(this.log, call, invitation, 'incoming');
    this.emit('incoming', call);
  }

  /** Whether a REGISTER is wanted, with a token worth sending. */
  private canRegister(): boolean {
    return this.wantRegistered && !this.registrationPolicy.paused;
  }

  /** Whether a call needs the socket, registered or not: one in progress, or one whose hangup is unsent. */
  private callsNeedSocket(): boolean {
    const now = Date.now();
    return this.calls.size > 0 || this.unsent.some(({ until }) => until > now);
  }

  /** Whether there is something for a reconnect to do. */
  private needsSocket(): boolean {
    if (this.destroyed || this.suspended || !this.userAgent) {
      return false;
    }

    return this.canRegister() || (!this.userAgent.isConnected() && this.callsNeedSocket());
  }

  private scheduleReconnect(): void {
    if (this.reconnectTimer !== undefined || !this.needsSocket()) {
      return;
    }

    const delay = this.reconnectJitter
      ? Math.ceil(this.reconnectDelayMs * (0.5 + Math.random() / 2))
      : this.reconnectDelayMs;
    this.reconnectDelayMs = Math.min(this.reconnectDelayMs * 2, this.reconnectMaxMs);

    this.log.debug(`Reconnecting in ${delay} ms`);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      void this.attemptReconnect();
    }, delay);
  }

  private async attemptReconnect(): Promise<void> {
    // One attempt at a time. Its failure is reported once and schedules the
    // next, whoever else asked for it.
    if (this.reconnecting || !this.needsSocket()) {
      return;
    }

    this.reconnecting = true;
    try {
      // A call needs the socket whatever the token is worth.
      if (!this.callsNeedSocket()) {
        this.registrationPolicy.check(this.token);
      }
      await this.ensureConnected();
      if (!this.destroyed && this.canRegister()) {
        await this.sendRegister();
      } else {
        this.reconnectDelayMs = this.reconnectMinMs;
      }
    } catch (error) {
      this.onRegisterFailed(asVoiceMLError(error, ErrorCode.SignalingConnectionError));
    } finally {
      this.reconnecting = false;
    }
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer !== undefined) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
  }

  // The browser is online, or the page is shown, again. A socket that says it
  // is open may not be.
  private wake(): void {
    this.liveness.check(WAKE_ANSWER_MS);
    if (!this.userAgent?.isConnected() || !this.registered) {
      this.reconnectNow();
    }
  }

  private attachBrowserListeners(): void {
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function' && !this.onWindowOnline) {
      this.onWindowOnline = () => this.wake();
      window.addEventListener('online', this.onWindowOnline);
    }

    if (
      typeof document !== 'undefined' &&
      typeof document.addEventListener === 'function' &&
      !this.onVisibilityChange
    ) {
      this.onVisibilityChange = () => {
        if (document.visibilityState === 'visible') {
          this.wake();
        }
      };
      document.addEventListener('visibilitychange', this.onVisibilityChange);
    }
  }

  private detachBrowserListeners(): void {
    if (this.onWindowOnline && typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
      window.removeEventListener('online', this.onWindowOnline);
      this.onWindowOnline = undefined;
    }

    if (
      this.onVisibilityChange &&
      typeof document !== 'undefined' &&
      typeof document.removeEventListener === 'function'
    ) {
      document.removeEventListener('visibilitychange', this.onVisibilityChange);
      this.onVisibilityChange = undefined;
    }
  }
}
